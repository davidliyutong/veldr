import { activation, bindHubPlugin, hasHubPlugin, useHubPlugins } from '../core/hubPlugins';
import { installDocumentLookup } from '../state/panes';
// The plugins the app has and which of them are on (api.ts).
import { createElement, memo, type ComponentType, useMemo, useSyncExternalStore } from 'react';
import { create } from 'zustand';
import { PluginBoundary, type PluginBoundaryProps } from './PluginBoundary';
import { ownedMenu, type MenuEntry } from '@workspace/ui/contextMenu';
import { previewFor, type EditorPreview } from '../editor/preview';
import type { SelectionTarget } from '../editor/selection';
import { DETACHED_CORE_COMMANDS } from '../core/detachedCommands';
import { t } from '../i18n';
import { statusRank, type AgentStatus } from '../lib/machine';
import { builtinDefaults, useSettings, type Section } from '../core/settings';
import type { NotificationTarget } from '../host';
import * as L from '../core/layout';
import type { PluginView } from '../core/layout';
import { isStandalonePage } from '../platform/windowMode';
import { captureNavigation } from '../state/writeContext';
import { residentRegistry } from '../core/residentRegistry';
import { useStore } from '../state/store';
import { refKey, type ObjectKind, type ObjectRef } from '@workspace/ui/objects';
import {
  type AgentContextKind,
  type CommandDef,
  type CommandTargets,
  type HandTarget,
  type MenuContext,
  type NewTabItem,
  type OverlayDef,
  type PaletteItem,
  type PanelDef,
  type PaneViewDef,
  type PluginDef,
  type TerminalOverlayDef,
  type TerminalOverlayProps,
  type UnopenedAgent,
  type ViewSeenOptions,
  type WorkspaceDialogSectionDef,
  type WorkspaceIndicator,
} from './api';
import { isPluginSuspended, pluginHost, recordPluginError, safeInvoke, subscribeSuspendedPlugins, useSuspendedPlugins } from './platform';
import { PanelShownContext } from '@workspace/ui/PanelHeader';
import { PanelPaneBody, PanelPaneHeader } from './panelHeader';

import {
  prepareCatalog,
  changeCatalog,
  validateCatalog,
  loaderFor,
  currentPlugin,
  isPluginPending,
  PANEL_VIEW,
  publishDefinition,
  panelCommand,
  allPlugins,
  usePluginList,
  pluginOn,
  pluginEnabled,
  enabledOn,
  activePlugins,
  useActivePlugins,
  actionOwner,
  machineOwner,
  capturePluginAction,
} from './catalog';
import { paneSource, applyStagedEdits, resetEdits } from './hot';
import { observeContributions } from './subscriptions';
export { updateBuiltin, updatePanelCommand, updatePaneBody, updatePreviewBody } from './hot';
export {
  BUILTIN_STATUS_WIDGETS,
  PANEL_VIEW,
  allPlugins,
  usePluginList,
  registerPluginLoader,
  ensurePluginLoaded,
  isPluginPending,
  enableSetting,
  pluginSwitch,
  pluginOn,
  pluginEnabled,
  enabledOn,
  capturePluginSwitch,
  activePlugins,
  isPluginOn,
  useActivePlugins,
  useEnabledPlugins,
  usePluginActivation,
  usePluginOn,
  pluginSwitchesOn,
  capturePluginAction,
} from './catalog';

// Callers preflight the catalog before acquiring any window resources.
export function preparePlugins(list: readonly PluginDef[], command?: (panel: PanelDef) => CommandDef) {
  return prepareCatalog(list, registerInHost, command);
}

export function changePlugins(remove: ReadonlySet<PluginDef>, add: readonly PluginDef[]) {
  changeCatalog(remove, add, registerInHost);
}

export function definePlugins(list: readonly PluginDef[]) {
  preparePlugins(list)();
}
function registerInHost(p: PluginDef) {
  resetEdits(p);
  const loader = loaderFor(p);
  loader?.reset();
  pluginHost.register({
    id: p.id,
    activationEvents: p.activationEvents,
    discardPending:
      loader &&
      (() => {
        resetEdits(p);
        loader.discard();
      }),
    load: loader
      ? async () => {
          const next = loader.prepare(await loader.load());
          if (hasHubPlugin(p)) bindHubPlugin(next);
          if (currentPlugin(p.id) !== p || !pluginOn(next)) throw new Error('Plugin registration changed during loading');
          // Standalone windows must be routable before any activation.
          // Keep their original route identity when the stub becomes live.
          if (next.standaloneRoutes?.some((route) => !p.standaloneRoutes?.includes(route)))
            throw new Error('standalone routes must be declared by the manifest: ' + p.id);
          const prepared = allPlugins();
          validateCatalog(prepared.map((owner) => (owner === p ? next : owner)));
          const standalone = isStandalonePage();
          return {
            id: next.id,
            activationEvents: next.activationEvents,
            activate: standalone ? undefined : next.activate,
            deactivate: standalone ? undefined : next.deactivate,
            ready(signal: AbortSignal) {
              const current = applyStagedEdits(p, next);
              // A different lazy plugin may have finished activation
              // while this one was awaiting its hooks.
              if (allPlugins() !== prepared) validateCatalog(allPlugins().map((owner) => (owner === p ? current : owner)));
              loader.replay(current, signal);
              if (signal.aborted || currentPlugin(p.id) !== p || !pluginOn(current)) return;
              publishDefinition(p, current);
            },
          };
        }
      : undefined,
    activate: p.activate,
    deactivate: p.deactivate,
  });
}

/** The settings section of p: the one it names, else the one the hub
 * says is its (Section.plugin). */
export function pluginSection(p: PluginDef, sections: readonly Section[] = useSettings.getState().sections): string | undefined {
  return p.settings?.section ?? sections.find((s) => s.plugin === p.id)?.id;
}

/** The id of the plugin a settings section belongs to: the hub's word
 * for it (Section.plugin), else the plugin naming it. */
export function sectionPlugin(
  section: string,
  sections: readonly Section[] = useSettings.getState().sections,
  catalog: readonly PluginDef[] = allPlugins(),
): string | undefined {
  return sections.find((s) => s.id === section)?.plugin ?? catalog.find((p) => p.settings?.section === section)?.id;
}

export { PluginBoundary as PluginSettingsBoundary, type PluginBoundaryProps as PluginSettingsBoundaryProps };

/** A plugin's panels this window can show (PanelDef.available). */
const panelsHere = (p: PluginDef): PanelDef[] =>
  (p.panels ?? []).filter((panel) => !panel.available || safeInvoke(p.id, `panels.${panel.id}.available`, () => panel.available!(), false));

export const activePanels = (machine?: string): PanelDef[] => activePlugins(machine).flatMap(panelsHere);

// Bind a menu item to the original plugin registration. A new
// registration can reuse both the panel id and the definition object.
export function capturePanel(machine: string, panel: PanelDef) {
  const owner = activePlugins(machine).find((p) => p.panels?.includes(panel));
  if (!owner) return () => false;
  const valid = capturePluginAction(machine, owner.id);
  return () => {
    if (!valid?.()) return false;
    const matches = activePanels(machine).filter((p) => p.id === panel.id);
    return matches.length === 1 && matches[0] === panel;
  };
}

function previewEnabled(preview: EditorPreview, machine: string, values = useSettings.getState().values) {
  const state = values[preview.setting];
  return (state?.machines?.[machine] ?? state?.value ?? builtinDefaults[preview.setting]) !== false;
}

function editorPreviewHubKey(list: readonly PluginDef[], hub: ReturnType<typeof useHubPlugins.getState>): string {
  let key = '';
  for (const owner of list) {
    if (!owner.editorPreviews?.length) continue;
    key += `${owner.id}:${activation(owner.id, hub) ?? ''}\0`;
  }
  return key;
}

function matchEditorPreview(
  list: readonly PluginDef[],
  suspended: readonly string[],
  values: ReturnType<typeof useSettings.getState>['values'],
  machine: string,
  path: string,
  _hubKey: string,
) {
  const candidates = list.flatMap((owner) => {
    if (!owner.editorPreviews || suspended.includes(owner.id) || !pluginEnabled(owner, values, machine)) return [];
    return owner.editorPreviews.flatMap((preview) => {
      if (!previewEnabled(preview, machine, values)) return [];
      return [{ owner, preview, matches: (file: string) => safeInvoke(owner.id, 'preview.matches', () => preview.matches(file), false) }];
    });
  });
  return previewFor(path, candidates);
}

function lifetimeOfPlugin(id: string, _hubKey: string) {
  return pluginHost.lifetime(id);
}

/** Select only among currently available renderers. Anchor callbacks run
 * outside React's error boundaries and need the provider's fault tracker. */
export function useEditorPreview(machine: string, path: string) {
  const list = usePluginList((s) => s.list);
  const suspended = useSuspendedPlugins();
  const hubKey = useHubPlugins((s) => editorPreviewHubKey(list, s));
  const values = useSettings((s) => s.values);
  const match = useMemo(
    () => matchEditorPreview(list, suspended, values, machine, path, hubKey),
    [list, suspended, values, machine, path, hubKey],
  );
  const owner = match?.owner;
  const preview = match?.preview;
  const lifetime = owner ? lifetimeOfPlugin(owner.id, hubKey) : undefined;
  return useMemo(() => {
    if (!owner || !preview || !lifetime) return;
    const active = actionOwner(owner);
    const current = () => active() && enabledOn(owner, machine) && previewEnabled(preview, machine, useSettings.getState().values);
    const provider: EditorPreview = {
      ...preview,
      ready: (el) => current() && safeInvoke(owner.id, 'preview.ready', () => preview.ready(el), false),
      anchors: (el) => (current() ? safeInvoke(owner.id, 'preview.anchors', () => preview.anchors(el), []) : []),
    };
    return { owner, provider, current };
  }, [owner, preview, machine, lifetime]);
}

function panelPluginsStateKey(list: readonly PluginDef[], fn: (p: PluginDef) => boolean): string {
  let key = '';
  for (const p of list) {
    if (!p.panels?.length) continue;
    key += fn(p) ? '1' : '0';
  }
  return key;
}

export function usePanels(): PanelDef[] {
  const list = usePluginList((s) => s.list);
  const storeKey = useStore((s) => panelPluginsStateKey(list, (p) => pluginEnabled(p, undefined, s.machineId)));
  const hubKey = useHubPlugins(() => {
    const machine = useStore.getState().machineId;
    return panelPluginsStateKey(list, (p) => pluginEnabled(p, undefined, machine));
  });
  const settingsKey = useSettings((s) => {
    const machine = useStore.getState().machineId;
    return panelPluginsStateKey(list, (p) => pluginEnabled(p, s.values, machine));
  });
  const suspendedKey = useSyncExternalStore(subscribeSuspendedPlugins, () => panelPluginsStateKey(list, (p) => isPluginSuspended(p.id)));
  return useMemo(() => {
    const out: PanelDef[] = [];
    let idx = 0;
    for (const p of list) {
      if (!p.panels?.length) continue;
      if (storeKey[idx] === '1' && hubKey[idx] === '1' && settingsKey[idx] === '1' && suspendedKey[idx] === '0') {
        out.push(...panelsHere(p));
      }
      idx++;
    }
    return out;
  }, [list, storeKey, hubKey, settingsKey, suspendedKey]);
}

/** Reactive hook of overlays contributed by active (non-suspended) plugins. */
export function useOverlays(): Array<{ plugin: PluginDef; overlay: OverlayDef }> {
  const active = useActivePlugins();
  return useMemo(() => active.flatMap((plugin) => (plugin.overlays ?? []).map((overlay) => ({ plugin, overlay }))), [active]);
}

// Resident features are installed for the window rather than activated
// from the per-machine list. Both window types share this mount point.
const useResidentOverlays = create(() => new Map<string, ComponentType>());
export const registerResidentOverlay = residentRegistry<ComponentType>('window overlay', (views) =>
  useResidentOverlays.setState(new Map(views), true),
).register;

export function PluginOverlays() {
  const residents = useResidentOverlays();
  const overlays = useOverlays();
  if (!overlays.length && !residents.size) return null;
  return createElement(
    'span',
    { 'data-plugin-overlays': '', style: { display: 'contents' } },
    Array.from(residents, ([id, View]) => createElement(View, { key: id })),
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
 * Subscribes narrowly to the enable-switch and suspension state of
 * plugins that declare terminal overlays so unrelated preference changes never
 * re-render terminals. */
export function useTerminalOverlays(machine?: string): Array<{ plugin: PluginDef; overlay: TerminalOverlayDef }> {
  const list = usePluginList((s) => s.list);
  const hubKey = useHubPlugins(() => terminalOverlayStateKey(list, (p) => pluginEnabled(p, undefined, machine)));
  const settingsKey = useSettings((s) => terminalOverlayStateKey(list, (p) => pluginEnabled(p, s.values, machine)));
  const suspendedKey = useSyncExternalStore(subscribeSuspendedPlugins, () => terminalOverlayStateKey(list, (p) => isPluginSuspended(p.id)));
  return useMemo(() => {
    const out: Array<{ plugin: PluginDef; overlay: TerminalOverlayDef }> = [];
    let idx = 0;
    for (const plugin of list) {
      if (!plugin.terminalOverlays?.length) continue;
      if (hubKey[idx] === '1' && settingsKey[idx] === '1' && suspendedKey[idx] === '0') {
        for (const overlay of plugin.terminalOverlays) out.push({ plugin, overlay });
      }
      idx++;
    }
    return out;
  }, [list, hubKey, settingsKey, suspendedKey]);
}

/** Renders all active plugins' terminal overlays inside isolated error boundaries. */
export const TerminalOverlays = memo(function TerminalOverlays(props: TerminalOverlayProps) {
  const overlays = useTerminalOverlays(props.m);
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

/** WorkspaceDialog form sections registered by active plugins. */
export function useWorkspaceDialogSections(): Array<{ plugin: PluginDef; section: WorkspaceDialogSectionDef }> {
  return useActivePlugins().flatMap((plugin) => (plugin.workspaceDialogSections ?? []).map((section) => ({ plugin, section })));
}

/** A plugin's panel by its id. */
export function findPanel(plugin: string, id: unknown): PanelDef | undefined {
  return currentPlugin(plugin)?.panels?.find((x) => x.id === id);
}

/** The plugin a panel belongs to. */
export function panelPlugin(panel: PanelDef): PluginDef | undefined {
  return allPlugins().find((p) => p.panels?.includes(panel));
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
      component: ({ pane, view, shown }) => {
        const panel = findPanel(view.plugin, view.panel);
        return panel
          ? createElement(
              PanelShownContext.Provider,
              { value: shown ?? true },
              createElement(PanelPaneBody, { pane, id: panel.id }, createElement(panel.component)),
            )
          : null;
      },
    };
    panelViews.set(p, def);
  }
  return def;
}

function recipients(accept: (p: PluginDef) => unknown, machine?: string) {
  return activePlugins(machine)
    .filter(accept)
    .map((p) => ({ p, current: machine ? machineOwner(p, machine) : actionOwner(p) }));
}

const wrappedPaneViews = new WeakMap<PaneViewDef, { owner: PluginDef; lifetime: symbol | undefined; kind: string; def: PaneViewDef }>();

function wrapPaneView(owner: PluginDef, kind: string, raw: PaneViewDef): PaneViewDef {
  const plugin = owner.id;
  const lifetime = pluginHost.lifetime(plugin);
  const cached = wrappedPaneViews.get(raw);
  if (cached?.owner === owner && cached.lifetime === lifetime && cached.kind === kind) return cached.def;
  const current = actionOwner(owner);
  const wrapped: PaneViewDef = {
    icon: raw.icon,
    ...(raw.iconFor ? { iconFor: (m, view) => safeInvoke(plugin, `paneViews.${kind}.iconFor`, () => raw.iconFor!(m, view)) } : {}),
    title: (m, view) => safeInvoke(plugin, `paneViews.${kind}.title`, () => raw.title(m, view), plugin),
    ...(raw.aboutTitle
      ? { aboutTitle: (m, view) => safeInvoke(plugin, `paneViews.${kind}.aboutTitle`, () => raw.aboutTitle!(m, view), plugin) }
      : {}),
    ...(raw.path ? { path: (m, view) => safeInvoke(plugin, `paneViews.${kind}.path`, () => raw.path!(m, view)) } : {}),
    ...(raw.directory ? { directory: (m, view) => safeInvoke(plugin, `paneViews.${kind}.directory`, () => raw.directory!(m, view)) } : {}),
    ...(raw.moved
      ? { moved: (view, to, relocate) => safeInvoke(plugin, `paneViews.${kind}.moved`, () => raw.moved!(view, to, relocate)) }
      : {}),
    ...(raw.doc ? { doc: (m, view) => safeInvoke(plugin, `paneViews.${kind}.doc`, () => raw.doc!(m, view)) } : {}),
    ...(raw.preview ? { preview: (m, view) => safeInvoke(plugin, `paneViews.${kind}.preview`, () => raw.preview!(m, view), false) } : {}),
    ...(raw.pathHistory ? { pathHistory: true } : {}),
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
      ? { startRename: (m, view) => current() && void safeInvoke(plugin, `paneViews.${kind}.startRename`, () => raw.startRename!(m, view)) }
      : {}),
    ...(raw.useTabIndicator ? { useTabIndicator: raw.useTabIndicator } : {}),
    ...(raw.menu
      ? {
          menu: (m, view) => {
            const valid = current() && capturePluginAction(m, plugin);
            return !valid ? [] : safeInvoke(plugin, `paneViews.${kind}.menu`, () => ownedMenu(raw.menu!(m, view), valid), []);
          },
        }
      : {}),
    ...(raw.showIconOnNamedTab ? { showIconOnNamedTab: true } : {}),
    ...(raw.keepMounted
      ? { keepMounted: (view) => safeInvoke(plugin, `paneViews.${kind}.keepMounted`, () => raw.keepMounted!(view), undefined) }
      : {}),
    ...(raw.focus
      ? { focus: (m, pane, view) => current() && void safeInvoke(plugin, `paneViews.${kind}.focus`, () => raw.focus!(m, pane, view)) }
      : {}),
    component: raw.component,
  };
  wrappedPaneViews.set(raw, { owner, kind, lifetime, def: wrapped });
  return wrapped;
}

/** The drawer of a pane kind, also of a plugin that is off (it says so).
 * Only a plugin's own keys count: the kind comes from a layout any client
 * can write. */
export function paneView(plugin: string, kind: string, machine?: string): { def?: PaneViewDef; on: boolean } {
  const p = currentPlugin(plugin);
  const own = p?.paneViews && Object.hasOwn(p.paneViews, kind) ? p.paneViews[kind] : undefined;
  const raw = own ?? (kind === PANEL_VIEW && p?.panels?.length ? panelView(p) : undefined);
  return { def: raw && p ? wrapPaneView(p, kind, raw) : undefined, on: !!p && pluginOn(p, undefined, machine) };
}

/** A plugin's name as the user reads it (its id when this version has no
 * such plugin). */
export function pluginName(id: string): string {
  const p = currentPlugin(id);
  return p ? t(p.title) : id;
}

/** What a plugin's pane can show, which its body and its title follow. A
 * layout written by a newer version, or kept from before a plugin dropped a
 * view, can name a plugin or a view this version lacks. */
export type PaneViewState =
  | { readonly kind: 'shown'; readonly def: PaneViewDef }
  | { readonly kind: 'off'; readonly def: PaneViewDef }
  /** Stopped after errors (its boundary says so). */
  | { readonly kind: 'suspended'; readonly def: PaneViewDef }
  /** On, but its code is still to load and its stub does not name the view. */
  | { readonly kind: 'loading' }
  | { readonly kind: 'noView' }
  | { readonly kind: 'noPlugin' };

export function paneViewState(view: PluginView, machine?: string): PaneViewState {
  if (!currentPlugin(view.plugin)) return { kind: 'noPlugin' };
  const { def, on } = paneView(view.plugin, view.kind, machine);
  if (!def || (view.kind === PANEL_VIEW && !findPanel(view.plugin, view.panel)))
    return on && isPluginPending(view.plugin) ? { kind: 'loading' } : { kind: 'noView' };
  if (isPluginSuspended(view.plugin)) return { kind: 'suspended', def };
  return on ? { kind: 'shown', def } : { kind: 'off', def };
}

/** Whether a plugin pane's view keeps its icon on a custom-named tab. */
export function viewShowsIconOnNamedTab(view: PluginView): boolean {
  return paneView(view.plugin, view.kind).def?.showIconOnNamedTab === true;
}

// Explicit targets can span machines. A menu on a background machine
// does not inherit the foreground machine's switch.
function commandMachines(targets?: CommandTargets) {
  if (targets) return [...new Set(targets.map((target) => target.m))];
  const machine = useStore.getState().machineId;
  return machine ? [machine] : [];
}

function commandAvailable(p: PluginDef, machines: readonly string[]) {
  return pluginOn(p) && machines.every((machine) => enabledOn(p, machine));
}

// An activation may yield while a switch changes twice. Keep both the
// registration and each original machine for the eventual invocation.
export function captureCommandOwner(p: PluginDef, targets?: CommandTargets) {
  const machines = commandMachines(targets);
  const selected = captureNavigation();
  const checks = machines.map((m) => machineOwner(p, m));
  const current = actionOwner(p);
  return () => selected() && current() && checks.every((check) => check());
}

/** The handler of a command that a plugin that is on runs. */
export function pluginCommand(id: string, targets?: CommandTargets): CommandDef | undefined {
  for (const p of allPlugins()) {
    const panel = p.commands?.[id] ? undefined : p.panels?.find((panel) => panel.command === id);
    const c = p.commands?.[id] ?? (panel && panelCommand(panel));
    if (c && commandAvailable(p, commandMachines(targets))) {
      const current = captureCommandOwner(p, targets);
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
        ...(c.shown ? { shown: () => current() && safeInvoke(p.id, `commands.${id}.shown`, () => c.shown!(), false) } : {}),
        ...(c.enabled
          ? { enabled: (targets) => current() && safeInvoke(p.id, `commands.${id}.enabled`, () => c.enabled!(targets), false) }
          : {}),
        ...(c.disabledReason
          ? {
              disabledReason: (targets) =>
                !current() ? undefined : safeInvoke(p.id, `commands.${id}.disabledReason`, () => c.disabledReason!(targets)),
            }
          : {}),
        ...(c.keyTargets
          ? { keyTargets: () => (!current() ? undefined : safeInvoke(p.id, `commands.${id}.keyTargets`, () => c.keyTargets!())) }
          : {}),
        ...(c.hold
          ? { hold: (targets) => (!current() ? undefined : safeInvoke(p.id, `commands.${id}.hold`, () => c.hold!(targets))) }
          : {}),
        ...(c.submenu
          ? {
              submenu: (targets) =>
                !current() ? [] : safeInvoke(p.id, `commands.${id}.submenu`, () => ownedMenu(c.submenu!(targets), current), []),
            }
          : {}),
        run: (targets, opts) => {
          if (current()) void safeInvoke(p.id, `commands.${id}.run`, () => (targets || opts ? c.run(targets, opts) : c.run()));
        },
      };
    }
  }
  return undefined;
}

/** Whether a command belongs to a plugin that is off or suspended (it is then
 * disabled and runs nothing). */
export function commandOfOffPlugin(id: string, targets?: CommandTargets): boolean {
  return allPlugins().some(
    (p) => (!!p.commands?.[id] || p.panels?.some((panel) => panel.command === id)) && !commandAvailable(p, commandMachines(targets)),
  );
}

/** Whether command `id` is allowed inside a detached standalone tab window
 * (either a core detached command or a plugin command with `detached: true`). */
export function isDetachedCommandAllowed(id: string): boolean {
  if (DETACHED_CORE_COMMANDS.has(id)) return true;
  return allPlugins().some((p) => p.commands?.[id]?.detached === true);
}

/** Whether command `id` is intercepted in capture phase inside Monaco editors
 * and pane inputs (declared by an active plugin command with `captureInEditor: true`). */
export function isCommandCapturedInEditor(id: string): boolean {
  return activePlugins(useStore.getState().machineId).some((p) => p.commands?.[id]?.captureInEditor === true);
}

/** Adapts a persisted legacy leaf (currently CodeLeaf) into a synthetic PluginView
 * owned by whichever registered plugin declares matching `legacyLeafKind`, or undefined. */
export function adaptLegacyLeaf(leaf: L.Leaf): L.PluginView | undefined {
  if (L.isCodeLeaf(leaf)) {
    const owner = allPlugins().find((p) => p.legacyLeafKind === 'code');
    if (!owner) return undefined;
    return { id: leaf.code.id, plugin: owner.id, kind: 'code', folder: leaf.code.folder };
  }
  return undefined;
}

/** Returns the PluginView for either a PluginLeaf or an adapted legacy leaf. */
export function leafView(leaf: L.Leaf): L.PluginView | undefined {
  return L.isPluginLeaf(leaf) ? leaf.view : adaptLegacyLeaf(leaf);
}

// The command can be awaiting a confirmation when its owner is retired.
// Fence both the menu invocation and the eventual editor write.
export function pluginSelectionMenu(capture: () => SelectionTarget | undefined): MenuEntry[] {
  const entries: MenuEntry[] = [];
  for (const { p, current } of recipients((p) => p.selectionMenu)) {
    if (!current()) continue;
    const read = () => {
      const target = current() ? capture() : undefined;
      if (!target) return;
      return { ...target, current: () => current() && target.current(), replace: (text: string) => current() && target.replace(text) };
    };
    entries.push(...safeInvoke(p.id, 'selectionMenu', () => ownedMenu(p.selectionMenu!(read), current), []));
  }
  return entries;
}

/** The items the plugins that are on add to the menu of an object (PluginDef.menus
 * by its kind), in plugin order; a plugin that throws adds none. */
export function pluginMenuEntries(ref: ObjectRef, ctx: MenuContext = {}): MenuEntry[] {
  const out: MenuEntry[] = [];
  for (const { p, current } of recipients((p) => p.menus?.[ref.kind], ref.m)) {
    if (!current()) continue;
    // Called with a reference of the kind it is kept under.
    const fn = p.menus?.[ref.kind] as ((ref: ObjectRef, ctx: MenuContext) => MenuEntry[]) | undefined;
    if (!fn) continue;
    const entries = safeInvoke(p.id, `menus.${ref.kind}`, () => ownedMenu(fn(ref, ctx), current), []);
    if (Array.isArray(entries) && entries.length) out.push(...entries);
  }
  return out;
}

/** The context of objects of a kind that a plugin that is on gives agents
 * (PluginDef.agentContext), the first one's; a plugin's errors are its
 * own (a read that throws rejects, a label that throws names nothing). */
export function pluginAgentContext(ref: ObjectRef): (AgentContextKind<ObjectKind> & { current(): boolean }) | undefined {
  const { kind, m } = ref;
  for (const p of activePlugins(m)) {
    const def = p.agentContext?.[kind] as AgentContextKind<ObjectKind> | undefined;
    if (!def) continue;
    const key = refKey(ref);
    const owner = machineOwner(p, m);
    const current = () => owner() && refKey(ref) === key;
    return {
      current,
      async read(input, options) {
        if (!current() || refKey(input) !== key || options.signal.aborted) return;
        const part = await def.read(ref, options);
        return current() && !options.signal.aborted ? part : undefined;
      },
      ...(def.label
        ? {
            label: (input) =>
              current() && refKey(input) === key ? safeInvoke(p.id, `agentContext.${kind}.label`, () => def.label!(ref)) : undefined,
          }
        : {}),
    };
  }
}

/** The agents that take what is handed to them, of the plugins that are
 * on (PluginDef.agentTargets): at work now, else those they can start on
 * machine m in dir; ids are made unique by their plugins'. */
export function pluginHandTargets(start?: { m: string; dir?: string }): Array<HandTarget & { current(): boolean }> {
  const out: Array<HandTarget & { current(): boolean }> = [];
  for (const { p, current: registered } of recipients((p) => p.agentTargets, start?.m)) {
    const def = p.agentTargets;
    if (!def || !registered()) continue;
    const list = start
      ? def.start
        ? safeInvoke(p.id, 'agentTargets.start', () => def.start!(start.m, start.dir), [])
        : []
      : safeInvoke(p.id, 'agentTargets.list', () => def.list(), []);
    if (!Array.isArray(list) || !registered()) continue;
    for (const target of list) {
      if ((start && start.m !== target.m) || !enabledOn(p, target.m)) continue;
      const owner = machineOwner(p, target.m);
      const current = () => owner() && (target.current?.() ?? true);
      out.push({
        ...target,
        id: `${p.id}:${target.id}`,
        current,
        async take(context, sources) {
          const valid = () => current() && (sources?.() ?? true);
          if (!valid()) throw new Error('');
          await target.take(context, valid);
        },
      });
    }
  }
  return out;
}

/** Hands a safe web URL to active plugins implementing `openWebLink`; returns
 * true when a plugin handled it synchronously (or started an async flow), false
 * to fall back to window.open synchronously. */
export function tryOpenWebLink(url: string, m: string, opts?: { ask?: boolean }): boolean {
  for (const p of activePlugins(m)) {
    if (!p.openWebLink) continue;
    if (safeInvoke(p.id, 'openWebLink', () => p.openWebLink!(url, m, opts), false)) return true;
  }
  return false;
}

/** Dispatches a legacy top-level /ws event (`t`) to every active plugin declaring
 * a handler for it in `PluginDef.hubEvents`. */
export function pluginHubEvent(type: string, msg: Record<string, unknown>): void {
  for (const { p, current } of recipients((p) => p.hubEvents?.[type])) {
    const fn = p.hubEvents?.[type];
    if (!fn || !current()) continue;
    safeInvoke(p.id, `hubEvents.${type}`, () => fn(msg));
  }
}

/** A plugin can hide an individual key or its own internal settings family. */
export function isSettingHiddenByPlugin(key: string, list: readonly PluginDef[] = allPlugins()): boolean {
  return list.some(
    (p) =>
      p.settings?.hiddenKeys?.includes(key) ||
      p.settings?.hiddenPrefixes?.some((prefix) => prefix.startsWith(p.id + '.') && key.startsWith(prefix)),
  );
}

/** Resolves a settings page alias declared in `PluginSettingsDef.aliases` to its canonical section. */
export function resolvePluginSettingsAlias(page: string, list: readonly PluginDef[] = allPlugins()): string | undefined {
  return list.find((p) => p.settings?.aliases?.includes(page))?.settings?.section;
}

/** Extra untranslated search keywords declared by plugins owning `section`. */
export function pluginSettingsKeywords(section: string, list: readonly PluginDef[] = allPlugins()): string[] {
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

/** The palette's items of the plugins that are on. */
export const pluginPaletteItems = (): PaletteItem[] =>
  recipients((p) => p.paletteItems).flatMap(({ p, current }) =>
    !current()
      ? []
      : safeInvoke(
          p.id,
          'paletteItems',
          () =>
            p.paletteItems!().map((item) => ({
              ...item,
              run() {
                if (current()) item.run();
              },
            })),
          [],
        ),
  );

/** The kinds of tab the plugins that are on add to the new-tab menu for
 * machine m, in plugin order: one group per plugin that has any. */
export function newTabGroups(m: string, currentWorkspace?: () => boolean): NewTabItem[][] {
  const groups: NewTabItem[][] = [];
  for (const { p, current } of recipients((p) => p.newTabItems, m)) {
    if (!current()) continue;
    const items = safeInvoke(p.id, 'newTabItems', () => p.newTabItems!(m, currentWorkspace), []);
    if (!items.length) continue;
    groups.push(
      items.map((original) => ({
        ...original,
        run(machine, workspace) {
          if (machine === m && current()) return original.run(m, workspace);
        },
      })),
    );
  }
  return groups;
}

/** Tells the plugins that are on of a workspace the user made
 * (PluginDef.workspaceCreated); one that throws is said in the console and
 * keeps none of the others from hearing it. */
export function workspaceCreated(m: string, ws: string) {
  for (const { p, current } of recipients((p) => p.workspaceCreated)) {
    if (!current()) continue;
    safeInvoke(p.id, 'workspaceCreated', () => p.workspaceCreated!(m, ws));
  }
}

/** The handlers of messages of the hub's features that are no plugin of
 * the UI (the AI providers' registry, always on). */
const coreMessages = residentRegistry<(m: string, data: unknown) => void>('message handler');
export const registerCoreMessages = coreMessages.register;
export const reservePluginMessages = coreMessages.reserve;

/** Hands a message of a plugin's hub side to the plugin, when it is on. */
export function pluginMessage(plugin: string, m: string, data: unknown) {
  const core = coreMessages.get(plugin);
  if (core) return core(m, data);
  const p = currentPlugin(plugin);
  if (!p?.onMessage || !pluginOn(p)) return;
  safeInvoke(p.id, 'onMessage', () => p.onMessage!(m, data));
}

/** A plugin's viewStatus while the plugin is on. */
function statusOwner(id: string, machine: string) {
  const p = currentPlugin(id);
  return p?.viewStatus && pluginOn(p, undefined, machine) ? { p, def: p.viewStatus } : undefined;
}

const warned = new Set<string>();

/** Runs a plugin's viewStatus member: one that throws counts as none (and
 * is said once in the console), so the views that show statuses, outside
 * any plugin's error boundary, keep going. */
function guarded<T>(p: PluginDef, what: string, f: () => T): T | undefined {
  const current = actionOwner(p);
  if (!current()) return undefined;
  try {
    const result = f();
    return current() ? result : undefined;
  } catch (e) {
    if (!current()) return undefined;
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
  const o = statusOwner(view.plugin, m);
  const s = o && guarded(o.p, 'status', () => o.def.status(m, view));
  return typeof s === 'string' && Object.hasOwn(statusRank, s) ? s : undefined;
}

/** Whether a plugin's pane is actively running (working, waiting, or starting)
 * and should be protected from kept-pane eviction across tab switches. */
export function viewActive(m: string, view: PluginView): boolean {
  const o = statusOwner(view.plugin, m);
  if (!o) return false;
  if (o.def.isActive) return guarded(o.p, 'isActive', () => o.def.isActive!(m, view)) === true;
  const s = guarded(o.p, 'status', () => o.def.status(m, view));
  return s === 'working' || s === 'blocked';
}

/** The pane of machine m an agent notification without a terminal points
 * to (its data, /ws agent): the first answer of a plugin that is on
 * (ViewStatusDef.paneOf), when it is a view:<id> key. */
export function viewPaneOf(m: string, data: Record<string, unknown>): string | undefined {
  for (const { p, current } of recipients((p) => p.viewStatus?.paneOf, m)) {
    const def = p.viewStatus;
    if (!current() || !def?.paneOf) continue;
    const pane = guarded(p, 'paneOf', () => def.paneOf!(m, data));
    if (typeof pane === 'string' && pane.startsWith('view:')) return pane;
  }
  return undefined;
}

/** Optional fingerprint of a plugin pane's status (ViewStatusDef.fingerprint),
 * used to expire client-side dismissal tombstones when a new turn or block arrives. */
export function viewFingerprint(m: string, view: PluginView): string | undefined {
  const o = statusOwner(view.plugin, m);
  if (!o?.def.fingerprint) return undefined;
  const fp = guarded(o.p, 'fingerprint', () => o.def.fingerprint!(m, view));
  return typeof fp === 'string' && fp ? fp : undefined;
}

/** Tells a pane's plugin that the user saw the pane while its status was
 * done (ViewStatusDef.seen; seen.ts). */
export function viewSeen(m: string, view: PluginView, opts?: ViewSeenOptions) {
  const o = statusOwner(view.plugin, m);
  if (o?.def.seen) guarded(o.p, 'seen', () => o.def.seen!(m, view, opts));
}

/** Conversations/agents on machine m from active plugins that have no open pane. */
export function viewUnopened(m: string): Array<UnopenedAgent & { plugin: string }> {
  const out: Array<UnopenedAgent & { plugin: string }> = [];
  for (const { p, current } of recipients((p) => p.viewStatus?.unopened, m)) {
    const def = p.viewStatus;
    if (!current() || !def?.unopened) continue;
    const list = guarded(p, 'unopened', () => def.unopened!(m));
    if (!Array.isArray(list)) continue;
    // A row can outlive its provider while a menu or confirmation is open.
    for (const item of list)
      out.push({
        ...item,
        plugin: p.id,
        open: () => {
          if (current()) guarded(p, 'unopened.open', () => item.open());
        },
        ...(item.dismiss
          ? {
              dismiss: () => {
                if (current()) guarded(p, 'unopened.dismiss', () => item.dismiss!());
              },
            }
          : {}),
      });
  }
  return out;
}

/** Routes a chat notification click without an open pane to the plugin that owns it. */
export function viewOpenTarget(target: Extract<NotificationTarget, { kind: 'chat' }>): boolean {
  for (const p of activePlugins(target.machine)) {
    const def = p.viewStatus;
    if (!def?.openTarget) continue;
    guarded(p, 'openTarget', () => void def.openTarget!(target));
    return true;
  }
  return false;
}

let viewStatusVersion = 0;
export const onViewStatus = observeContributions(
  (p) => (p.viewStatus ? [{ key: 'viewStatus', source: p.viewStatus }] : []),
  () => {
    viewStatusVersion++;
  },
);

export function getViewStatusVersion(): number {
  return viewStatusVersion;
}

export function useViewStatusVersion(): number {
  return useSyncExternalStore(onViewStatus, getViewStatusVersion);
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
 * or the plugin's name while the plugin cannot draw it (paneViewState). */
export function describeView(m: string, view: PluginView) {
  const state = paneViewState(view);
  const def = 'def' in state ? state.def : undefined;
  return {
    def,
    title: def ? def.title(m, view) : pluginName(view.plugin),
    aboutTitle: def?.aboutTitle?.(m, view),
    path: def?.path?.(m, view),
    directory: def?.directory?.(m, view),
    preview: def?.preview?.(m, view) ?? false,
  };
}

let viewChangeVersion = 0;
export const onViewChange = observeContributions(
  (p) => Object.entries(p.paneViews ?? {}).map(([kind, source]) => ({ key: 'paneViews.' + kind, source: paneSource(source) })),
  () => {
    viewChangeVersion++;
  },
);

export function getViewChangeVersion(): number {
  return viewChangeVersion;
}

export function useViewChangeVersion(): number {
  return useSyncExternalStore(onViewChange, getViewChangeVersion);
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

function describeViewFor(m: string, view: PluginView, _sig: string): ReturnType<typeof describeView> {
  return describeView(m, view);
}

/** A React hook: describeView of a plugin's pane, kept current (useViewsOf). */
export function useDescribeView(m: string, view: PluginView): ReturnType<typeof describeView> {
  const sig = useViewsOf(() => describedView(m, view));
  return describeViewFor(m, view, sig);
}

let indicatorVersion = 0;
export const onWorkspaceIndicatorChange = observeContributions(
  (p) => (p.workspaceIndicator ? [{ key: 'workspaceIndicator', source: p.workspaceIndicator }] : []),
  () => {
    indicatorVersion++;
  },
);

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

const EMPTY_INDICATORS: WorkspaceIndicator[] = [];
const MAX_INDICATOR_CACHE = 512;
const indicatorSnapshots = new Map<string, { v: number; list: readonly PluginDef[]; value: WorkspaceIndicator[] }>();

function sameIndicators(a: readonly WorkspaceIndicator[], b: readonly WorkspaceIndicator[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].label !== b[i].label || a[i].icon !== b[i].icon || a[i].tone !== b[i].tone) return false;
  }
  return true;
}

function subscribeWorkspaceIndicators(fn: () => void): () => void {
  const wasIdle = onWorkspaceIndicatorChange.resources().listeners === 0;
  const off = onWorkspaceIndicatorChange(fn);
  // Indicators may have changed between the initial unsubscribed render and
  // subscription start (where sync() runs with initial=true and does not bump).
  if (wasIdle) indicatorVersion++;
  return () => {
    off();
    if (onWorkspaceIndicatorChange.resources().listeners === 0) indicatorSnapshots.clear();
  };
}

function workspaceIndicatorsSnapshot(m: string, ws: string): WorkspaceIndicator[] {
  const list = allPlugins();
  const key = `${m}\0${ws}`;
  const active = onWorkspaceIndicatorChange.resources().listeners > 0;
  const cached = indicatorSnapshots.get(key);
  if (active && cached && cached.v === indicatorVersion && cached.list === list) return cached.value;
  const next = workspaceIndicators(m, ws);
  const stable = next.length === 0 ? EMPTY_INDICATORS : cached && sameIndicators(cached.value, next) ? cached.value : next;
  if (indicatorSnapshots.size >= MAX_INDICATOR_CACHE && !cached) indicatorSnapshots.clear();
  indicatorSnapshots.set(key, { v: indicatorVersion, list, value: stable });
  return stable;
}

/** Reactive hook returning workspace indicators contributed by active plugins
 * for `(m, ws)`, automatically clearing indicators when a plugin is disabled
 * or suspended, without re-rendering unrelated workspaces. */
export function useWorkspaceIndicators(m: string, ws: string): WorkspaceIndicator[] {
  return useSyncExternalStore(subscribeWorkspaceIndicators, () => workspaceIndicatorsSnapshot(m, ws));
}

if (import.meta.env.MODE === 'test')
  globalThis.registerRendererReset('catalog', () => {
    indicatorSnapshots.clear();
    definePlugins([]);
  });

installDocumentLookup((m, view) => paneView(view.plugin, view.kind, m).def?.doc?.(m, view));
