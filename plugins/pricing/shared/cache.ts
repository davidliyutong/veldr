// @state price-sessions | Authenticated node session and revision | disconnect or version change | validate a snapshot | evict superseded revisions within that session | Hub price table
// @state-input price-snapshots | An authenticated session receives a pricing revision
import { Fail } from '../../../backend/shared/lib/fail.ts';
import { createPricing, type PricingSnapshot } from './index.ts';
// The boot that numbers activations owns the authenticated connection.
// Reject late offers even if their content hash equals the new table's.
interface Selection {
  binding: number;
  life: AbortController;
  snapshots: Map<string, PricingSnapshot>;
}
export class PriceCache<S extends object = object> {
  private readonly sessions = new WeakMap<S, Selection>();

  private advance(session: S, binding: number) {
    const old = this.sessions.get(session);
    if (old && old.binding >= binding) return old;
    old?.life.abort();
    const next = { binding, life: new AbortController(), snapshots: new Map<string, PricingSnapshot>() };
    this.sessions.set(session, next);
    return next;
  }

  withdraw(session: S, binding: number) {
    const selection = this.advance(session, binding);
    if (selection.binding !== binding) return;
    selection.life.abort();
    selection.snapshots.clear();
  }

  offer(session: S, binding: number, revision: string, providers?: PricingSnapshot['providers']) {
    const current = this.advance(session, binding);
    if (current.binding !== binding || current.life.signal.aborted) throw new Fail('pricing_missing', 409);
    const cache = current.snapshots;
    if (cache.has(revision)) return true;
    if (!providers) return false;
    const item = createPricing(providers);
    if (item.version !== revision) throw new Fail('bad_params', 400);
    cache.set(revision, item);
    if (cache.size > 2) cache.delete(cache.keys().next().value!);
    return true;
  }

  select(session: S, binding?: number, revision?: string) {
    if (!revision && !binding) return;
    const current = this.sessions.get(session);
    const snapshot = revision && current?.snapshots.get(revision);
    if (!current || current.binding !== binding || !snapshot || current.life.signal.aborted) throw new Fail('pricing_missing', 409);
    return { snapshot, signal: current.life.signal };
  }
}
