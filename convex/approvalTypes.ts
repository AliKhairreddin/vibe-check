import { v, type Infer } from 'convex/values';

export const mode = v.union(v.literal('manual'), v.literal('balanced'), v.literal('automatic'), v.literal('strict'));

// Keep existing settings and old API clients working without rewriting completed checks.
export function activeMode(value: Infer<typeof mode>) {
  return value === 'strict' ? 'automatic' : value;
}

export const assessment = v.object({
  model: v.string(), result: v.union(v.literal('green'), v.literal('yellow'), v.literal('red')),
  explanation: v.string(), rule: v.string(), evidence: v.string(), durationMs: v.number(),
  cost: v.optional(v.number()),
});
export const state = v.union(v.literal('queued'), v.literal('checking'), v.literal('retrying'),
  v.literal('attention'), v.literal('failed'), v.literal('complete'), v.literal('overridden'), v.literal('cancelled'));
export const activity = {
  actor: v.string(), source: v.union(v.literal('dashboard'), v.literal('api'), v.literal('automation'), v.literal('browser')),
  advertiser: v.string(), publisher: v.optional(v.string()), action: v.string(), target: v.optional(v.string()),
  status: v.number(),
};
