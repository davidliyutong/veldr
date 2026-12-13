import { lazy, memo, Suspense, useEffect, useRef, useState } from 'react';
import { Check } from 'lucide-react';
import { useStore } from './state/store';
import { terms, useTerms } from './state/terms';
import { rememberFollowed } from './state/followed';
import { conn } from './lib/conn';
import { Sidebar } from './components/Sidebar';
import { Workspace } from './components/Workspace';
import { ContextMenu } from './ui/Menu';
import { Notifications } from './components/Notifications';
import { ChordHints } from './components/ChordHints';
import { KeyHints } from './components/KeyHints';
import { useDialog } from './dialog';
import { initDesktop } from './desktop';
import { warnOnUnload } from './workbench/unsaved';
import { followDesktopClose } from './workbench/quitGuard';
import { takeOpenedFolders } from './workbench/drop';
import { commandLabel, installPageKeys, keyHint, onChordChange, pendingChord, runCommand } from './commands/keymap';
import { applySettings, loadSettings, useSettings } from './settings';
import { canOperate, loadCapabilities, notifyAccessChanged } from './access';
import './components/remote/remoteRegister';
import './components/settings/MachineDiff';
import { onUiEvent, startUiChannel } from './lib/uiChannel';
import { followSettingsFile } from './settingsFile';
import { applyKeybindings, loadKeybindings, useKeys } from './commands/keybindings';
import { t } from './i18n';
import './plugins';
import { initNotifications, notifyAgent } from './attention/notify';
import { shortPath, terminalTitle } from './lib/machine';
import * as L from './workbench/layout';
import { downloadEvent, resyncDownloads } from './transfers/download';
import { isStatusWidget, type StatusWidgetDef } from './plugins/api';
import { activateByEvent } from './plugins/platform';
import {
  describedView,
  describeView,
  leafView,
  pluginHubEvent,
  pluginMessage,
  PluginOverlays,
  useActivePlugins,
  usePanels,
  useViewsOf,
} from './plugins/registry';
import { RightBar } from './components/RightBar';
import { appGrid, Dock } from './components/Dock';
import { PanelSwitcher } from './components/PanelSwitcher';
import { PluginBoundary } from './components/PluginBoundary';
import { openMenu, type MenuEntry } from './contextMenu';
import './commands/commands';
import { actions, followShown } from './actions';
import { initMainWindowSync } from './workbench/detachedWindow';
import { copyWithFeedback } from './ui/toast';
import { ActionBar, PINNED, type ActionBarItem } from './ui/ActionBar';
import { Popover, usePopoverTrigger } from './ui/Popover';
import { Truncate } from './ui/Truncate';
import { NotificationHistoryButton } from './ui/NotificationHistory';
import { duration, since } from './ui/time';
import { useRegion } from './ui/useRegion';
import { followSwipe } from './commands/swipe';
import { followPinch } from './zoom';
import { loadConfig, retryFailedBootstrap, startBootstrap } from './bootstrap';

// Lazy-loaded overlays and optional layers: none is visible on initial paint,
// keeping them out of the startup JS parse/eval path until opened.
const Palette = lazy(() => import('./components/Palette').then((m) => ({ default: m.Palette })));
const AuthDialog = lazy(() => import('./components/AuthDialog').then((m) => ({ default: m.AuthDialog })));
const AddMachineDialog = lazy(() => import('./components/AddMachineDialog').then((m) => ({ default: m.AddMachineDialog })));
const Dialogs = lazy(() => import('./components/Dialogs').then((m) => ({ default: m.Dialogs })));

/** Follows the shown machine's terminals (and those followed before,
 * state/followed.ts) and keeps the store's view of its layout current. */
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
  const panels = usePanels();
  const panel = useStore((s) => s.panel);
  const panelWidth = useStore((s) => s.panelWidth);
  const panelShown = panels.some((p) => p.id === panel);
  // The dock under the panes, only while it shows a panel.
  const dock = useStore((s) => s.dock);
  const dockHeight = useStore((s) => s.dockHeight);
  const dockMaximized = useStore((s) => s.dockMaximized);
  const dockShown = panels.some((p) => p.id === dock);
  const grid = appGrid({
    sidebarOpen,
    sidebarWidth,
    panelShown,
    panelWidth,
    rail: panels.length > 0,
    dock: dockShown ? { height: dockHeight, maximized: dockMaximized } : undefined,
  });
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
    let hadConnection = false;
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
      onDownload: (ev) => downloadEvent(ev),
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
      onUnhandledEvent: (type, msg) => pluginHubEvent(type, msg),
    });
    // Subscribe to /api/ui/ws in both local and remote mode so UI-owned events
    // (ui.settings, keybindings, webApps) always flow over one consistent
    // channel while backend-owned settings flow over /ws.
    const offUiSettings = onUiEvent('ui.settings', (msg) => applySettings(msg, 'ui'));
    const offUiKeys = onUiEvent('keybindings', (msg) => applyKeybindings(msg));
    const offUiChannel = startUiChannel();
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
    // A pinch zooms the pane under it, never the window (zoom.ts).
    const offPinch = followPinch();
    void activateByEvent('onStartupFinished');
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
      offPinch();
      offUiChannel();
      offUiSettings();
      offUiKeys();
      offKeys();
    };
  }, []);

  return (
    <div className={grid.className} style={grid.style}>
      {sidebarOpen && <Sidebar />}
      {/* On a narrow screen the sidebar lies over the panes: a press beside it closes it. */}
      {sidebarOpen && <div className="sidebar-backdrop" data-float="" onClick={() => actions.toggleSidebar()} />}
      <Workspace />
      <RightBar />
      <Dock />
      <PanelSwitcher />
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
      <Notifications />
      <ChordHints />
      <KeyHints />
    </div>
  );
}

const BUILTIN_STATUS_WIDGETS = [
  { id: 'app.machines', title: 'statusbar.widget.machines' },
  { id: 'app.pane', title: 'statusbar.widget.pane' },
  { id: 'app.keyboardShortcuts', title: 'command.app.keyboardShortcuts' },
  { id: 'app.commandPalette', title: 'command.app.commandPalette' },
  { id: 'app.notifications', title: 'statusbar.widget.notifications' },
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
  // A plugin or adapted legacy pane's title and path follow its plugin's state too.
  const adapted = leaf ? leafView(leaf) : undefined;
  useViewsOf(() => (m && adapted ? describedView(m, adapted) : ''));
  const about = !leaf
    ? undefined
    : L.isPreviewLeaf(leaf)
      ? { title: t('preview.title'), path: leaf.preview.path }
      : adapted
        ? (({ title, aboutTitle, path }) => ({ title: aboutTitle ?? title, path }))(describeView(m!, adapted))
        : { title, path: cwd };
  const counts = useStore((s) => {
    let ready = 0;
    for (const id of s.order) if (s.machines[id]?.status === 'ready') ready++;
    return `${ready}/${s.order.length}`;
  });
  // The last region of F6's before the notification area (ui/useRegion.ts).
  const footer = useRef<HTMLElement>(null);
  const region = useRegion(footer, { label: t('region.statusBar'), role: 'contentinfo' });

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

  // The items at the right, each with its priority: what does not fit
  // folds into the "⋯" at the far right, the lowest first (the kit's
  // ActionBar); a pending chord never folds.
  const items: ActionBarItem[] = [];
  for (const p of plugins) {
    (p.statusItems ?? []).forEach((entry, i) => {
      if (isStatusWidget(entry)) {
        if (hidden.has(entry.id)) return;
        const Item = entry.component;
        items.push({
          id: `${p.id}:${entry.id}`,
          kind: 'custom',
          label: t(entry.title),
          priority: entry.priority ?? STATUS_PRIORITY,
          render: () => (
            <span className="status-widget" data-status-widget={entry.id}>
              <PluginBoundary plugin={t(p.title)} pluginId={p.id} compact>
                <Item />
              </PluginBoundary>
            </span>
          ),
        });
        return;
      }
      // Plain components (dialogs, overlays) stay mounted, folded or not.
      const Item = entry;
      items.push({
        id: `${p.id}:${i}`,
        kind: 'custom',
        label: t(p.title),
        priority: STATUS_PRIORITY,
        render: () => (
          <PluginBoundary plugin={t(p.title)} pluginId={p.id} compact>
            <Item />
          </PluginBoundary>
        ),
      });
    });
  }
  if (chord) {
    items.push({
      id: 'app.chord',
      kind: 'custom',
      label: pendingChord(),
      priority: PINNED,
      render: () => <span className="prefix-badge">{pendingChord()}</span>,
    });
  }
  for (const [widgetId, command] of [
    ['app.keyboardShortcuts', 'app.keyboardShortcuts'],
    ['app.commandPalette', 'app.commandPalette'],
  ] as const) {
    if (hidden.has(widgetId)) continue;
    items.push({
      id: widgetId,
      kind: 'custom',
      label: commandLabel(command),
      priority: COMMAND_PRIORITY,
      render: () => <StatusCommand widgetId={widgetId} command={command} />,
    });
  }
  // What the notification area said and is gone (ui/notifyHistory.ts),
  // at the far end, staying while the others fold.
  if (!hidden.has('app.notifications')) {
    items.push({
      id: 'app.notifications',
      kind: 'custom',
      label: t('statusbar.widget.notifications'),
      priority: NOTIFICATIONS_PRIORITY,
      render: () => <NotificationHistoryButton className="status-command" data-status-widget="app.notifications" />,
    });
  }

  return (
    <footer
      ref={footer}
      {...region}
      className="statusbar"
      onContextMenu={(e) => {
        const hit = (e.target as HTMLElement).closest<HTMLElement>('[data-status-widget]')?.dataset.statusWidget;
        openWidgetMenu(e, hit);
      }}
    >
      <ConnectionStatus connected={connected} />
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
        <PaneAbout text={`${machine.label} · ${about.title} · ${shortPath(about.path, machine.info?.home) || '~'}`} />
      )}
      <ActionBar className="statusbar-items" label={t('region.statusBar')} items={items} moreLabel={t('statusbar.more')} />
    </footer>
  );
});

/** Priorities of the status bar's items (higher stays longer): a plugin's
 * item unless it says otherwise (StatusWidgetDef.priority), the commands,
 * which their keys and the menus reach as well, and the notification
 * history, which nothing else reaches and whose count says a failure went
 * by unseen. */
const STATUS_PRIORITY = 20;
const COMMAND_PRIORITY = 10;
const NOTIFICATIONS_PRIORITY = 60;

/** The focused pane's machine, title and directory: what gives way first
 * to a narrow window, cut with an ellipsis and whole in its hint (its menu
 * copies the path, saying so). */
function PaneAbout({ text }: { text: string }) {
  return (
    <span className="statusbar-pane" data-status-widget="app.pane">
      <Truncate text={text} />
    </span>
  );
}

/** The connection to the hub: its state, a press shows why it was lost and
 * Retry, which tries again at once rather than at the next attempt. */
function ConnectionStatus({ connected }: { connected: boolean }) {
  const pop = usePopoverTrigger<HTMLButtonElement>();
  // While it shows disconnected, the next attempt's time counts down.
  const [, tick] = useState(0);
  useEffect(() => {
    if (!pop.open || connected) return;
    const id = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [pop.open, connected]);
  const lost = conn.lastClose;
  const next = conn.nextAttempt;
  return (
    <>
      <button type="button" {...pop.triggerProps} className={`conn ${connected ? 'on' : 'off'}`} data-status-conn="">
        {connected ? t('app.connected') : t('app.reconnecting')}
      </button>
      <Popover {...pop.popoverProps} placement="top start" label={t('statusbar.connection')} className="statusbar-conn-card">
        <div className="statusbar-conn-title">{t('statusbar.connection')}</div>
        <p>{t(connected ? 'statusbar.connection.on' : 'statusbar.connection.off')}</p>
        {lost && (
          <p className="muted" data-conn-reason="">
            {t(connected ? 'statusbar.connection.lastLost' : 'statusbar.connection.lost', {
              ago: since(lost.at),
              reason: closeReason(lost.code),
            })}
          </p>
        )}
        {!connected && next !== undefined && (
          <p className="muted">{t('statusbar.connection.next', { in: duration(Math.max(0, next - Date.now())) })}</p>
        )}
        {!connected && (
          <div className="statusbar-conn-actions">
            <button
              type="button"
              className="sm primary"
              data-action="retry"
              onClick={() => {
                conn.reconnectNow();
                pop.setOpen(false);
              }}
            >
              {t('ui.retry')}
            </button>
          </div>
        )}
      </Popover>
    </>
  );
}

/** Why the event channel closed, by its close code: the hub stopping or
 * restarting, failing, or the connection lost on the way. */
function closeReason(code: number): string {
  if (code === 1001 || code === 1012) return t('statusbar.connection.reason.restart');
  if (code === 1011) return t('statusbar.connection.reason.error');
  return t('statusbar.connection.reason.lost');
}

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
