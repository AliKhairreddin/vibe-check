import { Label } from './ui/label';
import { Textarea } from './ui/textarea';

export type LineKind = 'headline' | 'page';

export function splitReviewLines(value: string) {
  return value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
}

export function validatePages(lines: string[]) {
  const seen = new Set<string>();
  for (const [index, line] of lines.entries()) {
    if (!URL.canParse(line) || line.length > 4096 || /[\s\\]/.test(line)) return `Check the URL on line ${index + 1}.`;
    const url = new URL(line);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) {
      return `Use a public HTTPS URL without credentials or a custom port on line ${index + 1}.`;
    }
    url.hash = '';
    if (seen.has(url.href)) return `Remove the duplicate URL on line ${index + 1}.`;
    seen.add(url.href);
  }
  return '';
}

export function ReviewLines({ kind, value, onChange }: {
  kind: LineKind; value: string; onChange: (text: string) => void;
}) {
  const page = kind === 'page';
  const count = splitReviewLines(value).length;
  return (
    <div className="grid min-w-0 gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Label htmlFor="review-lines">{page ? 'Landing page URLs' : 'Ad headlines'}</Label>
        <span className="text-xs text-muted-foreground" aria-live="polite">{count} review{count === 1 ? '' : 's'}</span>
      </div>
      <Textarea id="review-lines" value={value} required maxLength={50000} rows={page ? 4 : 7}
        className="min-h-28 min-w-0 max-h-64 resize-y wrap-anywhere" aria-describedby="review-lines-help"
        autoCapitalize="off" spellCheck={!page} onChange={event => onChange(event.target.value)}
        placeholder={page ? 'https://example.com/article\nhttps://example.com/story' : 'Compare rates in {State}\nHow much could you save?'} />
      <p id="review-lines-help" className="text-xs leading-5 text-muted-foreground">
        {page
          ? 'One public HTTPS URL per line. We check static page text and up to six images. Scripts, layout and linked pages are excluded. Leave out private or signed links.'
          : 'One headline per line. Each gets its own result. Keep location variables like {State} in place.'}
      </p>
    </div>
  );
}
