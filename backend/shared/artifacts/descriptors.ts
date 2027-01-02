// Unified DependencyDescriptor<TPin> registry and DepsResolver seam for all
// managed external dependencies (claude-agent-sdk, subscription-gates,
// code-server, ai-runtime, model-catalog).
//
// Living in #shared/artifacts/ keeps features/deps, features/chat,
// features/vscode, and features/ai decoupled with zero cross-feature imports
// while collapsing validation, pin resolution, status formatting, artifact
// retention, and Dependency Doctor reporting into one descriptor table.
import { createHash } from 'node:crypto';
import type { z } from 'zod';
import { oneShots } from '#shared/agents/kinds.ts';
import {
  AI_RUNTIME,
  aiRuntimeDefaultArchiveName,
  detectHostAiRuntimePlatform,
  type AiRuntimeArtifact,
  type AiRuntimeRelease,
} from '#shared/ai-runtime/manifest.ts';
import { Fail } from '#shared/lib/fail.ts';
import {
  aiRuntimePinSchema,
  codeServerPinSchema,
  isSafeFilename,
  isValidSemver,
  isValidSha256,
  isValidSha512Sri,
  isValidVersionTag,
  jsRuntimePinSchema,
  modelCatalogPinSchema,
  npmTarballPinSchema,
  subscriptionGatesPinSchema,
  type AiRuntimeArtifactPin,
  type DepsManifestV1,
  type ManagedDepId,
  type SubscriptionGatePin,
} from './manifest.ts';
import { MODEL_CATALOG, RUNTIME_ABI_VERSION, validateCatalogModels, type CatalogModel } from './model-catalog.ts';
import {
  CLAUDE_SDK,
  CODE_SERVER_DEFAULT_VERSION,
  CODE_SERVER_PINNED,
  JS_RUNTIME,
  detectHostJsRuntimePlatform,
  jsRuntimeDefaultArchiveName,
  type CodeServerPinResolution,
  type JsRuntimeArtifact,
  type JsRuntimeRelease,
  isSdkUpdate,
  type NpmTarball,
} from './pins/index.ts';

export type PinSource = 'compiled' | 'manifest' | 'override';
export type DepHealthStatus = 'ok' | 'update_available' | 'overridden' | 'degraded';

export interface CachedMachineSdkStatus {
  readonly state: 'ready' | 'failed' | 'unknown';
  readonly version?: string;
  readonly checkedAt?: string;
  readonly errorCode?: string;
}

export interface CachedMachineCliStatus {
  readonly kind: string;
  readonly available: boolean;
  readonly version?: string;
  readonly reason?: string;
}

export interface DepOverrideSnapshot {
  readonly version: string;
  readonly file?: string;
  readonly integrity?: string;
  readonly entry?: string;
  readonly entrySha256?: string;
  readonly sha256?: string;
  readonly sha256ByFile?: Readonly<Record<string, string>>;
  readonly minVersion?: string;
  readonly gates?: Readonly<Record<string, SubscriptionGatePin>>;
  readonly artifacts?: Readonly<Record<string, AiRuntimeArtifactPin>>;
  readonly models?: readonly CatalogModel[];
  readonly pinnedAt: string;
  readonly pinnedBy: string;
  readonly reason?: string;
  /** An update to a newer version, not a pin: it gives way to a build that
   * carries that version or a newer one, and to the next update. */
  readonly update?: true;
}

export interface DepOverrideRecord extends DepOverrideSnapshot {
  readonly previous?: DepOverrideSnapshot;
}

export interface SetOverrideInput {
  readonly version?: string;
  readonly file?: string;
  readonly integrity?: string;
  readonly entry?: string;
  readonly entrySha256?: string;
  readonly sha256?: string;
  readonly sha256ByFile?: Readonly<Record<string, string>>;
  readonly minVersion?: string;
  readonly gates?: Readonly<Record<string, SubscriptionGatePin>>;
  readonly artifacts?: Readonly<Record<string, AiRuntimeArtifactPin>>;
  readonly models?: readonly CatalogModel[];
  readonly reason?: string;
  readonly update?: true;
}

export interface ManagedDepDoctorItem {
  readonly id: ManagedDepId;
  readonly compiledVersion: string;
  readonly manifestVersion: string | null;
  readonly overrideVersion: string | null;
  readonly effectiveVersion: string;
  readonly source: PinSource;
  readonly status: DepHealthStatus;
  readonly override?: {
    readonly pinnedAt: string;
    readonly pinnedBy: string;
    readonly reason?: string;
    readonly update?: true;
    readonly hasPrevious: boolean;
  };
}

export interface EffectivePin<TPin> {
  readonly pin: TPin;
  readonly source: PinSource;
}

export interface EffectiveCodeServerPin extends CodeServerPinResolution {
  readonly source: PinSource;
}

export interface EffectiveAiRuntimePin {
  readonly release: AiRuntimeRelease;
  readonly source: PinSource;
}

export interface EffectiveJsRuntimePin {
  readonly release: JsRuntimeRelease;
  readonly source: PinSource;
}

export interface EffectiveModelCatalogPin {
  readonly version: string;
  readonly sha256: string;
  readonly models: readonly CatalogModel[];
  readonly source: PinSource;
}

export interface EffectiveDepStatusMap {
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
  readonly 'js-runtime': {
    readonly version: string;
    readonly source: PinSource;
  };
  readonly 'model-catalog': {
    readonly version: string;
    readonly sha256: string;
    readonly contentSha256: string;
    readonly source: PinSource;
  };
}

export interface ManagedDepPinMap {
  readonly 'claude-agent-sdk': NpmTarball;
  readonly 'subscription-gates': Readonly<Record<string, SubscriptionGatePin>>;
  readonly 'code-server': EffectiveCodeServerPin;
  readonly 'ai-runtime': AiRuntimeRelease;
  readonly 'js-runtime': JsRuntimeRelease;
  readonly 'model-catalog': EffectiveModelCatalogPin;
}

export interface OverrideMeta {
  readonly pinnedAt: string;
  readonly pinnedBy: string;
  readonly reason?: string;
}

export interface DependencyResolveContext {
  readonly manifest?: DepsManifestV1;
  readonly override?: DepOverrideRecord;
  readonly loadCachedCatalog?: (version: string, expectedSha256?: string) => readonly CatalogModel[] | undefined;
}

export interface DependencyDoctorContext extends DependencyResolveContext {
  readonly manifestActive: boolean;
  readonly machineSdks: readonly CachedMachineSdkStatus[];
}

/** Descriptor for one managed external dependency: encapsulates its compiled
 * default (`bundled`), manifest Zod `schema`, admin override compatibility
 * check (`validateCompat`), effective pin resolution, status summary, cache
 * retention keep-set, and Dependency Doctor reporting (`doctor`). */
export interface DependencyDescriptor<TPin = unknown, TId extends ManagedDepId = ManagedDepId, TStatus = unknown> {
  readonly id: TId;
  readonly bundled: () => TPin;
  readonly schema: z.ZodType;
  readonly validateCompat: (input: SetOverrideInput, meta: OverrideMeta) => DepOverrideSnapshot;
  readonly resolve: (ctx: DependencyResolveContext) => EffectivePin<TPin>;
  readonly statusView: (eff: EffectivePin<TPin>) => TStatus;
  readonly doctor: (ctx: DependencyDoctorContext) => ManagedDepDoctorItem;
  readonly keepArtifacts?: (pin: TPin) => readonly string[];
}

/** Narrow cross-feature handle exposed by features/deps and consumed by
 * features/chat, features/vscode, and features/ai (eliminating per-dependency
 * wiring callbacks in hosts/common/compose.ts). */
export interface DepsResolver {
  resolve<K extends ManagedDepId>(id: K): EffectivePin<ManagedDepPinMap[K]>;
  artifactDirs(id: ManagedDepId): readonly string[];
  onChange(fn: () => void): () => void;
}

const SAFE_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const MAX_ARTIFACT_BYTES = 2 * 1024 * 1024 * 1024;
const bad = (msg: string) => new Fail('bad_request', 400, msg);

/** Compiled baseline minimum CLI versions for subscription isolation gates:
 * each kind's oneShot (shared/agents/kinds.ts), as DEFAULT_SUBSCRIPTION_GATE
 * in features/ai/providers/subscription-runner.ts reads it; an opt_in tier is not verified. */
export const COMPILED_SUBSCRIPTION_GATES: Readonly<Record<string, { readonly minVersion?: string; readonly verified?: boolean }>> =
  Object.freeze(
    Object.fromEntries(
      oneShots().map(([kind, o]) => [
        kind,
        Object.freeze({ ...(o.minVersion ? { minVersion: o.minVersion } : {}), verified: o.isolation !== 'opt_in' }),
      ]),
    ),
  );

/** Summarizes a subscription gate table into a concise version label (e.g. `claude>=2.1.0, codex>=0.172.0`). */
export function summarizeSubscriptionGates(
  gates: Readonly<Record<string, { readonly minVersion?: string; readonly verified?: boolean }>>,
): string {
  const parts: string[] = [];
  for (const [k, g] of Object.entries(gates).sort(([a], [b]) => a.localeCompare(b))) {
    const compiledVerified = COMPILED_SUBSCRIPTION_GATES[k]?.verified;
    if (g.verified === false && compiledVerified !== false) {
      parts.push(`${k}:off`);
    } else if (g.verified === true && compiledVerified === false) {
      parts.push(g.minVersion ? `${k}:on(>=${g.minVersion})` : `${k}:on`);
    } else if (g.minVersion) {
      parts.push(`${k}>=${g.minVersion}`);
    }
  }
  return parts.length > 0 ? parts.join(', ') : 'default';
}

// Hash the parsed schema in its declared field order. A file pin may instead
// identify the exact bytes on disk, including whitespace and object key order.
function catalogContentSha256(models: readonly CatalogModel[]): string {
  return createHash('sha256').update(JSON.stringify(models)).digest('hex');
}

const compiledCatalogSha256 = catalogContentSha256(validateCatalogModels(MODEL_CATALOG));

export function compiledModelCatalogVersion(): { version: string; sha256: string } {
  const h = compiledCatalogSha256;
  return { version: `abi-${RUNTIME_ABI_VERSION}-${h.slice(0, 8)}`, sha256: h };
}

function validateSha256Map(map: Readonly<Record<string, string>>, label: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(map)) {
    if (!isSafeFilename(k)) throw bad(`${label}: unsafe filename ${JSON.stringify(k)}`);
    if (!isValidSha256(v)) throw bad(`${label}[${k}]: must be a 64-character lowercase hex sha256`);
    out[k] = v;
  }
  return out;
}

function validateGates(gates: Readonly<Record<string, SubscriptionGatePin>>): Record<string, SubscriptionGatePin> {
  const out: Record<string, SubscriptionGatePin> = {};
  for (const [kind, gate] of Object.entries(gates)) {
    if (!SAFE_KEY_RE.test(kind)) throw bad(`gates: invalid agent kind ${JSON.stringify(kind)}`);
    if (gate.minVersion !== undefined && !isValidSemver(gate.minVersion)) {
      throw bad(`gates[${kind}].minVersion must be a valid semver string`);
    }
    if (gate.verified !== undefined && typeof gate.verified !== 'boolean') {
      throw bad(`gates[${kind}].verified must be a boolean`);
    }
    out[kind] = {
      ...(gate.minVersion !== undefined ? { minVersion: gate.minVersion } : {}),
      ...(gate.verified !== undefined ? { verified: gate.verified } : {}),
    };
  }
  return out;
}

function validateRuntimeArtifacts(artifacts: Readonly<Record<string, AiRuntimeArtifactPin>>): Record<string, AiRuntimeArtifactPin> {
  const out: Record<string, AiRuntimeArtifactPin> = {};
  for (const [plat, art] of Object.entries(artifacts)) {
    if (!SAFE_KEY_RE.test(plat)) throw bad(`artifacts: invalid platform ${JSON.stringify(plat)}`);
    if (!isSafeFilename(art.name)) throw bad(`artifacts[${plat}].name: unsafe filename`);
    if (!isValidSha256(art.sha256)) throw bad(`artifacts[${plat}].sha256 must be a 64-character lowercase hex sha256`);
    if (!Number.isSafeInteger(art.sizeBytes) || art.sizeBytes <= 0 || art.sizeBytes > MAX_ARTIFACT_BYTES) {
      throw bad(`artifacts[${plat}].sizeBytes must be a positive integer`);
    }
    out[plat] = { name: art.name, sha256: art.sha256, sizeBytes: art.sizeBytes };
  }
  return out;
}

function filesWithEntry(entry: string, explicitFiles?: readonly string[]): readonly string[] {
  if (explicitFiles) {
    return explicitFiles.includes(entry) ? Object.freeze([...explicitFiles]) : Object.freeze([...explicitFiles, entry]);
  }
  return CLAUDE_SDK.files.includes(entry) ? CLAUDE_SDK.files : Object.freeze([...CLAUDE_SDK.files, entry]);
}

function buildDoctorItem(o: {
  id: ManagedDepId;
  compiledVersion: string;
  manifestVersion: string | null;
  override: DepOverrideRecord | undefined;
  manifestActive: boolean;
  degraded?: boolean;
}): ManagedDepDoctorItem {
  const overrideVersion = o.override ? o.override.version : null;
  let source: PinSource = 'compiled';
  let effectiveVersion = o.compiledVersion;
  if (o.manifestActive && o.manifestVersion !== null) {
    source = 'manifest';
    effectiveVersion = o.manifestVersion;
  }
  if (overrideVersion !== null) {
    source = 'override';
    effectiveVersion = overrideVersion;
  }

  let status: DepHealthStatus = 'ok';
  if (o.degraded) {
    status = 'degraded';
  } else if (source === 'override' && !o.override?.update) {
    status = 'overridden';
  } else if (o.manifestVersion !== null && o.manifestVersion !== effectiveVersion) {
    status = 'update_available';
  }

  return {
    id: o.id,
    compiledVersion: o.compiledVersion,
    manifestVersion: o.manifestVersion,
    overrideVersion,
    effectiveVersion,
    source,
    status,
    ...(o.override
      ? {
          override: {
            pinnedAt: o.override.pinnedAt,
            pinnedBy: o.override.pinnedBy,
            ...(o.override.reason ? { reason: o.override.reason } : {}),
            ...(o.override.update ? { update: true as const } : {}),
            hasPrevious: Boolean(o.override.previous),
          },
        }
      : {}),
  };
}

/** The choice, unless it is an update the build has caught up with. */
const liveUpdate = (o: DepOverrideRecord | undefined) => (o?.update && !isSdkUpdate(o.version, CLAUDE_SDK.version) ? undefined : o);

export const claudeSdkDescriptor: DependencyDescriptor<NpmTarball, 'claude-agent-sdk', EffectiveDepStatusMap['claude-agent-sdk']> = {
  id: 'claude-agent-sdk',
  bundled: () => CLAUDE_SDK,
  schema: npmTarballPinSchema,
  validateCompat(input, meta) {
    if (!input.version || !isValidSemver(input.version)) {
      throw bad('claude-agent-sdk override requires a valid semver version');
    }
    if (!input.integrity || !isValidSha512Sri(input.integrity)) {
      throw bad('claude-agent-sdk override requires a valid sha512-<base64> integrity digest');
    }
    if (!input.entrySha256 || !isValidSha256(input.entrySha256)) {
      throw bad('claude-agent-sdk override requires a valid 64-character lowercase hex entrySha256');
    }
    const file = input.file ?? `claude-agent-sdk-${input.version}.tgz`;
    if (!isSafeFilename(file)) throw bad('claude-agent-sdk override file is not a safe filename');
    const entry = input.entry ?? 'sdk.mjs';
    if (!isSafeFilename(entry)) throw bad('claude-agent-sdk override entry is not a safe filename');
    return {
      ...meta,
      version: input.version,
      file,
      integrity: input.integrity,
      entry,
      entrySha256: input.entrySha256,
      ...(input.update ? { update: true as const } : {}),
    };
  },
  resolve({ manifest, override: chosen }) {
    const override = liveUpdate(chosen);
    if (override && override.integrity && override.entrySha256) {
      const entry = override.entry ?? CLAUDE_SDK.entry;
      return {
        source: 'override',
        pin: Object.freeze({
          name: CLAUDE_SDK.name,
          version: override.version,
          file: override.file ?? `claude-agent-sdk-${override.version}.tgz`,
          integrity: override.integrity,
          entry,
          entrySha256: override.entrySha256,
          files: filesWithEntry(entry),
        }),
      };
    }
    const m = manifest?.artifacts['claude-agent-sdk'];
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
  },
  statusView({ pin, source }) {
    return {
      version: pin.version,
      file: pin.file,
      integrity: pin.integrity,
      entrySha256: pin.entrySha256,
      source,
    };
  },
  doctor({ manifest, manifestActive, override: chosen, machineSdks }) {
    const override = liveUpdate(chosen);
    return buildDoctorItem({
      id: 'claude-agent-sdk',
      compiledVersion: CLAUDE_SDK.version,
      manifestVersion: manifest?.artifacts['claude-agent-sdk']?.version ?? null,
      override,
      manifestActive,
      degraded: machineSdks.some((s) => s.state === 'failed'),
    });
  },
  keepArtifacts: (pin) => [`claude-agent-sdk/${pin.file}`, pin.file],
};

export const subscriptionGatesDescriptor: DependencyDescriptor<
  Readonly<Record<string, SubscriptionGatePin>>,
  'subscription-gates',
  EffectiveDepStatusMap['subscription-gates']
> = {
  id: 'subscription-gates',
  bundled: () => COMPILED_SUBSCRIPTION_GATES,
  schema: subscriptionGatesPinSchema,
  validateCompat(input, meta) {
    if (input.minVersion !== undefined && !isValidSemver(input.minVersion)) {
      throw bad('subscription-gates override minVersion must be a valid semver string');
    }
    const gates = input.gates ? validateGates(input.gates) : undefined;
    if (!input.minVersion && (!gates || Object.keys(gates).length === 0)) {
      throw bad('subscription-gates override requires minVersion or a non-empty gates map');
    }
    const version = input.version ?? input.minVersion ?? 'custom';
    if (!isValidVersionTag(version)) throw bad('subscription-gates override version is invalid');
    return {
      ...meta,
      version,
      ...(input.minVersion ? { minVersion: input.minVersion } : {}),
      ...(gates ? { gates } : {}),
    };
  },
  resolve({ manifest, override }) {
    const merged: Record<string, SubscriptionGatePin> = {};
    for (const [k, v] of Object.entries(COMPILED_SUBSCRIPTION_GATES)) merged[k] = { ...v };
    let source: PinSource = 'compiled';

    const m = manifest?.artifacts['subscription-gates'];
    if (m) {
      source = 'manifest';
      for (const [k, v] of Object.entries(m)) merged[k] = { ...merged[k], ...v };
    }
    if (override) {
      source = 'override';
      if (override.minVersion) merged.claude = { ...merged.claude, minVersion: override.minVersion };
      if (override.gates) {
        for (const [k, v] of Object.entries(override.gates)) merged[k] = { ...merged[k], ...v };
      }
    }
    return { pin: merged, source };
  },
  statusView({ pin, source }) {
    return {
      version: summarizeSubscriptionGates(pin),
      gates: pin,
      source,
    };
  },
  doctor({ manifest, manifestActive, override }) {
    const mergedManifestGates = (() => {
      const mg = manifest?.artifacts['subscription-gates'];
      if (!mg) return undefined;
      const merged: Record<string, { readonly minVersion?: string; readonly verified?: boolean }> = {};
      for (const [k, v] of Object.entries(COMPILED_SUBSCRIPTION_GATES)) merged[k] = { ...v };
      for (const [k, v] of Object.entries(mg)) merged[k] = { ...merged[k], ...v };
      return merged;
    })();
    const manifestVersion = mergedManifestGates ? summarizeSubscriptionGates(mergedManifestGates) : null;
    const mergedOverrideGates = (() => {
      if (!override) return undefined;
      const merged: Record<string, { readonly minVersion?: string; readonly verified?: boolean }> = {};
      const base = manifestActive && mergedManifestGates ? mergedManifestGates : COMPILED_SUBSCRIPTION_GATES;
      for (const [k, v] of Object.entries(base)) merged[k] = { ...v };
      if (override.minVersion) merged.claude = { ...merged.claude, minVersion: override.minVersion };
      if (override.gates) {
        for (const [k, v] of Object.entries(override.gates)) merged[k] = { ...merged[k], ...v };
      }
      return merged;
    })();
    const overrideForDisplay: DepOverrideRecord | undefined = override
      ? {
          ...override,
          version: mergedOverrideGates ? summarizeSubscriptionGates(mergedOverrideGates) : override.version,
        }
      : undefined;
    return buildDoctorItem({
      id: 'subscription-gates',
      compiledVersion: summarizeSubscriptionGates(COMPILED_SUBSCRIPTION_GATES),
      manifestVersion,
      override: overrideForDisplay,
      manifestActive,
    });
  },
};

export const codeServerDescriptor: DependencyDescriptor<EffectiveCodeServerPin, 'code-server', EffectiveDepStatusMap['code-server']> = {
  id: 'code-server',
  bundled: () => ({ version: CODE_SERVER_DEFAULT_VERSION, sha256: CODE_SERVER_PINNED, source: 'compiled' }),
  schema: codeServerPinSchema,
  validateCompat(input, meta) {
    if (!input.version || !isValidSemver(input.version)) {
      throw bad('code-server override requires a valid semver version');
    }
    if (input.sha256 !== undefined && !isValidSha256(input.sha256)) {
      throw bad('code-server override sha256 must be a 64-character lowercase hex digest');
    }
    const sha256ByFile = input.sha256ByFile ? validateSha256Map(input.sha256ByFile, 'sha256ByFile') : undefined;
    return {
      ...meta,
      version: input.version,
      ...(input.sha256 ? { sha256: input.sha256 } : {}),
      ...(sha256ByFile ? { sha256ByFile } : {}),
    };
  },
  resolve({ manifest, override }) {
    if (override) {
      const basePinned: Record<string, string> = {};
      for (const [file, digest] of Object.entries(CODE_SERVER_PINNED)) {
        // When a single-archive sha256 override is set, omit compiled release tarball
        // digests so fallbackSha256 is not shadowed (including for DEFAULT_VERSION);
        // keep extension VSIX digests intact.
        if (override.sha256 && file.startsWith('code-server-') && file.endsWith('.tar.gz')) continue;
        basePinned[file] = digest;
      }
      const sha256: Record<string, string> = { ...basePinned, ...(override.sha256ByFile ?? {}) };
      const pin: EffectiveCodeServerPin = {
        version: override.version,
        sha256,
        ...(override.sha256 ? { fallbackSha256: override.sha256 } : {}),
        source: 'override',
      };
      return { source: 'override', pin };
    }
    const m = manifest?.artifacts['code-server'];
    if (m) {
      const pin: EffectiveCodeServerPin = {
        version: m.version,
        sha256: { ...CODE_SERVER_PINNED, ...(m.sha256 ?? {}) },
        source: 'manifest',
      };
      return { source: 'manifest', pin };
    }
    return { source: 'compiled', pin: codeServerDescriptor.bundled() };
  },
  statusView({ pin, source }) {
    return { version: pin.version, source };
  },
  doctor({ manifest, manifestActive, override }) {
    return buildDoctorItem({
      id: 'code-server',
      compiledVersion: CODE_SERVER_DEFAULT_VERSION,
      manifestVersion: manifest?.artifacts['code-server']?.version ?? null,
      override,
      manifestActive,
    });
  },
};

export const aiRuntimeDescriptor: DependencyDescriptor<AiRuntimeRelease, 'ai-runtime', EffectiveDepStatusMap['ai-runtime']> = {
  id: 'ai-runtime',
  bundled: () => AI_RUNTIME,
  schema: aiRuntimePinSchema,
  validateCompat(input, meta) {
    if (!input.version || !isValidSemver(input.version)) {
      throw bad('ai-runtime override requires a valid semver version');
    }
    if (input.sha256 !== undefined && !isValidSha256(input.sha256)) {
      throw bad('ai-runtime override sha256 must be a 64-character lowercase hex digest');
    }
    const artifacts = input.artifacts ? validateRuntimeArtifacts(input.artifacts) : undefined;
    return {
      ...meta,
      version: input.version,
      ...(input.sha256 ? { sha256: input.sha256 } : {}),
      ...(artifacts ? { artifacts } : {}),
    };
  },
  resolve({ manifest, override }) {
    if (override) {
      let artifacts: Readonly<Record<string, AiRuntimeArtifact>>;
      if (override.artifacts) {
        artifacts = override.artifacts;
      } else if (override.sha256) {
        const plat = detectHostAiRuntimePlatform();
        artifacts = plat ? { [plat]: { name: aiRuntimeDefaultArchiveName(plat), sha256: override.sha256 } } : {};
      } else if (override.version === AI_RUNTIME.version) {
        artifacts = AI_RUNTIME.artifacts;
      } else {
        // Never pair a new runtime version with compiled v0.1.0 checksums.
        artifacts = {};
      }
      return {
        source: 'override',
        pin: {
          repo: AI_RUNTIME.repo,
          version: override.version,
          artifacts,
        },
      };
    }
    const m = manifest?.artifacts['ai-runtime'];
    if (m) {
      return {
        source: 'manifest',
        pin: {
          repo: AI_RUNTIME.repo,
          version: m.version,
          artifacts: m.artifacts,
        },
      };
    }
    return { source: 'compiled', pin: AI_RUNTIME };
  },
  statusView({ pin, source }) {
    return { version: pin.version, source };
  },
  doctor({ manifest, manifestActive, override }) {
    return buildDoctorItem({
      id: 'ai-runtime',
      compiledVersion: AI_RUNTIME.version,
      manifestVersion: manifest?.artifacts['ai-runtime']?.version ?? null,
      override,
      manifestActive,
    });
  },
  keepArtifacts: (pin) => Object.values(pin.artifacts).flatMap((a) => [`ai-runtime/${a.name}`, a.name]),
};

export const jsRuntimeDescriptor: DependencyDescriptor<JsRuntimeRelease, 'js-runtime', EffectiveDepStatusMap['js-runtime']> = {
  id: 'js-runtime',
  bundled: () => JS_RUNTIME,
  schema: jsRuntimePinSchema,
  validateCompat(input, meta) {
    if (!input.version || !isValidSemver(input.version)) {
      throw bad('js-runtime override requires a valid semver version');
    }
    if (input.sha256 !== undefined && !isValidSha256(input.sha256)) {
      throw bad('js-runtime override sha256 must be a 64-character lowercase hex digest');
    }
    const artifacts = input.artifacts ? validateRuntimeArtifacts(input.artifacts) : undefined;
    return {
      ...meta,
      version: input.version,
      ...(input.sha256 ? { sha256: input.sha256 } : {}),
      ...(artifacts ? { artifacts } : {}),
    };
  },
  resolve({ manifest, override }) {
    if (override) {
      let artifacts: Readonly<Record<string, JsRuntimeArtifact>>;
      if (override.artifacts) {
        artifacts = override.artifacts;
      } else if (override.sha256) {
        const plat = detectHostJsRuntimePlatform();
        artifacts = plat ? { [plat]: { name: jsRuntimeDefaultArchiveName(plat), sha256: override.sha256 } } : {};
      } else if (override.version === JS_RUNTIME.version) {
        artifacts = JS_RUNTIME.artifacts;
      } else {
        // Never pair a new runtime version with compiled digests of another version.
        artifacts = {};
      }
      return {
        source: 'override',
        pin: {
          version: override.version,
          urlTemplate: JS_RUNTIME.urlTemplate,
          artifacts,
        },
      };
    }
    const m = manifest?.artifacts['js-runtime'];
    if (m) {
      return {
        source: 'manifest',
        pin: {
          version: m.version,
          urlTemplate: JS_RUNTIME.urlTemplate,
          artifacts: m.artifacts,
        },
      };
    }
    return { source: 'compiled', pin: JS_RUNTIME };
  },
  statusView({ pin, source }) {
    return { version: pin.version, source };
  },
  doctor({ manifest, manifestActive, override }) {
    return buildDoctorItem({
      id: 'js-runtime',
      compiledVersion: JS_RUNTIME.version,
      manifestVersion: manifest?.artifacts['js-runtime']?.version ?? null,
      override,
      manifestActive,
    });
  },
  keepArtifacts: (pin) => Object.values(pin.artifacts).flatMap((a) => [`js-runtime/${a.name}`, a.name]),
};

export const modelCatalogDescriptor: DependencyDescriptor<
  EffectiveModelCatalogPin,
  'model-catalog',
  EffectiveDepStatusMap['model-catalog']
> = {
  id: 'model-catalog',
  bundled: () => {
    const compiled = compiledModelCatalogVersion();
    return { version: compiled.version, sha256: compiled.sha256, models: MODEL_CATALOG, source: 'compiled' };
  },
  schema: modelCatalogPinSchema,
  validateCompat(input, meta) {
    if (!input.version || !isValidVersionTag(input.version)) {
      throw bad('model-catalog override requires a valid version');
    }
    if (input.sha256 !== undefined && !isValidSha256(input.sha256)) {
      throw bad('model-catalog override sha256 must be a 64-character lowercase hex digest');
    }
    let models: readonly CatalogModel[] | undefined;
    if (input.models !== undefined) {
      try {
        models = validateCatalogModels(input.models);
      } catch (e) {
        throw bad((e as Error).message);
      }
    }
    return {
      ...meta,
      version: input.version,
      ...(input.sha256 ? { sha256: input.sha256 } : {}),
      ...(models ? { models } : {}),
    };
  },
  resolve({ manifest, override, loadCachedCatalog }) {
    const selected = override ?? manifest?.artifacts['model-catalog'];
    if (selected) {
      const models = selected.models ?? (selected.sha256 ? loadCachedCatalog?.(selected.version, selected.sha256) : undefined);
      if (models) {
        const source = override ? 'override' : 'manifest';
        const sha256 = selected.sha256 ?? catalogContentSha256(models);
        return { source, pin: { version: selected.version, sha256, models, source } };
      }
    }
    return { source: 'compiled', pin: modelCatalogDescriptor.bundled() };
  },
  statusView({ pin, source }) {
    const contentSha256 = source === 'compiled' ? compiledCatalogSha256 : catalogContentSha256(pin.models);
    return { version: pin.version, sha256: pin.sha256, contentSha256, source };
  },
  doctor({ manifest, manifestActive, override, loadCachedCatalog }) {
    const item = buildDoctorItem({
      id: 'model-catalog',
      compiledVersion: compiledModelCatalogVersion().version,
      manifestVersion: manifest?.artifacts['model-catalog']?.version ?? null,
      override,
      manifestActive,
    });
    if (item.source === 'compiled') return item;
    const { source } = modelCatalogDescriptor.resolve({ manifest: manifestActive ? manifest : undefined, override, loadCachedCatalog });
    return source === 'compiled' ? { ...item, source, status: 'degraded', effectiveVersion: item.compiledVersion } : item;
  },
  keepArtifacts: (pin) => [`model-catalog/${pin.version}.json`],
};

/** Ordered registry of all managed dependency descriptors. */
export const DEPENDENCY_DESCRIPTORS = [
  claudeSdkDescriptor,
  subscriptionGatesDescriptor,
  codeServerDescriptor,
  aiRuntimeDescriptor,
  jsRuntimeDescriptor,
  modelCatalogDescriptor,
] as const;

/** Typed lookup map of descriptors keyed by ManagedDepId. */
export const DEPENDENCY_DESCRIPTOR_MAP: {
  readonly [K in ManagedDepId]: DependencyDescriptor<ManagedDepPinMap[K], K, EffectiveDepStatusMap[K]>;
} = {
  'claude-agent-sdk': claudeSdkDescriptor,
  'subscription-gates': subscriptionGatesDescriptor,
  'code-server': codeServerDescriptor,
  'ai-runtime': aiRuntimeDescriptor,
  'js-runtime': jsRuntimeDescriptor,
  'model-catalog': modelCatalogDescriptor,
};
