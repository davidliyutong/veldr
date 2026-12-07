// Minimal standalone window showing only the core pane(s) of a single detached
// tab — no left sidebar, no right sidebar, no tab bar, no status bar.
// Closing this window directly closes the tab (asking first if any editor in it
// has unsaved changes), while docking back returns the tab to the main window
// untouched and quitting the app preserves tabs across restarts.

import { lazy, Suspense, useCallback, useEffect, useMemo, useRef } from 'react';
import { CircleAlert, TriangleAlert } from 'lucide-react';
import { useStore } from '../state/store';
import { terms, useTerms } from '../state/terms';
import { allUnsaved, onUnsavedChange, withPane } from '../state/panes';
import { conn } from '../lib/conn';
import { openChannel } from '../lib/transport';
import { TabView } from './Workspace';
import { CodeLayer } from './CodeLayer';
import { ContextMenu } from './ContextMenu';
import { choiceDialog, quitDialog, useDialog } from '../dialog';
import { rememberClosed, undoMs } from '../closedPanes';
import { setLeaving, warnOnUnload } from '../unsaved';
import { closeWindowPane, handleKey, handleEditorKey, leaveWindowPane } from '../keymap';
import { runMenuCommand } from '../desktop';
import { host, hostCaps } from '../host';
import { frameKey as codeFrameKey, windowFocused } from '../codeFrames';
import { frameKey as browserFrameKey, nativeViewId as browserNativeViewId } from '../plugins/browser/frames';
import { loadWebApps } from '../plugins/browser/webApps';
import { BROWSER_PLUGIN, isBrowserView } from '../plugins/browser/view';
import { applySettings, loadSettings, useSettings } from '../settings';
import { canOperate, loadCapabilities, notifyAccessChanged } from '../access';
import { applyKeybindings, loadKeybindings, useKeys, type Binding } from '../keybindings';
import { t } from '../i18n';
import * as L from '../term/layout';
import { useGui } from '../gui/state';
import { bridgeDownload, downloadEvent, resyncDownloads } from '../download';
import { sendTarget } from '../lib/bridge';
import { activateByEvent } from '../plugins/platform';
import { pluginMessage, PluginOverlays, usePluginOn, useViewsOf } from '../plugins/registry';
import { actions, closeCount, lostText, paneTitle, tabName, terminalPlace, workspaceTitle } from '../actions';
import { loadConfig, retryFailedBootstrap, startBootstrap } from '../bootstrap';
import {
  DETACHED_ALLOWED_COMMANDS,
  initDetachedWindowSync,
  setDetachedCloseHandler,
  setDetachedCurrentGetter,
  setDockHandler,
} from '../detachedWindow';
import { APP_NAME } from '../brand';
import '../plugins';
import '../commands';

const BrowserLayer = lazy(() => import('../plugins/browser/BrowserLayer').then((m) => ({ default: m.BrowserLayer })));
const Palette = lazy(() => import('./Palette').then((m) => ({ default: m.Palette })));
const AuthDialog = lazy(() => import('./AuthDialog').then((m) => ({ default: m.AuthDialog })));
const Dialogs = lazy(() => import('./Dialogs').then((m) => ({ default: m.Dialogs })));

/** Maximum time to wait for the terminals' closing to be arranged when closing a detached window. */
const TERMINAL_CLOSE_WAIT_MS = 1500;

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
  actions.focusPane(m, terminal);
  return withPane(m, terminal, (h) => {
    h.paste(text);
    h.focus();
    onDone?.();
  });
}

/** Finds the workspace and tab in `layout` that holds any pane of `panes`. */
function locateTabByPanes(
  layout: L.Layout | undefined,
  panes: readonly string[],
): { ws: L.Workspace; index: number; tab: L.Tab } | undefined {
  if (!layout || !panes.length) return undefined;
  for (const p of panes) {
    const at = L.locate(layout, p);
    if (at) {
      const ws = layout.workspaces[at.workspace];
      const tab = ws?.tabs[at.tab];
      if (ws && tab) return { ws, index: at.tab, tab };
    }
  }
  return undefined;
}

export function DetachedTabApp({ m, pane }: { m: string; pane: string }) {
  const machine = useStore((s) => s.machines[m]);
  const mt = useTerms((s) => s.machines[m]);
  const toasts = useStore((s) => s.toasts);
  const browserOn = usePluginOn(BROWSER_PLUGIN);
  const paletteOpen = useStore((s) => !!s.palette);
  const authOpen = useStore((s) => !!s.auth);
  const dialogOpen = useDialog((s) => !!s.current);

  const knownPanesRef = useRef<string[]>([pane]);
  const seenTabRef = useRef(false);
  const wsIdRef = useRef<string | undefined>(undefined);
  const dockingRef = useRef(false);
  const dockConfirmingRef = useRef(false);
  const closingTabRef = useRef(false);
  const syncRef = useRef<ReturnType<typeof initDetachedWindowSync> | undefined>(undefined);

  const found = useMemo(() => locateTabByPanes(mt?.layout, knownPanesRef.current), [mt?.layout]);
  if (found) {
    seenTabRef.current = true;
    wsIdRef.current = found.ws.id;
    const nextPanes = L.tabPanes(found.tab);
    if (nextPanes.join('\n') !== knownPanesRef.current.join('\n')) {
      knownPanesRef.current = nextPanes;
    }
  }

  /** Checks unsaved changes for this tab's panes; returns true if transitioning
   * or closing may proceed. Brings this window forward when asking the user. */
  const confirmTabUnsaved = useCallback(
    async (switching?: boolean): Promise<boolean> => {
      const panes = new Set(knownPanesRef.current);
      const files = allUnsaved().filter((f) => f.m === m && panes.has(f.pane));
      if (!files.length) return true;
      window.focus();
      const winPort = host().window;
      if (winPort.canOpenTab) {
        void winPort.openTab({ m, pane });
      }
      const machineLabel = useStore.getState().machines[m]?.label ?? m;
      const answer = await quitDialog(
        files.map((f) => ({
          name: f.name,
          place: [machineLabel, terminalPlace(f.m, f.pane)].filter(Boolean).join(' · '),
        })),
        switching,
      );
      if (answer === 'discard') return true;
      if (answer === 'save') {
        for (const f of files) if (!(await f.save())) return false;
        return true;
      }
      if (typeof answer === 'object' && files[answer.show]) {
        actions.focusPane(files[answer.show].m, files[answer.show].pane);
      }
      return false;
    },
    [m, pane],
  );

  /** Docks this tab back into the main window without closing it, confirming
   * any unsaved edits first so in-memory edits are never silently discarded. */
  const dock = useCallback(async () => {
    if (dockingRef.current || dockConfirmingRef.current) return;
    dockConfirmingRef.current = true;
    try {
      if (!(await confirmTabUnsaved())) return;
      dockingRef.current = true;
      const live = locateTabByPanes(terms.layout(m), knownPanesRef.current);
      const targetPane = live?.tab.focused || knownPanesRef.current[0] || pane;
      // Reparent live native browser and VS Code views back to the main window
      // BEFORE closing this detached window so main-process close teardown does
      // not destroy them.
      if (live) {
        const caps = hostCaps();
        const h = host();
        const tasks: Promise<unknown>[] = [];
        for (const leaf of L.leavesOf(live.tab.root)) {
          if (caps.nativeBrowser && L.isPluginLeaf(leaf) && isBrowserView(leaf.view)) {
            const viewId = browserNativeViewId(browserFrameKey(m, leaf.view.id));
            tasks.push(h.browser.reparent({ viewId, target: { window: 'main' } }));
          } else if (caps.isolatedVscode && L.isCodeLeaf(leaf)) {
            const viewId = codeFrameKey(m, leaf.code.id);
            tasks.push(h.vscode.reparent({ viewId, target: { window: 'main' } }));
          }
        }
        if (tasks.length) await Promise.allSettled(tasks);
      }
      syncRef.current?.notifyDock(targetPane);
      host().window.focusMain();
      setLeaving(true);
      window.close();
    } finally {
      dockConfirmingRef.current = false;
    }
  }, [m, pane, confirmTabUnsaved]);

  const dockRef = useRef(dock);
  dockRef.current = dock;

  /** Closes this window's tab as the main window closes one: it leaves the
   * machine's layout, its terminals end when the undo time is over (their
   * closing label says when, so the main window ends them once this page
   * is gone), and the main window offers Undo. Agents at work ask first,
   * with moving the tab back as the other answer. A terminal whose closing
   * could not be arranged is ended now, and one that could not be ended
   * is reported to the main window, never left running unseen. Resolves
   * with whether the window may close. */
  const closeOwnedTab = useCallback(async (): Promise<boolean> => {
    if (closingTabRef.current || dockingRef.current) return true;
    const before = locateTabByPanes(terms.layout(m), knownPanesRef.current);
    if (!before) return true;
    const count = closeCount(m, L.tabPanes(before.tab));
    if (count.working) {
      window.focus();
      const s = Math.round(undoMs() / 1000);
      const { answer } = await choiceDialog({
        title: t('guard.closeTabTitle'),
        message: `${t('guard.closeWorking', { what: lostText(count) })} ${s > 0 ? t('guard.undoFor', { s }) : t('guard.noUndo')}`,
        confirm: t('command.tab.close'),
        alt: t('window.returnToMain'),
        danger: true,
      });
      if (answer === 'alt') {
        void dockRef.current();
        return false;
      }
      if (answer !== 'confirm') return false;
    }
    // Read again: the dialog took time.
    const layout = terms.layout(m);
    const live = locateTabByPanes(layout, knownPanesRef.current);
    if (!layout || !live) return true;
    closingTabRef.current = true;
    const record = rememberClosed(m, layout, L.tabPanes(live.tab));
    terms.mutate(m, (l) => {
      const cur = locateTabByPanes(l, knownPanesRef.current);
      return cur ? L.closeTab(l, cur.ws.id, cur.index) : l;
    });
    if (!record) return true;
    const { group: _group, ...handed } = record;
    if (undoMs() > 0) syncRef.current?.notifyTabClosed(handed);
    if (!record.terminals.length) return true;
    const unknown = Symbol('unknown');
    const ended = await Promise.race([
      Promise.all(
        record.terminals.map(async (addr) => {
          if (await terms.closeLater(m, addr, record.deadline)) return undefined;
          return (await terms.kill(m, addr)) ? undefined : addr;
        }),
      ),
      new Promise<typeof unknown>((r) => setTimeout(() => r(unknown), TERMINAL_CLOSE_WAIT_MS)),
    ]);
    // Without an answer in time the main window looks at each of them.
    const failed = ended === unknown ? record.terminals : ended.filter((a) => a !== undefined);
    if (failed.length) syncRef.current?.notifyCloseFailed(failed);
    return true;
  }, [m]);

  // Core startup: connect event channel, subscribe to this machine's terminals,
  // coordinate with main window, and wire close guard & keyboard shortcuts.
  useEffect(() => {
    const s = useStore.getState();
    s.selectMachine(m);
    const boot = startBootstrap();
    if (hostCaps().webApps) void loadWebApps();
    let hadConnection = false;
    const pendingPastes = new Set<() => void>();
    conn.start({
      onMachines: (list) => s.setMachines(list),
      onMachine: (st) => useStore.getState().upsertMachine(st),
      onAgent: () => {},
      onConnection: (c) => {
        useStore.getState().setConnected(c);
        if (c) {
          resyncDownloads();
          if (hadConnection) {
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
            void retryFailedBootstrap(boot);
          }
          hadConnection = true;
        }
      },
      onBridgeSend: (bm, text, win, folders) => {
        let settled = false;
        const cancel = pasteToAgent(bm, text, win, folders, () => {
          settled = true;
          if (cancel) pendingPastes.delete(cancel);
        });
        if (cancel && !settled) pendingPastes.add(cancel);
      },
      onBridgeDownload: (bm, paths, win) => bridgeDownload(bm, paths, win),
      onBridgeFocus: (bm, win, folders) => void windowFocused(bm, win, folders),
      onBridgeClose: (bm, win, folders) => closeWindowPane(bm, win, folders),
      onBridgeLeave: (bm, win, folders) => leaveWindowPane(bm, win, folders),
      onDownload: (ev) => downloadEvent(ev),
      onGui: (st) => useGui.getState().setState(st),
      onSettings: (msg) => applySettings(msg, 'backend'),
      onAccess: (msg) => {
        notifyAccessChanged(msg);
        void loadCapabilities().then((caps) => {
          if (!caps) return;
          const viewOnly = !canOperate(caps.level);
          useStore.setState({ viewOnly });
          useSettings.setState({ viewOnly, level: caps.level ?? 'view' });
        });
      },
      onPlugin: (plugin, pm, data) => pluginMessage(plugin, pm, data),
    });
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
    void activateByEvent('onStartupFinished');
    terms.start();
    terms.subscribe(m);

    // Keep keybindings in this detached window restricted to detached-safe
    // commands so neither app chrome nor terminal key handlers mutate main.
    let savedEffective: Binding[] | undefined;
    const pruneBindings = () => {
      const cur = useKeys.getState().effective;
      const filtered = cur.filter((b) => DETACHED_ALLOWED_COMMANDS.has(b.command));
      if (filtered.length !== cur.length) {
        savedEffective = cur;
        useKeys.setState({ effective: filtered });
      }
    };
    pruneBindings();
    const offKeys = useKeys.subscribe(pruneBindings);

    setDetachedCurrentGetter(() => {
      const live = locateTabByPanes(terms.layout(m), knownPanesRef.current);
      return live ? { m, wsId: live.ws.id, tabIndex: live.index } : undefined;
    });

    const sync = initDetachedWindowSync({
      m,
      initialPane: pane,
      getPanes: () => knownPanesRef.current,
      getWorkspace: () => wsIdRef.current,
      onDockAll: () => void dockRef.current(),
      onConfirmClose: async () => {
        const ok = await confirmTabUnsaved();
        if (ok) setLeaving(true);
        return ok;
      },
    });
    syncRef.current = sync;
    setDockHandler(() => void dockRef.current());
    setDetachedCloseHandler(() => {
      window.close();
    });

    const offUnload = warnOnUnload();

    // Sync unsaved count & handle close requests from Electron shell.
    let offUnsaved = () => {};
    let offCloseReq = () => {};
    let offMenuCmd = () => {};
    const h = host();
    if (h.closeConfirm.available) {
      let told = -1;
      const tell = () => {
        const panes = new Set(knownPanesRef.current);
        const n = allUnsaved().filter((f) => f.m === m && panes.has(f.pane)).length;
        if (n !== told) h.closeConfirm.setUnsaved((told = n));
      };
      tell();
      offUnsaved = onUnsavedChange(tell);
      offCloseReq = h.closeConfirm.onCloseRequest((reason) => {
        void (async () => {
          if (dockingRef.current) {
            setLeaving(true);
            h.closeConfirm.answerClose('close');
            return;
          }
          setLeaving(false);
          h.closeConfirm.answerClose('asking');
          let ok = false;
          try {
            ok = await confirmTabUnsaved(reason === 'switch');
            // A quit keeps the tab; so does a hub switch, which replaces the
            // main window too and may not happen (another window's page stays).
            if (ok && reason !== 'quit' && reason !== 'switch') {
              ok = await closeOwnedTab();
            }
          } catch (e) {
            console.warn(e);
            ok = false;
          }
          if (ok) {
            setLeaving(true);
            if (reason !== 'switch') sync.notifyClosed();
            h.closeConfirm.answerClose('close');
          } else {
            h.closeConfirm.answerClose('stay');
          }
        })();
      });
    }
    if (h.menu.available) {
      offMenuCmd = h.menu.onCommand((cmd) => {
        if (cmd === 'tab.close') {
          window.close();
          return;
        }
        if (!DETACHED_ALLOWED_COMMANDS.has(cmd)) return;
        runMenuCommand(cmd);
      });
    }

    const onPageHide = () => {
      if (!dockingRef.current) sync.notifyClosed();
    };
    window.addEventListener('pagehide', onPageHide);

    const onCaptureKey = (ev: KeyboardEvent) => {
      const el = ev.target as HTMLElement | null;
      if (!el || el.closest('.term-host') || el.closest('.pane-header') || el.closest('.inline-edit')) return;
      if (el.closest('.pane')) handleEditorKey(ev);
    };
    const onKey = (ev: KeyboardEvent) => {
      const el = ev.target as HTMLElement | null;
      if (el?.closest('.term-host') || el?.closest('.monaco-editor') || el?.closest('input, textarea, iframe, [contenteditable]')) return;
      handleKey(ev);
    };
    window.addEventListener('keydown', onCaptureKey, true);
    window.addEventListener('keydown', onKey);

    return () => {
      uiClosed = true;
      if (uiReconnect) clearTimeout(uiReconnect);
      uiWs?.close();
      for (const cancel of pendingPastes) cancel();
      pendingPastes.clear();
      offKeys();
      if (savedEffective) useKeys.setState({ effective: savedEffective });
      setDetachedCurrentGetter(undefined);
      setDetachedCloseHandler(undefined);
      setDockHandler(undefined);
      sync.dispose();
      syncRef.current = undefined;
      offUnload();
      offUnsaved();
      offCloseReq();
      offMenuCmd();
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('keydown', onCaptureKey, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [m, pane, confirmTabUnsaved, closeOwnedTab]);

  // Re-announce whenever the tab's panes change (splits added/closed).
  const panesSig = found ? L.tabPanes(found.tab).join('\n') : '';
  useEffect(() => {
    if (panesSig) syncRef.current?.announce();
  }, [panesSig]);

  // Keep native window title synced to the active pane / tab title, which
  // for a plugin's pane follows its plugin's state too (a chat renamed).
  const windowLabel = (): string => {
    if (!found) return '';
    const leaf = L.leafOf(found.tab.root, found.tab.focused);
    return found.tab.name || (leaf ? paneTitle(m, leaf, found.tab.focused) : tabName(m, found.tab));
  };
  const viewLabel = useViewsOf(windowLabel);
  useEffect(() => {
    if (!found) {
      document.title = machine?.label ? `${machine.label} · ${APP_NAME}` : APP_NAME;
      return;
    }
    const label = windowLabel();
    document.title = machine?.label ? `${label} · ${machine.label}` : label;
  }, [m, found, machine?.label, mt?.terminals, viewLabel]);

  // If the tab disappeared after we showed it (e.g. its last pane was closed),
  // close this detached window automatically.
  useEffect(() => {
    if (!seenTabRef.current || found || dockingRef.current) return;
    closingTabRef.current = true;
    setLeaving(true);
    syncRef.current?.notifyClosed();
    window.close();
  }, [found]);

  return (
    <div className="detached-app">
      <main className="workspace detached-workspace">
        <div className="workspace-body">
          {found ? (
            <TabView m={m} ws={found.ws.id} tab={found.tab} />
          ) : (
            <div className="empty-state muted">
              <div>{seenTabRef.current ? t('window.tabGone') : t('workspace.waiting')}</div>
            </div>
          )}
        </div>
      </main>
      <CodeLayer />
      <PluginOverlays />
      {browserOn && (
        <Suspense fallback={null}>
          <BrowserLayer />
        </Suspense>
      )}
      {paletteOpen && (
        <Suspense fallback={null}>
          <Palette />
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
      {toasts.length > 0 && (
        <div className="toasts">
          {toasts.map((toast) => (
            <div
              key={toast.id}
              className={`toast ${toast.kind ?? ''}`}
              role={toast.kind === 'error' ? 'alert' : 'status'}
              data-float="edge"
            >
              {toast.kind === 'error' && <CircleAlert />}
              {toast.kind === 'warning' && <TriangleAlert />}
              <span>{toast.msg}</span>
              {toast.action && (
                <button
                  className="sm"
                  onClick={() => {
                    toast.action!.run();
                    useStore.setState((s) => ({ toasts: s.toasts.filter((x) => x.id !== toast.id) }));
                  }}
                >
                  {toast.action.label}
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
