import { pluginShortcuts, type Shortcut, type Section } from '../config/keybindings/core.ts';
import { inUiOrder } from '../../../packages/hub-contract/src/plugins.ts';
import { accepts, uiRequirements } from '#shared/plugins/dependencies.ts';
import { encodeCatalog } from '#shared/plugins/machine.ts';
import type { Distribution } from '#shared/plugins/archive.ts';
import { enableSetting } from '../config/toggles.ts';
import { hubModules, pluginSettingKeys } from '../config/modules.ts';
import { collectCapabilities, coreCapabilities, pluginCapabilities } from '../hublink/capabilities.ts';
import type { Http } from '../http/app.ts';
import type { Declarations } from './declarations.ts';
import type { Kernel } from './host.ts';
import { activationLevels, type Entry } from './manifest.ts';
import { hubManifest, pluginId } from '#shared/plugins/manifest.ts';
import { installPages, type PageSlot } from './pages.ts';
import { checkClaims } from './routes.ts';
import type { ExtensionHostProvider } from './extensions/contract.ts';
import type { Context } from './runtime.ts';

export interface Metadata {
  readonly manifest: Entry & { hub: NonNullable<Entry['hub']> };
  declarations(): Declarations;
  machines?: import('./machines.ts').MachineEntry['machines'];
}
export interface CorePlugin extends Metadata {
  readonly distribution?: Distribution;
  load(): Promise<{ activate(context: Context): void | Promise<void> }>;
}

// An implementation key is resolved only by the host's trusted module
// registry. It is independent of the plugin id so updates can swap code.
export type ExtensionSource = string | Distribution;
export type CatalogEntry = CorePlugin | (Metadata & { readonly extension: ExtensionSource });

type RemovedSettings = ReadonlyMap<string, readonly string[]>;

export interface CatalogChange {
  /** Names retained across restarts, supplied when restoring the catalog. */
  readonly removedSettings?: RemovedSettings;
  /** Revocation also withdraws reload-only code before accepting further calls. */
  readonly immediate?: boolean;
  readonly remove?: readonly string[];
  readonly add?: readonly CatalogEntry[];
}

export type Resolved = Pick<Metadata, 'manifest'> & {
  readonly info: Declarations;
  readonly implementation: Pick<CorePlugin, 'load' | 'distribution'> | { readonly extension: ExtensionSource };
};

export function distributionOf(entry: Resolved | undefined) {
  const source = entry?.implementation;
  if (source && 'load' in source) return source.distribution;
  if (source && 'extension' in source && typeof source.extension !== 'string') return source.extension;
}

export function resolveEntry(entry: CatalogEntry): Resolved {
  const { manifest } = entry;
  const { id, hub } = manifest;
  pluginId.parse(id);
  hubManifest.parse(hub);
  const info = entry.declarations();
  if (info.id !== id) throw Error('inconsistent plugin declaration: ' + id);
  if ('extension' in entry !== (hub.host === 'extension')) throw Error('inconsistent plugin host: ' + id);
  if (info.machineProtocol && info.machineProtocol.id !== id) throw Error('inconsistent machine protocol: ' + id);
  if (
    'extension' in entry &&
    (hub.provides?.length ||
      info.agentOps?.length ||
      info.forward ||
      info.routes.some((route) => route.kind !== 'http' || route.retiresMachine || route.workbench))
  )
    throw Error('unsupported extension binding: ' + id);
  if (typeof hub.toggle === 'string') {
    const d = info.settings?.settings?.[hub.toggle];
    if (d?.type !== 'bool' || d.owner !== 'backend' || d.scope !== 'app') throw Error('invalid hub toggle: ' + id);
  }
  return {
    manifest,
    info: { ...info, toggle: hub.toggle, defaultOff: hub.defaultOff },
    implementation: 'extension' in entry ? { extension: entry.extension } : { load: () => entry.load(), distribution: entry.distribution },
  };
}

/** The effective catalog owns all reservations, including disabled entries.
 * Building another one never runs plugin code beyond its declarations. */
export function catalogOf(byId: ReadonlyMap<string, Resolved>, removedSettings: RemovedSettings = new Map()) {
  const levels: readonly (readonly Resolved[])[] = activationLevels(
    [...byId.values()].map((e) => e.manifest),
    { allowMissing: true },
  ).map((level) => level.map((m) => byId.get(m.id)!));
  const entries = levels.flat();
  // Admission must work even if all currently disabled plugins are
  // later enabled together, before any code or store changes hands.
  const packages = entries.map(distributionOf).filter((d): d is Distribution => !!d);
  inUiOrder(
    packages.map((d) => d.manifest),
    (m) => ({ uiRequires: uiRequirements(m) }),
    true,
  );
  for (const { manifest } of packages) {
    for (const [id, range] of Object.entries(manifest.dependencies ?? {})) {
      const provider = byId.get(id);
      if (provider && !accepts(range, distributionOf(provider)?.manifest.version))
        throw Error('incompatible plugin dependency: ' + manifest.id + ' -> ' + id + '@' + range);
    }
  }
  const machinePackages = packages.filter((d) => d.modules.machine);
  if (machinePackages.length) encodeCatalog('0'.repeat(64), machinePackages);
  const groups = [coreCapabilities, ...entries.map(({ info }) => pluginCapabilities(info))];
  const capabilities = collectCapabilities(groups);
  const ui = new Map<string, { id: string; when: string }>();
  const switches = new Map<string, string>();
  const dependents = new Map<string, string[]>();
  const agents = new Map<string, string>();
  const values = new Map<string, Map<string, unknown>>();
  let forward: string | undefined;
  for (const { info, manifest } of entries) {
    const { id } = info;
    for (const provider of manifest.hub.requires ?? []) {
      const users = dependents.get(provider) ?? [];
      users.push(id);
      dependents.set(provider, users);
    }
    for (const [key, when] of Object.entries(info.uiCapabilities ?? {})) {
      if (ui.has(key)) throw Error('duplicate UI capability: ' + key);
      ui.set(key, { id, when });
    }
    for (const op of info.agentOps ?? []) {
      if (agents.has(op)) throw Error('duplicate agent op: ' + op);
      agents.set(op, id);
    }
    if (info.forward) {
      if (forward) throw Error('duplicate forward');
      forward = id;
    }
    const key = enableSetting(info);
    if (key) {
      if (switches.has(key)) throw Error('duplicate plugin switch: ' + key);
      switches.set(key, id);
    }
    for (const row of info.catalog ?? []) {
      const point = row.point.id;
      if (!point.startsWith(row.point.pluginId + '.')) throw Error('invalid catalog point: ' + point);
      const group = values.get(point) ?? new Map<string, unknown>();
      for (const value of row.values) {
        if (!value.id || group.has(value.id)) throw Error('duplicate catalog value: ' + point + '/' + value.id);
        group.set(value.id, value);
      }
      values.set(point, group);
    }
  }
  const shortcuts: Shortcut[] = [];
  const sections: Section[] = [];
  for (const entry of entries) {
    const pkg = distributionOf(entry)?.manifest;
    const contributions = pkg?.contributes;
    for (const cap of contributions?.capabilities ?? []) {
      if (groups.filter((other) => other.includes(cap)).length > 1) throw Error('reserved capability: ' + cap);
    }
    if (!pkg) continue;
    if (pkg.shortcutSection) sections.push(pkg.shortcutSection);
    const keys = (contributions?.commands ?? []).map((c) => c.id);
    if (pkg?.panel) keys.push('view.panel.' + pkg.id);
    shortcuts.push(...pluginShortcuts(pkg.id, pkg.shortcuts ?? [], keys, pkg.shortcutSection));
  }
  return { entries, levels, byId, removedSettings, capabilities, ui, switches, dependents, agents, forward, values, shortcuts, sections };
}

export type Catalog = ReturnType<typeof catalogOf>;

// A required service may be held directly by its consumer. Stop the
// entire affected chain in reverse activation order before rebinding.
export function retirementOrder(current: Catalog, leaving: Iterable<string>) {
  const affected = new Set(leaving);
  const order: string[] = [];
  for (const {
    manifest: { id, hub },
  } of current.entries) {
    if (!affected.has(id) && !hub.requires?.some((dep) => affected.has(dep))) continue;
    affected.add(id);
    order.push(id);
  }
  return order.reverse();
}

// Always validate the result of the entire delta. A replacement consumes
// the id once, exactly as if its removal and addition arrived together.
export function planChange(
  current: Catalog,
  pending: Catalog | undefined,
  { add = [], remove = [], removedSettings }: CatalogChange,
  defer: (entry: Resolved) => boolean,
) {
  const live = new Map(current.byId);
  const target = new Map((pending ?? current).byId);
  const removed = new Set<string>();
  const deferred = new Set<string>();
  for (const id of remove) {
    const entry = current.byId.get(id);
    if (!entry || removed.has(id)) throw Error('unknown or duplicate plugin removal: ' + id);
    removed.add(id);
    if (defer(entry)) deferred.add(id);
    target.delete(id);
  }
  // Removing a batch together keeps its providers available until the last
  // reload-only consumer releases them. Never leave half a batch running.
  if (!add.length && deferred.size) for (const id of removed) deferred.add(id);
  for (const id of removed) if (!deferred.has(id)) live.delete(id);
  for (const input of add) {
    const { id } = input.manifest;
    if (target.has(id) || (current.byId.has(id) && !removed.has(id))) throw Error('duplicate hub plugin: ' + id);
    const entry = resolveEntry(input);
    target.set(id, entry);
    if (!deferred.has(id)) live.set(id, entry);
  }
  const changed = (a: ReadonlyMap<string, Resolved>, b: ReadonlyMap<string, Resolved>) =>
    a.size !== b.size || [...a].some(([id, entry]) => b.get(id) !== entry);
  // Keep the names with their catalog. A deferred uninstall leaves its
  // settings active, and a failed installation restores the previous owners.
  function build(entries: Map<string, Resolved>) {
    const absent = new Map(removedSettings ?? current.removedSettings);
    for (const [id, entry] of current.byId) if (!entries.has(id)) absent.set(id, pluginSettingKeys(entry.info));
    for (const id of entries.keys()) absent.delete(id);
    return catalogOf(entries, absent);
  }
  const effective = removedSettings || changed(live, current.byId) ? build(live) : current;
  const next = !changed(live, target) ? undefined : pending && !changed(pending.byId, target) ? pending : build(target);
  const retire = retirementOrder(
    current,
    [...removed].filter((id) => !deferred.has(id)),
  );
  return { effective, next, retire };
}

export function prepareCatalog(
  catalog: Catalog,
  kernel: Pick<Kernel, 'settings' | 'keybindings'> & Record<'pages' | 'uiPages', Pick<Kernel['pages'], 'prepareRoutes'>>,
  current: (id: string) => PageSlot,
  http?: Pick<Http, 'hostRoutes'>,
  host?: ExtensionHostProvider,
) {
  for (const { implementation, manifest } of catalog.entries) {
    if (!('extension' in implementation)) continue;
    const program = implementation.extension;
    if (
      typeof program === 'string'
        ? !host?.supports(program, manifest.id)
        : program.manifest.id !== manifest.id || (!host && program.modules.hub)
    )
      throw Error('unavailable extension: ' + manifest.id);
  }
  const declarations = catalog.entries.map((e) => e.info);
  checkClaims([
    ...(http?.hostRoutes() ?? []).map((route) => ({ ...route, feature: '<host>' })),
    ...declarations.flatMap(({ id, routes }) => routes.map((route) => ({ ...route, feature: id }))),
  ]);
  const commands = kernel.keybindings?.prepareCommands(catalog.shortcuts, catalog.sections);
  const settings = kernel.settings.prepareCatalog(hubModules(declarations), new Set([...catalog.removedSettings.values()].flat()));
  const channel = (owner: 'ui' | 'backend') =>
    (owner === 'ui' ? kernel.uiPages : kernel.pages).prepareRoutes((routes) => {
      for (const info of declarations) {
        if ((info.owner ?? 'backend') === owner) installPages(routes, info.id, info, () => current(info.id));
      }
    });
  const backend = channel('backend');
  const ui = channel('ui');
  return () => {
    const notify = settings();
    const keys = commands?.();
    backend();
    ui();
    return () => {
      notify();
      keys?.();
    };
  };
}
