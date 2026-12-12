// Dependency Doctor: read-only status matrix across all managed external
// dependencies, Hub provider capabilities, and connected machines' cached
// CLI/SDK states.
//
// CRITICAL INVARIANT (macOS Lazy Keychain):
//   buildDependencyDoctor MUST NEVER read macOS Keychain, MUST NEVER spawn
//   `agy` or any external CLI binary, and MUST NEVER perform outbound network
//   requests. It inspects in-memory state and cached metadata only.
import { createHash } from 'node:crypto';
import type { ManagedDepId, ManifestCacheState } from '#shared/artifacts/index.ts';
import { AI_RUNTIME } from '#shared/ai-runtime/manifest.ts';
import { oneShots } from '#shared/agents/kinds.ts';
import { shownURL } from '#shared/lib/urls.ts';
import type { State as MachineState } from '#kernel/machines/spec.ts';
import { MODEL_CATALOG, RUNTIME_ABI_VERSION } from '#features/ai/models/catalog.ts';
import { CLAUDE_SDK } from '#features/chat/claudesdk.ts';
import { DEFAULT_VERSION as CODE_SERVER_DEFAULT_VERSION } from '#features/vscode/artifacts.ts';
import type { DepOverrideRecord } from './overrides.ts';
import type { DepsChannel } from './settings.ts';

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
    readonly hasPrevious: boolean;
  };
}

export interface HubProviderDoctorItem {
  readonly id: string;
  readonly type: string;
  readonly enabled: boolean;
  readonly available: boolean;
  readonly isolation?: string;
  readonly reason?: string;
}

export interface MachineDepDoctorItem {
  readonly id: string;
  readonly label: string;
  readonly status: string;
  readonly platform?: string;
  /** The terminal service that answers: the node's own or herdr-core. */
  readonly core?: { kind: 'internal' | 'herdr-core'; version?: string };
  readonly sdk: CachedMachineSdkStatus;
  readonly clis: readonly CachedMachineCliStatus[];
}

export interface DependencyDoctorReport {
  readonly generatedAt: string;
  readonly channel: DepsChannel;
  readonly manifestUrl: string;
  readonly autoCheck: boolean;
  readonly offline: boolean;
  readonly manifest: {
    readonly seq: number;
    readonly channel: string | null;
    readonly publishedAt: string | null;
    readonly expiresAt: string | null;
    readonly checkedAt: string | null;
    readonly keyId: string | null;
    readonly active: boolean;
  };
  readonly dependencies: readonly ManagedDepDoctorItem[];
  readonly hubProviders: readonly HubProviderDoctorItem[];
  readonly machines: readonly MachineDepDoctorItem[];
}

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

/** Compiled model-catalog version identifier derived deterministically from RUNTIME_ABI_VERSION and catalog entries. */
export function compiledModelCatalogVersion(): { version: string; sha256: string } {
  const h = createHash('sha256')
    .update(JSON.stringify(MODEL_CATALOG.map((m) => ({ id: m.id, version: m.version, abi: m.abi }))))
    .digest('hex');
  return { version: `abi-${RUNTIME_ABI_VERSION}-${h.slice(0, 8)}`, sha256: h };
}

export interface BuildDoctorInput {
  readonly now: number;
  readonly channel: DepsChannel;
  readonly manifestUrl: string;
  readonly autoCheck: boolean;
  readonly offline: boolean;
  readonly manifestCache: ManifestCacheState;
  readonly manifestActive: boolean;
  readonly overrides: Readonly<Partial<Record<ManagedDepId, DepOverrideRecord>>>;
  readonly hubProviders: readonly HubProviderDoctorItem[];
  readonly machines: readonly MachineState[];
  readonly machineSdkStatus?: (machineId: string) => CachedMachineSdkStatus;
  readonly machineCliStatus?: (machineId: string) => readonly CachedMachineCliStatus[];
}

function buildDepItem(o: {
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
  } else if (source === 'override') {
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
            hasPrevious: Boolean(o.override.previous),
          },
        }
      : {}),
  };
}

/** Builds the complete read-only Dependency Doctor report across Hub & machines.
 * Zero Keychain access, zero CLI spawning, zero outbound network. */
export function buildDependencyDoctor(input: BuildDoctorInput): DependencyDoctorReport {
  const m = input.manifestCache.manifest;
  const catalog = compiledModelCatalogVersion();

  const machineItems: MachineDepDoctorItem[] = input.machines.map((ms) => ({
    id: ms.id,
    label: ms.label,
    status: ms.status,
    ...(ms.platform ? { platform: ms.platform } : {}),
    ...(ms.hc?.kind ? { core: { kind: ms.hc.kind, ...(ms.hc.version ? { version: ms.hc.version } : {}) } } : {}),
    sdk: input.machineSdkStatus ? input.machineSdkStatus(ms.id) : { state: 'unknown' },
    clis: input.machineCliStatus ? input.machineCliStatus(ms.id) : [],
  }));

  const anySdkFailed = machineItems.some((mi) => mi.sdk.state === 'failed');

  const mergedManifestGates = (() => {
    const mg = m?.artifacts['subscription-gates'];
    if (!mg) return undefined;
    const merged: Record<string, { readonly minVersion?: string; readonly verified?: boolean }> = {};
    for (const [k, v] of Object.entries(COMPILED_SUBSCRIPTION_GATES)) merged[k] = { ...v };
    for (const [k, v] of Object.entries(mg)) merged[k] = { ...merged[k], ...v };
    return merged;
  })();
  const gatesManifestVersion = mergedManifestGates ? summarizeSubscriptionGates(mergedManifestGates) : null;
  const gatesOverride = input.overrides['subscription-gates'];
  const mergedOverrideGates = (() => {
    if (!gatesOverride) return undefined;
    const merged: Record<string, { readonly minVersion?: string; readonly verified?: boolean }> = {};
    const base = input.manifestActive && mergedManifestGates ? mergedManifestGates : COMPILED_SUBSCRIPTION_GATES;
    for (const [k, v] of Object.entries(base)) merged[k] = { ...v };
    if (gatesOverride.minVersion) {
      merged.claude = { ...merged.claude, minVersion: gatesOverride.minVersion };
    }
    if (gatesOverride.gates) {
      for (const [k, v] of Object.entries(gatesOverride.gates)) merged[k] = { ...merged[k], ...v };
    }
    return merged;
  })();
  const gatesOverrideForDisplay: DepOverrideRecord | undefined = gatesOverride
    ? {
        ...gatesOverride,
        version: mergedOverrideGates ? summarizeSubscriptionGates(mergedOverrideGates) : gatesOverride.version,
      }
    : undefined;

  const dependencies: ManagedDepDoctorItem[] = [
    buildDepItem({
      id: 'claude-agent-sdk',
      compiledVersion: CLAUDE_SDK.version,
      manifestVersion: m?.artifacts['claude-agent-sdk']?.version ?? null,
      override: input.overrides['claude-agent-sdk'],
      manifestActive: input.manifestActive,
      degraded: anySdkFailed,
    }),
    buildDepItem({
      id: 'subscription-gates',
      compiledVersion: summarizeSubscriptionGates(COMPILED_SUBSCRIPTION_GATES),
      manifestVersion: gatesManifestVersion,
      override: gatesOverrideForDisplay,
      manifestActive: input.manifestActive,
    }),
    buildDepItem({
      id: 'code-server',
      compiledVersion: CODE_SERVER_DEFAULT_VERSION,
      manifestVersion: m?.artifacts['code-server']?.version ?? null,
      override: input.overrides['code-server'],
      manifestActive: input.manifestActive,
    }),
    buildDepItem({
      id: 'ai-runtime',
      compiledVersion: AI_RUNTIME.version,
      manifestVersion: m?.artifacts['ai-runtime']?.version ?? null,
      override: input.overrides['ai-runtime'],
      manifestActive: input.manifestActive,
    }),
    buildDepItem({
      id: 'model-catalog',
      compiledVersion: catalog.version,
      manifestVersion: m?.artifacts['model-catalog']?.version ?? null,
      override: input.overrides['model-catalog'],
      manifestActive: input.manifestActive,
    }),
  ];

  return {
    generatedAt: new Date(input.now).toISOString(),
    channel: input.channel,
    manifestUrl: input.manifestUrl ? shownURL(input.manifestUrl) : '',
    autoCheck: input.autoCheck,
    offline: input.offline,
    manifest: {
      seq: input.manifestCache.lastSeq,
      channel: m?.channel ?? input.manifestCache.channel ?? null,
      publishedAt: m?.publishedAt ?? null,
      expiresAt: m?.expiresAt ?? null,
      checkedAt: input.manifestCache.checkedAt ?? null,
      keyId: input.manifestCache.keyId ?? null,
      active: input.manifestActive,
    },
    dependencies,
    hubProviders: input.hubProviders,
    machines: machineItems,
  };
}
