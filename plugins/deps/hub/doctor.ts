// Dependency Doctor: read-only status matrix across all managed external
// dependencies, Hub provider capabilities, and connected machines' cached
// CLI/SDK states.
//
// CRITICAL INVARIANT (macOS Lazy Keychain):
//   buildDependencyDoctor MUST NEVER read macOS Keychain, MUST NEVER spawn
//   `agy` or any external CLI binary, and MUST NEVER perform outbound network
//   requests. It inspects in-memory state and cached metadata only.
import {
  COMPILED_SUBSCRIPTION_GATES,
  DEPENDENCY_DESCRIPTORS,
  compiledModelCatalogVersion,
  summarizeSubscriptionGates,
  type CachedMachineCliStatus,
  type CachedMachineSdkStatus,
  type DependencyResolveContext,
  type DepHealthStatus,
  type DepOverrideRecord,
  type ManagedDepDoctorItem,
  type ManagedDepId,
  type ManifestCacheState,
  type PinSource,
} from '../../../backend/plugin-api/artifacts.ts';
import { shownURL } from '../../../backend/plugin-api/network.ts';
import type { State as MachineState } from '../../../backend/plugin-api/machines.ts';
import type { DepsChannel } from './settings.ts';

export {
  COMPILED_SUBSCRIPTION_GATES,
  compiledModelCatalogVersion,
  summarizeSubscriptionGates,
  type CachedMachineCliStatus,
  type CachedMachineSdkStatus,
  type DepHealthStatus,
  type ManagedDepDoctorItem,
  type PinSource,
};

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
  readonly manifestCacheIssue?: ManifestCacheState['issue'];
  readonly overrideRevision?: string;
  readonly overridesInvalid?: boolean;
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

export interface BuildDoctorInput {
  readonly overrideRevision?: string;
  readonly overridesInvalid?: boolean;
  readonly now: number;
  readonly channel: DepsChannel;
  readonly manifestUrl: string;
  readonly autoCheck: boolean;
  readonly offline: boolean;
  readonly manifestCache: ManifestCacheState;
  readonly manifestActive: boolean;
  readonly loadCachedCatalog?: DependencyResolveContext['loadCachedCatalog'];
  readonly overrides: Readonly<Partial<Record<ManagedDepId, DepOverrideRecord>>>;
  readonly hubProviders: readonly HubProviderDoctorItem[];
  readonly machines: readonly MachineState[];
  readonly machineSdkStatus?: (machineId: string) => CachedMachineSdkStatus;
  readonly machineCliStatus?: (machineId: string) => readonly CachedMachineCliStatus[];
}

/** Builds the complete read-only Dependency Doctor report across Hub & machines.
 * Zero Keychain access, zero CLI spawning, zero outbound network. */
export function buildDependencyDoctor(input: BuildDoctorInput): DependencyDoctorReport {
  const m = input.manifestCache.manifest;

  const machineItems: MachineDepDoctorItem[] = input.machines.map((ms) => ({
    id: ms.id,
    label: ms.label,
    status: ms.status,
    ...(ms.platform ? { platform: ms.platform } : {}),
    ...(ms.hc?.kind ? { core: { kind: ms.hc.kind, ...(ms.hc.version ? { version: ms.hc.version } : {}) } } : {}),
    sdk: input.machineSdkStatus ? input.machineSdkStatus(ms.id) : { state: 'unknown' },
    clis: input.machineCliStatus ? input.machineCliStatus(ms.id) : [],
  }));

  const machineSdks = machineItems.map((mi) => mi.sdk);
  const dependencies: ManagedDepDoctorItem[] = DEPENDENCY_DESCRIPTORS.map((desc) =>
    desc.doctor({
      manifest: m,
      manifestActive: input.manifestActive,
      override: input.overrides[desc.id],
      loadCachedCatalog: input.loadCachedCatalog,
      machineSdks,
    }),
  );

  return {
    manifestCacheIssue: input.manifestCache.issue,
    overrideRevision: input.overrideRevision,
    overridesInvalid: input.overridesInvalid,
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
