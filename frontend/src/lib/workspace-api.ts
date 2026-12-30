import { requestJson, type CreativeText, type OfferProfile, type ClientSession, type ClientReviewItem, type ClientReviewList, type OfferResult, type ReviewEvidenceFrame } from './api';
import { isDemo } from './demo';

// Rezono's legacy client portal represents an agency. Convex checks the actual
// organization role and workspace status for every offer operation.
export const supportsOfferManagement = (clientId: string) => !isDemo() && clientId !== 'rezono';

export type ApprovalMode = 'manual' | 'balanced' | 'automatic';
type PublisherApproval = { approvalMode: ApprovalMode | null; approvalVersion: number };
export type Publisher = PublisherApproval & { managedLogin?: boolean; publisherId: string; name: string; username: string; status: 'invited' | 'active' | 'suspended'; createdAt: number; inviteExpiresAt: number | null };
export type Invitation = { publisher_id: string; username: string; invite_url: string };
export type Submission = { submissionSet?: string; creativeIndex?: number; releaseVersion?: number; result?: 'green' | 'yellow' | 'red'; uploadGroup?: string; uploadIndex?: number; vertical?: string; released: boolean; jobId: string; publisherId: string; fileName: string; status: string; progress: number; message: string; createdAt: number };
export type Plan = { clientId: string; plan: 'pilot' | 'starter' | 'growth' | 'enterprise'; publisherLimit: number; monthlyReviewLimit: number; monthlyReviews: number; publishers: number };
export type SharedLink = { shareId: string; title: string; createdAt: number; expiresAt: number; revokedAt: number | null; count: number };
export type SharedDetail = { creative_text?: CreativeText | null; review: ClientReviewItem; report: OfferResult; media_url: string; evidence_frames: ReviewEvidenceFrame[] };
const json = (body: unknown, method = 'POST') => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const base = (clientId: string) => `/api/client/${encodeURIComponent(clientId)}`;
const shares = (clientId?: string) => clientId ? `${base(clientId)}/shares` : '/api/shares';
export const listPublishers = (clientId: string) => requestJson<Publisher[]>(`${base(clientId)}/publishers`);
export const savePublisherApproval = (clientId: string, publisherId: string, mode: ApprovalMode | null, version: number) =>
  requestJson<PublisherApproval>(`${base(clientId)}/publishers/${encodeURIComponent(publisherId)}/approval-settings`, json({ mode, expected_version: version }, 'PUT'));
export const createPublisher = (clientId: string, name: string) => requestJson<Invitation>(`${base(clientId)}/publishers`, json({ name }));
export const invitePublisher = (clientId: string, publisherId: string) => requestJson<Invitation>(`${base(clientId)}/publishers/${publisherId}/invite`, { method: 'POST' });
export const suspendPublisher = (clientId: string, publisherId: string) => requestJson(`${base(clientId)}/publishers/${publisherId}`, { method: 'DELETE' });
export const listSubmissions = (clientId: string, publisherId?: string) => requestJson<Submission[]>(`${base(clientId)}/submissions${publisherId && publisherId !== 'all' ? `?publisher_id=${encodeURIComponent(publisherId)}` : ''}`);
export const getPlan = (clientId: string) => requestJson<Plan>(`${base(clientId)}/plan`);
export const getInvite = (token: string, advertiser = false) => requestJson<{ name: string; advertiser: string; username: string; complimentary?: boolean }>(`/api/client/${advertiser ? 'advertiser-invitations' : 'invitations'}/${encodeURIComponent(token)}`);
export const acceptInvite = (token: string, password: string, advertiser = false) => requestJson<ClientSession>(`/api/client/${advertiser ? 'advertiser-invitations' : 'invitations'}/accept`, json({ token, password }));
export const createShare = (jobIds: string[], clientId?: string, offerId?: string) => requestJson<{ share_id: string; url: string }>(shares(clientId), json({ job_ids: jobIds, title: jobIds.length === 1 ? 'Creative review' : `${jobIds.length} creative reviews`, offer_id: offerId, expires_in_days: 30 }));
export async function listShares(clientId?: string, cursor = '') {
  const url = shares(clientId) + (isDemo() ? '' : '?cursor=' + encodeURIComponent(cursor));
  const page = await requestJson<SharedLink[] | { links: SharedLink[]; next: string | null }>(url);
  return Array.isArray(page) ? { links: page, next: null } : page;
}
export const revokeShare = (shareId: string, clientId?: string) => requestJson(`${shares(clientId)}/${shareId}`, { method: 'DELETE' });
export const getSharedCollection = (token: string) => requestJson<{ title: string; expires_at: number; job_ids: string[] }>(`/api/public/shares/${encodeURIComponent(token)}`);
export const getSharedDetail = (token: string, jobId: string) => requestJson<SharedDetail>(`/api/public/shares/${encodeURIComponent(token)}/reviews/${jobId}`);
export const getSharedReviewContext = (token: string) => requestJson<{ title: string; client_ids: string[] }>(`/api/client/shared/${encodeURIComponent(token)}`);
export const listSharedReviews = (clientId: string, token: string) => requestJson<ClientReviewList & { unavailable_count: number }>(`${base(clientId)}/shared/${encodeURIComponent(token)}/reviews`);
export type BillingStatus = { accessMode: 'grandfathered' | 'complimentary' | 'subscription'; allowed: boolean; status: string; paidThrough: number | null; cancelAtPeriodEnd: boolean; syncedAt: number | null; syncError: boolean; isTest: boolean; checkoutReady: boolean; hasCustomer: boolean; plans: { plan: string; interval: string }[] };
export const getBilling = (clientId: string) => requestJson<BillingStatus>(`${base(clientId)}/billing`);
export const startCheckout = (clientId: string, plan: 'starter' | 'growth', interval: 'month' | 'year') => requestJson<{ url: string }>(`${base(clientId)}/billing/checkout`, json({ plan, interval }));
export const openBillingPortal = (clientId: string) => requestJson<{ url: string }>(`${base(clientId)}/billing/portal`, json({}));
export const refreshBilling = (clientId: string) => requestJson(`${base(clientId)}/billing/refresh`, json({}));
export const createAdvertiser = (clientId: string, category: string) => requestJson<{ username: string; invite_url: string }>('/api/admin/advertiser-workspaces', json({ client_id: clientId, category }));
export const resetAdvertiserInvite = (clientId: string) => requestJson<{ username: string; invite_url: string }>(`/api/admin/advertiser-workspaces/${encodeURIComponent(clientId)}/invite`, json({}));
export const getAdminPlans = () => requestJson<(Plan & { name: string; billing?: BillingStatus })[]>('/api/admin/workspaces');
export const setAdminPlan = (clientId: string, plan: Plan['plan'], publisherLimit: number, monthlyReviewLimit: number) => requestJson(`/api/admin/workspaces/${clientId}/plan`, json({ plan, publisher_limit: publisherLimit, monthly_review_limit: monthlyReviewLimit }, 'PUT'));

export type WorkspaceSetup = { name: string; official_guidelines: string; configured: boolean };
export const getWorkspaceSetup = (clientId: string) => requestJson<WorkspaceSetup>(`${base(clientId)}/setup`);
export const saveWorkspaceSetup = (clientId: string, official_guidelines: string) => requestJson<WorkspaceSetup>(`${base(clientId)}/setup`, json({ official_guidelines }, 'PUT'));

export type WorkspaceGuidelinesInput = Pick<OfferProfile, 'official_guidelines' | 'internal_overrides' | 'enabled'> & { expected_version: number };
export const getWorkspaceGuidelines = (clientId: string) => requestJson<OfferProfile>(`${base(clientId)}/guidelines`);
export const saveWorkspaceGuidelines = (clientId: string, policy: WorkspaceGuidelinesInput) => requestJson<OfferProfile>(`${base(clientId)}/guidelines`, json(policy, 'PUT'));

export type GuidelineImport = { filename: string; text: string; warnings: string[] };
export const importWorkspaceGuidelines = (clientId: string, file: File) => {
  const body = new FormData(); body.set('file', file);
  return requestJson<GuidelineImport>(`${base(clientId)}/guidelines/import`, { method: 'POST', body });
};

export type OrganizedGuidelines = { text: string; removed: { text: string; reason: string }[] };
export const organizeWorkspaceGuidelines = (clientId: string, text: string) => requestJson<OrganizedGuidelines>(`${base(clientId)}/guidelines/organize`, json({ text }));

export type WorkspaceVertical = { categoryId?: string; offerName?: string; verticalId: string; name: string; group: string; enabled: boolean; includeDefault: boolean; officialGuidelines: string; internalOverrides: { overrideId: string; title: string; guidance: string; rationale: string; enabled: boolean }[]; version: number; updatedAt: number };
export const listWorkspaceVerticals = (clientId: string) => requestJson<WorkspaceVertical[]>(`${base(clientId)}/verticals`);
export const listPublisherVerticals = (clientId: string) => requestJson<{ verticalId: string; name: string; enabled?: boolean }[]>(`${base(clientId)}/verticals`);
export const saveWorkspaceVertical = (clientId: string, verticalId: string, data: { name: string; enabled: boolean; include_default: boolean; official_guidelines: string; internal_overrides: OfferProfile['internal_overrides']; expected_version: number }) => requestJson<WorkspaceVertical>(`${base(clientId)}/verticals/${encodeURIComponent(verticalId)}`, json(data, 'PUT'));
