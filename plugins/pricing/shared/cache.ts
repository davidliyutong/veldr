// @state price-sessions | Authenticated node session and revision | disconnect or version change | validate a snapshot | evict superseded revisions within that session | Hub price table
// @state-input price-snapshots | An authenticated session receives a pricing revision
import { Fail } from '../../../backend/shared/lib/fail.ts';
import { createPricing, type PricingSnapshot } from './index.ts';
// A session is the authenticated connection object. Unrelated hubs never
// share a selection. A running request retains its immutable snapshot even
// when the session disconnects or the cache moves to a newer revision.
export class PriceCache<S extends object = object> {
  private readonly sessions = new WeakMap<S, Map<string, PricingSnapshot>>();
  offer(session: S, revision: string, providers?: PricingSnapshot['providers']) {
    const cache = this.sessions.get(session) ?? new Map<string, PricingSnapshot>();
    if (cache.has(revision)) return true;
    if (!providers) return false;
    const item = createPricing(providers);
    if (item.version !== revision) throw new Fail('bad_params', 400);
    cache.set(revision, item);
    if (cache.size > 2) cache.delete(cache.keys().next().value!);
    this.sessions.set(session, cache);
    return true;
  }
  select(session: S, revision?: string) {
    if (!revision) return;
    const item = this.sessions.get(session)?.get(revision);
    if (!item) throw new Fail('pricing_missing', 409);
    return item;
  }
}
