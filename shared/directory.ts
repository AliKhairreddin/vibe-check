import { v, type Infer } from 'convex/values';

// These identifiers belong to the directory. They are never authorization grants.
const id = v.string();
export const directoryEntry = v.union(
  v.object({ kind: v.literal('organization'), id, name: v.string(), contact: v.string() }),
  v.object({
    kind: v.literal('offer'), id, name: v.string(), organizationId: id, publisherIds: v.array(id),
    website: v.string(), vertical: v.string(), confirmed: v.boolean(),
  }),
  v.object({ kind: v.literal('account'), id, organizationId: id }),
  v.object({ kind: v.literal('integration'), id, organizationId: id, offerIds: v.array(id) }),
);

export type Entry = Infer<typeof directoryEntry>;
export type Organization = Extract<Entry, {kind: 'organization'}>;
export type Offer = Extract<Entry, {kind: 'offer'}>;
export type Account = Extract<Entry, {kind: 'account'}>;
export type Integration = Extract<Entry, {kind: 'integration'}>;

export type Directory = {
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
