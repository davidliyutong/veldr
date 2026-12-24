// @state catalog-selection | Hub and configured dependency pins | override, signed manifest or file identity change | resolve and verify the selected catalog | preserve active and requested pins | Compiled catalog or selected validated models
// Managed external dependency update channels, manual version overrides with
// atomic rollback, and Dependency Doctor (/api/p/deps/*).
//
// Security & Air-Gap invariants:
//   - Zero TOFU: signed manifests are verified against compiled-in Ed25519
//     public keys (PINNED_MANIFEST_PUBKEYS) with monotonic `seq >= lastSeq`.
//   - Air-gap default: `deps.channel === 'pinned'`, `deps.autoCheck === false`
//     and `deps.sdkAutoUpdate === false` produce zero outbound network traffic
//     and arm zero background timers.
//   - HTTPS-only manifest mirror fetches, zero redirects, no URL credentials,
//     and private-IP SSRF guard (unless explicit allowLoopback in tests).
//   - 0600 overrides & manifest cache files in 0700 directories; 14-day
//     artifact retention pruning.
//   - macOS Lazy Keychain: GET /status and GET /doctor NEVER read macOS
//     Keychain and NEVER spawn `agy` or any external CLI binary.
import { declarations } from './declarations.ts';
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
  type EffectiveJsRuntimePin,
  type EffectiveModelCatalogPin,
  type EffectivePin,
  type ManagedDepId,
  type ManagedDepPinMap,
  type ManifestChannel,
  type ManifestPublicKey,
  type NpmTarball,
  type SubscriptionGatePin,
} from '../../../backend/plugin-api/artifacts.ts';
import { watchFile } from '../../../backend/plugin-api/userfile.ts';
import { shownURL } from '../../../backend/plugin-api/network.ts';
import { besideSettings } from '../../../backend/plugin-api/store.ts';
import { Fail } from '../../../backend/plugin-api/errors.ts';
import { defineHubPlugin } from '../../../backend/plugin-api/plugin.ts';
import { jsonBody, readBody } from '../../../backend/plugin-api/http.ts';
import { isSdkUpdate } from '../../../backend/plugin-api/sdk.ts';
import { manifest } from '../manifest.gen.ts';
import { resolver, sdkStatus } from './contract.ts';
import { registry } from '../../providers/hub/contract.ts';
import {
  buildDependencyDoctor,
  type CachedMachineCliStatus,
  type CachedMachineSdkStatus,
  type DependencyDoctorReport,
  type HubProviderDoctorItem,
  type PinSource,
} from './doctor.ts';
import {
  defaultChannelManifestUrl,
  fetchSignedManifestPair,
  resolveClaudeSdkFromRegistry,
  sdkRelease,
  trySdk,
  type FetchLike,
} from './fetch.ts';
import { OverridesStore, isManagedDepId, type DepOverrideRecord, type RollbackResult, type SetOverrideInput } from './overrides.ts';
import { DEPS_CHANNELS, DepsKey, type DepsChannel } from './settings.ts';

export type { EffectiveAiRuntimePin, EffectiveCodeServerPin, EffectiveJsRuntimePin, EffectiveModelCatalogPin };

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

export interface Dependencies extends DepsResolver {
  /** Effective `@anthropic-ai/claude-agent-sdk` pin (override -> verified manifest -> compiled CLAUDE_SDK). */
  effectiveClaudeSdk(): NpmTarball;
  /** Effective subscription isolation gate table (override -> verified manifest -> compiled defaults). */
  effectiveSubscriptionGate(): {
    readonly gates: Readonly<Record<string, SubscriptionGatePin>>;
    readonly source: PinSource;
  };
  /** Effective code-server pin (override -> verified manifest -> compiled defaults). */
  effectiveCodeServer(): EffectiveCodeServerPin;
  /** Effective Hub AI runtime pin (override -> verified manifest -> compiled defaults). */
  effectiveAiRuntime(): EffectiveAiRuntimePin;
  /** Effective managed chat JS runtime pin (override -> verified manifest -> compiled defaults). */
  effectiveJsRuntime(): EffectiveJsRuntimePin;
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

const sdkUpdateSchema = z.object({
  version: z.string().max(64),
  expectedRevision: z.string().max(64).optional(),
});

export const depsPlugin = (o: DepsOptions = {}) =>
  defineHubPlugin(manifest, declarations, (ctx) => {
    const reg = ctx.required(registry);
    const probes = ctx.contributions(sdkStatus);
    const now = o.now ?? Date.now;
    const pubkeys = o.pubkeys ?? PINNED_MANIFEST_PUBKEYS;
    const offline = o.offline ?? ctx.host.offline;
    const listeners = new Set<() => void>();

    let store: ArtifactStore | undefined;
    let overrides: OverridesStore | undefined;
    let cachedCatalog: CachedModelCatalog | undefined;
    const machineSdkStatusProbe =
      o.machineSdkStatus ??
      ((machine: string): CachedMachineSdkStatus => probes.current()[0]?.current()?.(machine) ?? { state: 'unknown' });

    const notify = () => {
      ctx.broadcast({ t: 'changed' });
      for (const fn of listeners) {
        try {
          fn();
        } catch (e) {
          ctx.logger(`deps: change listener error: ${(e as Error).message}`);
        }
      }
    };

    function readChannel(): DepsChannel {
      try {
        const v = ctx.settings.string(DepsKey.Channel as never);
        return (DEPS_CHANNELS as readonly string[]).includes(v) ? (v as DepsChannel) : 'pinned';
      } catch {
        return 'pinned';
      }
    }

    function readManifestUrl(): string {
      try {
        return ctx.settings.string(DepsKey.ManifestUrl as never).trim();
      } catch {
        return '';
      }
    }

    function readAutoCheck(): boolean {
      try {
        return ctx.settings.bool(DepsKey.AutoCheck as never);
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
          ctx.logger(`deps: failed to stat model-catalog ${file}: ${(e as Error).message}`);
          return undefined;
        }
      }

      let fd: number;
      try {
        fd = openSync(full, CATALOG_OPEN_FLAGS);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        ctx.logger(`deps: failed to open model-catalog ${file}: ${(e as Error).message}`);
        return undefined;
      }

      let raw: Buffer;
      let sig: CatalogFileSig;
      try {
        const st = fstatSync(fd, { bigint: true });
        if (!st.isFile() || st.size > BigInt(MAX_MODEL_CATALOG_BYTES)) return undefined;
        if (!WIN32 && typeof process.getuid === 'function' && st.uid !== BigInt(process.getuid())) {
          ctx.logger(`deps: model-catalog ${file} is not owned by current user`);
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
        ctx.logger(`deps: failed to read model-catalog ${file}: ${(e as Error).message}`);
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
          ctx.logger(`deps: model-catalog ${file} sha256 mismatch (got ${digest.slice(0, 12)})`);
          return undefined;
        }
        const parsed: unknown = JSON.parse(raw.toString('utf8'));
        const list = Array.isArray(parsed) ? parsed : (parsed as { models?: unknown } | null)?.models;
        const models = Object.freeze([...validateCatalogModels(list)]);
        cachedCatalog = { path: full, version, expectedSha256, sig, models };
        return models;
      } catch (e) {
        ctx.logger(`deps: failed to load model-catalog ${file}: ${(e as Error).message}`);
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
      return reg.entries().map((e) => {
        const st = reg.status(e);
        const isolation = e.type === 'agent' ? reg.isolation(e) : undefined;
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
        machines: ctx.machines.states(),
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
      req: {
        readonly channel?: ManifestChannel;
        readonly manifestUrl?: string;
      } = {},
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

    const npm = (signal?: AbortSignal) => ({
      registry: o.npmRegistry ?? ctx.host.npmRegistry,
      offline,
      fetch: o.fetch,
      allowLoopback: o.allowLoopback,
      signal,
    });

    /** The pin of a version of the SDK the registry has, its tarball kept for
     * the machines. An update must also be what was published, and load. */
    async function sdkFromRegistry(
      want: { version: string; reason?: string; update?: true },
      expected: string,
      signal?: AbortSignal,
    ): Promise<SetOverrideInput> {
      const integrity = want.update ? (await sdkRelease(want.version, npm(signal))).integrity : undefined;
      const { bytes, ...pin } = await resolveClaudeSdkFromRegistry(want.version, { ...npm(signal), integrity });
      if (want.update) await trySdk({ version: pin.version, bytes }, signal);
      if (signal?.aborted) throw new Fail('cancelled', 499);
      overrides!.requireRevision(expected);
      if (store!.rootDir) {
        await store!
          .put('claude-agent-sdk', pin.file, bytes, {
            integrity: pin.integrity,
          })
          .catch((e) => ctx.logger(`deps: caching resolved SDK tarball failed: ${(e as Error).message}`));
      }
      return { ...pin, reason: want.reason, update: want.update };
    }

    /** The newer version of the SDK to update to, or null. */
    async function newerSdk(signal?: AbortSignal): Promise<string | null> {
      const { version } = await sdkRelease(undefined, npm(signal));
      return isSdkUpdate(version, resolveDep('claude-agent-sdk').pin.version) ? version : null;
    }

    async function updateSdk(version: string, actor: string, expected: string, signal?: AbortSignal): Promise<DepOverrideRecord> {
      const input = await sdkFromRegistry({ version, update: true }, expected, signal);
      if (signal?.aborted) throw new Fail('cancelled', 499);
      const record = overrides!.setOverride('claude-agent-sdk', input, actor, expected);
      await pruneUnused().catch(() => {});
      notify();
      return record;
    }

    const settingsFile = ctx.settings.path;
    const cacheDir = o.cacheDir !== undefined ? o.cacheDir : settingsFile ? join(dirname(settingsFile), 'artifacts') : '';
    const overridesFile =
      o.overridesFile !== undefined ? o.overridesFile : settingsFile ? besideSettings(settingsFile, 'deps-overrides') : '';

    store = new ArtifactStore({ rootDir: cacheDir, logger: ctx.logger, now, pubkeys });
    overrides = new OverridesStore({ path: overridesFile, logger: ctx.logger, now });
    if (overridesFile) {
      ctx.start((signal) =>
        watchFile(signal, overridesFile, () => {
          if (overrides?.reload()) notify();
        }),
      );
    }

    // GET /api/p/deps/status — summary of channel, verified manifest, active overrides, effective pins.
    ctx.http.api.get('/status', (c) => {
      c.header('Cache-Control', 'no-store');
      return c.json(buildStatus());
    });

    ctx.http.api.post('/check', async (c) => {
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

    ctx.http.api.post('/sdk/check', async (c) => {
      c.header('Cache-Control', 'no-store');
      return c.json({ version: await newerSdk(c.req.raw.signal) });
    });

    ctx.http.api.post('/sdk/update', jsonBody(sdkUpdateSchema), async (c) => {
      const body = c.req.valid('json');
      const expected = overrides!.requireRevision(body.expectedRevision);
      if (!isSdkUpdate(body.version, resolveDep('claude-agent-sdk').pin.version)) {
        throw new Fail('bad_request', 400, `${body.version} is not an update of the SDK in use`);
      }
      const record = await updateSdk(body.version, c.var.who.user ?? c.var.client, expected, c.req.raw.signal);
      c.var.audit.dep = 'claude-agent-sdk';
      c.var.audit.version = record.version;
      c.header('Cache-Control', 'no-store');
      return c.json({ ok: true, version: record.version });
    });

    ctx.http.api.put('/override', jsonBody(overrideRequestSchema, { limit: 128 << 10 }), async (c) => {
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
        input = await sdkFromRegistry({ version: body.version, reason: body.reason }, expected, c.req.raw.signal);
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

    ctx.http.api.delete('/override/:id', (c) => {
      const id = c.req.param('id') ?? '';
      if (!isManagedDepId(id)) {
        throw new Fail('bad_request', 400, `unknown dependency id: ${id}`);
      }
      const toPrevious = c.req.query('toPrevious') === '1' || c.req.query('toPrevious') === 'true';
      const res: RollbackResult = overrides!.rollbackOverride(id, {
        toPrevious,
        expectedRevision: c.req.query('expectedRevision'),
      });
      // Going back is a choice an automatic update must not undo.
      if (res.rolledBack && id === 'claude-agent-sdk' && ctx.settings.bool(DepsKey.SdkAutoUpdate as never))
        ctx.settings.set(DepsKey.SdkAutoUpdate, '', false);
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
    ctx.http.api.get('/doctor', (c) => {
      c.header('Cache-Control', 'no-store');
      return c.json(buildDoctor());
    });

    /** Runs job every day while wanted() says so, and with atOnce also when it
     * starts to; no timer is armed otherwise. */
    const daily = (keys: readonly string[], wanted: () => boolean, job: (signal: AbortSignal) => Promise<unknown>, atOnce = false) =>
      ctx.start(async (signal) => {
        let timer: ReturnType<typeof setInterval> | undefined;
        let running: Promise<void> | undefined;
        const run = () => {
          if (signal.aborted || running || !wanted()) return;
          running = job(signal)
            .then(() => {})
            .catch((e) => {
              if (!signal.aborted) ctx.logger(`deps: scheduled check failed: ${(e as Error).message}`);
            })
            .finally(() => {
              running = undefined;
            });
        };
        const sync = () => {
          const on = wanted();
          if (on && timer === undefined) {
            timer = setInterval(run, Math.max(100, o.autoCheckIntervalMs ?? DEFAULT_AUTO_CHECK_MS));
            timer.unref?.();
            if (atOnce) run();
          } else if (!on) {
            clearInterval(timer);
            timer = undefined;
          }
        };
        sync();
        const unsub = ctx.settings.onChange((changes) => {
          if (!changes.some((ch) => keys.includes(ch.key))) return;
          sync();
          notify();
        });
        await new Promise<void>((resolve) => {
          if (signal.aborted) return resolve();
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        unsub();
        clearInterval(timer);
        await running;
      });

    // Zero network and zero timers on the defaults.
    daily(
      [DepsKey.AutoCheck, DepsKey.ManifestUrl, DepsKey.Channel],
      () => !offline && readChannel() !== 'pinned' && readAutoCheck(),
      (signal) => performCheck({}, signal),
    );
    daily(
      [DepsKey.SdkAutoUpdate],
      () => !offline && ctx.settings.bool(DepsKey.SdkAutoUpdate as never),
      async (signal) => {
        const expected = overrides!.requireRevision();
        const chosen = overrides!.get('claude-agent-sdk');
        if (chosen && !chosen.update) return; // pinned by hand
        const version = await newerSdk(signal);
        if (version) await updateSdk(version, 'automatic update', expected, signal);
      },
      true,
    );

    const dependencies: Dependencies = {
      resolve: <K extends ManagedDepId>(id: K) => resolveDep(id),
      artifactDirs,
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
      effectiveJsRuntime: () => {
        const { pin, source } = resolveDep('js-runtime');
        return { release: pin, source };
      },
      effectiveModelCatalog: () => resolveDep('model-catalog').pin,
      artifactDir,
      status: buildStatus,
      doctor: buildDoctor,
      onChange(fn: () => void): () => void {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    };
    ctx.provide(resolver, dependencies);
  });
