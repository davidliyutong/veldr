// @state price-sessions | Authenticated node session and revision | disconnect or version change | accept a verified snapshot | evict superseded revisions within that session | Signed hub price publication
// @state-input price-publications | An authenticated session receives a pricing revision
import { PINNED_MANIFEST_PUBKEYS, type ManifestPublicKey } from '../../../backend/shared/artifacts/manifest.ts';
import { Fail } from '../../../backend/shared/lib/fail.ts';
import { verifyPricing, type Publication, type VerifiedPricing } from '../../../backend/shared/pricing/signed.ts';
import type { MachineSession } from '../../../backend/machine/feature.ts';

// A session is the authenticated connection object. Unrelated hubs never
// share a selection. A running request retains its immutable snapshot even
// when the session disconnects or the cache moves to a newer revision.
export class PriceCache {
  private readonly sessions = new WeakMap<MachineSession, Map<string, VerifiedPricing>>();
  private readonly keys: readonly ManifestPublicKey[];
  constructor(keys = PINNED_MANIFEST_PUBKEYS) {
    this.keys = keys;
  }
  offer(session: MachineSession, revision: string, now: number, publication?: Publication) {
    const cache = this.sessions.get(session) ?? new Map<string, VerifiedPricing>();
    if (cache.has(revision)) return true;
    if (!publication) return false;
    const item = verifyPricing(publication, this.keys, now);
    if (item.info.revision !== revision) throw new Fail('bad_params', 400);
    cache.set(revision, item);
    if (cache.size > 2) cache.delete(cache.keys().next().value!);
    this.sessions.set(session, cache);
    return true;
  }
  select(session: MachineSession, revision?: string) {
    if (!revision) return;
    const item = this.sessions.get(session)?.get(revision);
    if (!item) throw new Fail('pricing_missing', 409);
    return item.snapshot;
  }
}
