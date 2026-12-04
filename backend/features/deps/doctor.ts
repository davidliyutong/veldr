// Dependency Doctor: read-only status matrix across all managed external
// dependencies, Hub provider capabilities, fallback readiness, and connected
// machines' cached CLI/SDK states.
//
// CRITICAL INVARIANT (macOS Lazy Keychain):
//   buildDependencyDoctor MUST NEVER read macOS Keychain, MUST NEVER spawn
//   `agy` or any external CLI binary, and MUST NEVER perform outbound network
//   requests. It inspects in-memory state and cached metadata only.
import { createHash } from 'node:crypto';
import type { ManagedDepId, ManifestCacheState } from '#shared/artifacts/index.ts';
import { AI_RUNTIME } from '#shared/ai-runtime/manifest.ts';
import { shownURL } from '#shared/lib/urls.ts';
import type { State as MachineState } from '#kernel/machines/spec.ts';
import { MODEL_CATALOG, RUNTIME_ABI_VERSION } from '#features/ai/models/catalog.ts';
import { CLAUDE_SDK } from '#features/chat/claudesdk.ts';
import { DEFAULT_VERSION as CODE_SERVER_DEFAULT_VERSION } from '#features/vscode/artifacts.ts';
import type { DepOverrideRecord } from './overrides.ts';
import type { FallbackResolution } from './fallback.ts';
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
  readonly fallback: {
    readonly enabled: boolean;
    readonly preferred: string;
    readonly available: boolean;
    readonly recommended: string | null;
    readonly candidates: readonly string[];
    readonly outcome: string;
  };
  readonly dependencies: readonly ManagedDepDoctorItem[];
  readonly hubProviders: readonly HubProviderDoctorItem[];
  readonly machines: readonly MachineDepDoctorItem[];
}

/** Compiled baseline minimum CLI versions for subscription isolation gates
 * (Node-clean mirror of DEFAULT_SUBSCRIPTION_GATE in hosts/bun/ai-subscriptions.ts). */
export const COMPILED_SUBSCRIPTION_GATES: Readonly<Record<string, { readonly minVersion?: string; readonly verified?: boolean }>> =
  Object.freeze({
    claude: Object.freeze({ minVersion: '2.1.0', verified: true }),
    codex: Object.freeze({ minVersion: '0.172.0', verified: true }),
    kimi: Object.freeze({ verified: true }),
    grok: Object.freeze({ verified: true }),
    agy: Object.freeze({ verified: false }),
  });

/** Summarizes a subscription gate table into a concise version label (e.g. `claude>=2.1.0, codex>=0.172.0`). */
export function summarizeSubscriptionGates(
  gates: Readonly<Record<string, { readonly minVersion?: string; readonly verified?: boolean }>>,
): string {
  const parts = Object.entries(gates)
    .filter(([, g]) => Boolean(g.minVersion))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, g]) => `${k}>=${g.minVersion}`);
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
  readonly fallback: FallbackResolution;
  readonly preferredFallback: string;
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
    sdk: input.machineSdkStatus ? input.machineSdkStatus(ms.id) : { state: 'unknown' },
    clis: input.machineCliStatus ? input.machineCliStatus(ms.id) : [],
  }));

  const anySdkFailed = machineItems.some((mi) => mi.sdk.state === 'failed');

  const gatesManifestVersion = m?.artifacts['subscription-gates'] ? summarizeSubscriptionGates(m.artifacts['subscription-gates']) : null;
  const gatesOverride = input.overrides['subscription-gates'];
  const gatesOverrideForDisplay: DepOverrideRecord | undefined = gatesOverride
    ? {
        ...gatesOverride,
        version: gatesOverride.gates
          ? summarizeSubscriptionGates(gatesOverride.gates)
          : gatesOverride.minVersion
            ? `>=${gatesOverride.minVersion}`
            : gatesOverride.version,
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
    fallback: {
      enabled: input.fallback.autoFallbackEnabled,
      preferred: input.preferredFallback,
      available: input.fallback.fallbackAvailable,
      recommended: input.fallback.recommended?.id ?? null,
      candidates: input.fallback.candidates.map((c) => c.id),
      outcome: input.fallback.outcome,
    },
    dependencies,
    hubProviders: input.hubProviders,
    machines: machineItems,
  };
}
