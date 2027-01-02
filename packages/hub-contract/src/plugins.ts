export const PLUGIN_ERROR_CODES = [
  'plugin_disabled',
  'plugin_failed',
  'plugin_not_installed',
  'plugin_unavailable',
  'plugins_changed',
  'restart_pending',
] as const;
export const MACHINE_CLEANUP_CODES = ['machine_cleanup_pending', 'machine_registry_unavailable'] as const;

export type ActivationId = Readonly<{
  generation: number;
  plugin: string;
  seq: number;
}>;
export type PluginState =
  | { kind: 'off' }
  | { kind: 'blocked'; by: { plugin: string } | 'hubRestart' }
  | { kind: 'activating' | 'retiring'; activation: ActivationId }
  | { kind: 'active'; activation: ActivationId }
  | {
      kind: 'failed';
      code: 'activate_failed' | 'activate_timeout' | 'commit_invalid';
    };

export interface RestartRequest {
  readonly hubId: string;
  readonly bootId: string;
  readonly catalogRevision: number;
  readonly generation: number;
  readonly applied: Readonly<Record<string, boolean>>;
}

export interface PluginsDocument {
  readonly hubId: string;
  readonly bootId: string;
  readonly revision: number;
  readonly catalogRevision: number;
  readonly capabilities: readonly string[];
  readonly generation: number;
  readonly hubRestartRequired: boolean;
  readonly restart?: {
    id: string;
    phase: 'pending' | 'retiring' | 'activating' | 'finished';
    request: RestartRequest;
  };
  readonly plugins: readonly {
    id: string;
    reload: boolean;
    version?: string;
    digest?: string;
    requiredBy?: readonly string[];
    desired: boolean;
    applied: boolean;
    state: PluginState;
    pending?: 'remove' | 'replace';
  }[];
}

export interface LocalizedLabel {
  readonly en: string;
  readonly 'zh-CN'?: string;
}

export interface UiPlacement {
  readonly order?: number;
  readonly uiRequires?: readonly string[];
}

// Preserve declaration order, moving a dependency before its first user.
// A running catalog may only have a subset of the declarations mounted.
export function inUiOrder<T extends { readonly id: string }>(
  entries: readonly T[],
  placement: (entry: T) => UiPlacement | undefined,
  allowMissing = false,
): T[] {
  return inDependencyOrder(entries, (e) => placement(e)?.uiRequires ?? [], allowMissing, 'UI');
}

export function inDependencyOrder<T extends { readonly id: string }>(
  entries: readonly T[],
  requires: (entry: T) => readonly string[],
  allowMissing = false,
  kind = 'plugin',
): T[] {
  const byId = new Map(entries.map((e) => [e.id, e]));
  if (byId.size !== entries.length) throw Error('duplicate ' + kind + ' id');
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const result: T[] = [];
  function visit(entry: T) {
    if (visiting.has(entry.id)) throw Error('cyclic ' + kind + ' dependency: ' + entry.id);
    if (visited.has(entry.id)) return;
    visiting.add(entry.id);
    for (const id of requires(entry)) {
      const dependency = byId.get(id);
      if (dependency) visit(dependency);
      else if (!allowMissing) throw Error('unknown ' + kind + ' dependency: ' + id);
    }
    visiting.delete(entry.id);
    visited.add(entry.id);
    result.push(entry);
  }
  for (const e of entries) visit(e);
  return result;
}

export interface PanelIconData {
  readonly name: string;
  readonly size: number;
  readonly node: readonly (readonly [string, Readonly<Record<string, string>>])[];
  readonly aliases?: readonly string[];
}

/** Supplied by the device's own hub. A remote plugin document may only
 * enable a matching workspace binding, never name executable UI code. */
export interface LocalPackage {
  /** Local UI or extension registrations that must mount first. */
  readonly requires?: readonly string[];
  readonly workbench?: UiPlacement & {
    readonly shipped: boolean;
    readonly imports: readonly string[];
    /** Workbench exports evaluated at module top level for lazy manifests. */
    readonly manifestImports?: readonly string[];
    readonly mode?: 'startup' | 'resident' | 'settings' | 'lazy';
    readonly panel?: string;
    readonly panelIcon?: PanelIconData;
    readonly panelLabel?: LocalizedLabel;
    readonly editorExtensions?: readonly string[];
  };
  readonly id: string;
  readonly digest: string;
  readonly version: string;
  readonly title?: LocalizedLabel;
  readonly description?: LocalizedLabel;
  readonly commands: readonly {
    readonly id: string;
    readonly title: LocalizedLabel;
  }[];
  readonly ui: boolean;
  readonly extension: boolean;
  readonly workspace: boolean;
  readonly toggle: string | null;
}

export const localModulePath = (id: string, digest: string, side: 'ui' | 'extension' | 'desktop') =>
  '/api/ui/extensions/' + id + '/' + digest + '/' + side;

export interface UiCapabilities {
  readonly packages?: readonly LocalPackage[];
  readonly bootId: string;
  readonly revision: number;
  readonly available: Readonly<Record<string, number>>;
}

export function restartRequest({ hubId, bootId, generation, catalogRevision, plugins }: PluginsDocument): RestartRequest {
  return {
    hubId,
    bootId,
    generation,
    catalogRevision,
    applied: Object.fromEntries(plugins.filter((p) => p.reload).map((p) => [p.id, p.desired])),
  };
}

// Package management is a snapshot for the open settings page. Executable
// bytes and local approval never come from a remote status document.
export const packageRoutes = {
  workspace: '/api/plugins/packages',
  device: '/api/ui/plugin-packages',
  inspect: '/api/ui/plugin-packages/inspect',
} as const;
export const pluginEntryPoints = ['hub', 'extension', 'ui', 'machine', 'desktop'] as const;
export type PluginSide = (typeof pluginEntryPoints)[number];
export const pluginZipLimit = 32 << 20;
export const packageIssues = [
  'invalid',
  'signature',
  'signer_changed',
  'revoked',
  'unsigned',
  'incompatible',
  'reserved',
  'changed',
  'version',
  'exists',
  'missing',
  'conflict',
  'activation',
  'unavailable',
  'too_large',
  'forbidden',
  'bad_request',
  'source',
  'dependency',
  'review',
] as const;
export type PackageIssue = (typeof packageIssues)[number];
export interface PluginRequirement {
  id: string;
  version?: string;
  dependencies?: Readonly<Record<string, string>>;
}

export type DependencyProblem = { id: string; consumer: string } & (
  | {
      kind: 'missing' | 'required' | 'pending' | 'version';
      range: string;
      version?: string;
    }
  | { kind: 'cycle' | 'limit' }
);

export interface PackageSpec extends PluginRequirement {
  version: string;
  digest: string;
}
export interface PackagePreview extends PackageSpec {
  defaultOff?: boolean;
  signer: string | null;
  entries: PluginSide[];
  title?: LocalizedLabel;
}

export interface SourcePackage extends PackagePreview {
  category?: 'development' | 'monitoring' | 'documents' | 'ai';
  description?: LocalizedLabel;
  size?: number;
  source: string;
  defaultInstall: boolean;
}

export interface PluginSource {
  id: string;
  kind: 'directory' | 'registry';
  location: string;
  unavailable: boolean;
  rejected: { file: string; issue: PackageIssue }[];
  packages: (SourcePackage & { blocked?: 'version' | 'signer_changed' })[];
}

export type SourceRequest =
  { action: 'sources'; registry?: boolean } | { action: 'addSource'; directory: string } | { action: 'removeSource'; source: string };

// Leave room in the review header for the target and approval.
export const maxPackageSelection = 32;
export type PackagePick = Pick<SourcePackage, 'source' | 'digest'>;
export interface PackagePlan {
  add: (SourcePackage & { location: string })[];
  approval: string;
  disabled: string[];
}

export interface PackageApproval {
  hubId: string;
  bootId: string;
  catalogRevision: number;
  id: string;
  previous: string | null;
  pending: 'remove' | string | null;
  digest: string | null;
}
export type PackageRemoval = Pick<PackageApproval, 'id' | 'previous' | 'pending'>;
export type PackageChange = PackageApproval &
  (
    | {
        action: 'install' | 'update';
        also?: PackagePick[];
        digest: string;
        unsigned?: string;
        source?: string;
        approval?: string;
      }
    | { action: 'uninstall'; digest: null; also?: PackageRemoval[] }
  );

export interface InstalledPackage extends PluginRequirement {
  revoked?: boolean;
  source?: string;
  requiredBy?: string[];
  digest?: string;
  signer: string | null;
  shipped: boolean;
  entries: PluginSide[];
  title?: LocalizedLabel;
  state: PluginState['kind'] | 'unavailable';
  applied: boolean;
  pending?: 'replace' | 'remove';
  nextDigest?: string | null;
  nextVersion?: string | null;
  nextSigner?: string | null;
}

export type PluginNode = { id: string; label: string } & (
  | { status: 'disabled' | 'offline' }
  | {
      status: 'syncing' | 'synced' | 'retrying';
      pid?: number;
      installed: { id: string; version: string; digest: string }[];
    }
);

export interface PackageSnapshot {
  hubId: string;
  bootId: string;
  catalogRevision: number;
  hostAPI: string;
  canChange: boolean;
  headless: boolean;
  plugins: InstalledPackage[];
  processes: { id: string; host: 'hub' | 'extension'; pid: number }[];
  nodes: PluginNode[];
}
