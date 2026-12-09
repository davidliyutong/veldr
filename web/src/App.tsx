import { lazy, memo, Suspense, useEffect, useState } from 'react';
import { Check, CircleAlert, TriangleAlert, X } from 'lucide-react';
import { pauseToasts, resumeToasts, useStore, type Toast } from './state/store';
import { terms, useTerms } from './state/terms';
import { rememberFollowed } from './state/followed';
import { withPane } from './state/panes';
import { conn } from './lib/conn';
import { storage } from './brand';
import { Sidebar } from './components/Sidebar';
import { Workspace } from './components/Workspace';
import { CodeLayer } from './components/CodeLayer';
import { ContextMenu } from './components/ContextMenu';
import { useDialog } from './dialog';
import { initDesktop } from './desktop';
import { warnOnUnload } from './unsaved';
import { followDesktopClose } from './quitGuard';
import { takeOpenedFolders } from './drop';
import {
  closeWindowPane,
  leaveWindowPane,
  commandLabel,
  installPageKeys,
  keyHint,
  onChordChange,
  pendingChord,
  runCommand,
} from './keymap';
import { applySettings, loadSettings, useSettings } from './settings';
import { canOperate, loadCapabilities, notifyAccessChanged } from './access';
import './components/remote/remoteRegister';
import './components/settings/MachineDiff';
import { RemoteDisconnectBanner } from './components/hubs';
import { hostCaps } from './host';
import { openChannel } from './lib/transport';
import { followSettingsFile } from './settingsFile';
import { applyKeybindings, loadKeybindings, useKeys } from './keybindings';
import { t } from './i18n';
import { initNotifications, notifyAgent } from './notify';
import { shortPath, terminalTitle } from './lib/machine';
import * as L from './term/layout';
import { useGui } from './gui/state';
import { bridgeDownload, downloadEvent, resyncDownloads } from './download';
import { noteFocusedTerminal, sendTarget } from './lib/bridge';
import { windowFocused } from './codeFrames';
import { isStatusWidget, type StatusWidgetDef } from './plugins/api';
import { activateByEvent } from './plugins/platform';
import {
  describedView,
  describeView,
  pluginMessage,
  PluginOverlays,
  useActivePlugins,
  usePanels,
  usePluginOn,
  useViewsOf,
} from './plugins/registry';
import { RightBar } from './components/RightBar';
import { PanelSwitcher } from './components/PanelSwitcher';
import { PluginBoundary } from './components/PluginBoundary';
import { openMenu, type MenuEntry } from './contextMenu';
import './plugins';
import './commands';
import { actions, followShown, workspaceTitle } from './actions';
import { initMainWindowSync } from './detachedWindow';
import { copyWithFeedback } from './ui/toast';
import { loadWebApps } from './plugins/browser/webApps';
import { BROWSER_PLUGIN } from './plugins/browser/view';
import { SCRATCH_STORAGE } from './plugins/files/view';
import { followSwipe } from './swipe';
import { loadConfig, retryFailedBootstrap, startBootstrap } from './bootstrap';

// Lazy-loaded overlays and optional layers: none is visible on initial paint,
// keeping them out of the startup JS parse/eval path until opened.
const BrowserLayer = lazy(() => import('./plugins/browser/BrowserLayer').then((m) => ({ default: m.BrowserLayer })));
const Palette = lazy(() => import('./components/Palette').then((m) => ({ default: m.Palette })));
const AuthDialog = lazy(() => import('./components/AuthDialog').then((m) => ({ default: m.AuthDialog })));
const AddMachineDialog = lazy(() => import('./components/AddMachineDialog').then((m) => ({ default: m.AddMachineDialog })));
const Dialogs = lazy(() => import('./components/Dialogs').then((m) => ({ default: m.Dialogs })));

/** Text sent from VS Code ("Send to agent") is pasted, not submitted, into
 * the terminal sendTarget picks: an agent of the sending VS Code pane's tab
 * or workspace. The page whose pane that is takes it. */
function pasteToAgent(m: string, text: string, window?: string, folders?: string[], onDone?: () => void): (() => void) | undefined {
  const s = useStore.getState();
  const target = sendTarget(m, window, folders);
  if (!target) return undefined;
  const { terminal, workspace } = target;
  if (!terminal) {
    const ws = workspace ? terms.layout(m)?.workspaces.find((w) => w.id === workspace) : undefined;
    s.toast(ws ? t('app.noAgentInWorkspace', { workspace: workspaceTitle(m, ws) }) : t('app.noAgentPane'));
    return undefined;
  }
  // Shown first, so the terminal is attached and takes the paste once mounted.
  actions.focusPane(m, terminal);
  return withPane(m, terminal, (h) => {
    h.paste(text);
    h.focus();
    onDone?.();
  });
}

/** Follows the shown machine's terminals (and those followed before,
 * state/followed.ts) and keeps the store's view of its
 * layout current: the selected workspace, and the terminal focused last in
 * it (Send to Agent's choice when the workspace has no agent). */
function followTerms() {
  terms.start();
  // `<slug> open` in a terminal this window typed into last shows here.
  const offOpen = terms.onOpen((m, terminal, files) => void actions.openFromTerminal(m, terminal, files));
  const show = (m?: string) => m && terms.subscribe(m);
  show(useStore.getState().machineId);
  // The machines followed before are followed again once connected.
  const offFollowed = rememberFollowed(() => terms);
  // The places shown, for Go Back and Go Forward.
  const offShown = followShown();
  const offStore = useStore.subscribe((s, prev) => {
    if (s.machineId !== prev.machineId) show(s.machineId);
    // Machines removed from the hub are no longer followed.
    for (const m of prev.order) if (!s.machines[m] && prev.machines[m]) terms.forget(m);
  });
  const offTerms = useTerms.subscribe((st, prev) => {
    const s = useStore.getState();
    const m = s.machineId;
    const layout = m ? st.machines[m]?.layout : undefined;
    if (layout && layout !== (m ? prev.machines[m]?.layout : undefined)) {
      s.setWorkspace(L.selectedWorkspace(layout)?.id);
      noteFocusedTerminal(m!, layout);
    }
  });
  return () => {
    offOpen();
    offShown();
    offStore();
    offTerms();
    offFollowed();
  };
}

export function App() {
  const sidebarOpen = useStore((s) => s.sidebarOpen);
  const sidebarWidth = useStore((s) => s.sidebarWidth);
  const connected = useStore((s) => s.connected);
  const toasts = useStore((s) => s.toasts);
  const panels = usePanels();
  const browserOn = usePluginOn(BROWSER_PLUGIN);
  const panel = useStore((s) => s.panel);
  const panelWidth = useStore((s) => s.panelWidth);
  const panelShown = panels.some((p) => p.id === panel);
  const paletteOpen = useStore((s) => !!s.palette);
  const addMachineOpen = useStore((s) => s.addMachine);
  const authOpen = useStore((s) => !!s.auth);
  const dialogOpen = useDialog((s) => !!s.current);
  const [chord, setChord] = useState(false);

  useEffect(() => {
    const s = useStore.getState();
    // Ensure initial settings, keybindings and config fetches are in flight
    // (no-op when main.tsx already kicked them off in parallel).
    const boot = startBootstrap();
    if (hostCaps().webApps) void loadWebApps();
    let hadConnection = false;
    const pendingPastes = new Set<() => void>();
    conn.start({
      onMachines: (list) => s.setMachines(list),
      onMachine: (st) => {
        useStore.getState().upsertMachine(st);
      },
      onAgent: (m, data, sound) => notifyAgent(m, data, sound),
      onConnection: (c) => {
        useStore.getState().setConnected(c);
        if (c) {
          resyncDownloads();
          if (hadConnection) {
            // Re-sync changes made while the page was away (e.g. a hub restart).
            void loadSettings();
            void loadKeybindings();
            void loadConfig();
            if (hostCaps().webApps) void loadWebApps({ fresh: true });
            notifyAccessChanged({});
            void loadCapabilities().then((caps) => {
              if (!caps) return;
              const viewOnly = !canOperate(caps.level);
              useStore.setState({ viewOnly });
              useSettings.setState({ viewOnly, level: caps.level ?? 'view' });
            });
          } else {
            // Retry only any initial bootstrap request that failed transiently.
            void retryFailedBootstrap(boot);
          }
          hadConnection = true;
        }
      },
      onBridgeSend: (m, text, win, folders) => {
        let settled = false;
        const cancel = pasteToAgent(m, text, win, folders, () => {
          settled = true;
          if (cancel) pendingPastes.delete(cancel);
        });
        if (cancel && !settled) pendingPastes.add(cancel);
      },
      onBridgeDownload: (m, paths, window) => bridgeDownload(m, paths, window),
      onBridgeFocus: (m, window, folders) => void windowFocused(m, window, folders),
      onBridgeClose: (m, window, folders) => closeWindowPane(m, window, folders),
      onBridgeLeave: (m, window, folders) => leaveWindowPane(m, window, folders),
      onDownload: (ev) => downloadEvent(ev),
      onGui: (st) => useGui.getState().setState(st),
      onSettings: (m) => applySettings(m, 'backend'),
      onAccess: (m) => {
        notifyAccessChanged(m);
        void loadCapabilities().then((caps) => {
          if (!caps) return;
          const viewOnly = !canOperate(caps.level);
          useStore.setState({ viewOnly });
          useSettings.setState({ viewOnly, level: caps.level ?? 'view' });
        });
      },
      onPlugin: (plugin, m, data) => pluginMessage(plugin, m, data),
    });
    // Subscribe to /api/ui/ws in both local and remote mode so UI-owned events
    // (ui.settings, keybindings, webApps) always flow over one consistent
    // channel while backend-owned settings flow over /ws.
    let uiWs: WebSocket | undefined;
    let uiReconnect: ReturnType<typeof setTimeout> | undefined;
    let uiClosed = false;
    const connectUiWs = () => {
      if (uiClosed) return;
      try {
        const ws = openChannel('/api/ui/ws');
        uiWs = ws;
        ws.onmessage = (ev) => {
          try {
            const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
            if (msg.t === 'ui.settings') applySettings(msg, 'ui');
            else if (msg.t === 'keybindings') applyKeybindings(msg);
            else if (msg.t === 'webApps' && hostCaps().webApps) void loadWebApps({ fresh: true });
          } catch {
            // Ignore malformed UI channel frames.
          }
        };
        ws.onclose = () => {
          if (uiWs === ws) uiWs = undefined;
          if (!uiClosed) uiReconnect = setTimeout(connectUiWs, 2000);
        };
      } catch {
        if (!uiClosed) uiReconnect = setTimeout(connectUiWs, 2000);
      }
    };
    connectUiWs();
    const offTerms = followTerms();
    const offDesktop = initDesktop();
    const offNotify = initNotifications();
    const offSettingsFile = followSettingsFile();
    const offUnload = warnOnUnload();
    const offClose = followDesktopClose();
    const offFolders = takeOpenedFolders();
    const offWindows = initMainWindowSync({
      onDock: (dm, dpane) => actions.focusPane(dm, dpane),
      onTabClosed: (record) => actions.adoptClosedTab(record),
      onCloseFailed: (dm, terminals) => actions.reportUnended(dm, terminals),
    });
    const offSwipe = followSwipe();
    void activateByEvent('onStartupFinished');
    // Scratchpads' texts kept by an earlier page are asked about when their
    // panes close and go with them, before the file explorer's plugin loads
    // (plugins/files/scratch.ts).
    let offScratch: (() => void) | undefined;
    let gone = false;
    if (storage.get(SCRATCH_STORAGE))
      void import('./plugins/files/scratch').then((sc) => {
        if (!gone) offScratch = sc.followScratches();
      });
    const off = onChordChange(setChord);
    // The page's keys (keymap.ts installPageKeys): outside terminals, which
    // route their own through TermPane -> appKey -> handleKey, and from
    // editors and fields what reaches the app before they consume it.
    const offKeys = installPageKeys();
    return () => {
      off();
      offTerms();
      offDesktop();
      offNotify();
      offSettingsFile();
      offUnload();
      offClose();
      offFolders();
      offWindows();
      offSwipe();
      gone = true;
      uiClosed = true;
      if (uiReconnect) clearTimeout(uiReconnect);
      uiWs?.close();
      for (const cancel of pendingPastes) cancel();
      pendingPastes.clear();
      offScratch?.();
      offKeys();
    };
  }, []);

  return (
    <div
      className={`app ${sidebarOpen ? '' : 'no-sidebar'}`}
      style={
        {
          '--sidebar-w': `${sidebarWidth}px`,
          '--panel-w': panelShown ? `${panelWidth}px` : '0px',
          '--panel-px': `${panelWidth}px`,
          '--rail-w': panels.length ? 'var(--ds-size-rail)' : '0px',
        } as React.CSSProperties
      }
    >
      {sidebarOpen && <Sidebar />}
      {/* On a narrow screen the sidebar lies over the panes: a press beside it closes it. */}
      {sidebarOpen && <div className="sidebar-backdrop" data-float="" onClick={() => actions.toggleSidebar()} />}
      <Workspace />
      <CodeLayer />
      {browserOn && (
        <Suspense fallback={null}>
          <BrowserLayer />
        </Suspense>
      )}
      <RightBar />
      <PanelSwitcher />
      <RemoteDisconnectBanner />
      <StatusBar connected={connected} chord={chord} />
      <PluginOverlays />
      {paletteOpen && (
        <Suspense fallback={null}>
          <Palette />
        </Suspense>
      )}
      {addMachineOpen && (
        <Suspense fallback={null}>
          <AddMachineDialog />
        </Suspense>
      )}
      {dialogOpen && (
        <Suspense fallback={null}>
          <Dialogs />
        </Suspense>
      )}
      {authOpen && (
        <Suspense fallback={null}>
          <AuthDialog />
        </Suspense>
      )}
      <ContextMenu />
      <ToastList toasts={toasts} />
    </div>
  );
}

function dismissToast(id: number) {
  useStore.setState((s) => ({ toasts: s.toasts.filter((x) => x.id !== id) }));
}

function renderToast(toast: Toast) {
  return (
    <div key={toast.id} className={`toast ${toast.kind ?? ''}`} role={toast.kind === 'error' ? 'alert' : 'status'} data-float="edge">
      {toast.kind === 'error' && <CircleAlert />}
      {toast.kind === 'warning' && <TriangleAlert />}
      <span className="toast-msg">{toast.msg}</span>
      {toast.action && (
        <button
          type="button"
          className="sm"
          onClick={() => {
            toast.action!.run();
            dismissToast(toast.id);
          }}
        >
          {toast.action.label}
        </button>
      )}
      <button
        type="button"
        className="icon sm toast-close"
        aria-label={t('toast.dismiss')}
        title={t('toast.dismiss')}
        onClick={() => dismissToast(toast.id)}
      >
        <X aria-hidden />
      </button>
    </div>
  );
}

/** The toasts wait while the pointer or the keyboard is on them. */
const HOLD_TOASTS = {
  onMouseEnter: pauseToasts,
  onMouseLeave: resumeToasts,
  onFocus: pauseToasts,
  onBlur: resumeToasts,
};

/** Renders active right and bottom-left toasts, every one with an explicit close button. */
export function ToastList({ toasts }: { toasts: Toast[] }) {
  const right = toasts.filter((toast) => toast.position !== 'bottom-left');
  const left = toasts.filter((toast) => toast.position === 'bottom-left');
  return (
    <>
      <div className="toasts" {...HOLD_TOASTS}>
        {right.map(renderToast)}
      </div>
      {left.length > 0 && (
        <div className="toasts toasts-left" {...HOLD_TOASTS}>
          {left.map(renderToast)}
        </div>
      )}
    </>
  );
}

const BUILTIN_STATUS_WIDGETS = [
  { id: 'app.machines', title: 'statusbar.widget.machines' },
  { id: 'app.pane', title: 'statusbar.widget.pane' },
  { id: 'app.keyboardShortcuts', title: 'command.app.keyboardShortcuts' },
  { id: 'app.commandPalette', title: 'command.app.commandPalette' },
] as const;

export const StatusBar = memo(function StatusBar({ connected, chord }: { connected: boolean; chord: boolean }) {
  const viewOnly = useStore((s) => s.viewOnly);
  const hiddenList = useStore((s) => s.hiddenStatusWidgets);
  const hidden = new Set(hiddenList);
  const plugins = useActivePlugins();
  // Re-rendered when the bindings change.
  useKeys((s) => s.effective);
  const m = useStore((s) => s.machineId);
  const machine = useStore((s) => (s.machineId ? s.machines[s.machineId] : undefined));
  // The focused pane: a terminal (its title and directory), VS Code (its
  // folder) or a preview (its file).
  const leaf = useTerms((s) => {
    const tab = m && s.machines[m]?.layout ? L.selectedTab(s.machines[m].layout!) : undefined;
    return tab ? L.leafOf(tab.root, tab.focused) : null;
  });
  const terminal = leaf && L.isTerminalLeaf(leaf) ? leaf.terminal : undefined;
  const cwd = useTerms(() => (m && terminal ? terms.directory(m, terminal) : undefined));
  const title = useTerms((s) => (m && terminal ? terminalTitle(s.machines[m]?.terminals[terminal], terminal) : undefined));
  // A plugin's pane's title and path follow its plugin's state too.
  useViewsOf(() => (m && leaf && L.isPluginLeaf(leaf) ? describedView(m, leaf.view) : ''));
  const about = !leaf
    ? undefined
    : L.isCodeLeaf(leaf)
      ? { title: t('code.title'), path: leaf.code.folder }
      : L.isPreviewLeaf(leaf)
        ? { title: t('preview.title'), path: leaf.preview.path }
        : L.isPluginLeaf(leaf)
          ? (({ title, path }) => ({ title, path }))(describeView(m!, leaf.view))
          : { title, path: cwd };
  const counts = useStore((s) => {
    let ready = 0;
    for (const id of s.order) if (s.machines[id]?.status === 'ready') ready++;
    return `${ready}/${s.order.length}`;
  });

  const pluginWidgets: StatusWidgetDef[] = plugins.flatMap((p) => (p.statusItems ?? []).filter(isStatusWidget));
  const allWidgets = [
    ...BUILTIN_STATUS_WIDGETS.slice(0, 2).map((w) => ({ id: w.id, label: t(w.title) })),
    ...pluginWidgets.map((w) => ({ id: w.id, label: t(w.title) })),
    ...BUILTIN_STATUS_WIDGETS.slice(2).map((w) => ({ id: w.id, label: t(w.title) })),
  ];

  const openWidgetMenu = (
    ev: { clientX: number; clientY: number; preventDefault(): void; stopPropagation(): void },
    targetWidgetId?: string,
  ) => {
    const s = useStore.getState();
    const entries: MenuEntry[] = [];
    // The pane's path, where the status bar shows it.
    const path = about?.path;
    if (targetWidgetId === 'app.pane' && path) {
      entries.push({ label: t('menu.copyPath'), run: () => void copyWithFeedback(path, { done: t('pane.pathCopied', { path }) }) });
      entries.push('sep');
    }
    if (targetWidgetId) {
      const target = allWidgets.find((w) => w.id === targetWidgetId);
      if (target && !s.hiddenStatusWidgets.includes(target.id)) {
        entries.push({
          label: t('statusbar.hideWidget', { name: target.label }),
          run: () => s.setStatusWidgetVisible(target.id, false),
        });
        entries.push('sep');
      }
    }
    for (const w of allWidgets) {
      const visible = !s.hiddenStatusWidgets.includes(w.id);
      entries.push({
        label: w.label,
        icon: visible ? <Check /> : <span className="status-menu-blank" aria-hidden />,
        run: () => s.toggleStatusWidget(w.id),
      });
    }
    if (allWidgets.some((w) => s.hiddenStatusWidgets.includes(w.id))) {
      entries.push('sep');
      entries.push({
        label: t('statusbar.showAll'),
        run: () => s.showAllStatusWidgets(),
      });
    }
    openMenu(ev, entries);
  };

  return (
    <footer
      className="statusbar"
      onContextMenu={(e) => {
        const hit = (e.target as HTMLElement).closest<HTMLElement>('[data-status-widget]')?.dataset.statusWidget;
        openWidgetMenu(e, hit);
      }}
    >
      <span className={`conn ${connected ? 'on' : 'off'}`}>{connected ? t('app.connected') : t('app.reconnecting')}</span>
      {viewOnly && <span className="prefix-badge ro">{t('app.viewOnly')}</span>}
      {!hidden.has('app.machines') && (
        <button
          type="button"
          className="status-command"
          data-status-widget="app.machines"
          onClick={() => {
            const s = useStore.getState();
            if (!s.sidebarOpen) s.toggleSidebar();
          }}
        >
          {t('app.machines', { n: counts })}
        </button>
      )}
      {!hidden.has('app.pane') && about && machine && (
        <span className="ellipsis" data-status-widget="app.pane">
          {machine.label} · {about.title} · {shortPath(about.path, machine.info?.home) || '~'}
        </span>
      )}
      <span className="spacer" />
      <PluginStatusItems hidden={hidden} />
      {chord && <span className="prefix-badge">{pendingChord()}</span>}
      {!hidden.has('app.keyboardShortcuts') && <StatusCommand widgetId="app.keyboardShortcuts" command="app.keyboardShortcuts" />}
      {!hidden.has('app.commandPalette') && <StatusCommand widgetId="app.commandPalette" command="app.commandPalette" />}
    </footer>
  );
});

/** A command the status bar offers: its name, and its key when it has one. */
function StatusCommand({ widgetId, command }: { widgetId: string; command: string }) {
  const key = keyHint(command);
  return (
    <button className="status-command" data-command={command} data-status-widget={widgetId} onClick={() => runCommand(command)}>
      {commandLabel(command)}
      {key && <kbd>{key}</kbd>}
    </button>
  );
}

/** The status bar's items of the plugins that are on, each in an error
 * boundary of its own. Toggleable widgets (StatusWidgetDef) are skipped while
 * hidden; plain components (dialogs, overlays) always stay mounted. */
function PluginStatusItems({ hidden }: { hidden: ReadonlySet<string> }) {
  const plugins = useActivePlugins();
  return (
    <>
      {plugins.flatMap((p) =>
        (p.statusItems ?? []).map((entry, i) => {
          if (isStatusWidget(entry)) {
            if (hidden.has(entry.id)) return null;
            const Item = entry.component;
            return (
              <span key={`${p.id}:${entry.id}`} className="status-widget" data-status-widget={entry.id}>
                <PluginBoundary plugin={t(p.title)} pluginId={p.id} compact>
                  <Item />
                </PluginBoundary>
              </span>
            );
          }
          const Item = entry;
          return (
            <PluginBoundary key={`${p.id}:${i}`} plugin={t(p.title)} pluginId={p.id} compact>
              <Item />
            </PluginBoundary>
          );
        }),
      )}
    </>
  );
}
