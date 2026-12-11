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
import { z } from 'zod';
import {
  ArtifactStore,
  DEFAULT_RETENTION_MS,
  MANAGED_DEP_IDS,
  MANIFEST_CHANNELS,
  MODEL_CATALOG,
  PINNED_MANIFEST_PUBKEYS,
  catalogModelsSchema,
  isSafeFilename,
  validateCatalogModels,
  verifySignedManifest,
  type CatalogModel,
  type DepsManifestV1,
  type ManagedDepId,
  type ManifestChannel,
  type ManifestPublicKey,
  type SubscriptionGatePin,
} from '#shared/artifacts/index.ts';
import {
  AI_RUNTIME,
  aiRuntimeDefaultArchiveName,
  detectHostAiRuntimePlatform,
  type AiRuntimeArtifact,
  type AiRuntimeRelease,
} from '#shared/ai-runtime/manifest.ts';
import { watchFile } from '#shared/host/userfile.ts';
import { shownURL } from '#shared/lib/urls.ts';
import { besideSettings } from '#kernel/config/paths.ts';
import { Fail } from '#kernel/fail.ts';
import { defineFeature, type FeatureContext, type FeatureDef } from '#kernel/feature.ts';
import { jsonBody, readBody } from '#kernel/http/app.ts';
import type { Registry } from '#features/providers/registry.ts';
import { CLAUDE_SDK, type NpmTarball } from '#features/chat/claudesdk.ts';
import { DEFAULT_VERSION as CODE_SERVER_DEFAULT_VERSION, PINNED as CODE_SERVER_PINNED } from '#features/vscode/artifacts.ts';
import {
  COMPILED_SUBSCRIPTION_GATES,
  buildDependencyDoctor,
  compiledModelCatalogVersion,
  summarizeSubscriptionGates,
  type CachedMachineCliStatus,
  type CachedMachineSdkStatus,
  type DependencyDoctorReport,
  type HubProviderDoctorItem,
  type PinSource,
} from './doctor.ts';
import { defaultChannelManifestUrl, fetchSignedManifestPair, resolveClaudeSdkFromRegistry, type FetchLike } from './fetch.ts';
import { OverridesStore, isManagedDepId, type DepOverrideRecord, type RollbackResult, type SetOverrideInput } from './overrides.ts';
import { DEPS_CHANNELS, DepsKey, settings, type DepsChannel } from './settings.ts';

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

export interface EffectiveCodeServerPin {
  readonly version: string;
  readonly sha256: Readonly<Record<string, string>>;
  /** Single-archive SHA-256 supplied by an admin override when per-filename
   * `sha256ByFile` was omitted (matches only the archive whose digest equals it). */
  readonly fallbackSha256?: string;
  readonly source: PinSource;
}

export interface EffectiveAiRuntimePin {
  readonly release: AiRuntimeRelease;
  readonly source: PinSource;
}

export interface EffectiveModelCatalogPin {
  readonly version: string;
  readonly sha256: string;
  readonly models: readonly CatalogModel[];
  readonly source: PinSource;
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
  readonly overrides: Readonly<Partial<Record<ManagedDepId, DepOverrideRecord>>>;
  readonly effective: {
    readonly 'claude-agent-sdk': {
      readonly version: string;
      readonly file: string;
      readonly integrity: string;
      readonly entrySha256: string;
      readonly source: PinSource;
    };
    readonly 'subscription-gates': {
      readonly version: string;
      readonly gates: Readonly<Record<string, SubscriptionGatePin>>;
      readonly source: PinSource;
    };
    readonly 'code-server': {
      readonly version: string;
      readonly source: PinSource;
    };
    readonly 'ai-runtime': {
      readonly version: string;
      readonly source: PinSource;
    };
    readonly 'model-catalog': {
      readonly version: string;
      readonly sha256: string;
      readonly source: PinSource;
    };
  };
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

export interface DepsFeature extends FeatureDef {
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

  let ctxRef: FeatureContext | undefined;
  let store: ArtifactStore | undefined;
  let overrides: OverridesStore | undefined;
  let cachedCatalog: CachedModelCatalog | undefined;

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

  function activeManifest(): DepsManifestV1 | undefined {
    if (!store) return undefined;
    const ch = readChannel();
    const customUrl = readManifestUrl();
    // Air-gap invariant: on 'pinned' channel with no custom mirror configured,
    // verified manifests are dormant and compiled pins stay authoritative.
    if (ch === 'pinned' && !customUrl) return undefined;
    const cached = store.readManifestCache().manifest;
    if (!cached) return undefined;
    if (cached.expiresAt !== undefined && Date.parse(cached.expiresAt) <= now()) return undefined;
    return cached;
  }

  function filesWithEntry(entry: string, explicitFiles?: readonly string[]): readonly string[] {
    if (explicitFiles) {
      return explicitFiles.includes(entry) ? Object.freeze([...explicitFiles]) : Object.freeze([...explicitFiles, entry]);
    }
    return CLAUDE_SDK.files.includes(entry) ? CLAUDE_SDK.files : Object.freeze([...CLAUDE_SDK.files, entry]);
  }

  function effectiveClaudeSdkWithSource(): { readonly pin: NpmTarball; readonly source: PinSource } {
    const ov = overrides?.get('claude-agent-sdk');
    if (ov && ov.integrity && ov.entrySha256) {
      const entry = ov.entry ?? CLAUDE_SDK.entry;
      return {
        source: 'override',
        pin: Object.freeze({
          name: CLAUDE_SDK.name,
          version: ov.version,
          file: ov.file ?? `claude-agent-sdk-${ov.version}.tgz`,
          integrity: ov.integrity,
          entry,
          entrySha256: ov.entrySha256,
          files: filesWithEntry(entry),
        }),
      };
    }
    const m = activeManifest()?.artifacts['claude-agent-sdk'];
    if (m) {
      const entry = m.entry ?? CLAUDE_SDK.entry;
      return {
        source: 'manifest',
        pin: Object.freeze({
          name: m.name ?? CLAUDE_SDK.name,
          version: m.version,
          file: m.file,
          integrity: m.integrity,
          entry,
          entrySha256: m.entrySha256,
          files: filesWithEntry(entry, m.files),
        }),
      };
    }
    return { source: 'compiled', pin: CLAUDE_SDK };
  }

  function effectiveSubscriptionGate(): { readonly gates: Readonly<Record<string, SubscriptionGatePin>>; readonly source: PinSource } {
    const merged: Record<string, SubscriptionGatePin> = {};
    for (const [k, v] of Object.entries(COMPILED_SUBSCRIPTION_GATES)) merged[k] = { ...v };
    let source: PinSource = 'compiled';

    const m = activeManifest()?.artifacts['subscription-gates'];
    if (m) {
      source = 'manifest';
      for (const [k, v] of Object.entries(m)) {
        merged[k] = { ...merged[k], ...v };
      }
    }

    const ov = overrides?.get('subscription-gates');
    if (ov) {
      source = 'override';
      if (ov.minVersion) {
        merged.claude = { ...merged.claude, minVersion: ov.minVersion };
      }
      if (ov.gates) {
        for (const [k, v] of Object.entries(ov.gates)) {
          merged[k] = { ...merged[k], ...v };
        }
      }
    }

    return { gates: merged, source };
  }

  function effectiveCodeServer(): EffectiveCodeServerPin {
    const ov = overrides?.get('code-server');
    if (ov) {
      const basePinned: Record<string, string> = {};
      for (const [file, digest] of Object.entries(CODE_SERVER_PINNED)) {
        // When a single-archive sha256 override is set, omit compiled release tarball
        // digests so fallbackSha256 is not shadowed (including for DEFAULT_VERSION);
        // keep extension VSIX digests intact.
        if (ov.sha256 && file.startsWith('code-server-') && file.endsWith('.tar.gz')) continue;
        basePinned[file] = digest;
      }
      const sha256: Record<string, string> = { ...basePinned, ...(ov.sha256ByFile ?? {}) };
      return {
        version: ov.version,
        sha256,
        ...(ov.sha256 ? { fallbackSha256: ov.sha256 } : {}),
        source: 'override',
      };
    }
    const m = activeManifest()?.artifacts['code-server'];
    if (m) {
      return {
        version: m.version,
        sha256: { ...CODE_SERVER_PINNED, ...(m.sha256 ?? {}) },
        source: 'manifest',
      };
    }
    return { version: CODE_SERVER_DEFAULT_VERSION, sha256: CODE_SERVER_PINNED, source: 'compiled' };
  }

  function effectiveAiRuntime(): EffectiveAiRuntimePin {
    const ov = overrides?.get('ai-runtime');
    if (ov) {
      let artifacts: Readonly<Record<string, AiRuntimeArtifact>>;
      if (ov.artifacts) {
        artifacts = ov.artifacts;
      } else if (ov.sha256) {
        const plat = detectHostAiRuntimePlatform();
        artifacts = plat ? { [plat]: { name: aiRuntimeDefaultArchiveName(plat), sha256: ov.sha256 } } : {};
      } else if (ov.version === AI_RUNTIME.version) {
        artifacts = AI_RUNTIME.artifacts;
      } else {
        // Never pair a new runtime version with compiled v0.1.0 checksums.
        artifacts = {};
      }
      return {
        source: 'override',
        release: {
          repo: AI_RUNTIME.repo,
          version: ov.version,
          artifacts,
        },
      };
    }
    const m = activeManifest()?.artifacts['ai-runtime'];
    if (m) {
      return {
        source: 'manifest',
        release: {
          repo: AI_RUNTIME.repo,
          version: m.version,
          artifacts: m.artifacts,
        },
      };
    }
    return { source: 'compiled', release: AI_RUNTIME };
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

  function effectiveModelCatalog(): EffectiveModelCatalogPin {
    const compiled = compiledModelCatalogVersion();
    const ov = overrides?.get('model-catalog');
    if (ov) {
      const models = ov.models ?? loadCachedModelCatalog(ov.version, ov.sha256) ?? MODEL_CATALOG;
      const sha256 =
        ov.sha256 ??
        (ov.models
          ? createHash('sha256')
              .update(JSON.stringify(ov.models.map((x) => ({ id: x.id, version: x.version, abi: x.abi }))))
              .digest('hex')
          : compiled.sha256);
      return { version: ov.version, sha256, models, source: 'override' };
    }
    const m = activeManifest()?.artifacts['model-catalog'];
    if (m) {
      const models = m.models ?? loadCachedModelCatalog(m.version, m.sha256) ?? MODEL_CATALOG;
      return { version: m.version, sha256: m.sha256, models, source: 'manifest' };
    }
    return { version: compiled.version, sha256: compiled.sha256, models: MODEL_CATALOG, source: 'compiled' };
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
    const active = activeManifest();
    const sdk = effectiveClaudeSdkWithSource();
    const gates = effectiveSubscriptionGate();
    const cs = effectiveCodeServer();
    const rt = effectiveAiRuntime();
    const mc = effectiveModelCatalog();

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
      overrides: overrides?.all() ?? {},
      effective: {
        'claude-agent-sdk': {
          version: sdk.pin.version,
          file: sdk.pin.file,
          integrity: sdk.pin.integrity,
          entrySha256: sdk.pin.entrySha256,
          source: sdk.source,
        },
        'subscription-gates': {
          version: summarizeSubscriptionGates(gates.gates),
          gates: gates.gates,
          source: gates.source,
        },
        'code-server': {
          version: cs.version,
          source: cs.source,
        },
        'ai-runtime': {
          version: rt.release.version,
          source: rt.source,
        },
        'model-catalog': {
          version: mc.version,
          sha256: mc.sha256,
          source: mc.source,
        },
      },
    };
  }

  function buildDoctor(): DependencyDoctorReport {
    const ch = readChannel();
    const manifestUrl = readManifestUrl();
    const cache = store?.readManifestCache() ?? { version: 1 as const, lastSeq: 0 };
    const active = Boolean(activeManifest());

    return buildDependencyDoctor({
      now: now(),
      channel: ch,
      manifestUrl,
      autoCheck: readAutoCheck(),
      offline,
      manifestCache: cache,
      manifestActive: active,
      overrides: overrides?.all() ?? {},
      hubProviders: readOnlyHubProviders(),
      machines: ctxRef?.machines.states() ?? [],
      machineSdkStatus: o.machineSdkStatus,
      machineCliStatus: o.machineCliStatus,
    });
  }

  /** Computes the set of active artifact filenames that retention pruning must preserve. */
  function activeArtifactKeepSet(): Set<string> {
    const keep = new Set<string>();
    const sdk = effectiveClaudeSdkWithSource().pin;
    keep.add(`claude-agent-sdk/${sdk.file}`);
    keep.add(sdk.file);
    const rt = effectiveAiRuntime().release;
    for (const a of Object.values(rt.artifacts)) {
      keep.add(`ai-runtime/${a.name}`);
      keep.add(a.name);
    }
    const mc = effectiveModelCatalog();
    keep.add(`model-catalog/${mc.version}.json`);
    return keep;
  }

  function snapshotVersions(): Record<ManagedDepId, string> {
    const st = buildStatus();
    return {
      'claude-agent-sdk': st.effective['claude-agent-sdk'].version,
      'subscription-gates': st.effective['subscription-gates'].version,
      'code-server': st.effective['code-server'].version,
      'ai-runtime': st.effective['ai-runtime'].version,
      'model-catalog': st.effective['model-catalog'].version,
    };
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

    const targetUrl = customUrl || defaultChannelManifestUrl(effectiveChannel!);
    const fetched = await fetchSignedManifestPair(targetUrl, {
      fetch: o.fetch,
      allowLoopback: o.allowLoopback,
      signal,
    });

    const curCache = store!.readManifestCache();
    const verified = verifySignedManifest(fetched.rawJson, fetched.sigBase64, pubkeys, {
      lastSeq: curCache.lastSeq,
      now: now(),
      expectedChannel: effectiveChannel,
    });
    if (!verified.ok) {
      throw new Fail(verified.code, 422, verified.message);
    }

    const beforeVersions = snapshotVersions();
    const checkedAt = new Date(now()).toISOString();
    store!.writeManifestCache({
      version: 1,
      lastSeq: verified.manifest.seq,
      channel: verified.manifest.channel,
      checkedAt,
      keyId: verified.keyId,
      rawSha256: verified.rawSha256,
      manifest: verified.manifest,
    });

    // Run 14-day retention pruning opportunistically (non-fatal).
    await store!.pruneUnused(DEFAULT_RETENTION_MS, activeArtifactKeepSet(), now()).catch(() => {});

    const afterVersions = snapshotVersions();
    const changed: DepsDiffEntry[] = [];
    for (const id of MANAGED_DEP_IDS) {
      if (beforeVersions[id] !== afterVersions[id]) {
        changed.push({ id, from: beforeVersions[id], to: afterVersions[id] });
      }
    }

    notify();
    const status = buildStatus();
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
    toggle: false,
    settings,
    setup(ctx) {
      ctxRef = ctx;
      const settingsFile = ctx.settings.path;
      const cacheDir = o.cacheDir !== undefined ? o.cacheDir : settingsFile ? join(dirname(settingsFile), 'artifacts') : '';
      const overridesFile =
        o.overridesFile !== undefined ? o.overridesFile : settingsFile ? besideSettings(settingsFile, 'deps-overrides') : '';

      store = new ArtifactStore({ rootDir: cacheDir, logger: ctx.logger, now });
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

      // POST /api/p/deps/check — admin-only signed manifest check & verification.
      ctx.api.post('/check', ctx.admin('check'), async (c) => {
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

      // PUT /api/p/deps/override — admin-only manual version/pin override.
      ctx.api.put('/override', ctx.admin('override'), jsonBody(overrideRequestSchema, { limit: 128 << 10 }), async (c) => {
        const body = c.req.valid('json');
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

        const actor = c.var.who.user ?? 'admin';
        const record = overrides!.setOverride(body.id, input, actor);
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

      // DELETE /api/p/deps/override/:id — admin-only atomic rollback to manifest/compiled pin (or previous override).
      ctx.api.delete('/override/:id', ctx.admin('rollback'), (c) => {
        const id = c.req.param('id') ?? '';
        if (!isManagedDepId(id)) {
          throw new Fail('bad_request', 400, `unknown dependency id: ${id}`);
        }
        const toPrevious = c.req.query('toPrevious') === '1' || c.req.query('toPrevious') === 'true';
        const res: RollbackResult = overrides!.rollbackOverride(id, { toPrevious });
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

        syncTimer();
        const unsub = ctx.settings.onChange((changes) => {
          if (!changes.some((ch) => ch.key.startsWith('deps.'))) return;
          syncTimer();
          notify();
        });

        await new Promise<void>((resolve) => {
          if (signal.aborted) return resolve();
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        unsub();
        disarm();
      });
    },
  });

  return Object.assign(def, {
    effectiveClaudeSdk: () => effectiveClaudeSdkWithSource().pin,
    effectiveSubscriptionGate,
    effectiveCodeServer,
    effectiveAiRuntime,
    effectiveModelCatalog,
    artifactDir(namespace?: string): string {
      const root = store?.rootDir ?? '';
      if (!root) return '';
      return namespace ? join(root, namespace) : root;
    },
    status: buildStatus,
    doctor: buildDoctor,
    onChange(fn: () => void): () => void {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  });
}
