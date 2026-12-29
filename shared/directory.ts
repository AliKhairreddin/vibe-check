import { v, type Infer } from 'convex/values';

// These identifiers belong to the directory. They are never authorization grants.
const id = v.string();
export const directoryPolicy = v.object({
  officialGuidelines: v.string(),
  internalOverrides: v.array(v.object({
    overrideId: id, title: v.string(), guidance: v.string(), rationale: v.string(), enabled: v.boolean(),
  })),
});
export type DirectoryPolicy = Infer<typeof directoryPolicy>;
export type GuidelineVersion = { name: string; revision: number; updatedAt: number; policy: DirectoryPolicy };

export const directoryEntry = v.union(
  v.object({ kind: v.literal('organization'), id, name: v.string(), contact: v.string(),
    agency: v.optional(v.boolean()), agencyPublisherIds: v.optional(v.array(id)),
    generalGuidelineId: v.optional(id), generalOnly: v.optional(v.boolean()),
    categoryRules: v.optional(v.array(v.object({vertical: v.string(), guidelineId: id}))) }),
  v.object({
    kind: v.literal('offer'), id, name: v.string(), organizationId: id, publisherIds: v.array(id),
    website: v.string(), vertical: v.string(), confirmed: v.boolean(),
    guidelineId: v.optional(id), workspaceOnly: v.optional(v.boolean()),
  }),
  v.object({
    kind: v.literal('guideline'), id, name: v.string(), organizationId: id,
    source: v.optional(v.object({
      offerId: id, baseVersion: v.optional(v.number()), vertical: v.string(), verticalVersion: v.number(),
    })),
  }),
  v.object({ kind: v.literal('account'), id, organizationId: id }),
  v.object({ kind: v.literal('integration'), id, organizationId: id, offerIds: v.array(id) }),
);

export type Entry = Infer<typeof directoryEntry>;
export type Organization = Extract<Entry, {kind: 'organization'}>;
export type Offer = Extract<Entry, {kind: 'offer'}>;
export type Guideline = Extract<Entry, {kind: 'guideline'}>;
export type Account = Extract<Entry, {kind: 'account'}>;
export type Integration = Extract<Entry, {kind: 'integration'}>;

export type Directory = {
  published?: Array<{id: string; clientId: string; verticalId: string; name: string}>;
  entries: Array<{entry: Entry; revision: number}>;
  liveOffers: Array<{id: string; name: string; enabled: boolean; code: string}>;
  accounts: Array<{
    id: string; name: string; role: 'Advertiser' | 'Publisher'; offerId: string; status: string;
    access: string;
  }>;
  integrations: Array<{
    id: string; name: string; status: string; testing: boolean; allowed: string[]; shared: string[];
    scopes: string[]; activeKeys: number;
  }>;
};
