"""Bounded public-page snapshots. Never run page code, submit forms or follow CTAs."""
from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from html.parser import HTMLParser
from io import BytesIO
from ipaddress import ip_address
from pathlib import Path
import re
import socket
from urllib.parse import urljoin

import httpx
from PIL import Image, ImageOps

MAX_IMAGES = 6
MAX_TEXT = 30_000
MAX_HTML_BYTES = 2_000_000
MAX_IMAGE_BYTES = 4_000_000
INVALID_URL = 'Enter a public HTTPS page URL without credentials or a custom port.'


def _public(address: str) -> bool:
    ip = ip_address(address)
    return (ip.is_global and not ip.is_multicast and not ip.is_reserved
            and not getattr(ip, 'ipv4_mapped', None) and not getattr(ip, 'sixtofour', None))


def page_url(value: str) -> httpx.URL:
    try:
        if not value or len(value) > 4096 or re.search(r'[\s\\\x00-\x1f]', value):
            raise ValueError
        url = httpx.URL(value)
        host = url.raw_host.decode()
        if (url.scheme != 'https' or url.port is not None or url.userinfo or '@' in value.split('/')[2]
                or not host or '%' in host or host.rstrip('.').endswith(('.localhost', '.local', '.internal'))):
            raise ValueError
        try:
            ip_address(host)
        except ValueError:
            if '.' not in host or not re.fullmatch(r'[a-z0-9.-]+', host):
                raise ValueError
        else:
            if not _public(host):
                raise ValueError
        return url.copy_with(fragment=None)
    except (httpx.InvalidURL, ValueError, IndexError, UnicodeError):
        raise ValueError(INVALID_URL) from None


async def _pinned_address(host: str) -> str:
    records = await asyncio.get_running_loop().getaddrinfo(host, 443, type=socket.SOCK_STREAM)
    addresses = [record[4][0] for record in records]
    if not addresses or not all(map(_public, addresses)):
        raise ValueError(INVALID_URL)
    return next((address for address in addresses if ':' not in address), addresses[0])


async def _download(value: str, *, image: bool = False) -> tuple[httpx.URL, bytes, str]:
    limit = MAX_IMAGE_BYTES if image else MAX_HTML_BYTES
    for _ in range(5):
        url = page_url(value)
        host = url.raw_host.decode()
        # Connect only to the checked address. Keep TLS certificate validation
        # and Host on the original name. Never forward cookies across redirects.
        address = await _pinned_address(host)
        headers = {'Host': url.netloc.decode(), 'Accept-Encoding': 'identity',
                   'Accept': 'image/*' if image else 'text/html,application/xhtml+xml'}
        async with httpx.AsyncClient(trust_env=False, timeout=10) as client:
            async with client.stream('GET', url.copy_with(host=address), headers=headers,
                                     extensions={'sni_hostname': host}) as response:
                if response.is_redirect and response.headers.get('location'):
                    value = urljoin(str(url), response.headers['location'])
                    continue
                if response.status_code != 200:
                    raise ValueError(f'Page returned HTTP {response.status_code}. Check public access and try again later.')
                mime = response.headers.get('content-type', '').split(';')[0].lower().strip()
                valid_type = mime.startswith('image/') if image else mime in {'text/html', 'application/xhtml+xml'}
                if not valid_type:
                    raise ValueError('The URL did not return the expected page content.')
                if response.headers.get('content-encoding', 'identity') != 'identity':
                    raise ValueError('Unsupported response encoding.')
                data = bytearray()
                async for chunk in response.aiter_bytes():
                    if len(data) + len(chunk) > limit:
                        raise ValueError('Page exceeds the review size limit.')
                    data.extend(chunk)
                return url, bytes(data), response.encoding or 'utf-8'
    raise ValueError('Too many landing page redirects.')


class _Page(HTMLParser):
    skip = {'head', 'script', 'style', 'template', 'noscript', 'svg', 'iframe', 'object'}
    void = {'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr'}
    blocks = {'article', 'aside', 'div', 'li', 'main', 'section', 'header', 'br', 'p', 'tr'}
    labels = {'h1': 'Headline', 'h2': 'Heading', 'h3': 'Heading', 'a': 'Link',
              'button': 'Button', 'footer': 'Footer', 'small': 'Fine print'}

    def __init__(self):
        super().__init__()
        self.parts: list[str] = []
        self.images: dict[str, None] = {}
        self.hidden: list[str] = []

    def handle_starttag(self, tag, attrs):
        attr = dict(attrs)
        if self.hidden or tag in self.skip or 'hidden' in attr or re.search(
                r'(display\s*:\s*none|visibility\s*:\s*hidden)', attr.get('style') or '', re.I):
            if tag not in self.void:
                self.hidden.append(tag)
            return
        if tag in self.labels:
            self.parts.append(f'\n[{self.labels[tag]}] ')
        elif tag in self.blocks:
            self.parts.append('\n')
        elif tag == 'input' and attr.get('type') in {'submit', 'button'}:
            self.parts.append('\n[Button] ' + (attr.get('value') or ''))
        elif tag == 'img':
            src = (attr.get('data-src') or attr.get('src') or '').strip()
            if not src and attr.get('srcset'):
                src = (attr['srcset'].split(',')[0].split() or [''])[0]
            width = attr.get('width') or ''
            if src and not (re.fullmatch(r'\d{1,2}', width) and int(width) < 32):
                self.images[src.split('#', 1)[0]] = None
                if attr.get('alt'):
                    self.parts.append(' [Image alt] ' + attr['alt'] + ' ')

    def handle_endtag(self, tag):
        if self.hidden:
            if tag == self.hidden[-1]:
                self.hidden.pop()
        elif tag in self.labels or tag in self.blocks:
            self.parts.append('\n')

    def handle_data(self, data):
        if not self.hidden:
            self.parts.append(data)

    def extract(self, html: str) -> str:
        self.feed(html)
        self.close()
        text = '\n'.join(' '.join(line.split()) for line in ''.join(self.parts).splitlines() if line.strip())
        if (len(re.sub(r'\[[^\]]{1,20}\]|\s', '', text)) < 80
                or re.search(r'verify you are human|enable javascript and cookies to continue|checking your browser', text, re.I)):
            raise ValueError('Too little readable HTML. Check for a sign-in, browser check or JavaScript-only page.')
        if len(text) > MAX_TEXT:
            raise ValueError('Page exceeds 30,000 characters. The full page could not be reviewed.')
        return text


def _save_image(data: bytes, path: Path):
    with Image.open(BytesIO(data), formats=['JPEG', 'PNG', 'WEBP']) as img:
        if img.width * img.height > 12_000_000 or getattr(img, 'is_animated', False):
            raise ValueError('Unsupported page image.')
        img.thumbnail((1600, 1600))
        ImageOps.exif_transpose(img).convert('RGB').save(path, format='JPEG', quality=90)


async def capture_page(value: str, directory: Path) -> tuple[str, list[dict], dict]:
    try:
        async with asyncio.timeout(25):
            url, body, encoding = await _download(value)
        page = _Page()
        text = await asyncio.to_thread(page.extract, body.decode(encoding, errors='replace'))
    except (httpx.HTTPError, httpx.InvalidURL, OSError, LookupError, UnicodeError):
        raise ValueError('Could not read the landing page. Check that it is publicly accessible over HTTPS.') from None
    directory.mkdir(parents=True, exist_ok=True)
    frames = []
    images = dict.fromkeys(urljoin(str(url), src) for src in page.images if src)
    for index, src in enumerate(list(images)[:MAX_IMAGES], 1):
        name = f'page_{index:02}.jpg'
        try:
            async with asyncio.timeout(12):
                _, data, _ = await _download(src, image=True)
                await asyncio.to_thread(_save_image, data, directory / name)
        except (ValueError, OSError, httpx.HTTPError, httpx.InvalidURL, Image.DecompressionBombError):
            continue
        frames.append({'filename': name, 'timestamp': None, 'source': 'page_image'})
    return text, frames, {
        'url': str(page_url(value).copy_with(query=None)),
        'destination': str(url.copy_with(query=None)),
        'captured_at': datetime.now(timezone.utc).isoformat(),
        'images_found': len(images), 'images_read': len(frames),
        'complete': len(frames) == len(images),
    }
