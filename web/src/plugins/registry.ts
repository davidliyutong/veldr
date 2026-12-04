// The plugins the app has and which of them are on (api.ts).
import { createElement, useSyncExternalStore, type MouseEvent } from 'react';
import { create } from 'zustand';
import { PluginBoundary } from '../components/PluginBoundary';
import { t } from '../i18n';
import { statusRank, type AgentStatus } from '../lib/machine';
import { builtinDefaults, setSetting, useSettings, type Client, type Section } from '../settings';
import type { NotificationTarget } from '../host';
import type { PluginView } from '../term/layout';
import type {
  CommandDef,
  NewTabItem,
  PaletteItem,
  PanelDef,
  PaneViewDef,
  PluginDef,
  SidebarSectionDef,
  TerminalHeaderProps,
  UnopenedAgent,
  ViewSeenOptions,
} from './api';

let plugins: PluginDef[] = [];
const pluginLoaders = new Map<string, () => Promise<PluginDef>>();
const lazyStubs = new Map<string, PluginDef>();

/** Registers the dynamic loader for a lazy plugin id (lazy.ts). */
export function registerPluginLoader(id: string, load: () => Promise<PluginDef>, stub?: PluginDef) {
  pluginLoaders.set(id, load);
  if (stub) lazyStubs.set(id, stub);
}

/** Whether a registered plugin is still a lazy stub waiting to load. */
export function isPluginPending(id: string): boolean {
  const stub = lazyStubs.get(id);
  return !!stub && plugins.some((p) => p === stub);
}

/** Triggers loading a registered lazy plugin by id (no-op if already eager or
 * unknown). */
export function ensurePluginLoaded(id: string): Promise<PluginDef | undefined> {
  const load = pluginLoaders.get(id);
  return load ? load() : Promise.resolve(plugins.find((p) => p.id === id));
}

/** Triggers loading all registered lazy plugins. */
export function ensurePluginsLoaded(): Promise<void> {
  const active = plugins.map((p) => pluginLoaders.get(p.id)).filter((fn): fn is () => Promise<PluginDef> => !!fn);
  return Promise.all(active.map((fn) => fn().catch(() => undefined))).then(() => undefined);
}

/** Replaces a registered plugin by id (used by lazy.ts once a plugin module
 * loads). When expected is given, replaces only if that exact stub is still
 * registered so test suites swapping plugins via definePlugins are unaffected. */
export function replacePlugin(id: string, next: PluginDef, expected?: PluginDef) {
  if (!expected || lazyStubs.get(id) === expected) lazyStubs.delete(id);
  const idx = plugins.findIndex((p) => p.id === id);
  if (idx < 0 || (expected && plugins[idx] !== expected)) return;
  plugins = [...plugins.slice(0, idx), next, ...plugins.slice(idx + 1)];
  usePluginList.setState({ list: plugins });
}

/** Sets the app's plugins (index.ts; tests). */
export function definePlugins(list: PluginDef[]) {
  const seen = new Set<string>();
  for (const p of list) {
    if (!/^[a-z][a-z0-9]*$/.test(p.id) || seen.has(p.id)) throw new Error(`bad plugin id ${p.id}`);
    seen.add(p.id);
  }
  plugins = list;
  usePluginList.setState({ list });
}

/** The plugins, for components that follow their list. */
export const usePluginList = create<{ list: PluginDef[] }>(() => ({ list: [] }));

/** Every plugin, on or off. */
export const allPlugins = (): readonly PluginDef[] => plugins;

/** The setting that turns p on; undefined when it is always on. */
export function enableSetting(p: PluginDef, _client?: Client): string | undefined {
  if (p.enableSetting === null) return undefined;
  return p.enableSetting ?? `plugins.${p.id}.enabled`;
}

/** The value of p's switch for every machine without one of its own (the
 * app's value), on when the hub has none; true for plugins always on. */
export function pluginSwitch(p: PluginDef, values = useSettings.getState().values, client = useSettings.getState().client): boolean {
  const key = enableSetting(p, client);
  if (!key) return true;
  const v = values[key]?.value ?? builtinDefaults[key];
  return v !== false;
}

/** Whether p is on: its switch, or, for a setting machines can have of
 * their own (program windows), that of any machine. */
export function pluginOn(p: PluginDef, values = useSettings.getState().values, client = useSettings.getState().client): boolean {
  if (pluginSwitch(p, values, client)) return true;
  const own = values[enableSetting(p, client)!]?.machines ?? {};
  return Object.values(own).some((v) => v !== false);
}

/** Turns the plugin of this id on or off. Resolves to an error message, or undefined. */
export async function setPluginSwitch(id: string, on: boolean): Promise<string | undefined> {
  const p = plugins.find((x) => x.id === id);
  const key = p && enableSetting(p);
  if (!key) return undefined;
  return setSetting(key, on);
}

/** The plugins that are on. */
export const activePlugins = (): PluginDef[] => plugins.filter((p) => pluginOn(p));

/** The settings section of p: the one it names, else the one the hub
 * says is its (Section.plugin). */
export function pluginSection(p: PluginDef, sections: readonly Section[] = useSettings.getState().sections): string | undefined {
  return p.settings?.section ?? sections.find((s) => s.plugin === p.id)?.id;
}

/** The id of the plugin a settings section belongs to: the hub's word
 * for it (Section.plugin), else the plugin naming it. */
export function sectionPlugin(section: string, sections: readonly Section[] = useSettings.getState().sections): string | undefined {
  return sections.find((s) => s.id === section)?.plugin ?? plugins.find((p) => p.settings?.section === section)?.id;
}

/** Whether the plugin of this id is there and on. */
export const isPluginOn = (id: string): boolean => activePlugins().some((p) => p.id === id);

/** The plugins that are on, re-rendered when settings change. */
export function useActivePlugins(): PluginDef[] {
  const values = useSettings((s) => s.values);
  const client = useSettings((s) => s.client);
  usePluginList((s) => s.list);
  return plugins.filter((p) => pluginOn(p, values, client));
}

/** Whether the plugin of this id is on, for components. */
export function usePluginOn(id: string): boolean {
  return useActivePlugins().some((p) => p.id === id);
}

/** The buttons the plugins that are on add to a terminal pane's header
 * (PaneHeader.tsx), each plugin's in its error boundary; nothing when no
 * plugin that is on has any. A press leaves the keyboard where it is. */
export function TerminalHeaderActions(props: TerminalHeaderProps) {
  const list = useActivePlugins().flatMap((p) => (p.headerActions ?? []).map((component, i) => ({ p, component, i })));
  if (!list.length) return null;
  return createElement(
    'span',
    {
      className: 'pane-plugin-actions',
      onMouseDown: (e: MouseEvent) => (e.target as HTMLElement).closest('button') && e.preventDefault(),
    },
    list.map(({ p, component, i }) =>
      createElement(PluginBoundary, { key: `${p.id}:${i}`, plugin: t(p.title), compact: true, children: createElement(component, props) }),
    ),
  );
}

/** The panels of the plugins that are on. */
export const activePanels = (): PanelDef[] => activePlugins().flatMap((p) => p.panels ?? []);

export function usePanels(): PanelDef[] {
  return useActivePlugins().flatMap((p) => p.panels ?? []);
}

/** Left-sidebar sections registered by active plugins. */
export function useSidebarSections(): Array<{ plugin: PluginDef; section: SidebarSectionDef }> {
  return useActivePlugins().flatMap((plugin) => (plugin.sidebar ?? []).map((section) => ({ plugin, section })));
}

/** The kind of pane that shows a panel of the right sidebar, which every
 * plugin with panels has: `{view: {plugin, kind: 'panel', panel}}`, panel
 * being the panel's id. */
export const PANEL_VIEW = 'panel';

/** A plugin's panel by its id. */
export function findPanel(plugin: string, id: unknown): PanelDef | undefined {
  return plugins.find((p) => p.id === plugin)?.panels?.find((x) => x.id === id);
}

/** The plugin a panel belongs to. */
export function panelPlugin(panel: PanelDef): PluginDef | undefined {
  return plugins.find((p) => p.panels?.includes(panel));
}

/** The drawer of a plugin's panels as panes: the panel's component, in a
 * pane as in the sidebar. */
const panelViews = new WeakMap<PluginDef, PaneViewDef>();
function panelView(p: PluginDef): PaneViewDef {
  let def = panelViews.get(p);
  if (!def) {
    def = {
      icon: p.panels![0].icon,
      title: (_m, v) => t(findPanel(p.id, v.panel)?.title ?? p.title),
      component: ({ view }) => {
        const panel = findPanel(view.plugin, view.panel);
        return panel
          ? createElement('div', { className: 'panel-pane', 'data-panel': panel.id }, createElement(panel.component))
          : createElement('div', { className: 'plugin-pane-off muted' }, t('plugins.panelUnknown'));
      },
    };
    panelViews.set(p, def);
  }
  return def;
}

/** The drawer of a pane kind, also of a plugin that is off (it says so). */
export function paneView(plugin: string, kind: string): { def?: PaneViewDef; on: boolean } {
  const p = plugins.find((x) => x.id === plugin);
  const def = p?.paneViews?.[kind] ?? (kind === PANEL_VIEW && p?.panels?.length ? panelView(p) : undefined);
  return { def, on: !!p && pluginOn(p) };
}

/** The handler of a command that a plugin that is on runs. */
export function pluginCommand(id: string): CommandDef | undefined {
  for (const p of activePlugins()) {
    const c = p.commands?.[id];
    if (c) return c;
    for (const panel of p.panels ?? []) if (panel.command === id) return panelCommand(panel);
  }
  return undefined;
}

/** Whether a command belongs to a plugin that is off (it is then disabled
 * and runs nothing). */
export function commandOfOffPlugin(id: string): boolean {
  return plugins.some((p) => !pluginOn(p) && (!!p.commands?.[id] || (p.panels ?? []).some((panel) => panel.command === id)));
}

/** A panel's command shows it, or hides the sidebar when it is shown. */
let panelCommand: (panel: PanelDef) => CommandDef = () => ({ run() {} });
export function setPanelCommand(f: (panel: PanelDef) => CommandDef) {
  panelCommand = f;
}

/** The palette's items of the plugins that are on. */
export const pluginPaletteItems = (): PaletteItem[] => activePlugins().flatMap((p) => p.paletteItems?.() ?? []);

/** The kinds of tab the plugins that are on add to the new-tab menu for
 * machine m, in plugin order: a group for each plugin that has any, but
 * the items naming a group (NewTabItem.group) of every plugin in one, where
 * the first of them is. */
export function newTabGroups(m: string): NewTabItem[][] {
  const groups = new Map<string, NewTabItem[]>();
  for (const p of activePlugins()) {
    for (const item of p.newTabItems?.(m) ?? []) {
      const key = item.group === undefined ? `plugin:${p.id}` : `group:${item.group}`;
      const group = groups.get(key);
      if (group) group.push(item);
      else groups.set(key, [item]);
    }
  }
  return [...groups.values()];
}

/** Tells the plugins that are on of a workspace the user made
 * (PluginDef.workspaceCreated); one that throws is said in the console and
 * keeps none of the others from hearing it. */
export function workspaceCreated(m: string, ws: string) {
  for (const p of activePlugins()) {
    try {
      p.workspaceCreated?.(m, ws);
    } catch (e) {
      console.warn(`plugin ${p.id}: workspaceCreated`, e);
    }
  }
}

/** The handlers of messages of the hub's features that are no plugin of
 * the UI (the AI providers' registry, always on). */
const coreMessages = new Map<string, (m: string, data: unknown) => void>();

/** Hands the messages of feature id to fn. */
export function registerCoreMessages(id: string, fn: (m: string, data: unknown) => void): void {
  coreMessages.set(id, fn);
}

/** Hands a message of a plugin's hub side to the plugin, when it is on. */
export function pluginMessage(plugin: string, m: string, data: unknown) {
  const core = coreMessages.get(plugin);
  if (core) return core(m, data);
  const p = activePlugins().find((x) => x.id === plugin);
  p?.onMessage?.(m, data);
}

/** A plugin's viewStatus while the plugin is on. */
function statusOwner(id: string) {
  const p = plugins.find((x) => x.id === id);
  return p?.viewStatus && pluginOn(p) ? { p, def: p.viewStatus } : undefined;
}

const warned = new Set<string>();

/** Runs a plugin's viewStatus member: one that throws counts as none (and
 * is said once in the console), so the views that show statuses, outside
 * any plugin's error boundary, keep going. */
function guarded<T>(p: { id: string }, what: string, f: () => T): T | undefined {
  try {
    return f();
  } catch (e) {
    if (!warned.has(`${p.id}.${what}`)) {
      warned.add(`${p.id}.${what}`);
      console.warn(`plugin ${p.id}: viewStatus.${what}`, e);
    }
    return undefined;
  }
}

/** The agent status of a plugin's pane, as its plugin has it
 * (ViewStatusDef.status): undefined for a plugin without one or off, and
 * for what is no status. */
export function viewStatus(m: string, view: PluginView): AgentStatus | undefined {
  const o = statusOwner(view.plugin);
  const s = o && guarded(o.p, 'status', () => o.def.status(m, view));
  return typeof s === 'string' && Object.hasOwn(statusRank, s) ? s : undefined;
}

/** Whether a plugin's pane is actively running (working, waiting, or starting)
 * and should be protected from kept-pane eviction across tab switches. */
export function viewActive(m: string, view: PluginView): boolean {
  const o = statusOwner(view.plugin);
  if (!o) return false;
  if (o.def.isActive) return guarded(o.p, 'isActive', () => o.def.isActive!(m, view)) === true;
  const s = guarded(o.p, 'status', () => o.def.status(m, view));
  return s === 'working' || s === 'blocked';
}

/** The pane of machine m an agent notification without a terminal points
 * to (its data, /ws agent): the first answer of a plugin that is on
 * (ViewStatusDef.paneOf), when it is a view:<id> key. */
export function viewPaneOf(m: string, data: Record<string, unknown>): string | undefined {
  for (const p of activePlugins()) {
    const def = p.viewStatus;
    if (!def?.paneOf) continue;
    const pane = guarded(p, 'paneOf', () => def.paneOf!(m, data));
    if (typeof pane === 'string' && pane.startsWith('view:')) return pane;
  }
  return undefined;
}

/** Optional fingerprint of a plugin pane's status (ViewStatusDef.fingerprint),
 * used to expire client-side dismissal tombstones when a new turn or block arrives. */
export function viewFingerprint(m: string, view: PluginView): string | undefined {
  const o = statusOwner(view.plugin);
  if (!o?.def.fingerprint) return undefined;
  const fp = guarded(o.p, 'fingerprint', () => o.def.fingerprint!(m, view));
  return typeof fp === 'string' && fp ? fp : undefined;
}

/** Tells a pane's plugin that the user saw the pane while its status was
 * done (ViewStatusDef.seen; seen.ts). */
export function viewSeen(m: string, view: PluginView, opts?: ViewSeenOptions) {
  const o = statusOwner(view.plugin);
  if (o?.def.seen) guarded(o.p, 'seen', () => o.def.seen!(m, view, opts));
}

/** Conversations/agents on machine m from active plugins that have no open pane. */
export function viewUnopened(m: string): Array<UnopenedAgent & { plugin: string }> {
  const out: Array<UnopenedAgent & { plugin: string }> = [];
  for (const p of activePlugins()) {
    const def = p.viewStatus;
    if (!def?.unopened) continue;
    const list = guarded(p, 'unopened', () => def.unopened!(m));
    if (!Array.isArray(list)) continue;
    for (const item of list) out.push({ ...item, plugin: p.id });
  }
  return out;
}

/** Routes a chat notification click without an open pane to the plugin that owns it. */
export function viewOpenTarget(target: Extract<NotificationTarget, { kind: 'chat' }>): boolean {
  for (const p of activePlugins()) {
    const def = p.viewStatus;
    if (!def?.openTarget) continue;
    guarded(p, 'openTarget', () => void def.openTarget!(target));
    return true;
  }
  return false;
}

// One subscription to each plugin's statuses serves every listener: taken
// with the first listener, given back with the last, taken again when the
// plugins change. Turning a plugin that has statuses on or off changes them
// too.
const statusListeners = new Set<() => void>();
let statusSubs: Array<() => void> = [];
let statusOff: Array<() => void> = [];

function statusChanged() {
  for (const f of [...statusListeners]) f();
}

function subscribeStatuses() {
  for (const off of statusSubs) off();
  statusSubs = plugins.flatMap((p) => {
    const def = p.viewStatus;
    return def ? [guarded(p, 'subscribe', () => def.subscribe(statusChanged)) ?? (() => {})] : [];
  });
}

/** The plugins with statuses that are on, as one string. */
const statusPlugins = () =>
  activePlugins()
    .filter((p) => p.viewStatus)
    .map((p) => p.id)
    .join();

/** Calls fn whenever the status of a plugin's pane may have changed
 * (viewStatus); returns an unsubscribe. */
export function onViewStatus(fn: () => void): () => void {
  statusListeners.add(fn);
  if (statusListeners.size === 1) {
    subscribeStatuses();
    let on = statusPlugins();
    statusOff = [
      usePluginList.subscribe(() => {
        subscribeStatuses();
        on = statusPlugins();
        statusChanged();
      }),
      useSettings.subscribe(() => {
        const now = statusPlugins();
        if (now === on) return;
        on = now;
        statusChanged();
      }),
    ];
  }
  return () => {
    if (!statusListeners.delete(fn) || statusListeners.size) return;
    for (const off of [...statusSubs, ...statusOff]) off();
    statusSubs = [];
    statusOff = [];
  };
}

/** A React hook: what f makes of the plugins' panes' statuses (for the
 * views that aggregate them), made again whenever they may have changed;
 * the component draws again only when that changed (Object.is), so f
 * returns a string or a number. */
export function useViewStatusOf<T extends string | number | undefined>(f: () => T): T {
  return useSyncExternalStore(onViewStatus, f);
}

/** A React hook: the status of a plugin's pane (viewStatus), kept current. */
export function useViewStatus(m: string, view: PluginView): AgentStatus | undefined {
  return useViewStatusOf(() => viewStatus(m, view));
}

/** What the app shows about a plugin's pane: its drawer's title and path,
 * or the plugin's name while its drawer is missing or off. */
export function describeView(m: string, view: import('../term/layout').PluginView) {
  const { def } = paneView(view.plugin, view.kind);
  return {
    def,
    title: def?.title(m, view) ?? view.plugin,
    path: def?.path?.(m, view),
    directory: def?.directory?.(m, view),
    preview: def?.preview?.(m, view) ?? false,
  };
}

// One subscription to each plugin's panes' state (PaneViewDef.subscribe)
// serves every listener, as the statuses' does: taken with the first
// listener, given back with the last, taken again when the plugins change
// (a lazy plugin replaced by the one it loaded).
const viewListeners = new Set<() => void>();
let viewSubs: Array<() => void> = [];
let viewListOff: (() => void) | undefined;

function viewsChanged() {
  for (const f of [...viewListeners]) f();
}

function subscribeViews() {
  for (const off of viewSubs) off();
  viewSubs = plugins.flatMap((p) =>
    Object.entries(p.paneViews ?? {}).flatMap(([kind, def]) => {
      if (!def.subscribe) return [];
      try {
        return [def.subscribe(viewsChanged)];
      } catch (e) {
        console.warn(`plugin ${p.id}: paneViews.${kind}.subscribe`, e);
        return [];
      }
    }),
  );
}

/** Calls fn whenever what the app shows of a plugin's pane (describeView,
 * PaneViewDef.iconFor) may have changed: the plugin's state its drawer
 * reads (PaneViewDef.subscribe), or the plugins; returns an unsubscribe. */
export function onViewChange(fn: () => void): () => void {
  viewListeners.add(fn);
  if (viewListeners.size === 1) {
    subscribeViews();
    viewListOff = usePluginList.subscribe(() => {
      subscribeViews();
      viewsChanged();
    });
  }
  return () => {
    if (!viewListeners.delete(fn) || viewListeners.size) return;
    for (const off of viewSubs) off();
    viewSubs = [];
    viewListOff?.();
    viewListOff = undefined;
  };
}

/** A React hook: what f makes of plugins' panes' titles, icons, paths and
 * directories (describeView, PaneViewDef.iconFor, and what is made of them:
 * paneTitle, tabName, workspaceTitle), made again whenever they may have
 * changed (onViewChange); the component draws again only when that changed
 * (Object.is), so f returns a string, a number or a value the plugin keeps
 * (an icon). Every component that draws a plugin's pane's title calls it,
 * besides the stores it follows for the rest (the layout, terminals). */
export function useViewsOf<T>(f: () => T): T {
  return useSyncExternalStore(onViewChange, f);
}

/** describeView of a plugin's pane as a string, which changes when it
 * does: what a component that shows it follows (useViewsOf). */
export function describedView(m: string, view: PluginView): string {
  const d = describeView(m, view);
  return `${d.title}\n${d.path ?? ''}\n${d.directory ?? ''}\n${d.preview}`;
}

/** A React hook: describeView of a plugin's pane, kept current (useViewsOf). */
export function useDescribeView(m: string, view: PluginView): ReturnType<typeof describeView> {
  useViewsOf(() => describedView(m, view));
  return describeView(m, view);
}
