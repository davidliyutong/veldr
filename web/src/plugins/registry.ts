// The plugins the app has and which of them are on (api.ts).
import { createElement, memo, useMemo, useSyncExternalStore } from 'react';
import { create } from 'zustand';
import { canUsePlugin, useAccess } from '../access';
import { PluginBoundary, type PluginBoundaryProps } from '../components/PluginBoundary';
import type { MenuEntry } from '../contextMenu';
import { DETACHED_CORE_COMMANDS } from '../workbench/detachedCommands';
import { t } from '../i18n';
import { statusRank, type AgentStatus } from '../lib/machine';
import { builtinDefaults, setSetting, useSettings, type Section } from '../settings';
import type { NotificationTarget } from '../host';
import * as L from '../workbench/layout';
import type { PluginView } from '../workbench/layout';
import { isStandalonePage, registerStandaloneRoute } from '../windowMode';
import { setPanelDefaultPlace } from '../state/store';
import type { ObjectKind, ObjectRef } from '../objects';
import {
  type AgentContextKind,
  type CommandDef,
  type HandTarget,
  type MenuContext,
  type NewTabItem,
  type OverlayDef,
  type PaletteItem,
  type PanelDef,
  type PaneViewDef,
  type PluginDef,
  type SidebarSectionDef,
  type TerminalOverlayDef,
  type TerminalOverlayProps,
  type UnopenedAgent,
  type ViewSeenOptions,
  type WorkspaceDialogSectionDef,
  type WorkspaceIndicator,
} from './api';
import { isPluginSuspended, pluginHost, recordPluginError, safeInvoke, subscribeSuspendedPlugins, useSuspendedPlugins } from './platform';
import { PanelPaneBody, PanelPaneHeader, PanelPaneUnknown } from './panelHeader';

let plugins: PluginDef[] = [];
const pluginLoaders = new Map<string, () => Promise<PluginDef>>();
const lazyStubs = new Map<string, PluginDef>();
const standaloneRouteDisposers = new Map<string, Array<() => void>>();

let startupFinished = false;
const startupListeners = new Set<() => void>();
const origActivateByEvent = pluginHost.activateByEvent.bind(pluginHost);
pluginHost.activateByEvent = (event) => {
  if (event === 'onStartupFinished') {
    startupFinished = true;
    for (const fn of [...startupListeners]) {
      startupListeners.delete(fn);
      try {
        fn();
      } catch (err) {
        console.warn('plugin startup listener threw', err);
      }
    }
  }
  return origActivateByEvent(event);
};
const origHostReset = pluginHost.reset.bind(pluginHost);
pluginHost.reset = () => {
  startupFinished = false;
  startupListeners.clear();
  origHostReset();
};

/** Runs `fn` once `onStartupFinished` has fired (immediately if already fired);
 * returns a disposer cancelling a pending callback. */
export function onStartupFinished(fn: () => void): () => void {
  if (startupFinished) {
    fn();
    return () => {};
  }
  startupListeners.add(fn);
  return () => {
    startupListeners.delete(fn);
  };
}

function syncStandaloneRoutes(p: PluginDef) {
  const prev = standaloneRouteDisposers.get(p.id);
  if (prev) {
    for (const off of prev) off();
    standaloneRouteDisposers.delete(p.id);
  }
  if (!p.standaloneRoutes?.length) return;
  standaloneRouteDisposers.set(
    p.id,
    p.standaloneRoutes.map((r) => registerStandaloneRoute(r)),
  );
}

function clearStandaloneRoutes(id: string) {
  const prev = standaloneRouteDisposers.get(id);
  if (!prev) return;
  for (const off of prev) off();
  standaloneRouteDisposers.delete(id);
}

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

function registerInHost(p: PluginDef) {
  const isStub = lazyStubs.get(p.id) === p;
  pluginHost.register({
    id: p.id,
    activationEvents: p.activationEvents,
    capabilities: p.capabilities,
    trustTier: p.trustTier,
    load: isStub ? pluginLoaders.get(p.id) : undefined,
    activate: p.activate,
    deactivate: p.deactivate,
  });
}

/** Replaces a registered plugin by id (used by lazy.ts once a plugin module
 * loads). When expected is given, replaces only if that exact stub is still
 * registered so test suites swapping plugins via definePlugins are unaffected. */
export function replacePlugin(id: string, next: PluginDef, expected?: PluginDef) {
  if (!expected || lazyStubs.get(id) === expected) lazyStubs.delete(id);
  const idx = plugins.findIndex((p) => p.id === id);
  if (idx < 0 || (expected && plugins[idx] !== expected)) return;
  plugins = [...plugins.slice(0, idx), next, ...plugins.slice(idx + 1)];
  if (next.standaloneRoutes?.length) syncStandaloneRoutes(next);
  pluginHost.applyLoadedModule(id, next);
  if (!isStandalonePage() && next.activate && pluginHost.getState(id) === 'registered' && pluginOn(next)) {
    void pluginHost.activate(id);
  }
  usePluginList.setState({ list: plugins });
}

/** Sets the app's plugins (index.ts; tests). */
export function definePlugins(list: PluginDef[]) {
  const seen = new Set<string>();
  for (const p of list) {
    if (!/^[a-z][a-z0-9]*$/.test(p.id) || seen.has(p.id)) throw new Error(`bad plugin id ${p.id}`);
    seen.add(p.id);
  }
  const prev = plugins;
  plugins = list;
  const defaultBottom = new Set<string>();
  for (const p of list) {
    for (const panel of p.panels ?? []) {
      if (panel.defaultPlace === 'bottom') defaultBottom.add(panel.id);
    }
  }
  setPanelDefaultPlace((id) => (defaultBottom.has(id) ? 'bottom' : 'right'));
  for (const old of prev) {
    if (!seen.has(old.id)) {
      clearStandaloneRoutes(old.id);
      pluginHost.unregister(old.id);
    }
  }
  for (const p of list) {
    syncStandaloneRoutes(p);
  }
  const standalone = isStandalonePage();
  for (const p of list) {
    registerInHost(p);
    if (!standalone && p.activate && lazyStubs.get(p.id) !== p && pluginHost.getState(p.id) === 'registered' && pluginOn(p)) {
      void pluginHost.activate(p.id);
    }
  }
  usePluginList.setState({ list });
}

/** The plugins, for components that follow their list. */
export const usePluginList = create<{ list: PluginDef[] }>(() => ({ list: [] }));

/** Every plugin, on or off. */
export const allPlugins = (): readonly PluginDef[] => plugins;

/** The setting that turns p on; undefined when it is always on. */
export function enableSetting(p: PluginDef): string | undefined {
  if (p.enableSetting === null) return undefined;
  return p.enableSetting ?? `plugins.${p.id}.enabled`;
}

/** The value of p's switch for every machine without one of its own (the
 * app's value), on when the hub has none; true for plugins always on. */
export function pluginSwitch(p: PluginDef, values = useSettings.getState().values): boolean {
  const key = enableSetting(p);
  if (!key) return true;
  const v = values[key]?.value ?? builtinDefaults[key];
  return v !== false;
}

/** Whether p's setting switch is enabled globally or for any machine
 * (independent of circuit-breaker suspension). */
function pluginSwitchOn(p: PluginDef, values = useSettings.getState().values): boolean {
  if (pluginSwitch(p, values)) return true;
  const own = values[enableSetting(p)!]?.machines ?? {};
  return Object.values(own).some((v) => v !== false);
}

/** Whether p is on: enabled by its switch (or per-machine override) AND not
 * suspended by the error circuit breaker. */
export function pluginOn(p: PluginDef, values = useSettings.getState().values, caps = useAccess.getState().capabilities): boolean {
  if (isPluginSuspended(p.id)) return false;
  return pluginSwitchOn(p, values) && canUsePlugin(caps, p.id);
}

pluginHost.setEnabledCheck((id) => {
  const p = plugins.find((x) => x.id === id);
  return !!p && pluginSwitchOn(p) && canUsePlugin(useAccess.getState().capabilities, id);
});

/** Activates or deactivates each plugin as its switch and the caller's
 * access now have it. */
function followSwitches(): void {
  const values = useSettings.getState().values;
  const caps = useAccess.getState().capabilities;
  const standalone = isStandalonePage();
  for (const p of plugins) {
    const state = pluginHost.getState(p.id);
    const enabled = pluginSwitchOn(p, values) && canUsePlugin(caps, p.id);
    if ((state === 'active' || state === 'activating') && !enabled) {
      pluginHost.deactivate(p.id);
    } else if (!standalone && (state === 'registered' || state === 'deactivated') && enabled && !isPluginSuspended(p.id)) {
      const isStub = lazyStubs.get(p.id) === p;
      if (!isStub && p.activate) {
        void pluginHost.activate(p.id);
      } else if (isStub && startupFinished && p.activationEvents?.includes('onStartupFinished')) {
        void pluginHost.activate(p.id);
      }
    }
  }
}

// A plugin whose operation the caller may not use (a viewer's files, git,
// search, ...) is off as if its switch were: the hub refuses it anyway.
useAccess.subscribe((st, prev) => {
  if (st.capabilities !== prev.capabilities) followSwitches();
});

useSettings.subscribe((st, prev) => {
  if (st.values !== prev.values) followSwitches();
});

/** Turns the plugin of this id on or off. Resolves to an error message, or undefined. */
export async function setPluginSwitch(id: string, on: boolean): Promise<string | undefined> {
  const p = plugins.find((x) => x.id === id);
  const key = p && enableSetting(p);
  if (!key) return undefined;
  return setSetting(key, on);
}

/** The plugins that are on (enabled and not suspended). */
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

/** The plugins that are on, re-rendered when settings, plugin list, or
 * suspension state change. */
export function useActivePlugins(): PluginDef[] {
  const values = useSettings((s) => s.values);
  const caps = useAccess((s) => s.capabilities);
  usePluginList((s) => s.list);
  useSuspendedPlugins();
  return plugins.filter((p) => pluginOn(p, values, caps));
}

/** Whether the plugin of this id is on, for components. */
export function usePluginOn(id: string): boolean {
  return useActivePlugins().some((p) => p.id === id);
}

export type PluginSettingsBoundaryProps = PluginBoundaryProps;

/** Error boundary for plugin settings layouts, controls, and extra sections:
 * feeds crashes directly into PluginFaultTracker when pluginId is provided. */
export function PluginSettingsBoundary(props: PluginSettingsBoundaryProps) {
  return createElement(PluginBoundary, props);
}

/** The panels of the plugins that are on. */
export const activePanels = (): PanelDef[] => activePlugins().flatMap((p) => p.panels ?? []);

export function usePanels(): PanelDef[] {
  return useActivePlugins().flatMap((p) => p.panels ?? []);
}

/** Background overlays registered by active (non-suspended) plugins. */
export const activeOverlays = (): Array<{ plugin: PluginDef; overlay: OverlayDef }> =>
  activePlugins().flatMap((plugin) => (plugin.overlays ?? []).map((overlay) => ({ plugin, overlay })));

/** Reactive hook of overlays contributed by active (non-suspended) plugins. */
export function useOverlays(): Array<{ plugin: PluginDef; overlay: OverlayDef }> {
  return useActivePlugins().flatMap((plugin) => (plugin.overlays ?? []).map((overlay) => ({ plugin, overlay })));
}

/** Renders all active plugins' first-class overlays inside isolated error boundaries. */
export function PluginOverlays() {
  const overlays = useOverlays();
  if (!overlays.length) return null;
  return createElement(
    'span',
    { 'data-plugin-overlays': '', style: { display: 'contents' } },
    overlays.map(({ plugin, overlay }) =>
      createElement(PluginBoundary, {
        key: `${plugin.id}:${overlay.id}`,
        plugin: t(plugin.title),
        pluginId: plugin.id,
        compact: true,
        children: createElement(overlay.component),
      }),
    ),
  );
}

function terminalOverlayStateKey(list: readonly PluginDef[], fn: (p: PluginDef) => boolean): string {
  let key = '';
  for (const p of list) {
    if (!p.terminalOverlays?.length) continue;
    key += fn(p) ? '1' : '0';
  }
  return key;
}

/** Terminal overlays contributed by active (non-suspended) plugins.
 * Subscribes narrowly to the enable-switch, access, and suspension state of
 * plugins that declare terminal overlays so unrelated preference changes never
 * re-render terminals. */
export function useTerminalOverlays(): Array<{ plugin: PluginDef; overlay: TerminalOverlayDef }> {
  const list = usePluginList((s) => s.list);
  const enabledKey = useSettings((s) => terminalOverlayStateKey(list, (p) => pluginSwitchOn(p, s.values)));
  const accessKey = useAccess((s) => terminalOverlayStateKey(list, (p) => canUsePlugin(s.capabilities, p.id)));
  const suspendedKey = useSyncExternalStore(subscribeSuspendedPlugins, () => terminalOverlayStateKey(list, (p) => isPluginSuspended(p.id)));
  return useMemo(() => {
    const out: Array<{ plugin: PluginDef; overlay: TerminalOverlayDef }> = [];
    let idx = 0;
    for (const plugin of list) {
      if (!plugin.terminalOverlays?.length) continue;
      if (enabledKey[idx] === '1' && accessKey[idx] === '1' && suspendedKey[idx] === '0') {
        for (const overlay of plugin.terminalOverlays) out.push({ plugin, overlay });
      }
      idx++;
    }
    return out;
  }, [list, enabledKey, accessKey, suspendedKey]);
}

/** Renders all active plugins' terminal overlays inside isolated error boundaries. */
export const TerminalOverlays = memo(function TerminalOverlays(props: TerminalOverlayProps) {
  const overlays = useTerminalOverlays();
  if (!overlays.length) return null;
  return createElement(
    'span',
    { 'data-terminal-overlays': '', style: { display: 'contents' } },
    overlays.map(({ plugin, overlay }) =>
      createElement(PluginBoundary, {
        key: `${plugin.id}:${overlay.id}`,
        plugin: t(plugin.title),
        pluginId: plugin.id,
        compact: true,
        children: createElement(overlay.component, props),
      }),
    ),
  );
});

/** Left-sidebar sections registered by active plugins. */
export function useSidebarSections(): Array<{ plugin: PluginDef; section: SidebarSectionDef }> {
  return useActivePlugins().flatMap((plugin) => (plugin.sidebar ?? []).map((section) => ({ plugin, section })));
}

/** WorkspaceDialog form sections registered by active plugins. */
export function useWorkspaceDialogSections(): Array<{ plugin: PluginDef; section: WorkspaceDialogSectionDef }> {
  return useActivePlugins().flatMap((plugin) => (plugin.workspaceDialogSections ?? []).map((section) => ({ plugin, section })));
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
 * pane as in the sidebar, its actions in the pane's header. */
const panelViews = new WeakMap<PluginDef, PaneViewDef>();
function panelView(p: PluginDef): PaneViewDef {
  let def = panelViews.get(p);
  if (!def) {
    def = {
      icon: p.panels![0].icon,
      title: (_m, v) => t(findPanel(p.id, v.panel)?.title ?? p.title),
      header: ({ pane, view }) => {
        const panel = findPanel(view.plugin, view.panel);
        return createElement(PanelPaneHeader, {
          pane,
          icon: panel?.icon ?? p.panels![0].icon,
          title: t(panel?.title ?? p.title),
          actions: panel?.actions,
        });
      },
      component: ({ pane, view }) => {
        const panel = findPanel(view.plugin, view.panel);
        return panel
          ? createElement(PanelPaneBody, { pane, id: panel.id }, createElement(panel.component))
          : createElement(PanelPaneUnknown);
      },
    };
    panelViews.set(p, def);
  }
  return def;
}

const wrappedPaneViews = new WeakMap<PaneViewDef, PaneViewDef>();

function wrapPaneView(plugin: string, kind: string, raw: PaneViewDef): PaneViewDef {
  let wrapped = wrappedPaneViews.get(raw);
  if (!wrapped) {
    wrapped = {
      icon: raw.icon,
      ...(raw.iconFor ? { iconFor: (m, view) => safeInvoke(plugin, `paneViews.${kind}.iconFor`, () => raw.iconFor!(m, view)) } : {}),
      title: (m, view) => safeInvoke(plugin, `paneViews.${kind}.title`, () => raw.title(m, view), plugin),
      ...(raw.aboutTitle
        ? { aboutTitle: (m, view) => safeInvoke(plugin, `paneViews.${kind}.aboutTitle`, () => raw.aboutTitle!(m, view), plugin) }
        : {}),
      ...(raw.path ? { path: (m, view) => safeInvoke(plugin, `paneViews.${kind}.path`, () => raw.path!(m, view)) } : {}),
      ...(raw.directory
        ? { directory: (m, view) => safeInvoke(plugin, `paneViews.${kind}.directory`, () => raw.directory!(m, view)) }
        : {}),
      ...(raw.preview ? { preview: (m, view) => safeInvoke(plugin, `paneViews.${kind}.preview`, () => raw.preview!(m, view), false) } : {}),
      ...(raw.subscribe
        ? {
            subscribe: (fn) =>
              safeInvoke(
                plugin,
                `paneViews.${kind}.subscribe`,
                () => raw.subscribe!(fn),
                () => {},
              ),
          }
        : {}),
      ...(raw.useGone ? { useGone: raw.useGone } : {}),
      ...(raw.header ? { header: raw.header } : {}),
      ...(raw.startRename
        ? { startRename: (m, view) => void safeInvoke(plugin, `paneViews.${kind}.startRename`, () => raw.startRename!(m, view)) }
        : {}),
      ...(raw.useTabIndicator ? { useTabIndicator: raw.useTabIndicator } : {}),
      ...(raw.menu ? { menu: (m, view) => safeInvoke(plugin, `paneViews.${kind}.menu`, () => raw.menu!(m, view), []) } : {}),
      ...(raw.showIconOnNamedTab ? { showIconOnNamedTab: true } : {}),
      ...(raw.keepMounted
        ? { keepMounted: (view) => safeInvoke(plugin, `paneViews.${kind}.keepMounted`, () => raw.keepMounted!(view), undefined) }
        : {}),
      ...(raw.focus
        ? { focus: (m, pane, view) => void safeInvoke(plugin, `paneViews.${kind}.focus`, () => raw.focus!(m, pane, view)) }
        : {}),
      component: raw.component,
    };
    wrappedPaneViews.set(raw, wrapped);
  }
  return wrapped;
}

/** The drawer of a pane kind, also of a plugin that is off (it says so). */
export function paneView(plugin: string, kind: string): { def?: PaneViewDef; on: boolean } {
  const p = plugins.find((x) => x.id === plugin);
  const raw = p?.paneViews?.[kind] ?? (kind === PANEL_VIEW && p?.panels?.length ? panelView(p) : undefined);
  return { def: raw ? wrapPaneView(plugin, kind, raw) : undefined, on: !!p && pluginOn(p) };
}

/** Whether a plugin pane's view keeps its icon on a custom-named tab. */
export function viewShowsIconOnNamedTab(view: PluginView): boolean {
  return paneView(view.plugin, view.kind).def?.showIconOnNamedTab === true;
}

/** The handler of a command that a plugin that is on runs. */
export function pluginCommand(id: string): CommandDef | undefined {
  for (const p of activePlugins()) {
    const c = p.commands?.[id];
    if (c) {
      // What only describes it is passed on; what calls into the plugin is
      // contained (safeInvoke), with a safe answer when it throws.
      return {
        ...(c.detached ? { detached: true } : {}),
        ...(c.captureInEditor ? { captureInEditor: true } : {}),
        ...(c.targets ? { targets: c.targets } : {}),
        ...(c.multiple ? { multiple: true } : {}),
        ...(c.danger ? { danger: true } : {}),
        ...(c.icon ? { icon: c.icon } : {}),
        ...(c.label ? { label: c.label } : {}),
        ...(c.labelMany ? { labelMany: c.labelMany } : {}),
        ...(c.enabled ? { enabled: (targets) => safeInvoke(p.id, `commands.${id}.enabled`, () => c.enabled!(targets), false) } : {}),
        ...(c.disabledReason
          ? { disabledReason: (targets) => safeInvoke(p.id, `commands.${id}.disabledReason`, () => c.disabledReason!(targets)) }
          : {}),
        ...(c.keyTargets ? { keyTargets: () => safeInvoke(p.id, `commands.${id}.keyTargets`, () => c.keyTargets!()) } : {}),
        ...(c.hold ? { hold: (targets) => safeInvoke(p.id, `commands.${id}.hold`, () => c.hold!(targets)) } : {}),
        ...(c.submenu ? { submenu: (targets) => safeInvoke(p.id, `commands.${id}.submenu`, () => c.submenu!(targets), []) } : {}),
        run: (targets, opts) => void safeInvoke(p.id, `commands.${id}.run`, () => (targets || opts ? c.run(targets, opts) : c.run())),
      };
    }
    for (const panel of p.panels ?? []) if (panel.command === id) return panelCommand(panel);
  }
  return undefined;
}

/** Whether a command belongs to a plugin that is off or suspended (it is then
 * disabled and runs nothing). */
export function commandOfOffPlugin(id: string): boolean {
  return plugins.some((p) => !pluginOn(p) && (!!p.commands?.[id] || (p.panels ?? []).some((panel) => panel.command === id)));
}

/** Whether command `id` is allowed inside a detached standalone tab window
 * (either a core detached command or a plugin command with `detached: true`). */
export function isDetachedCommandAllowed(id: string): boolean {
  if (DETACHED_CORE_COMMANDS.has(id)) return true;
  return plugins.some((p) => p.commands?.[id]?.detached === true);
}

/** Whether command `id` is intercepted in capture phase inside Monaco editors
 * and pane inputs (declared by an active plugin command with `captureInEditor: true`). */
export function isCommandCapturedInEditor(id: string): boolean {
  return activePlugins().some((p) => p.commands?.[id]?.captureInEditor === true);
}

/** Adapts a persisted legacy leaf (currently CodeLeaf) into a synthetic PluginView
 * owned by whichever registered plugin declares matching `legacyLeafKind`, or undefined. */
export function adaptLegacyLeaf(leaf: L.Leaf): L.PluginView | undefined {
  if (L.isCodeLeaf(leaf)) {
    const owner = plugins.find((p) => p.legacyLeafKind === 'code');
    if (!owner) return undefined;
    return { id: leaf.code.id, plugin: owner.id, kind: 'code', folder: leaf.code.folder };
  }
  return undefined;
}

/** Returns the PluginView for either a PluginLeaf or an adapted legacy leaf. */
export function leafView(leaf: L.Leaf): L.PluginView | undefined {
  return L.isPluginLeaf(leaf) ? leaf.view : adaptLegacyLeaf(leaf);
}

/** Counts open panes across machines owned by a plugin (including any legacy
 * leaf kind claimed by `legacyLeafKind`). */
export function openPanesForPlugin(
  pluginOrId: string | Pick<PluginDef, 'id' | 'legacyLeafKind'>,
  machines: Record<string, { layout?: L.Layout }>,
): number {
  const p = typeof pluginOrId === 'string' ? plugins.find((x) => x.id === pluginOrId) : pluginOrId;
  const pluginId = typeof pluginOrId === 'string' ? pluginOrId : pluginOrId.id;
  const handlesCode = p?.legacyLeafKind === 'code';
  let count = 0;
  for (const mt of Object.values(machines)) {
    if (!mt.layout) continue;
    for (const ws of mt.layout.workspaces) {
      count += L.pluginViews(ws, pluginId).length;
      if (handlesCode) count += L.codeViews(ws).length;
    }
  }
  return count;
}

/** The items the plugins that are on add to the menu of an object (PluginDef.menus
 * by its kind), in plugin order; a plugin that throws adds none. */
export function pluginMenuEntries(ref: ObjectRef, ctx: MenuContext = {}): MenuEntry[] {
  const out: MenuEntry[] = [];
  for (const p of activePlugins()) {
    // Called with a reference of the kind it is kept under.
    const fn = p.menus?.[ref.kind] as ((ref: ObjectRef, ctx: MenuContext) => MenuEntry[]) | undefined;
    if (!fn) continue;
    const entries = safeInvoke(p.id, `menus.${ref.kind}`, () => fn(ref, ctx), []);
    if (Array.isArray(entries) && entries.length) out.push(...entries);
  }
  return out;
}

/** The context of objects of a kind that a plugin that is on gives agents
 * (PluginDef.agentContext), the first one's; a plugin's errors are its
 * own (a read that throws rejects, a label that throws names nothing). */
export function pluginAgentContext(kind: ObjectKind): AgentContextKind<ObjectKind> | undefined {
  for (const p of activePlugins()) {
    const def = p.agentContext?.[kind] as AgentContextKind<ObjectKind> | undefined;
    if (!def) continue;
    return {
      read: (ref, o) => def.read(ref, o),
      ...(def.label ? { label: (ref) => safeInvoke(p.id, `agentContext.${kind}.label`, () => def.label!(ref)) } : {}),
    };
  }
  return undefined;
}

/** The agents that take what is handed to them, of the plugins that are
 * on (PluginDef.agentTargets): at work now, else those they can start on
 * machine m in dir; ids are made unique by their plugins'. */
export function pluginHandTargets(start?: { m: string; dir?: string }): HandTarget[] {
  const out: HandTarget[] = [];
  for (const p of activePlugins()) {
    const def = p.agentTargets;
    if (!def) continue;
    const list = start
      ? def.start
        ? safeInvoke(p.id, 'agentTargets.start', () => def.start!(start.m, start.dir), [])
        : []
      : safeInvoke(p.id, 'agentTargets.list', () => def.list(), []);
    for (const target of Array.isArray(list) ? list : []) out.push({ ...target, id: `${p.id}:${target.id}` });
  }
  return out;
}

/** Hands a safe web URL to active plugins implementing `openWebLink`; returns
 * true when a plugin handled it synchronously (or started an async flow), false
 * to fall back to window.open synchronously. */
export function tryOpenWebLink(url: string, m: string, opts?: { ask?: boolean }): boolean {
  for (const p of activePlugins()) {
    if (!p.openWebLink) continue;
    if (safeInvoke(p.id, 'openWebLink', () => p.openWebLink!(url, m, opts), false)) return true;
  }
  return false;
}

/** Dispatches a legacy top-level /ws event (`t`) to every active plugin declaring
 * a handler for it in `PluginDef.hubEvents`. */
export function pluginHubEvent(type: string, msg: Record<string, unknown>): void {
  for (const p of activePlugins()) {
    const fn = p.hubEvents?.[type];
    if (!fn) continue;
    safeInvoke(p.id, `hubEvents.${type}`, () => fn(msg));
  }
}

/** Runs every active plugin's `beforeDock` hook (e.g. reparenting native
 * WebContentsViews back to the main window) before a detached window closes. */
export async function runBeforeDock(m: string, leaves: readonly L.Leaf[]): Promise<void> {
  const tasks: Promise<unknown>[] = [];
  for (const p of activePlugins()) {
    if (!p.beforeDock) continue;
    const res = safeInvoke(p.id, 'beforeDock', () => p.beforeDock!(m, leaves));
    if (res && typeof (res as Promise<unknown>).then === 'function') {
      tasks.push(
        (res as Promise<unknown>).catch((err) => {
          console.warn(`plugin ${p.id}: beforeDock`, err);
          recordPluginError(p.id, err, 'beforeDock');
        }),
      );
    }
  }
  if (tasks.length) await Promise.allSettled(tasks);
}

/** Whether any registered plugin declares `key` in `settings.hiddenKeys`. */
export function isSettingHiddenByPlugin(key: string, list: readonly PluginDef[] = plugins): boolean {
  return list.some((p) => p.settings?.hiddenKeys?.includes(key) === true);
}

/** Resolves a settings page alias declared in `PluginSettingsDef.aliases` to its canonical section. */
export function resolvePluginSettingsAlias(page: string, list: readonly PluginDef[] = plugins): string | undefined {
  return list.find((p) => p.settings?.aliases?.includes(page))?.settings?.section;
}

/** Extra untranslated search keywords declared by plugins owning `section`. */
export function pluginSettingsKeywords(section: string, list: readonly PluginDef[] = plugins): string[] {
  const out: string[] = [];
  for (const p of list) {
    if (p.settings?.section === section && p.settings.keywords?.length) {
      out.push(...p.settings.keywords);
    }
  }
  return out;
}

/** Evaluates `PluginSettingsDef.hasPage()` safely with error isolation. */
export function pluginHasSettingsPage(p: Pick<PluginDef, 'id' | 'settings'>): boolean {
  const fn = p.settings?.hasPage;
  if (!fn) return false;
  return safeInvoke(p.id, 'settings.hasPage', () => fn(), false);
}

/** A panel's command shows it, or hides the sidebar when it is shown. */
let panelCommand: (panel: PanelDef) => CommandDef = () => ({ run() {} });
export function setPanelCommand(f: (panel: PanelDef) => CommandDef) {
  panelCommand = f;
}

/** The palette's items of the plugins that are on. */
export const pluginPaletteItems = (): PaletteItem[] =>
  activePlugins().flatMap((p) => (p.paletteItems ? safeInvoke(p.id, 'paletteItems', () => p.paletteItems!(), []) : []));

/** The kinds of tab the plugins that are on add to the new-tab menu for
 * machine m, in plugin order: a group for each plugin that has any, but
 * the items naming a group (NewTabItem.group) of every plugin in one, where
 * the first of them is. */
export function newTabGroups(m: string): NewTabItem[][] {
  const groups = new Map<string, NewTabItem[]>();
  for (const p of activePlugins()) {
    const items = p.newTabItems ? safeInvoke(p.id, 'newTabItems', () => p.newTabItems!(m), []) : [];
    for (const item of items) {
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
    if (!p.workspaceCreated) continue;
    safeInvoke(p.id, 'workspaceCreated', () => p.workspaceCreated!(m, ws));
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
  if (!p?.onMessage) return;
  safeInvoke(p.id, 'onMessage', () => p.onMessage!(m, data));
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
  if (isPluginSuspended(p.id)) return undefined;
  try {
    return f();
  } catch (e) {
    if (!warned.has(`${p.id}.${what}`)) {
      warned.add(`${p.id}.${what}`);
      console.warn(`plugin ${p.id}: viewStatus.${what}`, e);
    }
    recordPluginError(p.id, e, `viewStatus.${what}`);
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
    if (!pluginOn(p)) return [];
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
    const checkStatusPlugins = () => {
      const now = statusPlugins();
      if (now === on) return;
      on = now;
      subscribeStatuses();
      statusChanged();
    };
    const resub = () => {
      subscribeStatuses();
      on = statusPlugins();
      statusChanged();
    };
    statusOff = [
      usePluginList.subscribe(resub),
      useSettings.subscribe(checkStatusPlugins),
      useAccess.subscribe(checkStatusPlugins),
      subscribeSuspendedPlugins(resub),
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
export function describeView(m: string, view: import('../workbench/layout').PluginView) {
  const { def } = paneView(view.plugin, view.kind);
  return {
    def,
    title: def?.title(m, view) ?? view.plugin,
    aboutTitle: def?.aboutTitle?.(m, view),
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
let viewOff: Array<() => void> = [];

function viewsChanged() {
  for (const f of [...viewListeners]) f();
}

function subscribeViews() {
  for (const off of viewSubs) off();
  viewSubs = plugins.flatMap((p) => {
    if (!pluginOn(p)) return [];
    return Object.entries(p.paneViews ?? {}).flatMap(([kind, def]) => {
      if (!def.subscribe) return [];
      const off = safeInvoke(p.id, `paneViews.${kind}.subscribe`, () => def.subscribe!(viewsChanged));
      return off ? [off] : [];
    });
  });
}

const viewPlugins = () =>
  activePlugins()
    .filter((p) => Object.values(p.paneViews ?? {}).some((def) => def.subscribe))
    .map((p) => p.id)
    .join();

/** Calls fn whenever what the app shows of a plugin's pane (describeView,
 * PaneViewDef.iconFor) may have changed: the plugin's state its drawer
 * reads (PaneViewDef.subscribe), or the plugins; returns an unsubscribe. */
export function onViewChange(fn: () => void): () => void {
  viewListeners.add(fn);
  if (viewListeners.size === 1) {
    subscribeViews();
    let on = viewPlugins();
    const checkViewPlugins = () => {
      const now = viewPlugins();
      if (now === on) return;
      on = now;
      subscribeViews();
      viewsChanged();
    };
    const resub = () => {
      subscribeViews();
      on = viewPlugins();
      viewsChanged();
    };
    viewOff = [
      usePluginList.subscribe(resub),
      useSettings.subscribe(checkViewPlugins),
      useAccess.subscribe(checkViewPlugins),
      subscribeSuspendedPlugins(resub),
    ];
  }
  return () => {
    if (!viewListeners.delete(fn) || viewListeners.size) return;
    for (const off of [...viewSubs, ...viewOff]) off();
    viewSubs = [];
    viewOff = [];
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
  return `${d.title}\n${d.aboutTitle ?? ''}\n${d.path ?? ''}\n${d.directory ?? ''}\n${d.preview}`;
}

/** A React hook: describeView of a plugin's pane, kept current (useViewsOf). */
export function useDescribeView(m: string, view: PluginView): ReturnType<typeof describeView> {
  useViewsOf(() => describedView(m, view));
  return describeView(m, view);
}

// One shared subscription to every active plugin's WorkspaceIndicatorDef,
// mirroring onViewStatus / onViewChange: ref-counted on listeners and torn down
// automatically when plugins are disabled, suspended, or replaced.
const indicatorListeners = new Set<() => void>();
let indicatorSubs: Array<() => void> = [];
let indicatorOff: Array<() => void> = [];
let indicatorVersion = 0;

function indicatorsChanged() {
  indicatorVersion++;
  for (const f of [...indicatorListeners]) f();
}

function subscribeIndicators() {
  for (const off of indicatorSubs) off();
  indicatorSubs = plugins.flatMap((p) => {
    if (!pluginOn(p) || !p.workspaceIndicator) return [];
    const off = safeInvoke(p.id, 'workspaceIndicator.subscribe', () => p.workspaceIndicator!.subscribe(indicatorsChanged));
    return off ? [off] : [];
  });
}

const indicatorPlugins = () =>
  activePlugins()
    .filter((p) => p.workspaceIndicator)
    .map((p) => p.id)
    .join();

/** Calls `fn` whenever any workspace indicator may have changed; returns unsubscribe. */
export function onWorkspaceIndicatorChange(fn: () => void): () => void {
  indicatorListeners.add(fn);
  if (indicatorListeners.size === 1) {
    subscribeIndicators();
    let on = indicatorPlugins();
    const checkIndicatorPlugins = () => {
      const now = indicatorPlugins();
      if (now === on) return;
      on = now;
      subscribeIndicators();
      indicatorsChanged();
    };
    const resub = () => {
      subscribeIndicators();
      on = indicatorPlugins();
      indicatorsChanged();
    };
    indicatorOff = [
      usePluginList.subscribe(resub),
      useSettings.subscribe(checkIndicatorPlugins),
      useAccess.subscribe(checkIndicatorPlugins),
      subscribeSuspendedPlugins(resub),
    ];
  }
  return () => {
    if (!indicatorListeners.delete(fn) || indicatorListeners.size) return;
    for (const off of [...indicatorSubs, ...indicatorOff]) off();
    indicatorSubs = [];
    indicatorOff = [];
  };
}

/** Workspace indicators contributed by active plugins for `(m, ws)`. */
export function workspaceIndicators(m: string, ws: string): WorkspaceIndicator[] {
  const out: WorkspaceIndicator[] = [];
  for (const p of activePlugins()) {
    const def = p.workspaceIndicator;
    if (!def) continue;
    const ind = safeInvoke(p.id, 'workspaceIndicator.get', () => def.get(m, ws));
    if (ind) out.push(ind);
  }
  return out;
}

/** Reactive hook returning workspace indicators contributed by active plugins
 * for `(m, ws)`, automatically clearing indicators when a plugin is disabled
 * or suspended. */
export function useWorkspaceIndicators(m: string, ws: string): WorkspaceIndicator[] {
  const v = useSyncExternalStore(onWorkspaceIndicatorChange, () => indicatorVersion);
  return useMemo(() => workspaceIndicators(m, ws), [v, m, ws]);
}
