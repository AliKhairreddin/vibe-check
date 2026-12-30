type Email = {
  emailId: string; subject: string; message: string; signature: string; to: string[]; cc: string[]; replyTo: string;
  partnerApproval?: { jobId: string }; offerId: string;
  publisherResults?: { jobIds: string[]; settingsVersion: number; shareId?: string };
  status: 'draft' | 'sending' | 'sent' | 'uncertain'; links: { label: string; url: string }[];
};

export function emailRoute(path: string): 'options' | 'send' | 'release' | null {
  if (/^\/api\/client\/[^/]+\/reviews\/release-results$/.test(path)) return 'release';
  if (/^\/api\/client\/[^/]+\/release-emails\/recipients$/.test(path)) return 'options';
  if (/^\/api\/v1\/reviews\/[a-f0-9]{32}\/approval-email$/.test(path)) return 'send';
  if (/^\/api\/(?:client\/[^/]+\/)?release-emails\/options$/.test(path)) return 'options';
  if (/^\/api\/(?:client\/[^/]+\/)?release-emails\/[a-f0-9]{32}\/send$/.test(path)) return 'send';
  return null;
}

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
export function renderReleaseEmail(email: Pick<Email, 'message' | 'signature' | 'links'> & Partial<Pick<Email, 'offerId' | 'partnerApproval' | 'publisherResults' | 'emailId'>>, shareToken?: string) {
  if (email.publisherResults?.shareId) {
    if (!shareToken || !/^[A-Za-z0-9_-]{43}$/.test(shareToken)) throw new Error('Missing release link');
    const url = 'https://app.adchecked.com/share/' + shareToken;
    const note = 'Anyone with this link can view these results for 30 days, unless the link is revoked sooner.';
    return { text: [email.message, url, note].join('\n\n'),
      html: `<p>${escapeHtml(email.message)}</p><p><a href="${url}">View released results</a></p><p>${note}</p>` };
  }
  if (email.publisherResults && email.emailId) {
    const url = 'https://app.adchecked.com/client/shared/release.' + encodeURIComponent(email.emailId);
    const note = 'This link requires your advertiser login and expires in 30 days.';
    return { text: [email.message, url, note].join('\n\n'),
      html: `<p>${escapeHtml(email.message)}</p><p><a href="${escapeHtml(url)}">View released results</a></p><p>${note}</p>` };
  }
  if (email.partnerApproval && email.offerId) {
    const url = `https://app.adchecked.com/client/${encodeURIComponent(email.offerId)}/reviews/${encodeURIComponent(email.partnerApproval.jobId)}`;
    return { text: `${email.message}\n\n${url}`, html: `<p>${escapeHtml(email.message)}</p><p><a href="${escapeHtml(url)}">Review creative</a></p>` };
  }
  const footer = 'These review links are valid for 30 days. Anyone with a link can view the selected advertiser’s results.';
  return {
    text: [email.message, email.links.map(link => `${link.label} Link: ${link.url}`).join('\n\n'), email.signature, footer].filter(Boolean).join('\n\n'),
    html: `<div style="font-family:Arial,sans-serif;line-height:1.6;color:#172033;max-width:640px"><p style="white-space:pre-wrap">${escapeHtml(email.message)}</p>${email.links.map(link => `<p><a href="${escapeHtml(link.url)}">${escapeHtml(link.label)} Link</a></p>`).join('')}<p style="white-space:pre-wrap">${escapeHtml(email.signature)}</p><p style="font-size:12px;color:#586174">${footer}</p></div>`,
  };
}

class EmailStorageError extends Error {
  constructor() { super('Could not confirm email send status. Please try again.'); }
}

function storageFailure(name: string, args: Record<string, unknown>, reason: string, httpStatus?: number, errorMessage?: string) {
  // Convex errors may include argument values. Log only the correlation ID and
  // safe metadata, never raw errors, credentials, recipient lists or share URLs.
  const requestId = errorMessage?.match(/\[Request ID: ([a-f0-9]+)\]/i)?.[1];
  console.error(JSON.stringify({ event: 'release_email_storage_error', operation: name, emailId: args.emailId, reason, httpStatus, requestId }));
  return new EmailStorageError();
}

async function mutation<T>(env: Env, name: string, args: Record<string, unknown>): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${env.CONVEX_URL}/api/mutation`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: `releaseEmails:${name}`, args: { ...args, secret: env.CONVEX_HTTP_SECRET }, format: 'json' }),
      signal: AbortSignal.timeout(20000),
    });
  } catch {
    throw storageFailure(name, args, 'transport');
  }
  let data: { status?: string; value?: T; errorMessage?: string; errorData?: unknown } | null;
  try { data = await response.json(); }
  catch { throw storageFailure(name, args, 'invalid_response', response.status); }
  if (response.ok && data?.status === 'success' && 'value' in data) return data.value as T;
  const errorMessage = typeof data?.errorMessage === 'string' ? data.errorMessage : undefined;
  // Convex function failures can use a non-2xx status. Preserve known validation
  // messages before turning unexpected failures into a service error.
  for (const message of ['Recipients changed. Reload before continuing.', 'Partner permission denied', 'Review or offer not found', 'A completed review is required', 'Email unavailable', 'Preview expired. Create a fresh email preview', 'A selected link is no longer available. Create a fresh email preview', 'A selected creative is no longer released']) {
    if (data?.errorData === message || errorMessage?.includes(message)) throw new Error(message);
  }
  throw storageFailure(name, args, data?.status === 'error' ? 'function' : 'http', response.status, errorMessage);
}

export async function deliverReleaseEmail(env: Env, authorization: { email_id: string; owner_key: string; partner_key_id?: string }, shareResults = false): Promise<Response> {
  const headers = { 'cache-control': 'no-store' };
  if (!env.RELEASE_EMAIL_FROM || !env.RELEASE_EMAIL) return Response.json({ detail: 'Email sending is not configured yet.' }, { status: 503, headers });
  const claimId = crypto.randomUUID();
  // Only make a token for a bulk publisher release. Keep the raw URL out
  // of release receipts, email history, and the database.
  let shareToken: string | undefined;
  let publisherShareHash: string | undefined;
  if (shareResults) {
    shareToken = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(shareToken));
    publisherShareHash = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
  }
  let claim: { claimed: boolean; email: Email };
  try {
    claim = await mutation(env, 'claim', { emailId: authorization.email_id, ownerKey: authorization.owner_key, partnerKeyId: authorization.partner_key_id, publisherShareHash, claimId, from: env.RELEASE_EMAIL_FROM });
  } catch (error) {
    return Response.json({ detail: error instanceof Error ? error.message : 'Could not prepare delivery.' }, { status: error instanceof EmailStorageError ? 503 : 409, headers });
  }
  if (!claim.claimed) return Response.json({ email_id: authorization.email_id, status: claim.email.status }, { headers });
  let messageId: string;
  try {
    const result = await env.RELEASE_EMAIL.send({
      from: { email: env.RELEASE_EMAIL_FROM, name: 'Adchecked' }, to: claim.email.to,
      ...(claim.email.cc.length ? { cc: claim.email.cc } : {}), ...(claim.email.replyTo ? { replyTo: claim.email.replyTo } : {}),
      subject: claim.email.subject, ...renderReleaseEmail(claim.email, shareToken),
    });
    messageId = result.messageId;
  } catch {
    // The provider may already have accepted the message. Never retry a send
    // automatically or release the claim after a timeout/ambiguous failure.
    try { await mutation(env, 'finish', { emailId: authorization.email_id, claimId, status: 'uncertain' }); } catch { /* The durable sending claim still prevents duplicates. */ }
    console.error(JSON.stringify({ event: 'release_email_delivery_uncertain', emailId: authorization.email_id }));
    return Response.json({ email_id: authorization.email_id, status: 'uncertain' }, { headers });
  }
  try {
    // Retrying the status write is safe; never repeat the provider call.
    for (let attempt = 0; attempt < 3; attempt++) {
      try { await mutation(env, 'finish', { emailId: authorization.email_id, claimId, status: 'sent', messageId }); break; }
      catch (error) { if (attempt === 2) throw error; }
    }
  } catch {
    console.error(JSON.stringify({ event: 'release_email_audit_pending', emailId: authorization.email_id, messageId }));
    return Response.json({ email_id: authorization.email_id, status: 'sent', audit_pending: true }, { headers });
  }
  return Response.json({ email_id: authorization.email_id, status: 'sent' }, { headers });
}

type PublisherDispatch = { client_id: string; email_id: string; owner_key: string };
export async function deliverPublisherRelease(env: Env, receipt: {
  released: string[]; skipped: string[]; partial?: boolean; dispatch?: PublisherDispatch[];
}) {
  // Do not forward the internal dispatch authorizations to the browser.
  const { dispatch, ...result } = receipt;
  const emails = await Promise.all((dispatch ?? []).map(async entry => {
    try {
      const sent = await deliverReleaseEmail(env, entry, true);
      const response = await sent.json() as { status?: string };
      return { client_id: entry.client_id, status: sent.ok ? response.status ?? 'uncertain'
        : sent.status === 409 ? 'not_sent' : 'uncertain' };
    } catch {
      return { client_id: entry.client_id, status: 'uncertain' };
    }
  }));
  return Response.json(dispatch ? { ...result, emails } : result, { headers: { 'cache-control':'no-store' } });
}
