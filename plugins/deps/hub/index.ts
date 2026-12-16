// @state catalog-selection | Hub and configured dependency pins | override, signed manifest or file identity change | resolve and verify the selected catalog | preserve active and requested pins | Compiled catalog or selected validated models
// Managed external dependency update channels, manual version overrides with
// atomic rollback, and Dependency Doctor (/api/p/deps/*).
//
// Security & Air-Gap invariants:
//   - Zero TOFU: signed manifests are verified against compiled-in Ed25519
//     public keys (PINNED_MANIFEST_PUBKEYS) with monotonic `seq >= lastSeq`.
//   - Air-gap default: `deps.channel === 'pinned'` and `deps.autoCheck === false`
//     produce zero outbound network traffic and arm zero background timers.
//   - HTTPS-only manifest mirror fetches, zero redirects, no URL credentials,
//     and private-IP SSRF guard (unless explicit allowLoopback in tests).
//   - 0600 overrides & manifest cache files in 0700 directories; 14-day
//     artifact retention pruning.
//   - macOS Lazy Keychain: GET /status and GET /doctor NEVER read macOS
//     Keychain and NEVER spawn `agy` or any external CLI binary.
import { createHash } from 'node:crypto';
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from '../../../backend/shared/vendor/zod.ts';
import {
  ArtifactStore,
  DEFAULT_RETENTION_MS,
  DEPENDENCY_DESCRIPTORS,
  DEPENDENCY_DESCRIPTOR_MAP,
  MANAGED_DEP_IDS,
  MANIFEST_CHANNELS,
  PINNED_MANIFEST_PUBKEYS,
  catalogModelsSchema,
  isSafeFilename,
  isValidVersionTag,
  validateCatalogModels,
  type ManifestCacheState,
  type CatalogModel,
  type DepsManifestV1,
  type DepsResolver,
  type EffectiveAiRuntimePin,
  type EffectiveCodeServerPin,
  type EffectiveDepStatusMap,
  type EffectiveModelCatalogPin,
  type EffectivePin,
  type ManagedDepId,
  type ManagedDepPinMap,
  type ManifestChannel,
  type ManifestPublicKey,
  type NpmTarball,
  type SubscriptionGatePin,
} from '../../../backend/shared/artifacts/index.ts';
import { hubDBBeside } from '../../../backend/shared/store/index.ts';
import { publication, type VerifiedPricing } from '../../../backend/shared/pricing/signed.ts';
import { PriceUpdates } from './price-updates.ts';
import { PricingStore } from './pricing.ts';
import { watchFile } from '../../../backend/shared/host/userfile.ts';
import { shownURL } from '../../../backend/shared/lib/urls.ts';
import { besideSettings } from '../../../backend/kernel/config/paths.ts';
import { Fail } from '../../../backend/kernel/fail.ts';
import { defineFeature, type FeatureContext, type FeatureDef } from '../../../backend/kernel/feature.ts';
import { ERROR_CODES } from '../protocol.ts';
import { jsonBody, readBody } from '../../../backend/kernel/http/app.ts';
import type { Registry } from '../../providers/hub/registry.ts';
import {
  buildDependencyDoctor,
  type CachedMachineCliStatus,
  type CachedMachineSdkStatus,
  type DependencyDoctorReport,
  type HubProviderDoctorItem,
  type PinSource,
} from './doctor.ts';
import { defaultChannelManifestUrl, fetchSignedManifestPair, resolveClaudeSdkFromRegistry, type FetchLike } from './fetch.ts';
import { OverridesStore, isManagedDepId, type DepOverrideRecord, type RollbackResult, type SetOverrideInput } from './overrides.ts';
import { DEPS_CHANNELS, DepsKey, settings, type DepsChannel } from './settings.ts';

export type { EffectiveAiRuntimePin, EffectiveCodeServerPin, EffectiveModelCatalogPin };

/** Daily opt-in manifest auto-check cadence (24 hours). */
export const DEFAULT_AUTO_CHECK_MS = 24 * 60 * 60 * 1000;

const WIN32 = process.platform === 'win32';
const MAX_MODEL_CATALOG_BYTES = 512 << 10;
// Match #shared/host/regular.ts: non-blocking no-follow open without O_NOFOLLOW_ANY
// (macOS rejects O_NOFOLLOW | O_NOFOLLOW_ANY with EINVAL).
const CATALOG_OPEN_FLAGS =
  fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0) | (fsConstants.O_NOCTTY ?? 0) | (fsConstants.O_NOFOLLOW ?? 0);

interface CatalogFileSig {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly size: bigint;
}

interface CachedModelCatalog {
  readonly path: string;
  readonly version: string;
  readonly expectedSha256: string;
  readonly sig: CatalogFileSig;
  readonly models: readonly CatalogModel[];
}

function catalogSigOf(st: { dev: bigint; ino: bigint; mtimeNs: bigint; ctimeNs: bigint; size: bigint }): CatalogFileSig {
  return { dev: st.dev, ino: st.ino, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs, size: st.size };
}

function sameCatalogSig(a: CatalogFileSig, b: CatalogFileSig): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.size === b.size;
}

export interface DepsStatusResponse {
  readonly channel: DepsChannel;
  readonly manifestUrl: string;
  readonly autoCheck: boolean;
  readonly offline: boolean;
  readonly lastCheckedAt: string | null;
  readonly manifestSeq: number;
  readonly manifestPublishedAt: string | null;
  readonly manifestExpiresAt: string | null;
  readonly manifestChannel: ManifestChannel | null;
  readonly manifestActive: boolean;
  readonly overrideRevision?: string;
  readonly overridesInvalid?: boolean;
  readonly manifestCacheIssue?: ManifestCacheState['issue'];
  readonly overrides: Readonly<Partial<Record<ManagedDepId, DepOverrideRecord>>>;
  readonly effective: EffectiveDepStatusMap;
}

export interface DepsDiffEntry {
  readonly id: ManagedDepId;
  readonly from: string;
  readonly to: string;
}

export interface DepsCheckResponse {
  readonly ok: true;
  readonly seq: number;
  readonly channel: ManifestChannel;
  readonly publishedAt: string;
  readonly expiresAt: string | null;
  readonly checkedAt: string;
  readonly keyId: string;
  readonly changed: readonly DepsDiffEntry[];
  readonly status: DepsStatusResponse;
}

export interface DepsOptions {
  /** Root directory for ArtifactStore & manifest-cache.json (default: `<dataDir>/artifacts`, or in-memory when settings have no path). */
  readonly cacheDir?: string;
  /** Path to deps-overrides.json (default: beside settings.json, or in-memory when settings have no path). */
  readonly overridesFile?: string;
  /** Forbid all outbound manifest & npm registry requests (--offline). */
  readonly offline?: boolean;
  /** Custom npm registry URL (--npm-registry) for confirmed manual SDK resolution. */
  readonly npmRegistry?: string;
  /** AI provider registry accessor (read-only provider status for Dependency Doctor). */
  readonly registry?: () => Registry;
  /** Read-only cached machine SDK status (from chatFeature / SdkProvision). */
  readonly machineSdkStatus?: (machineId: string) => CachedMachineSdkStatus;
  /** Optional read-only cached machine CLI status (must NEVER spawn CLIs or read Keychain). */
  readonly machineCliStatus?: (machineId: string) => readonly CachedMachineCliStatus[];
  /** Override compiled Ed25519 signing public keys (tests). */
  readonly pubkeys?: readonly ManifestPublicKey[];
  /** Override fetch for outbound manifest & npm registry calls (tests). */
  readonly fetch?: FetchLike;
  /** Permit loopback manifest/registry URLs in tests only (false by default). */
  readonly allowLoopback?: boolean;
  /** Override auto-check timer interval in ms (default 24h; tests). */
  readonly autoCheckIntervalMs?: number;
  /** Clock in ms (tests). */
  readonly now?: () => number;
}

export interface DepsFeature extends FeatureDef, DepsResolver {
  pricing(): VerifiedPricing | undefined;
  onPricingChanged(fn: () => void): () => void;
  /** Effective `@anthropic-ai/claude-agent-sdk` pin (override -> verified manifest -> compiled CLAUDE_SDK). */
  effectiveClaudeSdk(): NpmTarball;
  /** Effective subscription isolation gate table (override -> verified manifest -> compiled defaults). */
  effectiveSubscriptionGate(): { readonly gates: Readonly<Record<string, SubscriptionGatePin>>; readonly source: PinSource };
  /** Effective code-server pin (override -> verified manifest -> compiled defaults). */
  effectiveCodeServer(): EffectiveCodeServerPin;
  /** Effective Hub AI runtime pin (override -> verified manifest -> compiled defaults). */
  effectiveAiRuntime(): EffectiveAiRuntimePin;
  /** Effective model catalog version & model list (override -> verified manifest -> compiled defaults). */
  effectiveModelCatalog(): EffectiveModelCatalogPin;
  /** Disk directory for cached dependency artifacts (optional namespace subdir), or '' when in-memory. */
  artifactDir(namespace?: string): string;
  /** Current summary status (same payload as GET /api/p/deps/status). */
  status(): DepsStatusResponse;
  /** Full read-only Dependency Doctor report (same payload as GET /api/p/deps/doctor). */
  doctor(): DependencyDoctorReport;
  /** Subscribes to dependency channel / manifest / override updates. */
  onChange(fn: () => void): () => void;
}

const checkRequestSchema = z.object({
  channel: z.enum(MANIFEST_CHANNELS).optional(),
  manifestUrl: z.string().max(1024).optional(),
});

const overrideRequestSchema = z.object({
  expectedRevision: z.string().max(64).optional(),
  id: z.enum(MANAGED_DEP_IDS),
  version: z.string().max(64).optional(),
  file: z.string().max(128).optional(),
  integrity: z.string().max(128).optional(),
  entry: z.string().max(128).optional(),
  entrySha256: z.string().max(64).optional(),
  sha256: z.string().max(64).optional(),
  sha256ByFile: z.record(z.string(), z.string()).optional(),
  minVersion: z.string().max(64).optional(),
  gates: z
    .record(
      z.string(),
      z.object({
        minVersion: z.string().max(64).optional(),
        verified: z.boolean().optional(),
      }),
    )
    .optional(),
  artifacts: z
    .record(
      z.string(),
      z.object({
        name: z.string().max(128),
        sha256: z.string().max(64),
        sizeBytes: z.number().int().positive(),
      }),
    )
    .optional(),
  models: catalogModelsSchema.optional(),
  reason: z.string().max(256).optional(),
  resolveFromRegistry: z.boolean().optional(),
  confirmUnverifiedPin: z.boolean().optional(),
});

export function depsFeature(o: DepsOptions = {}): DepsFeature {
  const now = o.now ?? Date.now;
  const pubkeys = o.pubkeys ?? PINNED_MANIFEST_PUBKEYS;
  const offline = Boolean(o.offline);
  const listeners = new Set<() => void>();
  const pricingListeners = new Set<() => void>();

  let ctxRef: FeatureContext | undefined;
  let store: ArtifactStore | undefined;
  let prices: PricingStore | undefined;
  let overrides: OverridesStore | undefined;
  let cachedCatalog: CachedModelCatalog | undefined;
  let machineSdkStatusProbe = o.machineSdkStatus;

  const notify = () => {
    ctxRef?.broadcast({ t: 'changed' });
    for (const fn of listeners) {
      try {
        fn();
      } catch (e) {
        ctxRef?.logger(`deps: change listener error: ${(e as Error).message}`);
      }
    }
  };

  function readChannel(): DepsChannel {
    if (!ctxRef) return 'pinned';
    try {
      const v = ctxRef.settings.string(DepsKey.Channel as never);
      return (DEPS_CHANNELS as readonly string[]).includes(v) ? (v as DepsChannel) : 'pinned';
    } catch {
      return 'pinned';
    }
  }

  function readManifestUrl(): string {
    if (!ctxRef) return '';
    try {
      return ctxRef.settings.string(DepsKey.ManifestUrl as never).trim();
    } catch {
      return '';
    }
  }

  function readAutoCheck(): boolean {
    if (!ctxRef) return false;
    try {
      return ctxRef.settings.bool(DepsKey.AutoCheck as never);
    } catch {
      return false;
    }
  }

  function activeManifest(cache?: ManifestCacheState): DepsManifestV1 | undefined {
    const ch = readChannel();
    const customUrl = readManifestUrl();
    // Air-gap invariant: on 'pinned' channel with no custom mirror configured,
    // verified manifests are dormant and compiled pins stay authoritative.
    if (ch === 'pinned' && !customUrl) return undefined;
    const cached = (cache ?? store?.readManifestCache())?.manifest;
    if (!cached || (ch !== 'pinned' && cached.channel !== ch)) return undefined;
    if (cached.expiresAt !== undefined && Date.parse(cached.expiresAt) <= now()) return undefined;
    return cached;
  }

  function loadCachedModelCatalog(version: string, expectedSha256?: string): readonly CatalogModel[] | undefined {
    // Never trust an unverified disk catalog file: a pinned expectedSha256 is mandatory.
    if (!expectedSha256) return undefined;
    const dir = store?.rootDir ? join(store.rootDir, 'model-catalog') : '';
    const file = `${version}.json`;
    if (!dir || !isSafeFilename(file)) return undefined;
    const full = join(dir, file);

    // Fast path: reuse verified catalog when (path, version, expectedSha256, file sig) match.
    if (
      cachedCatalog &&
      cachedCatalog.path === full &&
      cachedCatalog.version === version &&
      cachedCatalog.expectedSha256 === expectedSha256
    ) {
      try {
        const lst = lstatSync(full, { bigint: true });
        if (lst.isFile() && sameCatalogSig(cachedCatalog.sig, catalogSigOf(lst))) {
          return cachedCatalog.models;
        }
      } catch {
        // File vanished or changed; fall through to clear cache and re-verify.
      }
      cachedCatalog = undefined;
    }

    // On Windows (where O_NOFOLLOW is unavailable), refuse symlinks via lstat before open.
    if (WIN32) {
      try {
        const lst = lstatSync(full);
        if (lst.isSymbolicLink() || !lst.isFile()) return undefined;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        ctxRef?.logger(`deps: failed to stat model-catalog ${file}: ${(e as Error).message}`);
        return undefined;
      }
    }

    let fd: number;
    try {
      fd = openSync(full, CATALOG_OPEN_FLAGS);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      ctxRef?.logger(`deps: failed to open model-catalog ${file}: ${(e as Error).message}`);
      return undefined;
    }

    let raw: Buffer;
    let sig: CatalogFileSig;
    try {
      const st = fstatSync(fd, { bigint: true });
      if (!st.isFile() || st.size > BigInt(MAX_MODEL_CATALOG_BYTES)) return undefined;
      if (!WIN32 && typeof process.getuid === 'function' && st.uid !== BigInt(process.getuid())) {
        ctxRef?.logger(`deps: model-catalog ${file} is not owned by current user`);
        return undefined;
      }
      sig = catalogSigOf(st);
      const parts: Buffer[] = [];
      let total = 0;
      for (;;) {
        const want = Math.min(64 << 10, MAX_MODEL_CATALOG_BYTES + 1 - total);
        const chunk = Buffer.allocUnsafe(want);
        const bytesRead = readSync(fd, chunk, 0, want, null);
        if (bytesRead === 0) break;
        total += bytesRead;
        if (total > MAX_MODEL_CATALOG_BYTES) return undefined;
        parts.push(chunk.subarray(0, bytesRead));
      }
      raw = Buffer.concat(parts, total);
    } catch (e) {
      ctxRef?.logger(`deps: failed to read model-catalog ${file}: ${(e as Error).message}`);
      return undefined;
    } finally {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }

    try {
      const digest = createHash('sha256').update(raw).digest('hex');
      if (digest !== expectedSha256) {
        ctxRef?.logger(`deps: model-catalog ${file} sha256 mismatch (got ${digest.slice(0, 12)})`);
        return undefined;
      }
      const parsed: unknown = JSON.parse(raw.toString('utf8'));
      const list = Array.isArray(parsed) ? parsed : (parsed as { models?: unknown } | null)?.models;
      const models = Object.freeze([...validateCatalogModels(list)]);
      cachedCatalog = { path: full, version, expectedSha256, sig, models };
      return models;
    } catch (e) {
      ctxRef?.logger(`deps: failed to load model-catalog ${file}: ${(e as Error).message}`);
      return undefined;
    }
  }

  function resolveDep<K extends ManagedDepId>(
    id: K,
    manifest: DepsManifestV1 | undefined = activeManifest(),
  ): EffectivePin<ManagedDepPinMap[K]> {
    return DEPENDENCY_DESCRIPTOR_MAP[id].resolve({
      manifest,
      override: overrides?.get(id),
      loadCachedCatalog: loadCachedModelCatalog,
    });
  }

  function artifactDir(namespace?: string): string {
    const root = store?.rootDir ?? '';
    if (!root) return '';
    return namespace ? join(root, namespace) : root;
  }

  function artifactDirs(id: ManagedDepId): readonly string[] {
    const dir = artifactDir(id);
    return dir ? [dir] : [];
  }

  /** Collects read-only Hub provider status items for Dependency Doctor (zero subprocesses, zero Keychain). */
  function readOnlyHubProviders(): HubProviderDoctorItem[] {
    let reg: Registry | undefined;
    try {
      reg = o.registry?.();
    } catch {
      return [];
    }
    if (!reg) return [];
    return reg.entries().map((e) => {
      const st = reg!.status(e);
      const isolation = e.type === 'agent' ? reg!.isolation(e) : undefined;
      return {
        id: e.type === 'agent' ? `sub_${e.kind}` : e.id,
        type: e.type,
        enabled: e.enabled,
        available: st.available,
        ...(isolation ? { isolation } : {}),
        ...(!st.available && st.reason ? { reason: st.reason } : {}),
      };
    });
  }

  function buildStatus(): DepsStatusResponse {
    const ch = readChannel();
    const manifestUrl = readManifestUrl();
    const cache = store?.readManifestCache() ?? { version: 1 as const, lastSeq: 0 };
    const active = activeManifest(cache);
    const pins = overrides?.snapshot();
    const effective = Object.fromEntries(
      DEPENDENCY_DESCRIPTORS.map((desc) => {
        const eff = desc.resolve({
          manifest: active,
          override: pins?.overrides[desc.id],
          loadCachedCatalog: loadCachedModelCatalog,
        });
        return [desc.id, (desc.statusView as (e: EffectivePin<unknown>) => unknown)(eff)];
      }),
    ) as unknown as EffectiveDepStatusMap;

    return {
      channel: ch,
      manifestUrl: manifestUrl ? shownURL(manifestUrl) : '',
      autoCheck: readAutoCheck(),
      offline,
      lastCheckedAt: cache.checkedAt ?? null,
      manifestSeq: cache.lastSeq,
      manifestPublishedAt: cache.manifest?.publishedAt ?? null,
      manifestExpiresAt: cache.manifest?.expiresAt ?? null,
      manifestChannel: cache.manifest?.channel ?? cache.channel ?? null,
      manifestActive: Boolean(active),
      ...(cache.issue ? { manifestCacheIssue: cache.issue } : {}),
      ...(pins ?? { overrides: {} }),
      effective,
    };
  }

  function buildDoctor(): DependencyDoctorReport {
    const ch = readChannel();
    const manifestUrl = readManifestUrl();
    const cache = store?.readManifestCache() ?? { version: 1 as const, lastSeq: 0 };
    const active = Boolean(activeManifest(cache));

    return buildDependencyDoctor({
      now: now(),
      channel: ch,
      manifestUrl,
      autoCheck: readAutoCheck(),
      offline,
      manifestCache: cache,
      manifestActive: active,
      loadCachedCatalog: loadCachedModelCatalog,
      ...(overrides?.snapshot() ?? { overrides: {} }),
      hubProviders: readOnlyHubProviders(),
      machines: ctxRef?.machines.states() ?? [],
      machineSdkStatus: machineSdkStatusProbe,
      machineCliStatus: o.machineCliStatus,
    });
  }

  // An administrator can undo a pin or reactivate a channel without
  // network access. Retain its files even while another pin takes priority.
  async function pruneUnused() {
    const pins = overrides!.snapshot();
    const cache = store!.readManifestCache();
    if (pins.overridesInvalid || cache.issue) return;
    const keep = new Set<string>();
    for (const desc of DEPENDENCY_DESCRIPTORS) {
      if (!desc.keepArtifacts) continue;
      const selected = pins.overrides[desc.id];
      for (const override of new Set([undefined, selected, selected?.previous])) {
        const eff = desc.resolve({ manifest: cache.manifest, override, loadCachedCatalog: loadCachedModelCatalog });
        for (const rel of (desc.keepArtifacts as (pin: unknown) => readonly string[])(eff.pin)) keep.add(rel);
      }
    }
    const catalog = pins.overrides['model-catalog'];
    for (const requested of [catalog, catalog?.previous, cache.manifest?.artifacts['model-catalog']]) {
      if (requested?.sha256 && !requested.models && isValidVersionTag(requested.version))
        keep.add('model-catalog/' + requested.version + '.json');
    }
    await store!.pruneUnused(DEFAULT_RETENTION_MS, keep, now(), () => {
      const latest = store!.readManifestCache();
      return !latest.issue && latest.rawSha256 === cache.rawSha256 && overrides!.snapshot().overrideRevision === pins.overrideRevision;
    });
  }

  /** Fetches, verifies (Ed25519 + monotonic seq + expiry + strict schema), and caches the manifest. */
  async function performCheck(
    req: { readonly channel?: ManifestChannel; readonly manifestUrl?: string } = {},
    signal?: AbortSignal,
  ): Promise<DepsCheckResponse> {
    if (offline) {
      throw new Fail('offline', 400, 'hub is running in offline mode; manifest checks are disabled');
    }
    const configuredChannel = readChannel();
    const effectiveChannel = req.channel ?? (configuredChannel === 'pinned' ? undefined : configuredChannel);
    const customUrl = (req.manifestUrl ?? readManifestUrl()).trim();

    if (!effectiveChannel && !customUrl) {
      throw new Fail('channel_pinned', 400, 'deps.channel is pinned and no custom manifest URL is configured');
    }

    if (store!.readManifestCache().issue === 'invalid') throw new Fail('manifest_cache_invalid', 409);
    const targetUrl = customUrl || defaultChannelManifestUrl(effectiveChannel!);
    const fetched = await fetchSignedManifestPair(targetUrl, {
      offline,
      fetch: o.fetch,
      allowLoopback: o.allowLoopback,
      signal,
    });

    const before = buildStatus().effective;
    if (signal?.aborted) throw new Fail('cancelled', 499);
    const verified = store!.acceptManifest(fetched.rawJson, fetched.sigBase64, effectiveChannel);
    const { checkedAt } = verified;

    // Run 14-day retention pruning opportunistically (non-fatal).
    await pruneUnused().catch(() => {});

    const status = buildStatus();
    const after = status.effective;
    const changed: DepsDiffEntry[] = [];
    for (const id of MANAGED_DEP_IDS) {
      const contentChanged = id === 'model-catalog' && before[id].contentSha256 !== after[id].contentSha256;
      if (before[id].version !== after[id].version || contentChanged) {
        changed.push({ id, from: before[id].version, to: after[id].version });
      }
    }

    notify();
    return {
      ok: true,
      seq: verified.manifest.seq,
      channel: verified.manifest.channel,
      publishedAt: verified.manifest.publishedAt,
      expiresAt: verified.manifest.expiresAt ?? null,
      checkedAt,
      keyId: verified.keyId,
      changed,
      status,
    };
  }

  const def = defineFeature({
    id: 'deps',
    operation: 'settings',
    toggle: false,
    settings,
    errorCodes: ERROR_CODES,
    setup(ctx) {
      ctxRef = ctx;
      const settingsFile = ctx.settings.path;
      const cacheDir = o.cacheDir !== undefined ? o.cacheDir : settingsFile ? join(dirname(settingsFile), 'artifacts') : '';
      const overridesFile =
        o.overridesFile !== undefined ? o.overridesFile : settingsFile ? besideSettings(settingsFile, 'deps-overrides') : '';

      store = new ArtifactStore({ rootDir: cacheDir, logger: ctx.logger, now, pubkeys });
      const pricing = (prices = new PricingStore(hubDBBeside(settingsFile, 'settings'), pubkeys, now));
      const activated = () => {
        for (const changed of pricingListeners) {
          try {
            changed();
          } catch {
            ctx.logger('deps: price update listener failed');
          }
        }
      };
      const updates = new PriceUpdates({
        store: pricing,
        offline,
        fetch: o.fetch,
        activated,
        policy: () => ({
          url: ctx.settings.string(DepsKey.PricesUrl as never).trim(),
          automatic: ctx.settings.bool(DepsKey.AutoPrices as never),
        }),
      });
      const status = () => ({ ...pricing.status(), ...updates.state() });
      ctx.api.post('/pricing/check', ctx.mutating('pricing_check'), async (c) => {
        const info = await updates.check('manual', c.req.raw.signal);
        c.var.audit.seq = info.sequence;
        c.header('Cache-Control', 'no-store');
        return c.json(info);
      });
      ctx.api.get('/pricing', (c) => {
        c.header('Cache-Control', 'no-store');
        return c.json(status());
      });
      ctx.api.post('/pricing/import', ctx.mutating('pricing_import'), jsonBody(publication, { limit: 2 << 20 }), (c) => {
        const info = pricing.stage(c.req.valid('json'));
        updates.cancel();
        c.var.audit.seq = info.sequence;
        c.header('Cache-Control', 'no-store');
        return c.json(info);
      });
      ctx.api.post(
        '/pricing/apply',
        ctx.mutating('pricing_apply'),
        jsonBody(z.strictObject({ revision: z.union([z.literal('bundled'), z.string().regex(/^[a-f0-9]{64}$/)]) }), { limit: 1024 }),
        (c) => {
          const version = pricing.apply(c.req.valid('json').revision);
          updates.cancel();
          c.var.audit.version = version;
          activated();
          c.header('Cache-Control', 'no-store');
          return c.json({ version });
        },
      );
      overrides = new OverridesStore({ path: overridesFile, logger: ctx.logger, now });
      if (overridesFile) {
        ctx.service('overridesFile', (signal) =>
          watchFile(signal, overridesFile, () => {
            if (overrides?.reload()) notify();
          }),
        );
      }

      // GET /api/p/deps/status — summary of channel, verified manifest, active overrides, effective pins.
      ctx.api.get('/status', (c) => {
        c.header('Cache-Control', 'no-store');
        return c.json(buildStatus());
      });

      ctx.api.post('/check', ctx.mutating('check'), async (c) => {
        const bytes = await readBody(c.req.raw, 4 << 10);
        let parsed: z.output<typeof checkRequestSchema> = {};
        if (bytes.byteLength > 0) {
          let raw: unknown;
          try {
            raw = JSON.parse(Buffer.from(bytes).toString('utf8'));
          } catch (e) {
            throw new Fail('bad_request', 400, `invalid JSON: ${(e as Error).message}`);
          }
          const r = checkRequestSchema.safeParse(raw);
          if (!r.success) {
            throw new Fail('bad_request', 400, r.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));
          }
          parsed = r.data;
        }
        const res = await performCheck(parsed, c.req.raw.signal);
        c.var.audit.seq = res.seq;
        c.var.audit.channel = res.channel;
        c.var.audit.changed = res.changed.length;
        c.header('Cache-Control', 'no-store');
        return c.json(res);
      });

      ctx.api.put('/override', ctx.mutating('override'), jsonBody(overrideRequestSchema, { limit: 128 << 10 }), async (c) => {
        const body = c.req.valid('json');
        const expected = overrides!.requireRevision(body.expectedRevision);
        let input: SetOverrideInput = body;

        if (body.resolveFromRegistry) {
          if (body.id !== 'claude-agent-sdk') {
            throw new Fail('bad_request', 400, 'resolveFromRegistry is supported for claude-agent-sdk only');
          }
          if (body.confirmUnverifiedPin !== true) {
            throw new Fail(
              'confirmation_required',
              400,
              'resolveFromRegistry requires confirmUnverifiedPin: true to acknowledge pinning an unsigned registry tarball',
            );
          }
          if (offline) {
            throw new Fail('offline', 400, 'hub is offline; supply explicit integrity and entrySha256 digests instead');
          }
          if (!body.version) {
            throw new Fail('bad_request', 400, 'version is required when resolveFromRegistry is true');
          }
          const resolved = await resolveClaudeSdkFromRegistry(body.version, {
            registry: o.npmRegistry,
            fetch: o.fetch,
            allowLoopback: o.allowLoopback,
            signal: c.req.raw.signal,
          });
          if (c.req.raw.signal.aborted) throw new Fail('cancelled', 499);
          overrides!.requireRevision(expected);
          // Store verified tarball into unified ArtifactStore if disk-backed.
          if (store!.rootDir) {
            await store!
              .put('claude-agent-sdk', resolved.file, resolved.bytes, { integrity: resolved.integrity })
              .catch((e) => ctx.logger(`deps: caching resolved SDK tarball failed: ${(e as Error).message}`));
          }
          input = {
            version: resolved.version,
            file: resolved.file,
            integrity: resolved.integrity,
            entry: resolved.entry,
            entrySha256: resolved.entrySha256,
            reason: body.reason,
          };
        }

        const actor = c.var.who.user ?? c.var.client;
        if (c.req.raw.signal.aborted) throw new Fail('cancelled', 499);
        const record = overrides!.setOverride(body.id, input, actor, expected);
        notify();
        c.var.audit.dep = body.id;
        c.var.audit.version = record.version;
        c.header('Cache-Control', 'no-store');
        return c.json({
          ok: true,
          id: body.id,
          override: record,
          status: buildStatus(),
        });
      });

      ctx.api.delete('/override/:id', ctx.mutating('rollback'), (c) => {
        const id = c.req.param('id') ?? '';
        if (!isManagedDepId(id)) {
          throw new Fail('bad_request', 400, `unknown dependency id: ${id}`);
        }
        const toPrevious = c.req.query('toPrevious') === '1' || c.req.query('toPrevious') === 'true';
        const res: RollbackResult = overrides!.rollbackOverride(id, { toPrevious, expectedRevision: c.req.query('expectedRevision') });
        if (res.rolledBack) notify();
        c.var.audit.dep = id;
        c.var.audit.mode = res.mode;
        c.header('Cache-Control', 'no-store');
        return c.json({
          ok: true,
          id,
          ...res,
          status: buildStatus(),
        });
      });

      // GET /api/p/deps/doctor — full read-only Dependency Doctor matrix across Hub & machines.
      ctx.api.get('/doctor', (c) => {
        c.header('Cache-Control', 'no-store');
        return c.json(buildDoctor());
      });

      // Event-driven auto-check timer: STRICTLY armed ONLY when `deps.channel !== 'pinned'`
      // AND `deps.autoCheck === true` AND `!offline`. Zero network and zero timer on defaults.
      ctx.service('autoCheck', async (signal) => {
        let timer: ReturnType<typeof setInterval> | undefined;
        let checking = false;
        const intervalMs = Math.max(100, o.autoCheckIntervalMs ?? DEFAULT_AUTO_CHECK_MS);

        const disarm = () => {
          if (timer !== undefined) {
            clearInterval(timer);
            timer = undefined;
          }
        };

        const runCheck = () => {
          if (signal.aborted || checking) return;
          if (offline || readChannel() === 'pinned' || !readAutoCheck()) return;
          checking = true;
          void performCheck({}, signal)
            .catch((e) => {
              if (!signal.aborted) ctx.logger(`deps: scheduled manifest check failed: ${(e as Error).message}`);
            })
            .finally(() => {
              checking = false;
            });
        };

        const syncTimer = () => {
          const shouldArm = !offline && readChannel() !== 'pinned' && readAutoCheck();
          if (shouldArm && timer === undefined) {
            timer = setInterval(runCheck, intervalMs);
            timer.unref?.();
          } else if (!shouldArm && timer !== undefined) {
            disarm();
          }
        };

        let priceTimer: ReturnType<typeof setTimeout> | undefined;
        let generation = 0;
        const schedule = (delay: number) => {
          const policy = updates.policy();
          if (signal.aborted || offline || !policy.automatic || !policy.configured) return;
          const mine = generation;
          priceTimer = setTimeout(async () => {
            if (signal.aborted || generation !== mine) return;
            try {
              await updates.check('scheduled', signal);
            } catch (e) {
              if (!signal.aborted && generation === mine)
                ctx.logger('deps: scheduled price check failed (' + (e instanceof Fail ? e.code : 'failed') + ')');
            }
            if (generation === mine) {
              ctx.broadcast({ t: 'changed' });
              schedule(updates.delay(intervalMs));
            }
          }, delay);
          priceTimer.unref?.();
        };
        const resetPrices = () => {
          generation++;
          clearTimeout(priceTimer);
          updates.reset();
        };
        schedule(0);
        syncTimer();
        const unsub = ctx.settings.onChange((changes) => {
          if (!changes.some((ch) => ch.key.startsWith('deps.'))) return;
          if (changes.some((ch) => ch.key === DepsKey.AutoPrices || ch.key === DepsKey.PricesUrl)) {
            resetPrices();
            schedule(0);
            ctx.broadcast({ t: 'changed' });
          }
          if (!changes.some((ch) => ch.key === DepsKey.AutoCheck || ch.key === DepsKey.ManifestUrl || ch.key === DepsKey.Channel)) return;
          syncTimer();
          notify();
        });

        await new Promise<void>((resolve) => {
          if (signal.aborted) return resolve();
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        unsub();
        disarm();
        resetPrices();
        pricing.close();
      });
    },
  });

  return Object.assign(def, {
    resolve: <K extends ManagedDepId>(id: K) => resolveDep(id),
    artifactDirs,
    registerMachineSdkStatus(fn: (machineId: string) => CachedMachineSdkStatus) {
      machineSdkStatusProbe = fn;
    },
    effectiveClaudeSdk: () => resolveDep('claude-agent-sdk').pin,
    effectiveSubscriptionGate: () => {
      const { pin, source } = resolveDep('subscription-gates');
      return { gates: pin, source };
    },
    effectiveCodeServer: () => resolveDep('code-server').pin,
    effectiveAiRuntime: () => {
      const { pin, source } = resolveDep('ai-runtime');
      return { release: pin, source };
    },
    effectiveModelCatalog: () => resolveDep('model-catalog').pin,
    artifactDir,
    onPricingChanged(fn: () => void) {
      pricingListeners.add(fn);
      return () => {
        pricingListeners.delete(fn);
      };
    },
    pricing: () => {
      try {
        return prices?.current();
      } catch {
        ctxRef?.logger('deps: pricing state unavailable, using bundled prices');
        return undefined;
      }
    },
    status: buildStatus,
    doctor: buildDoctor,
    onChange(fn: () => void): () => void {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  });
}
