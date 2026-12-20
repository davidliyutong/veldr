// @state plugin-replay | Window and lazy registration | first activation, disable or replacement | retry the same stub and replay queued messages in order | discard the retired queue | Hub messages for this registration
// @state-input plugin-catalog | A replacement must not receive its predecessor's buffered messages
// @state-input plugin-activation | Losing the activation aborts replay
import { createElement, useEffect, useState, type ComponentType } from 'react';
import {
  isHeaderActionEntry,
  takesTargets,
  type ActivationEvent,
  type AgentContextDef,
  type AgentContextKind,
  type CommandDef,
  type CommandTargets,
  type HeaderActionDef,
  type TerminalHeaderProps,
  type IconComponent,
  type KeepMounted,
  type LegacyLeafKind,
  type MenuContext,
  type OverlayDef,
  type PanelDef,
  type PaneViewDef,
  type PaneViewProps,
  type PluginDef,
  type PluginMenusDef,
  type PluginSettingsDef,
  type RunOptions,
  type SidebarSectionDef,
  type StatusWidgetDef,
  type TabIndicator,
  type TerminalOverlayDef,
  type TerminalOverlayProps,
  type WorkspaceDialogSectionDef,
  type WorkspaceDialogSectionProps,
} from './api';
import { t, type MessageKey } from '../i18n';
import { isDetachedWindow } from '../workbench/detachedWindow';
import type { ObjectKind } from '@workspace/ui/objects';
import { useStore } from '../state/store';
import type { PluginView } from '../core/layout';
import type { StandaloneRoute } from '../platform/windowMode';
import { isPluginSuspended, pluginHost, safeInvoke } from './platform';
import {
  capturePluginAction,
  captureCommandOwner,
  allPlugins,
  usePluginList,
  isDetachedCommandAllowed,
  pluginOn,
  registerPluginLoader,
  ensurePluginLoaded,
} from './registry';

class RegistrationChanged extends Error {}

export interface LazyPanelStub {
  /** Explicit Open With choices for the regular editor plus this panel. */
  editorExtensions?: readonly string[];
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
  doc?(m: string, view: PluginView): string | undefined;
  moved?(view: PluginView, to: string, relocate: (path: string) => string): Record<string, unknown> | undefined;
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

type SettingsComponents = Pick<PluginSettingsDef, 'layout' | 'extra' | 'controls'>;

export interface LazySettingsStub extends Omit<PluginSettingsDef, keyof SettingsComponents> {
  hasLayout?: boolean;
  hasExtra?: boolean;
  controlKeys?: readonly string[];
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

export type LazyStatusWidgetStub = Omit<StatusWidgetDef, 'component'>;

export interface LazyOverlayStub {
  id: string;
}

export interface LazyNewTabStub {
  id: string;
  title: MessageKey;
  icon: IconComponent;
}

export interface LazyPluginStub {
  /** Supports agent models from a machine's own environment. */
  machineModels?: boolean;
  /** Supplies a transcript preview in terminal panes. */
  terminalPreview?: boolean;
  editorPreviews?: PluginDef['editorPreviews'];
  id: string;
  title: MessageKey;
  description?: MessageKey;
  icon: IconComponent;
  enableSetting?: string | null;
  /** Declarative lazy activation triggers (e.g. 'onStartupFinished',
   * 'onService:git.repo'). */
  activationEvents?: readonly ActivationEvent[];
  panels?: readonly LazyPanelStub[];
  sidebar?: readonly LazySidebarStub[];
  paneViews?: Record<string, LazyPaneViewStub>;
  /** CommandDef's members known before the plugin loads: `enabled` until
   * it has, the kinds of targets (so menus list the command), and the flags. */
  commands?: Record<
    string,
    {
      shown?(): boolean;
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
  /** Consequences outside this window, requiring confirmation even with no local pane. */
  releaseNotice?: MessageKey;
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
  /** Whether the plugin hooks workspaceCreated (loaded lazily when triggered). */
  hasWorkspaceCreated?: boolean;
  /** Whether the plugin receives /ws plugin messages (buffered until loaded). */
  receivesMessages?: boolean;
  /** Events retained in arrival order while the implementation loads. */
  hubEventTypes?: readonly string[];
  /** Snapshots with the same event type and scope may share a slot.
   * A changed identity preserves the initial baseline alongside the latest.
   * Leave commands and deltas unclassified so every event is delivered. */
  snapshotKey?(type: string, message: Record<string, unknown>): { scope: string; identity: string } | undefined;
  /** Optional lightweight synchronous message handler run before the full
   * plugin loads (also triggers loading the plugin so UI overlays mount). */
  onMessage?(m: string, data: unknown): void;
}

/** Creates a PluginDef shell backed by a dynamic import. */
export function lazyPlugin(stub: LazyPluginStub, load: () => Promise<PluginDef>): PluginDef {
  type Snapshot = { type: string; msg: Record<string, unknown>; key?: ReturnType<NonNullable<LazyPluginStub['snapshotKey']>> };
  type Pending = { m: string; data: unknown } | Snapshot;
  type Buffer = {
    real?: never;
    queue: Pending[];
    overflow: boolean;
  } & ({ kind: 'waiting' | 'loading' } | { kind: 'replaying'; cursor: number });
  type Delivery = Buffer | { kind: 'live'; real: PluginDef };
  const empty = (): Buffer => ({ kind: 'waiting', queue: [], overflow: false });
  let delivery: Delivery = empty();

  function enqueue(batch: Buffer, item: Pending) {
    const { queue } = batch;
    if ('type' in item && stub.snapshotKey) {
      const key = safeInvoke(stub.id, 'snapshotKey', () => stub.snapshotKey!(item.type, item.msg));
      if (key) {
        item.key = key;
        // Keep the baseline and the latest distinct snapshot. An event
        // already handed to the plugin is no longer replaceable.
        let first: { index: number; identity: string } | undefined;
        for (let i = batch.kind === 'replaying' ? batch.cursor : 0; i < queue.length; i++) {
          const prev = queue[i]!;
          if (!('type' in prev) || prev.type !== item.type || !prev.key || prev.key.scope !== key.scope) continue;
          if (first) {
            queue[i] = item;
            return;
          }
          first = { index: i, identity: prev.key.identity };
        }
        if (first?.identity === key.identity) {
          queue[first.index] = item;
          return;
        }
      }
    }
    if (queue.length < 64) queue.push(item);
    else batch.overflow = true;
  }

  function dispatch(real: PluginDef, item: Pending) {
    if ('type' in item) safeInvoke(stub.id, `hubEvents.${item.type}`, () => real.hubEvents?.[item.type]?.(item.msg));
    else safeInvoke(stub.id, 'onMessage', () => real.onMessage?.(item.m, item.data));
  }

  function receive(item: Pending) {
    if (isPluginSuspended(stub.id)) return;
    const batch = delivery;
    if (batch.kind === 'live') return dispatch(batch.real, item);
    if ('m' in item && stub.onMessage) safeInvoke(stub.id, 'onMessage', () => stub.onMessage!(item.m, item.data));
    else enqueue(batch, item);
    if (batch === delivery) preload();
  }

  function replay(real: PluginDef, signal: AbortSignal) {
    if (delivery.kind === 'live') return;
    // Reentrant events join this batch. A synchronous replacement creates a
    // new batch and cannot inherit the previous activation's cursor or gap.
    const batch: Buffer = { ...delivery, kind: 'replaying', cursor: 0 };
    delivery = batch;
    const current = () => batch === delivery && !signal.aborted && pluginOn(real);
    while (batch.cursor < batch.queue.length) {
      if (!current()) return;
      dispatch(real, batch.queue[batch.cursor++]!);
    }
    if (!current()) return;
    delivery = { kind: 'live', real };
    if (batch.overflow) {
      if (real.onMessageGap) safeInvoke(stub.id, 'onMessageGap', real.onMessageGap);
      else console.warn(`plugin ${stub.id}: lazy event buffer overflow`);
    }
  }

  const reportLoadFailure = (err: unknown, toastUser: boolean) => {
    if (err instanceof RegistrationChanged || !allPlugins().includes(def)) return;
    console.warn(`plugin ${stub.id}: failed to load`, err);
    if (toastUser) {
      const error = err instanceof Error ? err.message : String(err);
      useStore.getState().toast(t('plugins.crashedShort', { plugin: t(stub.title), error }), undefined, undefined, 'error');
    }
  };

  const current = (real: PluginDef) => allPlugins().includes(real) && pluginOn(real);
  const ensure = async (): Promise<PluginDef> => {
    if (delivery.real && current(delivery.real)) return delivery.real;
    if (allPlugins().includes(def)) {
      const real = await ensurePluginLoaded(stub.id);
      if (real && real === delivery.real && current(real)) return real;
    }
    throw new RegistrationChanged('Plugin registration changed during loading');
  };

  // The loader can resolve before its continuation runs. Even a loaded
  // module may have been switched off and back on in that interval.
  const deliver = (op: string, toast: boolean, run: (real: PluginDef) => void) => {
    const lifetime = pluginHost.lifetime(stub.id);
    if (!lifetime) return;

    void ensure().then(
      (real) => {
        if (lifetime === pluginHost.lifetime(stub.id) && current(real)) safeInvoke(stub.id, op, () => run(real));
      },
      // Failed activation revokes callbacks too. Report that failure for
      // a still-installed stub, suppressing registration changes as usual.
      (err) => reportLoadFailure(err, toast),
    );
  };

  // Publish ownership before activation can synchronously request another load.
  function preload() {
    if (delivery.kind !== 'waiting') return;
    const pending: Buffer = { ...delivery, kind: 'loading' };
    delivery = pending;
    void ensure()
      .catch((err) => reportLoadFailure(err, false))
      .finally(() => {
        if (delivery === pending) delivery = { ...pending, kind: 'waiting' };
      });
  }

  // React.lazy would cache a failed or cancelled activation on the
  // descriptor, past both retries and re-registration. Request activation
  // only for committed slots and render only a published implementation.
  function slot<P extends object = object>(select: (plugin: PluginDef) => ComponentType<P> | undefined) {
    return function Contribution(props: P) {
      const published = usePluginList((s) => s.list.find((p) => p.id === stub.id));
      const owner = pluginHost.lifetime(stub.id);
      const [failure, setFailure] = useState<Error>();
      useEffect(() => {
        if (published !== def || !owner) return;
        let live = true;
        void ensure().catch((err) => {
          if (live && !(err instanceof RegistrationChanged) && current(def))
            setFailure(err instanceof Error ? err : new Error(String(err)));
        });
        return () => {
          live = false;
        };
      }, [owner, published]);
      if (failure && published === def) throw failure;
      const Body = published && published === delivery.real && current(published) ? select(published) : undefined;
      return Body ? createElement(Body, props) : null;
    };
  }

  const panels: PanelDef[] | undefined = stub.panels?.map((p) => {
    const LazyPanel = slot((real) => real.panels?.find((x) => x.id === p.id)?.component);
    return {
      id: p.id,
      title: p.title,
      icon: p.icon,
      command: p.command,
      editorExtensions: p.editorExtensions,
      component: LazyPanel,
    };
  });

  const sidebar: SidebarSectionDef[] | undefined = stub.sidebar?.map((s) => {
    const LazySection = slot((real) => real.sidebar?.find((x) => x.id === s.id)?.component);
    const Guarded: ComponentType = () => {
      if (s.visible && !safeInvoke(stub.id, `sidebar.${s.id}.visible`, () => s.visible!(), false)) return null;
      return createElement(LazySection);
    };
    return { id: s.id, component: Guarded };
  });

  const paneViews: Record<string, PaneViewDef> | undefined = stub.paneViews
    ? Object.fromEntries(
        Object.entries(stub.paneViews).map(([kind, v]) => {
          const LazyPane = slot<PaneViewProps>((real) => real.paneViews?.[kind]?.component);
          const viewDef: PaneViewDef = {
            icon: v.icon,
            ...(v.iconFor
              ? {
                  iconFor: (m, view) =>
                    safeInvoke(
                      stub.id,
                      `paneViews.${kind}.iconFor`,
                      () => delivery.real?.paneViews?.[kind]?.iconFor?.(m, view) ?? v.iconFor!(m, view),
                    ),
                }
              : {}),
            title: (m, view) =>
              safeInvoke(
                stub.id,
                `paneViews.${kind}.title`,
                () => delivery.real?.paneViews?.[kind]?.title(m, view) ?? v.title(m, view),
                stub.id,
              ),
            ...(v.aboutTitle
              ? {
                  aboutTitle: (m, view) =>
                    safeInvoke(
                      stub.id,
                      `paneViews.${kind}.aboutTitle`,
                      () => delivery.real?.paneViews?.[kind]?.aboutTitle?.(m, view) ?? v.aboutTitle!(m, view),
                      stub.id,
                    ),
                }
              : {}),
            ...(v.path
              ? {
                  path: (m, view) =>
                    safeInvoke(
                      stub.id,
                      `paneViews.${kind}.path`,
                      () => delivery.real?.paneViews?.[kind]?.path?.(m, view) ?? v.path!(m, view),
                    ),
                }
              : {}),
            ...(v.directory
              ? {
                  directory: (m, view) =>
                    safeInvoke(
                      stub.id,
                      `paneViews.${kind}.directory`,
                      () => delivery.real?.paneViews?.[kind]?.directory?.(m, view) ?? v.directory!(m, view),
                    ),
                }
              : {}),
            doc: v.doc,
            moved: v.moved,
            ...(v.preview
              ? {
                  preview: (m, view) =>
                    safeInvoke(
                      stub.id,
                      `paneViews.${kind}.preview`,
                      () => delivery.real?.paneViews?.[kind]?.preview?.(m, view) ?? v.preview!(m, view),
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
                  if (delivery.real) return delivery.real.paneViews?.[kind]?.menu?.(m, view) ?? [];
                  preload();
                  return [];
                },
                [],
              ),
            focus: (m, pane, view) =>
              void safeInvoke(stub.id, `paneViews.${kind}.focus`, () => delivery.real?.paneViews?.[kind]?.focus?.(m, pane, view)),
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
            ...(c.shown ? { shown: c.shown } : {}),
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
                  return delivery.real ? (delivery.real.commands?.[id]?.enabled?.(targets) ?? true) : (c.enabled?.(targets) ?? true);
                },
                false,
              ),
            run(targets?: CommandTargets, opts?: RunOptions) {
              if (isPluginSuspended(stub.id)) return;
              if (isDetachedWindow() && !isDetachedCommandAllowed(id)) return;
              const current = captureCommandOwner(def, targets);
              deliver(`commands.${id}.run`, true, (real) => {
                const command = real.commands?.[id];
                if (!current() || !command || (targets && !takesTargets(command, targets))) return;
                if (command.enabled?.(targets) === false || !current()) return;
                if (targets || opts) command.run(targets, opts);
                else command.run();
              });
            },
          },
        ]),
      )
    : undefined;

  // The settings page renders its keyed controls when the registry
  // publishes the implementation.
  const LoadSettings = slot(() => undefined);

  const settings = stub.settings;
  const placeholders: SettingsComponents = {
    ...(settings?.hasLayout ? { layout: LoadSettings } : {}),
    ...(settings?.hasExtra ? { extra: LoadSettings } : {}),
    ...(settings?.controlKeys?.length ? { controls: Object.fromEntries(settings.controlKeys.map((key) => [key, LoadSettings])) } : {}),
  };

  const overlays: OverlayDef[] | undefined = stub.overlays?.length
    ? stub.overlays.map((o) => {
        const LazyOverlay = slot((real) => real.overlays?.find((x) => x.id === o.id)?.component);
        return { id: o.id, component: LazyOverlay };
      })
    : undefined;

  const terminalOverlays: TerminalOverlayDef[] | undefined = stub.terminalOverlays?.length
    ? stub.terminalOverlays.map((o) => {
        const LazyOverlay = slot<TerminalOverlayProps>((real) => real.terminalOverlays?.find((x) => x.id === o.id)?.component);
        return { id: o.id, component: LazyOverlay };
      })
    : undefined;

  const headerActions: HeaderActionDef[] | undefined = stub.headerActions?.length
    ? stub.headerActions.map((h, idx) => {
        const LazyHeaderAction = slot<TerminalHeaderProps>((real) => {
          const list = real.headerActions ?? [];
          const found = list.find((entry) => isHeaderActionEntry(entry) && entry.id === h.id) ?? list[idx];
          return found && (isHeaderActionEntry(found) ? found.component : found);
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
        const LazySection = slot<WorkspaceDialogSectionProps>(
          (real) => real.workspaceDialogSections?.find((x) => x.id === s.id)?.component,
        );
        return { id: s.id, component: LazySection };
      })
    : undefined;

  const hubEvents = stub.hubEventTypes?.length
    ? Object.fromEntries(stub.hubEventTypes.map((type) => [type, (msg: Record<string, unknown>) => receive({ type, msg })]))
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
                if (delivery.real) return delivery.real.menus?.[kind]?.(ref, ctx) ?? [];
                preload();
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
              const valid = capturePluginAction(ref.m, stub.id);
              if (!valid?.() || o.signal.aborted) return;
              const real = delivery.real ?? (await ensure());
              if (!valid() || o.signal.aborted) return;
              const def = real.agentContext?.[kind] as AgentContextKind<ObjectKind> | undefined;
              return def ? def.read(ref, o) : undefined;
            },
            label: (ref) => (delivery.real?.agentContext?.[kind] as AgentContextKind<ObjectKind> | undefined)?.label?.(ref),
          },
        ]),
      )
    : undefined;

  const newTabItems: PluginDef['newTabItems'] = stub.newTabItems?.length
    ? (m, currentWorkspace) => {
        const { real } = delivery;
        if (real) return safeInvoke(stub.id, 'newTabItems', () => real.newTabItems?.(m) ?? [], []);
        return stub.newTabItems!.map((item) => ({
          id: item.id,
          title: item.title,
          icon: item.icon,
          run: (machine, ws) => {
            const owner = capturePluginAction(m, stub.id);
            const valid = () => owner?.() && (currentWorkspace?.() ?? true);
            if (machine !== m || !valid()) return;
            deliver(`newTabItems.${item.id}.run`, true, (real) => {
              if (!valid()) return;
              const found = real.newTabItems?.(m).find((x) => x.id === item.id);
              if (valid()) return found?.run(m, ws);
            });
          },
        }));
      }
    : undefined;

  const def: PluginDef = {
    ...metadata(stub, placeholders, (id) => slot((real) => real.statusItems?.find((entry) => entry.id === id)?.component)),
    ...(overlays ? { overlays } : {}),
    ...(terminalOverlays ? { terminalOverlays } : {}),
    ...(headerActions ? { headerActions } : {}),
    ...(workspaceDialogSections ? { workspaceDialogSections } : {}),
    ...(panels ? { panels } : {}),
    ...(sidebar ? { sidebar } : {}),
    ...(paneViews ? { paneViews } : {}),
    ...(commands ? { commands } : {}),
    ...(newTabItems ? { newTabItems } : {}),
    ...(hubEvents ? { hubEvents } : {}),
    ...(menus ? { menus } : {}),
    ...(agentContext ? { agentContext } : {}),
    ...(stub.openWebLink
      ? {
          openWebLink(url: string, m: string, opts?: { ask?: boolean }) {
            if (isPluginSuspended(stub.id)) return false;
            const open = delivery.real?.openWebLink ?? stub.openWebLink!;
            return safeInvoke(stub.id, 'openWebLink', () => open(url, m, opts), false);
          },
        }
      : {}),
    ...(stub.hasWorkspaceCreated
      ? {
          workspaceCreated(m: string, ws: string) {
            if (isPluginSuspended(stub.id)) return;
            const create = (real: PluginDef) => real.workspaceCreated?.(m, ws);
            const { real } = delivery;
            if (real) safeInvoke(stub.id, 'workspaceCreated', () => create(real));
            else deliver('workspaceCreated', false, create);
          },
        }
      : {}),
    ...(stub.onMessage || stub.receivesMessages ? { onMessage: (m: string, data: unknown) => receive({ m, data }) } : {}),
  };

  registerPluginLoader(def, {
    loaded: () => delivery.real,
    load,
    prepare(real) {
      if (real.legacyLeafKind !== stub.legacyLeafKind) throw new Error('legacy leaf kind must match the manifest: ' + stub.id);
      if (
        (stub.statusWidgets?.length ?? 0) !== (real.statusItems?.length ?? 0) ||
        stub.statusWidgets?.some((item, i) => item.id !== real.statusItems?.[i]?.id)
      )
        throw new Error('status widgets must match the manifest: ' + stub.id);
      const declared = stub.settings;
      const actual = real.settings;
      if (!declared) {
        if (actual) throw new Error('undeclared settings route: ' + stub.id);
        return real;
      }
      if (
        actual &&
        (actual.section !== declared.section ||
          (actual.aliases && JSON.stringify(actual.aliases) !== JSON.stringify(declared.aliases ?? [])))
      )
        throw new Error('settings routes must match the manifest: ' + stub.id);
      if (Object.keys(actual?.controls ?? {}).some((key) => !declared.controlKeys?.includes(key)))
        throw new Error('undeclared settings control: ' + stub.id);
      // A module may provide only components. Never copy a placeholder
      // into the loaded page or mutate the imported module singleton.
      const settings = manifestSettings(declared, {
        ...(actual?.layout ? { layout: actual.layout } : {}),
        ...(actual?.extra ? { extra: actual.extra } : {}),
        ...(actual?.controls ? { controls: actual.controls } : {}),
      });
      if (
        actual &&
        Object.keys(settings).length === Object.keys(actual).length &&
        (Object.keys(settings) as (keyof PluginSettingsDef)[]).every((key) => settings[key] === actual[key])
      )
        return real;
      return { ...real, settings };
    },
    replay,
    discard() {
      if (delivery.kind !== 'live') delivery = empty();
    },
    reset() {
      delivery = empty();
    },
  });
  return def;
}

type SettingsBodies<S> = (S extends { hasLayout: true } ? Required<Pick<SettingsComponents, 'layout'>> : {}) &
  (S extends { hasExtra: true } ? Required<Pick<SettingsComponents, 'extra'>> : {}) &
  (S extends { controlKeys: readonly (infer Key extends string)[] }
    ? { controls: Pick<NonNullable<SettingsComponents['controls']>, Key> }
    : {});

type ManifestComponents<M> = (M extends { settings: infer S } ? SettingsBodies<S> : {}) &
  (M extends { statusWidgets: readonly { id: infer Id extends string }[] } ? { widgets: Record<Id, ComponentType> } : {});
type ManifestArgs<M> = keyof ManifestComponents<M> extends never ? [] : [components: ManifestComponents<M>];

type ManifestBase = Pick<
  PluginDef,
  | 'id'
  | 'machineModels'
  | 'terminalPreview'
  | 'editorPreviews'
  | 'title'
  | 'description'
  | 'icon'
  | 'enableSetting'
  | 'activationEvents'
  | 'legacyLeafKind'
  | 'liveViews'
  | 'releaseNotice'
  | 'standaloneRoutes'
  | 'openWebLink'
  | 'onMessage'
  | 'settings'
  | 'statusItems'
>;

// A plugin supplies exactly the slots promised before loading. The
// manifest owns all static metadata, including aliases and search terms.
export function manifestBase<const M extends LazyPluginStub>(stub: M, ...args: ManifestArgs<NoInfer<M>>): ManifestBase;
export function manifestBase(
  stub: LazyPluginStub,
  components?: SettingsComponents & { widgets?: Record<string, ComponentType> },
): ManifestBase {
  const { widgets, ...settings } = components ?? {};
  return metadata(stub, settings, (id) => {
    const component = widgets?.[id];
    if (!component) throw new Error('missing status widget: ' + id);
    return component;
  });
}

function metadata(stub: LazyPluginStub, components: SettingsComponents | undefined, widget: (id: string) => ComponentType): ManifestBase {
  return {
    ...(stub.statusWidgets?.length ? { statusItems: stub.statusWidgets.map((item) => ({ ...item, component: widget(item.id) })) } : {}),
    id: stub.id,
    ...(stub.settings ? { settings: manifestSettings(stub.settings, components) } : {}),
    ...(stub.machineModels ? { machineModels: true } : {}),
    ...(stub.terminalPreview ? { terminalPreview: true } : {}),
    ...(stub.editorPreviews ? { editorPreviews: stub.editorPreviews } : {}),
    title: stub.title,
    ...(stub.description ? { description: stub.description } : {}),
    icon: stub.icon,
    ...(stub.enableSetting !== undefined ? { enableSetting: stub.enableSetting } : {}),
    ...(stub.activationEvents?.length ? { activationEvents: stub.activationEvents } : {}),
    ...(stub.legacyLeafKind ? { legacyLeafKind: stub.legacyLeafKind } : {}),
    ...(stub.liveViews ? { liveViews: true } : {}),
    ...(stub.releaseNotice ? { releaseNotice: stub.releaseNotice } : {}),
    ...(stub.standaloneRoutes?.length ? { standaloneRoutes: stub.standaloneRoutes } : {}),
    ...(stub.openWebLink ? { openWebLink: stub.openWebLink } : {}),
    ...(stub.onMessage ? { onMessage: stub.onMessage } : {}),
  };
}

/** Merges a manifest's static settings metadata with its full UI components. */
function manifestSettings(stub: LazySettingsStub, impl: SettingsComponents = {}): PluginSettingsDef {
  const { hasLayout: _l, hasExtra: _e, controlKeys: _c, ...base } = stub;
  return { ...base, ...impl };
}
