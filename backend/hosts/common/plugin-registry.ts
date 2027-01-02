import { createOutboundFetch, type OutboundFetch } from '#shared/lib/outbound.ts';
import { discardResponse, readResponseBody } from '#shared/lib/response-body.ts';
import { DOMAIN } from '#shared/lib/brand.ts';
import { digest, MAX_ZIP, type Distribution } from '#shared/plugins/archive.ts';
import { compatible } from '#shared/plugins/package.ts';
import type { Registry } from '#shared/plugins/registry.ts';
import {
  authenticateRegistry,
  registryLimit,
  rootsLimit,
  verifyRoots,
  revoked,
  assertFresh,
  type Trust,
  type Checkpoint,
  type ReleaseIdentity,
} from '#shared/plugins/trust.ts';
import type { installationStore } from '#shared/plugins/installed.ts';
import { PackageFailure } from '#kernel/plugins/packages/management.ts';
import type { Candidate } from './plugin-sources.ts';
import type { PluginSource } from '../../../packages/hub-contract/src/plugins.ts';

export const registryLocation = 'https://' + DOMAIN + '/plugins';
type Verified = { index: Registry; checkpoint: Checkpoint; expires: number };
type Store = ReturnType<typeof installationStore>;
type Validate = (bytes: Buffer) => Promise<Distribution>;

export class PluginRegistry {
  readonly #store: Store;
  readonly #send: OutboundFetch;
  readonly #offline: boolean;
  readonly #anchor: unknown;
  #trust?: Trust;
  #verified?: Verified;
  #unapplied = false;

  constructor(store: Store, anchor: unknown, offline: boolean, send?: OutboundFetch) {
    this.#store = store;
    this.#anchor = anchor;
    this.#offline = offline;
    this.#send = send ?? createOutboundFetch({ policy: { kind: 'artifact' } });
  }

  async initialize() {
    const pinned = await verifyRoots(this.#anchor);
    const saved = this.#store.registryTrust();
    const chain = saved && JSON.parse(saved.roots);
    if (!saved || (Array.isArray(chain) && chain.length < pinned.chain.length)) {
      if (saved) await verifyRoots(chain, await verifyRoots(pinned.chain.slice(0, chain.length)));
      this.#store.trustRoots(JSON.stringify(pinned.chain));
      this.#trust = pinned;
      return;
    }
    this.#trust = await verifyRoots(chain, pinned);
    if (saved.raw !== null && saved.signature !== null) {
      this.#verified = await this.#verify(Buffer.from(saved.raw, 'base64'), Buffer.from(saved.signature, 'base64'));
    }
  }

  get trust() {
    if (!this.#trust) throw new PackageFailure('source', 'plugin trust unavailable');
    return this.#trust;
  }
  check(p: ReleaseIdentity, installed = false) {
    const t = this.trust;
    if (revoked(t, p)) throw new PackageFailure('revoked', 'plugin release revoked');
    if (!installed && p.signer && t.publishers.has(p.signer)) {
      if (p.signer !== t.signer) throw new PackageFailure('signer_changed', 'retired plugin signing key');
      if (Date.parse(t.root.expires) <= Date.now()) throw new PackageFailure('source', 'plugin root expired');
    }
  }
  async #download(url: string, limit: number, stop?: AbortSignal) {
    if (this.#offline) throw new PackageFailure('source');
    const deadline = AbortSignal.timeout(limit === MAX_ZIP ? 60000 : 10000);
    const signal = stop ? AbortSignal.any([stop, deadline]) : deadline;
    const response = await this.#send(url, { signal });
    if (!response.ok || response.headers.get('X-Registry-Cache') === 'stale') {
      discardResponse(response);
      throw new PackageFailure('source');
    }
    return readResponseBody(response, limit, () => new PackageFailure('too_large'), signal);
  }

  async refreshRoots(onChange: () => Promise<void>, signal?: AbortSignal) {
    if (this.#unapplied) {
      await onChange();
      this.#unapplied = false;
    }
    const raw = await this.#download(registryLocation + '/roots.json', rootsLimit, signal);
    const next = await verifyRoots(JSON.parse(raw.toString()), this.trust);
    if (next.root.version === this.trust.root.version) return;
    this.#store.trustRoots(JSON.stringify(next.chain));
    this.#trust = next;
    this.#verified = undefined;
    this.#unapplied = true;
    await onChange();
    this.#unapplied = false;
  }

  async #verify(raw: Buffer, signature: Buffer): Promise<Verified> {
    const { doc, checkpoint, expires } = await authenticateRegistry(raw, signature, this.trust, this.#verified?.checkpoint);
    return { index: doc, checkpoint, expires };
  }

  async refresh(validate: Validate, onChange: () => Promise<void>) {
    let stale = false;
    try {
      await this.refreshRoots(onChange);
      assertFresh(this.trust);
      const [raw, sig] = await Promise.all([
        this.#download(registryLocation + '/registry.json', registryLimit),
        this.#download(registryLocation + '/registry.sig', 64),
      ]);
      const next = await this.#verify(raw, sig);
      if (next.expires <= Date.now()) throw Error('expired registry');
      if (this.#verified?.checkpoint.digest !== next.checkpoint.digest) this.#store.trustIndex(raw, sig);
      this.#verified = next;
    } catch (error) {
      if (this.#unapplied) throw error;
      // Cached data may be displayed until expiration. A failed refresh
      // never grants a download, even when the old ZIP URL still works.
      stale = true;
    }
    const info: PluginSource = {
      id: 'registry',
      kind: 'registry',
      location: registryLocation,
      unavailable: stale,
      rejected: [],
      packages: [],
    };
    const candidates: Candidate[] = [];
    const verified = this.#verified;
    if (!verified || verified.expires <= Date.now()) return { info, candidates };
    for (const { url, size, engines, ...p } of verified.index.plugins) {
      if (!compatible({ engines })) continue;
      const preview = { ...p, size, source: info.id, defaultInstall: false };
      if (!info.packages.some((entry) => entry.id === p.id)) info.packages.push(preview);
      if (stale) continue;
      const current = () => {
        if (this.#verified !== verified || verified.expires <= Date.now())
          throw new PackageFailure('source', 'registry expired or superseded');
      };
      candidates.push({
        ...preview,
        location: info.location,
        open: async () => {
          current();
          const bytes = await this.#download(url, MAX_ZIP);
          current();
          if (bytes.length !== size || digest(bytes) !== p.digest) throw new PackageFailure('changed');
          const dist = await validate(bytes);
          if (dist.signer !== p.signer || dist.manifest.id !== p.id || dist.manifest.version !== p.version)
            throw new PackageFailure('changed');
          return { bytes, dist, source: info.id };
        },
      });
    }
    return { info, candidates };
  }
}
