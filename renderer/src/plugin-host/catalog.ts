// @state plugin-catalog | Renderer window and registration slot | install or replace a registration | publish the latest requested catalog | retire the replaced routes and loaders | Window plugin definitions
// One window owns the catalog. An installation can be superseded from a
// synchronous teardown hook, but only the latest requested catalog may start.
import { useMemo, useSyncExternalStore } from 'react';
import { create } from 'zustand';
import { inUiOrder } from '@workspace/hub-contract/plugins';
import { packageOrder } from './packageOrder.gen';
import { localParts } from '../core/hubPlugins.gen';
import { activation, bindHubPlugin, hasHubPlugin, pluginRow, useHubPlugins } from '../core/hubPlugins';
import { builtinDefaults, useSettings } from '../core/settings';
import { setPanelPlacements, useStore, type PanelPlacement } from '../state/store';
import { captureMachine } from '../state/writeContext';
import { isStandalonePage, registerStandaloneRoute } from '../platform/windowMode';
import { DisposableStore, isPluginSuspended, pluginHost, subscribeSuspendedPlugins } from './platform';
import type { CommandDef, PanelDef, PluginDef } from './api';

interface LazyLoader {
  loaded(): PluginDef | undefined;
  load(): Promise<PluginDef>;
  prepare(real: PluginDef): PluginDef;
  replay(real: PluginDef, signal: AbortSignal): void;
  discard(): void;
  reset(): void;
}
const pluginLoaders = new WeakMap<PluginDef, LazyLoader>();
export const loaderFor = (owner: PluginDef) => pluginLoaders.get(owner);

// Preparing a new stub must leave a running registration's loader alone.
export function registerPluginLoader(stub: PluginDef, loader: LazyLoader) {
  pluginLoaders.set(stub, loader);
}

export function isPluginPending(id: string): boolean {
  const p = currentPlugin(id);
  return !!p && pluginLoaders.has(p);
}

/** The UI, services and incoming messages join the same host activation. */
export async function ensurePluginLoaded(id: string): Promise<PluginDef | undefined> {
  const stub = currentPlugin(id);
  if (!stub || !pluginOn(stub)) return undefined;
  const lifetime = pluginHost.lifetime(id);
  if (!lifetime) return;
  if (!pluginLoaders.has(stub) && (!stub.activate || isStandalonePage())) return stub;
  if (!(await pluginHost.activate(id))) {
    const error = pluginHost.activationError(id, lifetime);
    if (error && pluginOn(stub)) throw error;
    return undefined;
  }
  if (pluginHost.lifetime(id) !== lifetime) return;
  const real = currentPlugin(id);
  return real && !pluginLoaders.has(real) && pluginOn(real) ? real : undefined;
}

type PanelCommand = (panel: PanelDef) => CommandDef;
interface Catalog {
  readonly mount: symbol;
  list: PluginDef[];
  readonly positions: ReadonlyMap<string, number>;
  readonly panelCommand: PanelCommand;
  readonly routes: DisposableStore;
}
type Installing = { kind: 'installing'; catalog: Catalog; next?: Catalog };
type WindowCatalog = { kind: 'ready'; catalog: Catalog } | Installing;
const emptyPanelCommand: PanelCommand = () => ({ run() {} });
let state: WindowCatalog = {
  kind: 'ready',
  catalog: { mount: Symbol(), list: [], positions: new Map(), panelCommand: emptyPanelCommand, routes: new DisposableStore() },
};

// The rendering snapshot changes only after synchronous registration finishes.
export const usePluginList = create<{ list: PluginDef[] }>(() => ({ list: state.catalog.list }));
export const catalogReady = () => state.kind === 'ready';
export const allPlugins = (): readonly PluginDef[] => state.catalog.list;
export const panelCommand = (panel: PanelDef) => state.catalog.panelCommand(panel);
export function currentPlugin(id: string) {
  const { positions, list } = state.catalog;
  const index = positions.get(id);
  return index === undefined ? undefined : list[index];
}

// Lazy activation and dev updates replace the same slot. Neither can
// publish a definition after its original owner has been replaced.
export function publishDefinition(owner: PluginDef, next: PluginDef, notify?: (owner: PluginDef) => void) {
  const { catalog } = state;
  const position = catalog.positions.get(owner.id);
  if (position === undefined || catalog.list[position] !== owner || owner.id !== next.id) return owner;
  if (hasHubPlugin(owner)) bindHubPlugin(next);
  catalog.list = catalog.list.with(position, next);
  notify?.(next);
  if (state.kind === 'ready' && state.catalog === catalog) usePluginList.setState({ list: catalog.list });
  return next;
}

export const BUILTIN_STATUS_WIDGETS = [
  { id: 'app.machines', title: 'statusbar.widget.machines' },
  { id: 'app.pane', title: 'statusbar.widget.pane' },
  { id: 'app.keyboardShortcuts', title: 'command.app.keyboardShortcuts' },
  { id: 'app.commandPalette', title: 'command.app.commandPalette' },
  { id: 'app.notifications', title: 'statusbar.widget.notifications' },
] as const;

/** The kind of pane that shows a panel of the right sidebar, which every
 * plugin with panels has: `{view: {plugin, kind: 'panel', panel}}`, panel
 * being the panel's id. The core's, so no plugin declares a view of it. */
export const PANEL_VIEW = 'panel';

// A duplicate contribution would silently change owner according to load
// order. Reject it before replacing anything, including the window routes.
export function validateCatalog(list: readonly PluginDef[]) {
  const positions = new Map<string, number>();
  const unique = (kind: string) => {
    const ids = new Set<string>();
    return (id: string) => {
      if (!id.trim() || ids.has(id)) throw Error('invalid or duplicate ' + kind + ': ' + id);
      ids.add(id);
    };
  };
  const routeId = unique('standalone route');
  const panelId = unique('panel');
  const widgetId = unique('status widget');
  for (const widget of BUILTIN_STATUS_WIDGETS) widgetId(widget.id);
  const controlKey = unique('settings control');
  const leafKind = unique('legacy leaf kind');
  const commands = new Map<string, string>();
  for (const p of list) {
    if (!/^[a-z][a-z0-9]*$/.test(p.id) || positions.has(p.id)) throw new Error('bad plugin id ' + p.id);
    positions.set(p.id, positions.size);
    for (const route of p.standaloneRoutes ?? []) routeId(route.id);
    for (const widget of p.statusItems ?? []) widgetId(widget.id);
    for (const key of Object.keys(p.settings?.controls ?? {})) controlKey(key);
    if (p.legacyLeafKind) leafKind(p.legacyLeafKind);
    if (p.paneViews && Object.hasOwn(p.paneViews, PANEL_VIEW)) throw Error('reserved pane view kind: ' + PANEL_VIEW + ' (' + p.id + ')');
    const claim = (id: string) => {
      const prior = commands.get(id);
      if (prior && prior !== p.id) throw Error('duplicate command: ' + id + ' (' + prior + ', ' + p.id + ')');
      commands.set(id, p.id);
    };
    for (const panel of p.panels ?? []) {
      panelId(panel.id);
      if (panel.command) claim(panel.command);
    }
    for (const id of Object.keys(p.commands ?? {})) claim(id);
  }
  return positions;
}

/** Validate before installing residents. The returned disposer owns just
 * this mount, even when a later mount reuses all the same definitions. */
export function prepareCatalog(definitions: readonly PluginDef[], register: (p: PluginDef) => void, command = emptyPanelCommand) {
  const list = [...definitions];
  const positions = validateCatalog(list);
  return () => {
    const catalog: Catalog = { mount: Symbol(), list, positions, panelCommand: command, routes: new DisposableStore() };
    requestCatalog(catalog, register);
    return () => {
      const owner = state.kind === 'installing' ? (state.next ?? state.catalog) : state.catalog;
      if (owner.mount === catalog.mount) prepareCatalog([], register)();
    };
  };
}

// Incremental installations retain the current window mount. A change to
// one plugin must not deactivate unrelated lazy editors or their services.
export function changeCatalog(remove: ReadonlySet<PluginDef>, add: readonly PluginDef[], register: (p: PluginDef) => void) {
  const previous = state.kind === 'installing' ? (state.next ?? state.catalog) : state.catalog;
  const entries = previous.list.filter((owner) => !remove.has(owner)).concat(add);
  const placement = new Map(packageOrder);
  for (const { id, workbench } of useHubPlugins.getState().local?.packages ?? []) {
    if (workbench) placement.set(id, workbench);
  }
  const rank = (p: PluginDef) => placement.get(p.id)?.order ?? 1000;
  entries.sort((a, b) => rank(a) - rank(b) || (a.id < b.id ? -1 : 1));
  const list = inUiOrder(entries, (e) => placement.get(e.id), true);
  const positions = validateCatalog(list);
  requestCatalog({ ...previous, list, positions, routes: new DisposableStore() }, register);
}

function requestCatalog(request: Catalog, register: (p: PluginDef) => void) {
  if (state.kind === 'installing') {
    state.next = request;
    return;
  }
  let next: Catalog | undefined = request;
  while (next) {
    const previous: Catalog = state.catalog;
    const installing: Installing = { kind: 'installing', catalog: next };
    state = installing;
    try {
      install(installing, previous, register);
    } finally {
      state = { kind: 'ready', catalog: installing.catalog };
    }
    next = installing.next;
  }
}

/** Where a panel may be (the right sidebar and the dock unless it says) and
 * where it is by default (its defaultPlace if allowed, else the right
 * sidebar if allowed, else the first it names). */
export function panelPlacementOf(panel: Pick<PanelDef, 'places' | 'defaultPlace'>): PanelPlacement {
  const allowed = panel.places?.length ? panel.places : (['right', 'bottom'] as const);
  const home =
    panel.defaultPlace && allowed.includes(panel.defaultPlace) ? panel.defaultPlace : allowed.includes('right') ? 'right' : allowed[0];
  return { home, allowed };
}

function install(pending: Installing, previous: Catalog, register: (p: PluginDef) => void) {
  const { list, routes, positions } = pending.catalog;
  previous.routes.dispose();
  const incremental = previous.mount === pending.catalog.mount;
  if (!incremental) actionScopes.clear();
  const placements = new Map<string, PanelPlacement>();
  for (const plugin of list) for (const panel of plugin.panels ?? []) placements.set(panel.id, panelPlacementOf(panel));
  setPanelPlacements((id) => placements.get(id) ?? panelPlacementOf({}));
  for (const old of previous.list) {
    const index = positions.get(old.id);
    if (index === undefined || list[index] !== old) actionScopes.delete(old.id);
    if (index === undefined) pluginHost.unregister(old.id);
  }
  for (const plugin of list) {
    if (pending.next) return;
    for (const route of plugin.standaloneRoutes ?? []) routes.addFn(registerStandaloneRoute(route));
  }
  // Every service must be discoverable before an eager plugin asks for it.
  for (const plugin of list) {
    if (pending.next) return;
    const index = previous.positions.get(plugin.id);
    if (!incremental || index === undefined || previous.list[index] !== plugin) register(plugin);
  }
  if (!isStandalonePage()) {
    for (const plugin of list) {
      if (pending.next) return;
      activateWhenReady(plugin);
    }
  }
  if (!pending.next) usePluginList.setState({ list: pending.catalog.list });
}

/** The setting that turns p on; undefined when it is always on. */
export function enableSetting(p: Pick<PluginDef, 'id' | 'enableSetting'>): string | undefined {
  if (p.enableSetting === null) return undefined;
  return p.enableSetting ?? `plugins.${p.id}.enabled`;
}

/** The value of p's switch for every machine without one of its own (the
 * app's value), on when the hub has none; true for plugins always on. */
export function pluginSwitch(p: PluginDef, values = useSettings.getState().values): boolean {
  const key = enableSetting(p);
  if (!key) return true;
  const slot = hasHubPlugin(p) && pluginRow(p.id);
  if (slot && key === 'plugins.' + p.id + '.enabled') return slot.desired;
  const v = values[key]?.value ?? builtinDefaults[key];
  return v !== false;
}

/** Whether p's setting switch is enabled globally or for any machine
 * (independent of circuit-breaker suspension). */
export function pluginSwitchOn(p: PluginDef, values = useSettings.getState().values): boolean {
  if (hasHubPlugin(p)) {
    if (!activation(p.id)) return false;
    if (!p.enableSetting) return true;
  }
  if (pluginSwitch(p, values)) return true;
  const own = values[enableSetting(p)!]?.machines ?? {};
  return Object.values(own).some((v) => v !== false);
}

/** Whether p is on: enabled by its switch (or per-machine override) AND not
 * suspended by the error circuit breaker. */
export function pluginOn(p: PluginDef, values = useSettings.getState().values, machine?: string): boolean {
  return !isPluginSuspended(p.id) && pluginEnabled(p, values, machine);
}

// Suspended contributions retain their recovery boundary. A disabled
// contribution must not mount or request its lazy module.
export function pluginEnabled(p: PluginDef, values = useSettings.getState().values, machine?: string): boolean {
  return machine ? enabledOn(p, machine, values) : pluginSwitchOn(p, values);
}

pluginHost.setEnabledCheck((id) => {
  const p = currentPlugin(id);
  return !!p && pluginEnabled(p);
});

// Startup is a window milestone. A later catalog or a re-enabled plugin
// catches up without replaying the event to existing registrations.
function activateWhenReady(p: PluginDef) {
  const state = pluginHost.getState(p.id);
  if (state !== 'registered' && state !== 'deactivated') return;
  const ready = pluginLoaders.has(p) ? pluginHost.startupFinished && p.activationEvents?.includes('onStartupFinished') : !!p.activate;
  if (ready) void pluginHost.activate(p.id);
}

function followSwitches(): void {
  const values = useSettings.getState().values;
  const standalone = isStandalonePage();
  for (const p of allPlugins()) {
    const state = pluginHost.getState(p.id);
    const enabled = pluginEnabled(p, values);
    if (state && state !== 'suspended' && !enabled) {
      pluginHost.deactivate(p.id);
    } else if (!standalone && enabled) activateWhenReady(p);
  }
}

// Switching one machine off can leave the provider active on another.
// Share one identity per observed machine and plugin, never per menu.
const actionScopes = new Map<string, Map<string, symbol>>();
useStore.subscribe((next, prev) => {
  if (next.machines === prev.machines) return;
  for (const scopes of actionScopes.values()) for (const machine of scopes.keys()) if (!next.machines[machine]) scopes.delete(machine);
});
useSettings.subscribe((st, prev) => {
  if (st.values === prev.values) return;
  for (const p of allPlugins()) {
    const scopes = actionScopes.get(p.id);
    if (!scopes) continue;
    for (const machine of scopes.keys()) if (!enabledOn(p, machine, st.values)) scopes.delete(machine);
  }
  followSwitches();
});

useHubPlugins.subscribe((next, prev) => {
  for (const p of allPlugins()) {
    if (!hasHubPlugin(p)) continue;
    const before = activation(p.id, prev);
    if (!before || before === activation(p.id, next)) continue;
    actionScopes.delete(p.id);
    if (activation(p.id, next)) pluginHost.deactivate(p.id);
  }
  followSwitches();
});

// A confirmation belongs to the rendered switch, including when a new
// registration reuses the same definition object and setting key.
export function capturePluginSwitch(p: PluginDef, values = useSettings.getState().values) {
  const key = enableSetting(p);
  const lifetime = pluginHost.lifetime(p.id);
  return () =>
    !!key &&
    !!lifetime &&
    pluginHost.lifetime(p.id) === lifetime &&
    currentPlugin(p.id) === p &&
    enableSetting(p) === key &&
    useSettings.getState().values[key] === values[key];
}

/** Whether the plugin of this id is there and on. */
export function isPluginOn(id: string) {
  const p = currentPlugin(id);
  return !!p && pluginOn(p);
}

function pluginStateKey(list: readonly PluginDef[], fn: (p: PluginDef) => boolean): string {
  let key = '';
  for (const p of list) key += fn(p) ? '1' : '0';
  return key;
}

// Settings retains suspended entries for recovery. Both the setting and
// the hub's later activation receipt can independently change this list.
export function useEnabledPlugins(machine?: string): PluginDef[] {
  const list = usePluginList((s) => s.list);
  const hubKey = useHubPlugins(() => pluginStateKey(list, (p) => pluginEnabled(p, undefined, machine)));
  const settingsKey = useSettings((s) => pluginStateKey(list, (p) => pluginEnabled(p, s.values, machine)));
  return useMemo(() => list.filter((_, i) => hubKey[i] === '1' && settingsKey[i] === '1'), [list, hubKey, settingsKey]);
}

export function useActivePlugins(machine?: string): PluginDef[] {
  const enabled = useEnabledPlugins(machine);
  const suspendedKey = useSyncExternalStore(subscribeSuspendedPlugins, () => pluginStateKey(enabled, (p) => isPluginSuspended(p.id)));
  return useMemo(() => enabled.filter((_, i) => suspendedKey[i] === '0'), [enabled, suspendedKey]);
}

/** A replacement can arrive between renders without an intermediate
 * disabled frame. Use this key for reads scoped to one hub activation. */
export function usePluginActivation(id: string, machine?: string) {
  const p = usePluginList((s) => s.list.find((owner) => owner.id === id));
  const instance = useHubPlugins((s) => activation(id, s));
  const enabled = useSettings((s) => !!p && pluginEnabled(p, s.values, machine));
  const suspended = useSyncExternalStore(subscribeSuspendedPlugins, () => isPluginSuspended(id));
  if (!p || !enabled || suspended) return;
  return hasHubPlugin(p) ? instance : id;
}

export function usePluginOn(id: string, machine?: string): boolean {
  return usePluginActivation(id, machine) !== undefined;
}

// A globally enabled contribution can be disabled just on the target
// machine. The editor and Open With must resolve the same override.
export function enabledOn(p: PluginDef, machine: string, values = useSettings.getState().values) {
  const key = enableSetting(p);
  if (hasHubPlugin(p)) {
    if (!activation(p.id)) return false;
    if (!p.enableSetting) return !key || values[key]?.machines?.[machine] !== false;
  }
  return key ? (values[key]?.machines?.[machine] ?? pluginSwitch(p, values)) !== false : true;
}

// Read registered metadata only. A disabled plugin must stay unloaded.
export function pluginSwitchesOn(machine: string, only?: string) {
  const { loaded, values, defs } = useSettings.getState();
  if (!loaded) return;
  return allPlugins().flatMap((p) => {
    if (localParts.has(p.id) || (only !== undefined && only !== p.id)) return [];
    const key = enableSetting(p);
    const row = key ? values[key] : undefined;
    const def = key ? defs.find((d) => d.key === key) : undefined;
    const override = row?.machines?.[machine];
    const scoped =
      def && def.scope !== 'app' && def.type === 'bool' && typeof row?.value === 'boolean'
        ? { override: typeof override === 'boolean' ? override : null, inherited: row.value }
        : {};
    return [
      { id: p.id, enabled: enabledOn(p, machine, values), switchable: key !== undefined, suspended: isPluginSuspended(p.id), ...scoped },
    ];
  });
}

/** Resolve machine overrides before publishing any contribution metadata. */
export const activePlugins = (machine?: string): PluginDef[] => allPlugins().filter((p) => pluginOn(p, undefined, machine));

// Capture before asking the plugin for contributions. A callback can
// synchronously replace its own registration or another event recipient.
export function actionOwner(p: PluginDef) {
  const lifetime = pluginHost.lifetime(p.id);
  const loader = pluginLoaders.get(p);
  return () => {
    if (!lifetime || lifetime !== pluginHost.lifetime(p.id)) return false;
    // A lazy module replaces its stub within the same registration.
    const owner = loader?.loaded() ?? p;
    return currentPlugin(owner.id) === owner && pluginOn(owner);
  };
}

// A deferred action depends on every participating plugin. Resolve
// machine overrides again at invocation and after lazy activation.
export function capturePluginAction(machine: string, ...ids: string[]) {
  const checks: Array<() => boolean> = [];
  for (const id of ids) {
    const owner = currentPlugin(id);
    if (!owner || !pluginOn(owner, undefined, machine)) return;
    checks.push(machineOwner(owner, machine));
  }
  return () => checks.every((check) => check());
}

export function machineOwner(owner: PluginDef, machine: string) {
  const { id } = owner;
  const current = actionOwner(owner);
  const target = captureMachine(machine);
  const scopes = actionScopes.get(id) ?? new Map<string, symbol>();
  const revision = scopes.get(machine) ?? Symbol();
  actionScopes.set(id, scopes);
  scopes.set(machine, revision);
  return () => current() && target() && actionScopes.get(id) === scopes && scopes.get(machine) === revision && enabledOn(owner, machine);
}
