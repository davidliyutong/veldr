// Minimal standalone window showing only the core pane(s) of a single detached
// tab — no left sidebar, no right sidebar, no tab bar, no status bar. It
// draws with the main window's kit: its toasts and requests in the shared
// notification area (in the window's corner, no status bar here), its
// empty states, and its own mount of the overlays (palette, dialogs, menu,
// plugins' overlays), each window having its overlay stack.
// Closing this window directly closes the tab (asking first if any editor in it
// has unsaved changes), while docking back returns the tab to the main window
// untouched and quitting the app preserves tabs across restarts.

import { lazy, Suspense, useCallback, useEffect, useMemo, useRef } from 'react';
import { confirmWindowEdits } from '../workbench/quitGuard';
import { captureLayout } from '../workbench/layoutTarget';
import { guardClose } from '../actions/context';
import { useStore } from '../state/store';
import { terms, useTerms } from '../state/terms';
import { allUnsaved, onUnsavedChange } from '../state/panes';
import { TabView } from '../components/Workspace';
import { ContextMenu } from '@workspace/ui/Menu';
import { EmptyState, LoadingState } from '@workspace/ui/States';
import { Notifications } from '../components/Notifications';
import { ChordHints } from '../components/ChordHints';
import { choiceDialog, useDialog } from '@workspace/ui/dialogState';
import { rememberClosed, undoMs } from '../workbench/closedPanes';
import { setLeaving, warnOnUnload } from '../workbench/unsaved';
import { installPageKeys } from '../commands/keymap';
import { followMenuState, runMenuCommand } from '../shell/desktop';
import { host } from '../host';
import { useKeys, type Binding } from '../commands/keybindings';
import { t } from '../i18n';
import * as L from '../core/layout';
import { activateByEvent } from '../plugin-host/platform';
import { isDetachedCommandAllowed, PluginOverlays, useViewsOf } from '../plugin-host/registry';
import { actions, closeCount, lostText, paneTitle, tabName } from '../actions';
import { startWindowConnection } from './windowConnection';
import {
  initDetachedWindowSync,
  prepareDock,
  setDetachedCloseHandler,
  setDetachedCurrentGetter,
  setDockHandler,
} from '../workbench/detachedWindow';
import { APP_NAME } from '@workspace/client-core/brand';
import './plugins';
import '../commands/commands';

const Palette = lazy(() => import('../components/Palette').then((m) => ({ default: m.Palette })));
const Dialogs = lazy(() => import('../components/Dialogs').then((m) => ({ default: m.Dialogs })));

/** Maximum time to wait for the terminals' closing to be arranged when closing a detached window. */
const TERMINAL_CLOSE_WAIT_MS = 1500;

type ExitPhase = 'idle' | 'confirmDock' | 'moving' | 'docked' | 'confirmClose' | 'closing';

// Dialogs, native close requests and layout events may arrive during an IPC call.
// A committed move and a tab removal are mutually exclusive terminal outcomes.
const exits: Record<ExitPhase, readonly ExitPhase[]> = {
  idle: ['confirmDock', 'confirmClose', 'closing'],
  confirmDock: ['idle', 'moving', 'closing'],
  moving: ['idle', 'docked'],
  confirmClose: ['idle', 'closing'],
  docked: [],
  closing: [],
};
function transition(exit: { current: ExitPhase }, next: ExitPhase): boolean {
  if (!exits[exit.current].includes(next)) return false;
  exit.current = next;
  return true;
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
  const paletteOpen = useStore((s) => !!s.palette);
  const dialogOpen = useDialog((s) => !!s.current);

  const knownPanesRef = useRef<string[]>([pane]);
  const seenTabRef = useRef(false);
  const wsIdRef = useRef<string | undefined>(undefined);
  const exit = useRef<ExitPhase>('idle');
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
  const ownsPane = useCallback((machine: string, key: string) => machine === m && knownPanesRef.current.includes(key), [m]);
  const confirmTabUnsaved = useCallback(
    async (switching?: boolean) => {
      const matches = L.capturePanes(knownPanesRef.current);
      const confirmed = await confirmWindowEdits(
        (f) => actions.focusPane(f.m, f.pane),
        switching,
        ownsPane,
        () => {
          window.focus();
          const winPort = host().window;
          if (winPort.canOpenTab) void winPort.openTab({ m, pane });
        },
      );
      return confirmed && matches(knownPanesRef.current);
    },
    [m, pane, ownsPane],
  );

  const closeGoneTab = useCallback(() => {
    if (!seenTabRef.current || terms.syncedVersion(m) === undefined || locateTabByPanes(terms.layout(m), knownPanesRef.current)) return;
    if (!transition(exit, 'closing')) return;
    setLeaving(true);
    syncRef.current?.notifyClosed();
    window.close();
  }, [m]);
  useEffect(() => {
    if (found) return;
    // A hidden or partial layout may temporarily omit a dirty tab.
    closeGoneTab();
    const off = terms.onLayoutSettled(closeGoneTab);
    return () => void off();
  }, [found, closeGoneTab]);

  /** Docks this tab back into the main window without closing it, confirming
   * any unsaved edits first so in-memory edits are never silently discarded. */
  const dock = useCallback(async () => {
    const sync = syncRef.current;
    const current = captureLayout(m);
    if (!sync || !current() || !transition(exit, 'confirmDock')) return;
    try {
      if (!(await confirmTabUnsaved()) || sync !== syncRef.current || !current()) return;
      const live = locateTabByPanes(terms.layout(m), knownPanesRef.current);
      if (!live || !transition(exit, 'moving')) return;
      const targetPane = live.tab.focused || knownPanesRef.current[0] || pane;
      const moved = await prepareDock();
      if (sync !== syncRef.current) return;
      if (!moved) {
        if (current()) useStore.getState().toast(t('window.dockFailed'), undefined, undefined, 'warning');
        return;
      }
      // The shell already transferred its views. Release this window
      // without targeting an unrelated pane on a replacement connection.
      transition(exit, 'docked');
      if (current() && locateTabByPanes(terms.layout(m), [targetPane])) sync.notifyDock(targetPane);
      else sync.notifyClosed();
      setLeaving(true);
      window.close();
    } finally {
      // A layout removal during the transfer had to wait for its result.
      if (transition(exit, 'idle') && sync === syncRef.current && current()) closeGoneTab();
    }
  }, [m, pane, confirmTabUnsaved, closeGoneTab]);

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
    const before = locateTabByPanes(terms.layout(m), knownPanesRef.current);
    if (!before) return true;
    if (!terms.layoutSynced(m)) return false;
    const valid = guardClose(m, L.tabPanes(before.tab));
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
        if (!transition(exit, 'idle')) return false;
        void dockRef.current();
        return false;
      }
      if (answer !== 'confirm') return false;
    }
    // Read again: the dialog took time.
    if (!terms.layoutSynced(m)) return false;
    const layout = terms.layout(m);
    const live = locateTabByPanes(layout, knownPanesRef.current);
    if (!layout || !live) return true;
    if (!valid(L.tabPanes(live.tab))) return false;
    if (!transition(exit, 'closing')) return false;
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
      Promise.all(record.terminals.map((addr) => terms.closeLater(m, addr, record.deadline, 'detached'))),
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
    useStore.getState().selectMachine(m);
    const offConnection = startWindowConnection();
    void activateByEvent('onStartupFinished');
    terms.start();
    terms.subscribe(m);

    // Keep keybindings in this detached window restricted to detached-safe
    // commands so neither app chrome nor terminal key handlers mutate main.
    let savedEffective: Binding[] | undefined;
    const pruneBindings = () => {
      const cur = useKeys.getState().effective;
      const filtered = cur.filter((b) => isDetachedCommandAllowed(b.command));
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
        if (!transition(exit, 'confirmClose')) return false;
        try {
          const ok = await confirmTabUnsaved();
          if (ok) setLeaving(true);
          return ok;
        } finally {
          transition(exit, 'idle');
        }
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
        const n = allUnsaved(ownsPane).length;
        if (n !== told) h.closeConfirm.setUnsaved((told = n));
      };
      tell();
      offUnsaved = onUnsavedChange(tell);
      offCloseReq = h.closeConfirm.onCloseRequest((reason) => {
        void (async () => {
          if (exit.current === 'docked' || exit.current === 'closing') {
            setLeaving(true);
            h.closeConfirm.answerClose('close');
            return;
          }
          if (!transition(exit, 'confirmClose')) {
            h.closeConfirm.answerClose('stay');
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
            transition(exit, reason === 'switch' || reason === 'quit' ? 'idle' : 'closing');
            if (reason !== 'switch') sync.notifyClosed();
            h.closeConfirm.answerClose('close');
          } else {
            if (exit.current === 'confirmClose') transition(exit, 'idle');
            h.closeConfirm.answerClose('stay');
          }
        })();
      });
    }
    const offMenuState = followMenuState(h.menu);
    if (h.menu.available) {
      offMenuCmd = h.menu.onCommand((cmd) => {
        if (cmd === 'tab.close') {
          window.close();
          return;
        }
        if (!isDetachedCommandAllowed(cmd)) return;
        runMenuCommand(cmd);
      });
    }

    const onPageHide = () => {
      if (exit.current !== 'docked') sync.notifyClosed();
    };
    window.addEventListener('pagehide', onPageHide);

    const offPageKeys = installPageKeys(window);

    return () => {
      offConnection();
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
      offMenuState();
      window.removeEventListener('pagehide', onPageHide);
      offPageKeys();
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

  return (
    <div className="detached-app">
      <main className="workspace detached-workspace">
        <div className="workspace-body">
          {found ? (
            <TabView m={m} ws={found.ws.id} tab={found.tab} />
          ) : (
            // The kit's states, as the main window's empty panes: still
            // waiting for the machine's layout, or the tab is gone (this
            // window closes itself then).
            <div className="workspace-empty" data-empty={seenTabRef.current ? 'gone' : 'waiting'}>
              {seenTabRef.current ? <EmptyState title={t('window.tabGone')} /> : <LoadingState>{t('workspace.waiting')}</LoadingState>}
            </div>
          )}
        </div>
      </main>
      <PluginOverlays />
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
      <ContextMenu />
      {/* No status bar here: the area sits in the window's corner. */}
      <Notifications corner />
      <ChordHints corner />
    </div>
  );
}
