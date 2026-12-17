// Maintenance only. A decision changes the review queue, never the
// comparison result, the published rates or the collection heartbeat.
import { createHash } from 'node:crypto';
import { z } from '../../../backend/shared/vendor/zod.ts';
import ledger from './price-decisions.json' with { type: 'json' };

const kind = z.enum(['absent', 'rate', 'missing', 'prefix-conflict', 'unclassified', 'incomplete', 'context']);
const identity = z.strictObject({
  dataset: z.literal('pricing'),
  key: z.string().regex(/^[a-z]+[/][a-zA-Z0-9._:@/-]{0,200}$/),
  kind,
  digest: z.string().regex(/^[a-f0-9]{64}$/),
});
type Identity = z.infer<typeof identity>;
const record = identity
  .extend({
    decision: z.literal('rejected'),
    reason: z.string().trim().min(1).max(1024),
    reviewedAt: z.iso.datetime(),
    revisitAt: z.iso.datetime(),
  })
  .refine((r) => Date.parse(r.revisitAt) > Date.parse(r.reviewedAt));
const format = z.strictObject({ format: z.literal(1), decisions: z.array(record) });
const id = (row: Identity) => [row.dataset, row.key, row.kind, row.digest].join('|');
export function finding(
  key: string,
  kind: Identity['kind'],
  source: string | null,
  candidate: string | null,
  baseline: unknown,
  detail: string,
) {
  const digest = createHash('sha256')
    .update(JSON.stringify(['pricing.v1', kind, key, source, candidate, baseline]))
    .digest('hex');
  return { ...identity.parse({ dataset: 'pricing', kind, key, digest }), source, candidate, detail };
}

export function reviewQueue(findings: ReturnType<typeof finding>[], now: number, raw: unknown = ledger) {
  if (!Number.isFinite(now)) throw Error('Invalid review clock');
  const decisions = new Map<string, z.infer<typeof record>>();
  for (const row of format.parse(raw).decisions) {
    if (decisions.has(id(row))) throw Error('Duplicate pricing decision for ' + row.key);
    decisions.set(id(row), row);
  }
  const unique = new Map(findings.map((row) => [id(row), row]));
  const pending = [];
  const rejected = [];
  for (const token of [...unique.keys()].sort()) {
    const item = unique.get(token)!;
    const prior = decisions.get(token);
    decisions.delete(token);
    if (!prior) pending.push({ ...item, state: 'new' as const });
    else if (now < Date.parse(prior.reviewedAt) || now >= Date.parse(prior.revisitAt))
      pending.push({ ...item, state: 'revisit' as const, prior });
    else rejected.push({ ...item, ...prior });
  }
  return { pending, rejected, obsolete: [...decisions.values()] };
}

if (import.meta.main) reviewQueue([], Date.now());
