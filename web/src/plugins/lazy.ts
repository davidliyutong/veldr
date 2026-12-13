// Lazy plugin wrapper: registers a lightweight PluginDef stub synchronously so
// rail icons, plugin lists, settings navigation and view metadata are available
// immediately at startup without bundling heavy plugin modules into the main
// entry chunk. On first UI render, command invocation, activation event, or hub
// message, the full plugin module is imported once, replaces the stub in
// registry.ts, and replays any buffered hub messages in order.
import { createElement, lazy, type ComponentType } from 'react';
import {
  isHeaderActionEntry,
  type ActivationEvent,
  type AgentContextDef,
  type AgentContextKind,
  type CommandDef,
  type CommandTargets,
  type HeaderActionDef,
  type HeaderActionsComponent,
  type IconComponent,
  type KeepMounted,
  type LegacyLeafKind,
  type MenuContext,
  type NewTabGroup,
  type NewTabItem,
  type OverlayDef,
  type PanelDef,
  type PaneViewDef,
  type PaneViewProps,
  type PluginCapability,
  type PluginDef,
  type PluginMenusDef,
  type PluginSettingsDef,
  type PluginSettingsLayoutProps,
  type RunOptions,
  type PluginSettingsProps,
  type PluginTrustTier,
  type SettingControlProps,
  type SettingsItem,
  type SidebarSectionDef,
  type StatusItemDef,
  type TabIndicator,
  type TerminalOverlayDef,
  type TerminalOverlayProps,
  type WorkspaceDialogSectionDef,
  type WorkspaceDialogSectionProps,
} from './api';
import { t, type MessageKey } from '../i18n';
import { isDetachedWindow } from '../workbench/detachedWindow';
import type { ObjectKind } from '../objects';
import { useStore } from '../state/store';
import type { Leaf, PluginView } from '../workbench/layout';
import type { StandaloneRoute } from '../windowMode';
import { isPluginSuspended, pluginHost, safeInvoke } from './platform';
import { isDetachedCommandAllowed, pluginOn, registerPluginLoader, replacePlugin } from './registry';

const Empty: ComponentType<Record<string, never>> = () => null;
const EmptyLayout: ComponentType<PluginSettingsLayoutProps> = ({ defs, rows, lead, footer }) =>
  createElement('div', null, lead, rows(defs), footer);

export interface LazyPanelStub {
  id: string;
  title: MessageKey;
  icon: IconComponent;
  command?: string;
}

export interface LazySidebarStub {
  id: string;
  /** Optional predicate checked before lazily loading the plugin for this sidebar section. */
  visible?(): boolean;
}

export interface LazyPaneViewStub {
  icon: IconComponent;
  iconFor?(m: string, view: PluginView): IconComponent | undefined;
  title(m: string, view: PluginView): string;
  aboutTitle?(m: string, view: PluginView): string;
  path?(m: string, view: PluginView): string | undefined;
  directory?(m: string, view: PluginView): string | undefined;
  preview?(m: string, view: PluginView): boolean;
  /** As PaneViewDef.subscribe, for what the stub's members read. */
  subscribe?(fn: () => void): () => void;
  useTabIndicator?(m: string, view: PluginView): TabIndicator | undefined;
  /** PaneViewDef.showIconOnNamedTab, known before the plugin loads. */
  showIconOnNamedTab?: boolean;
  /** PaneViewDef.keepMounted, known before the plugin loads. */
  keepMounted?(view: PluginView): KeepMounted | undefined;
}

export interface LazySettingsStub {
  section: string;
  hasLayout?: boolean;
  hasExtra?: boolean;
  extraInMachineScope?: boolean;
  extraScope?: 'user' | 'both' | 'machine';
  hasPage?(): boolean;
  aliases?: readonly string[];
  keywords?: readonly string[];
  hiddenKeys?: readonly string[];
  controlKeys?: readonly string[];
  /** PluginSettingsDef.items, known before the plugin loads. */
  items?: readonly SettingsItem[];
}

export interface LazyHeaderActionStub {
  id: string;
  /** HeaderActionEntry's, known before the plugin loads. */
  priority?: number;
  keepInNarrow?: boolean;
}

export interface LazyWorkspaceDialogSectionStub {
  id: string;
}

export interface LazyStatusWidgetStub {
  id: string;
  title: MessageKey;
  /** StatusWidgetDef.setting. */
  setting?: string;
  /** StatusItemDef.priority, the same as the loaded plugin's item: the bar
   * folds by it before the plugin loads. */
  priority?: number;
}

export interface LazyOverlayStub {
  id: string;
}

export interface LazyNewTabStub {
  id: string;
  title: MessageKey;
  icon: IconComponent;
  /** NewTabItem.group, the same as the loaded plugin's item. */
  group?: NewTabGroup;
}

export interface LazyPluginStub {
  id: string;
  title: MessageKey;
  description?: MessageKey;
  icon: IconComponent;
  enableSetting?: string | null;
  /** Declarative lazy activation triggers (e.g. 'onStartupFinished',
   * 'onService:git.repo'). */
  activationEvents?: readonly ActivationEvent[];
  /** Declared capabilities for this plugin's PluginContext. */
  capabilities?: readonly PluginCapability[];
  /** Trust boundary ('trusted' by default). */
  trustTier?: PluginTrustTier;
  panels?: readonly LazyPanelStub[];
  sidebar?: readonly LazySidebarStub[];
  paneViews?: Record<string, LazyPaneViewStub>;
  /** CommandDef's members known before the plugin loads: `enabled` until
   * it has, the kinds of targets (so menus list the command), and the flags. */
  commands?: Record<
    string,
    {
      enabled?(targets?: CommandTargets): boolean;
      detached?: boolean;
      captureInEditor?: boolean;
      targets?: readonly ObjectKind[];
      multiple?: boolean;
    }
  >;
  settings?: LazySettingsStub;
  /** Toggleable status bar widgets mounted after first paint; rendering one
   * triggers loading the real plugin module. */
  statusWidgets?: readonly LazyStatusWidgetStub[];
  /** First-class background overlays / modal portals mounted independently of
   * the status bar; rendering one triggers loading the real plugin module. */
  overlays?: readonly LazyOverlayStub[];
  /** Terminal overlays mounted inside every TerminalView. */
  terminalOverlays?: readonly LazyOverlayStub[];
  /** Terminal header action buttons advertised synchronously before loading. */
  headerActions?: readonly LazyHeaderActionStub[];
  /** WorkspaceDialog form sections loaded lazily when WorkspaceDialog opens. */
  workspaceDialogSections?: readonly LazyWorkspaceDialogSectionStub[];
  /** New-tab menu items advertised synchronously before the plugin loads. */
  newTabItems?: readonly LazyNewTabStub[];
  /** Persisted legacy leaf kind claimed by this plugin (e.g. 'code'). */
  legacyLeafKind?: LegacyLeafKind;
  /** Whether disabling this plugin with open panes warns that live views close. */
  liveViews?: boolean;
  /** Standalone secondary window routes served outside <App />. */
  standaloneRoutes?: readonly StandaloneRoute[];
  /** Lightweight synchronous web-link handler evaluated before the full chunk loads. */
  openWebLink?(url: string, m: string, opts?: { ask?: boolean }): boolean;
  /** The kinds of object whose menus it adds items to (PluginDef.menus);
   * asked before it has loaded, it adds none and starts loading. */
  hasMenus?: readonly ObjectKind[];
  /** The kinds of object it gives agents context of (PluginDef.agentContext):
   * a read loads it first; a label before it has loaded is none. */
  hasAgentContext?: readonly ObjectKind[];
  /** @deprecated Use `overlays` + `activationEvents: ['onStartupFinished']`
   * instead. Kept as a backward-compatible alias until all plugins migrate. */
  hasBackgroundStatus?: boolean;
  /** Whether the plugin hooks workspaceCreated (loaded lazily when triggered). */
  hasWorkspaceCreated?: boolean;
  /** Whether the plugin receives /ws plugin messages (buffered until loaded). */
  receivesMessages?: boolean;
  /** Legacy top-level /ws event types buffered until the lazy plugin loads and
   * replayed in order (coalescing latest per machine for `'gui'`). */
  hubEventTypes?: readonly string[];
  /** Optional lightweight synchronous message handler run before the full
   * plugin loads (also triggers loading the plugin so UI overlays mount). */
  onMessage?(m: string, data: unknown): void;
}

/** Creates a PluginDef shell backed by a dynamic import. */
export function lazyPlugin(stub: LazyPluginStub, load: () => Promise<PluginDef>): PluginDef {
  let loaded: PluginDef | undefined;
  let pending: Promise<PluginDef> | undefined;
  let buffered: Array<{ m: string; data: unknown }> = [];
  let bufferedHubEvents: Array<{ type: string; msg: Record<string, unknown> }> = [];

  const guiWindowSig = (state: Record<string, unknown>): string => {
    if (!Array.isArray(state.windows)) return '';
    return state.windows.map((w) => (w && typeof w === 'object' && 'id' in w ? String((w as { id: unknown }).id) : '')).join(',');
  };

  const bufferHubEvent = (type: string, msg: Record<string, unknown>) => {
    if (type === 'gui') {
      const state = msg.state;
      const m =
        state && typeof state === 'object' && typeof (state as Record<string, unknown>).m === 'string'
          ? ((state as Record<string, unknown>).m as string)
          : undefined;
      if (m !== undefined) {
        // Coalesce latest snapshot per machine in place when its window set is
        // unchanged, but preserve the first (baseline) snapshot alongside the
        // latest when window sets differ so useGui.setState still marks new
        // windows unseen and initGuiAuto() can open them.
        const matches: number[] = [];
        for (let i = 0; i < bufferedHubEvents.length; i++) {
          const ev = bufferedHubEvents[i]!;
          if (ev.type === 'gui' && ev.msg.state && typeof ev.msg.state === 'object' && (ev.msg.state as Record<string, unknown>).m === m) {
            matches.push(i);
          }
        }
        if (matches.length >= 2) {
          bufferedHubEvents[matches[matches.length - 1]!] = { type, msg };
          return;
        }
        if (matches.length === 1) {
          const firstState = bufferedHubEvents[matches[0]!]!.msg.state as Record<string, unknown>;
          if (guiWindowSig(firstState) === guiWindowSig(state as Record<string, unknown>)) {
            bufferedHubEvents[matches[0]!] = { type, msg };
            return;
          }
        }
      }
    }
    if (bufferedHubEvents.length < 64) bufferedHubEvents.push({ type, msg });
  };

  const drainBuffered = (real: PluginDef) => {
    const queued = buffered;
    buffered = [];
    const queuedHub = bufferedHubEvents;
    bufferedHubEvents = [];
    if (!pluginOn(real)) return;
    for (const msg of queued) {
      if (!pluginOn(real)) break;
      safeInvoke(stub.id, 'onMessage', () => real.onMessage?.(msg.m, msg.data));
    }
    for (const ev of queuedHub) {
      if (!pluginOn(real)) break;
      safeInvoke(stub.id, `hubEvents.${ev.type}`, () => real.hubEvents?.[ev.type]?.(ev.msg));
    }
  };

  const discardBuffered = () => {
    buffered = [];
    bufferedHubEvents = [];
  };

  const reportLoadFailure = (err: unknown, toastUser: boolean) => {
    console.warn(`plugin ${stub.id}: failed to load`, err);
    if (toastUser) {
      const error = err instanceof Error ? err.message : String(err);
      useStore.getState().toast(t('plugins.crashedShort', { plugin: t(stub.title), error }), undefined, undefined, 'error');
    }
  };

  const ensure = (): Promise<PluginDef> => {
    if (loaded) return Promise.resolve(loaded);
    pending ??= load()
      .then(async (real) => {
        loaded = real;
        const hostActivatingBeforeReplace = pluginHost.getState(stub.id) === 'activating';
        replacePlugin(stub.id, real, def);
        if (pluginHost.getState(stub.id) === 'activating') {
          // Defer buffered replay until real.activate(ctx) completes so
          // subscriptions installed in activate() (e.g. initGuiAuto()) observe
          // replayed events. When pluginHost.activate() is awaiting this ensure()
          // promise, return without awaiting settled to avoid deadlock.
          const settled = new Promise<void>((resolve) => {
            const finish = () => {
              const st = pluginHost.getState(stub.id);
              if (st === 'activating') return;
              off();
              if (st === 'active') drainBuffered(real);
              else discardBuffered();
              resolve();
            };
            const off = pluginHost.subscribeState(finish);
            finish();
          });
          if (!hostActivatingBeforeReplace) await settled;
        } else {
          drainBuffered(real);
        }
        return real;
      })
      .catch((err) => {
        pending = undefined;
        throw err;
      });
    return pending;
  };

  const panels: PanelDef[] | undefined = stub.panels?.map((p) => {
    const LazyPanel = lazy(async () => {
      const real = await ensure();
      const found = real.panels?.find((x) => x.id === p.id);
      return { default: found?.component ?? Empty };
    });
    return {
      id: p.id,
      title: p.title,
      icon: p.icon,
      command: p.command,
      component: LazyPanel,
    };
  });

  const sidebar: SidebarSectionDef[] | undefined = stub.sidebar?.map((s) => {
    const LazySection = lazy(async () => {
      const real = await ensure();
      const found = real.sidebar?.find((x) => x.id === s.id);
      return { default: found?.component ?? Empty };
    });
    const Guarded: ComponentType = () => {
      if (s.visible && !safeInvoke(stub.id, `sidebar.${s.id}.visible`, () => s.visible!(), false)) return null;
      return createElement(LazySection);
    };
    return { id: s.id, component: Guarded };
  });

  const paneViews: Record<string, PaneViewDef> | undefined = stub.paneViews
    ? Object.fromEntries(
        Object.entries(stub.paneViews).map(([kind, v]) => {
          const LazyPane = lazy<ComponentType<PaneViewProps>>(async () => {
            const real = await ensure();
            const found = real.paneViews?.[kind];
            return { default: found?.component ?? (Empty as unknown as ComponentType<PaneViewProps>) };
          });
          const viewDef: PaneViewDef = {
            icon: v.icon,
            ...(v.iconFor
              ? {
                  iconFor: (m, view) =>
                    safeInvoke(
                      stub.id,
                      `paneViews.${kind}.iconFor`,
                      () => loaded?.paneViews?.[kind]?.iconFor?.(m, view) ?? v.iconFor!(m, view),
                    ),
                }
              : {}),
            title: (m, view) =>
              safeInvoke(stub.id, `paneViews.${kind}.title`, () => loaded?.paneViews?.[kind]?.title(m, view) ?? v.title(m, view), stub.id),
            ...(v.aboutTitle
              ? {
                  aboutTitle: (m, view) =>
                    safeInvoke(
                      stub.id,
                      `paneViews.${kind}.aboutTitle`,
                      () => loaded?.paneViews?.[kind]?.aboutTitle?.(m, view) ?? v.aboutTitle!(m, view),
                      stub.id,
                    ),
                }
              : {}),
            ...(v.path
              ? {
                  path: (m, view) =>
                    safeInvoke(stub.id, `paneViews.${kind}.path`, () => loaded?.paneViews?.[kind]?.path?.(m, view) ?? v.path!(m, view)),
                }
              : {}),
            ...(v.directory
              ? {
                  directory: (m, view) =>
                    safeInvoke(
                      stub.id,
                      `paneViews.${kind}.directory`,
                      () => loaded?.paneViews?.[kind]?.directory?.(m, view) ?? v.directory!(m, view),
                    ),
                }
              : {}),
            ...(v.preview
              ? {
                  preview: (m, view) =>
                    safeInvoke(
                      stub.id,
                      `paneViews.${kind}.preview`,
                      () => loaded?.paneViews?.[kind]?.preview?.(m, view) ?? v.preview!(m, view),
                      false,
                    ),
                }
              : {}),
            ...(v.subscribe ? { subscribe: v.subscribe } : {}),
            ...(v.useTabIndicator ? { useTabIndicator: (m, view) => v.useTabIndicator!(m, view) } : {}),
            ...(v.showIconOnNamedTab ? { showIconOnNamedTab: true } : {}),
            ...(v.keepMounted ? { keepMounted: v.keepMounted } : {}),
            menu: (m, view) =>
              safeInvoke(
                stub.id,
                `paneViews.${kind}.menu`,
                () => {
                  if (loaded) return loaded.paneViews?.[kind]?.menu?.(m, view) ?? [];
                  void ensure().catch((err) => reportLoadFailure(err, false));
                  return [];
                },
                [],
              ),
            focus: (m, pane, view) =>
              void safeInvoke(stub.id, `paneViews.${kind}.focus`, () => loaded?.paneViews?.[kind]?.focus?.(m, pane, view)),
            component: LazyPane,
          };
          return [kind, viewDef];
        }),
      )
    : undefined;

  const commands: Record<string, CommandDef> | undefined = stub.commands
    ? Object.fromEntries(
        Object.entries(stub.commands).map(([id, c]) => [
          id,
          {
            ...(c.detached ? { detached: true } : {}),
            ...(c.captureInEditor ? { captureInEditor: true } : {}),
            ...(c.targets ? { targets: c.targets } : {}),
            ...(c.multiple ? { multiple: true } : {}),
            enabled: (targets?: CommandTargets) =>
              safeInvoke(
                stub.id,
                `commands.${id}.enabled`,
                () => {
                  if (isDetachedWindow() && !isDetachedCommandAllowed(id)) return false;
                  return loaded ? (loaded.commands?.[id]?.enabled?.(targets) ?? true) : (c.enabled?.(targets) ?? true);
                },
                false,
              ),
            run(targets?: CommandTargets, opts?: RunOptions) {
              if (isPluginSuspended(stub.id)) return;
              if (isDetachedWindow() && !isDetachedCommandAllowed(id)) return;
              void ensure().then(
                (real) =>
                  void safeInvoke(stub.id, `commands.${id}.run`, () => {
                    const c = real.commands?.[id];
                    if (targets || opts) c?.run(targets, opts);
                    else c?.run();
                  }),
                (err) => reportLoadFailure(err, true),
              );
            },
          },
        ]),
      )
    : undefined;

  const settings = stub.settings
    ? {
        section: stub.settings.section,
        ...(stub.settings.extraInMachineScope ? { extraInMachineScope: true } : {}),
        ...(stub.settings.extraScope ? { extraScope: stub.settings.extraScope } : {}),
        ...(stub.settings.hasPage ? { hasPage: stub.settings.hasPage } : {}),
        ...(stub.settings.aliases?.length ? { aliases: stub.settings.aliases } : {}),
        ...(stub.settings.keywords?.length ? { keywords: stub.settings.keywords } : {}),
        ...(stub.settings.hiddenKeys?.length ? { hiddenKeys: stub.settings.hiddenKeys } : {}),
        ...(stub.settings.items?.length ? { items: stub.settings.items } : {}),
        ...(stub.settings.hasLayout
          ? {
              layout: lazy<ComponentType<PluginSettingsLayoutProps>>(async () => {
                const real = await ensure();
                return { default: real.settings?.layout ?? EmptyLayout };
              }),
            }
          : {}),
        ...(stub.settings.hasExtra
          ? {
              extra: lazy<ComponentType<PluginSettingsProps>>(async () => {
                const real = await ensure();
                return { default: real.settings?.extra ?? (Empty as unknown as ComponentType<PluginSettingsProps>) };
              }),
            }
          : {}),
        ...(stub.settings.controlKeys?.length
          ? {
              controls: Object.fromEntries(
                stub.settings.controlKeys.map((key) => [
                  key,
                  lazy<ComponentType<SettingControlProps>>(async () => {
                    const real = await ensure();
                    return { default: real.settings?.controls?.[key] ?? (Empty as unknown as ComponentType<SettingControlProps>) };
                  }),
                ]),
              ),
            }
          : {}),
      }
    : undefined;

  const overlays: OverlayDef[] | undefined = stub.overlays?.length
    ? stub.overlays.map((o) => {
        const LazyOverlay = lazy(async () => {
          const real = await ensure();
          const found = real.overlays?.find((x) => x.id === o.id);
          return { default: found?.component ?? Empty };
        });
        return { id: o.id, component: LazyOverlay };
      })
    : undefined;

  const terminalOverlays: TerminalOverlayDef[] | undefined = stub.terminalOverlays?.length
    ? stub.terminalOverlays.map((o) => {
        const LazyOverlay = lazy<ComponentType<TerminalOverlayProps>>(async () => {
          const real = await ensure();
          const found = real.terminalOverlays?.find((x) => x.id === o.id);
          return { default: found?.component ?? (Empty as unknown as ComponentType<TerminalOverlayProps>) };
        });
        return { id: o.id, component: LazyOverlay };
      })
    : undefined;

  const headerActions: HeaderActionDef[] | undefined = stub.headerActions?.length
    ? stub.headerActions.map((h, idx) => {
        const LazyHeaderAction = lazy<HeaderActionsComponent>(async () => {
          const real = await ensure();
          const list = real.headerActions ?? [];
          const found = list.find((entry) => isHeaderActionEntry(entry) && entry.id === h.id) ?? list[idx];
          const comp = found ? (isHeaderActionEntry(found) ? found.component : found) : (Empty as unknown as HeaderActionsComponent);
          return { default: comp };
        });
        return {
          id: h.id,
          component: LazyHeaderAction,
          ...(h.priority !== undefined ? { priority: h.priority } : {}),
          ...(h.keepInNarrow ? { keepInNarrow: true } : {}),
        };
      })
    : undefined;

  const workspaceDialogSections: WorkspaceDialogSectionDef[] | undefined = stub.workspaceDialogSections?.length
    ? stub.workspaceDialogSections.map((s) => {
        const LazySection = lazy<ComponentType<WorkspaceDialogSectionProps>>(async () => {
          const real = await ensure();
          const found = real.workspaceDialogSections?.find((x) => x.id === s.id);
          return { default: found?.component ?? (Empty as unknown as ComponentType<WorkspaceDialogSectionProps>) };
        });
        return { id: s.id, component: LazySection };
      })
    : undefined;

  const hubEvents: Record<string, (msg: Record<string, unknown>) => void> | undefined = stub.hubEventTypes?.length
    ? Object.fromEntries(
        stub.hubEventTypes.map((type) => [
          type,
          (msg: Record<string, unknown>) => {
            if (isPluginSuspended(stub.id)) return;
            if (loaded) {
              safeInvoke(stub.id, `hubEvents.${type}`, () => loaded!.hubEvents?.[type]?.(msg));
              return;
            }
            bufferHubEvent(type, msg);
            void ensure().catch((err) => reportLoadFailure(err, false));
          },
        ]),
      )
    : undefined;

  const menus: PluginMenusDef | undefined = stub.hasMenus?.length
    ? Object.fromEntries(
        stub.hasMenus.map((kind) => [
          kind,
          (ref: never, ctx: MenuContext) =>
            safeInvoke(
              stub.id,
              `menus.${kind}`,
              () => {
                if (loaded) return loaded.menus?.[kind]?.(ref, ctx) ?? [];
                void ensure().catch((err) => reportLoadFailure(err, false));
                return [];
              },
              [],
            ),
        ]),
      )
    : undefined;

  const agentContext: AgentContextDef | undefined = stub.hasAgentContext?.length
    ? Object.fromEntries(
        stub.hasAgentContext.map((kind): [ObjectKind, AgentContextKind<ObjectKind>] => [
          kind,
          {
            read: async (ref, o) => {
              const real = loaded ?? (await ensure());
              const def = real.agentContext?.[kind] as AgentContextKind<ObjectKind> | undefined;
              return def ? def.read(ref, o) : undefined;
            },
            label: (ref) => (loaded?.agentContext?.[kind] as AgentContextKind<ObjectKind> | undefined)?.label?.(ref),
          },
        ]),
      )
    : undefined;

  const statusItems: StatusItemDef[] = [];
  for (const w of stub.statusWidgets ?? []) {
    const LazyWidget = lazy(async () => {
      const real = await ensure();
      const found = real.statusItems?.find((entry) => typeof entry === 'object' && entry !== null && 'id' in entry && entry.id === w.id);
      return { default: found && 'component' in found ? found.component : Empty };
    });
    statusItems.push({
      id: w.id,
      title: w.title,
      component: LazyWidget,
      ...(w.setting ? { setting: w.setting } : {}),
      ...(w.priority !== undefined ? { priority: w.priority } : {}),
    });
  }
  if (stub.hasBackgroundStatus) {
    // Deprecated alias: triggers loading the plugin when StatusBar mounts so
    // background status components (approvals, dialogs) activate after first paint.
    const BackgroundLoader = lazy(async () => {
      try {
        await ensure();
      } catch (err) {
        reportLoadFailure(err, false);
      }
      return { default: Empty };
    });
    statusItems.push(BackgroundLoader);
  }

  const newTabItems: ((m: string) => NewTabItem[]) | undefined = stub.newTabItems?.length
    ? (m) => {
        if (loaded) return safeInvoke(stub.id, 'newTabItems', () => loaded!.newTabItems?.(m) ?? [], []);
        return stub.newTabItems!.map((item) => ({
          id: item.id,
          title: item.title,
          icon: item.icon,
          ...(item.group !== undefined ? { group: item.group } : {}),
          run: (machine, ws) => {
            if (isPluginSuspended(stub.id)) return;
            void ensure().then(
              (real) =>
                void safeInvoke(stub.id, `newTabItems.${item.id}.run`, () =>
                  real
                    .newTabItems?.(machine)
                    .find((x) => x.id === item.id)
                    ?.run(machine, ws),
                ),
              (err) => reportLoadFailure(err, true),
            );
          },
        }));
      }
    : undefined;

  const def: PluginDef = {
    id: stub.id,
    title: stub.title,
    ...(stub.description ? { description: stub.description } : {}),
    icon: stub.icon,
    ...(stub.enableSetting !== undefined ? { enableSetting: stub.enableSetting } : {}),
    ...(stub.activationEvents?.length ? { activationEvents: stub.activationEvents } : {}),
    ...(stub.capabilities !== undefined ? { capabilities: stub.capabilities } : {}),
    ...(stub.trustTier !== undefined ? { trustTier: stub.trustTier } : {}),
    ...(overlays ? { overlays } : {}),
    ...(terminalOverlays ? { terminalOverlays } : {}),
    ...(headerActions ? { headerActions } : {}),
    ...(workspaceDialogSections ? { workspaceDialogSections } : {}),
    ...(panels ? { panels } : {}),
    ...(sidebar ? { sidebar } : {}),
    ...(paneViews ? { paneViews } : {}),
    ...(commands ? { commands } : {}),
    ...(settings ? { settings } : {}),
    ...(statusItems.length ? { statusItems } : {}),
    ...(newTabItems ? { newTabItems } : {}),
    ...(stub.legacyLeafKind ? { legacyLeafKind: stub.legacyLeafKind } : {}),
    ...(stub.liveViews ? { liveViews: true } : {}),
    ...(stub.standaloneRoutes?.length ? { standaloneRoutes: stub.standaloneRoutes } : {}),
    ...(hubEvents ? { hubEvents } : {}),
    ...(menus ? { menus } : {}),
    ...(agentContext ? { agentContext } : {}),
    beforeDock(m: string, leaves: readonly Leaf[]) {
      if (isPluginSuspended(stub.id) || !loaded?.beforeDock) return;
      return loaded.beforeDock(m, leaves);
    },
    ...(stub.openWebLink
      ? {
          openWebLink(url: string, m: string, opts?: { ask?: boolean }) {
            if (isPluginSuspended(stub.id)) return false;
            if (loaded?.openWebLink) return safeInvoke(stub.id, 'openWebLink', () => loaded!.openWebLink!(url, m, opts), false);
            return safeInvoke(stub.id, 'openWebLink', () => stub.openWebLink!(url, m, opts), false);
          },
        }
      : {}),
    ...(stub.hasWorkspaceCreated
      ? {
          workspaceCreated(m: string, ws: string) {
            if (isPluginSuspended(stub.id)) return;
            if (loaded) {
              safeInvoke(stub.id, 'workspaceCreated', () => loaded!.workspaceCreated?.(m, ws));
              return;
            }
            void ensure().then(
              (real) => void safeInvoke(stub.id, 'workspaceCreated', () => real.workspaceCreated?.(m, ws)),
              (err) => reportLoadFailure(err, false),
            );
          },
        }
      : {}),
    ...(stub.onMessage
      ? {
          onMessage(m: string, data: unknown) {
            if (isPluginSuspended(stub.id)) return;
            if (loaded) {
              safeInvoke(stub.id, 'onMessage', () => loaded!.onMessage?.(m, data));
              return;
            }
            safeInvoke(stub.id, 'onMessage', () => stub.onMessage!(m, data));
            void ensure().catch((err) => reportLoadFailure(err, false));
          },
        }
      : stub.receivesMessages
        ? {
            onMessage(m: string, data: unknown) {
              if (isPluginSuspended(stub.id)) return;
              if (loaded) {
                safeInvoke(stub.id, 'onMessage', () => loaded!.onMessage?.(m, data));
                return;
              }
              if (buffered.length < 64) buffered.push({ m, data });
              void ensure().catch((err) => reportLoadFailure(err, false));
            },
          }
        : {}),
  };

  registerPluginLoader(stub.id, ensure, def);
  return def;
}

/** Shared PluginDef metadata fields carried verbatim from a co-located
 * `plugins/<id>/manifest.ts` into its full PluginDef implementation. */
export function manifestBase(
  stub: LazyPluginStub,
): Pick<
  PluginDef,
  | 'id'
  | 'title'
  | 'description'
  | 'icon'
  | 'enableSetting'
  | 'activationEvents'
  | 'capabilities'
  | 'trustTier'
  | 'legacyLeafKind'
  | 'liveViews'
  | 'standaloneRoutes'
  | 'openWebLink'
  | 'onMessage'
> {
  return {
    id: stub.id,
    title: stub.title,
    ...(stub.description ? { description: stub.description } : {}),
    icon: stub.icon,
    ...(stub.enableSetting !== undefined ? { enableSetting: stub.enableSetting } : {}),
    ...(stub.activationEvents?.length ? { activationEvents: stub.activationEvents } : {}),
    ...(stub.capabilities !== undefined ? { capabilities: stub.capabilities } : {}),
    ...(stub.trustTier !== undefined ? { trustTier: stub.trustTier } : {}),
    ...(stub.legacyLeafKind ? { legacyLeafKind: stub.legacyLeafKind } : {}),
    ...(stub.liveViews ? { liveViews: true } : {}),
    ...(stub.standaloneRoutes?.length ? { standaloneRoutes: stub.standaloneRoutes } : {}),
    ...(stub.openWebLink ? { openWebLink: stub.openWebLink } : {}),
    ...(stub.onMessage ? { onMessage: stub.onMessage } : {}),
  };
}

/** Merges a manifest's static settings metadata with its full UI components. */
export function manifestSettings(
  stub: LazySettingsStub,
  impl: Pick<PluginSettingsDef, 'layout' | 'extra' | 'controls'> = {},
): PluginSettingsDef {
  const { hasLayout: _l, hasExtra: _e, controlKeys: _c, ...base } = stub;
  return { ...base, ...impl };
}
