import { lazy, Suspense, useEffect, useLayoutEffect } from 'react';
import { createPortal } from 'react-dom';
import { inWindow, mainWindow, WindowContext } from '@workspace/ui/window';
import { ContextMenu } from '@workspace/ui/Menu';
import { refuseStrayFileDrops } from '../workbench/drop';
import { followViewsSeen } from '../attention/seen';
import { useDialog, cancelWindowDialog } from '@workspace/ui/dialogState';
import { actions, paneTitle, tabName } from '../actions';
import { closeCount, closeWithUndo, guardClose } from '../actions/context';
import { TabView } from '../components/Workspace';
import { Notifications } from '../components/Notifications';
import { ChordHints } from '../components/ChordHints';
import { installPageKeys } from '../commands/keymap';
import { followMenuState, runMenuCommand } from '../shell/desktop';
import { t } from '../i18n';
import * as L from '../core/layout';
import { isDetachedCommandAllowed, PluginOverlays, useViewsOf } from '../plugin-host/registry';
import { terms, useTerms } from '../state/terms';
import { useWindowUI, useStore } from '../state/store';
import { getUnsaved, unsavedPanes } from '../state/panes';
import { portalTabs, syncPortal, useDetachedTabs, type PortalTab } from '../workbench/detachedWindow';

const Palette = lazy(() => import('../components/Palette').then((m) => ({ default: m.Palette })));
const Dialogs = lazy(() => import('../components/Dialogs').then((m) => ({ default: m.Dialogs })));

export function DetachedTabs() {
  useDetachedTabs((s) => s.records);
  return portalTabs().map((p) => {
    const content = (
      <WindowContext.Provider value={p.target}>
        <DetachedTab portal={p} />
      </WindowContext.Provider>
    );
    return createPortal(content, p.root, p.winId);
  });
}

function locate(layout: L.Layout | undefined, panes: string[]) {
  if (!layout) return;
  for (const pane of panes) {
    const at = L.locate(layout, pane);
    if (!at) continue;
    const ws = layout.workspaces[at.workspace];
    return { ws, tab: ws.tabs[at.tab] };
  }
}

function followWindow(portal: PortalTab) {
  const { target, ports, m } = portal;
  let moving = false;
  async function exit(close: boolean) {
    if (moving) return false;
    moving = true;
    try {
      const before = locate(
        terms.presented(m),
        portal.panes.map((p) => terms.presentationKey(m, p, portal.winId)),
      );
      const panes = before ? L.tabPanes(before.tab) : [];
      const valid = guardClose(m, panes);
      if (ports.window.detached && !(await ports.window.dock())) {
        useStore.getState().toast(t('window.dockFailed'), undefined, undefined, 'warning');
        return false;
      }
      const layout = terms.presented(m);
      const live = locate(
        layout,
        portal.panes.map((p) => terms.presentationKey(m, p, portal.winId)),
      );
      const now = live ? L.tabPanes(live.tab) : [];
      let focus = live?.tab.focused;
      if (close && layout && live && terms.layoutSynced(m) && valid(now)) {
        const last = unsavedPanes(m, now);
        const remove = now.filter((p) => {
          const guard = getUnsaved(m, p);
          return (
            !L.isHeld(p) &&
            !(guard && last.some((g) => g === guard || (g.resource && g.resource === guard.resource))) &&
            !closeCount(m, [p]).working
          );
        });
        if (remove.length) {
          if (!(await closeWithUndo([{ m, panes: remove }], t('closed.tab'), (g) => actions.undoClose(g)))) return false;
          focus = locate(terms.presented(m), portal.panes)?.tab.focused;
        }
      }
      portal.dispose();
      if (focus) inWindow(mainWindow(), () => actions.focusPane(m, focus!));
      return true;
    } finally {
      moving = false;
    }
  }
  portal.dock = async (close) => {
    const ok = await exit(close);
    if (ok) {
      if (ports.closeConfirm.available) ports.closeConfirm.answerClose('close');
      else if (!target.closed) target.close();
    }
    return ok;
  };
  const stopDrops = refuseStrayFileDrops(target);
  const stopSeen = followViewsSeen(target);
  const stopKeys = installPageKeys(target);
  const stopMenu = inWindow(target, () => followMenuState(ports.menu, target));
  const stopCommands = ports.menu.onCommand((cmd) => {
    if (isDetachedCommandAllowed(cmd)) inWindow(target, () => runMenuCommand(cmd));
  });
  const stopClose = ports.closeConfirm.onCloseRequest(() => {
    void exit(true).then(
      (ok) => ports.closeConfirm.answerClose(ok ? 'close' : 'stay'),
      () => ports.closeConfirm.answerClose('stay'),
    );
  });
  return () => {
    stopKeys();
    stopDrops();
    stopSeen();
    cancelWindowDialog(target);
    stopMenu();
    stopCommands();
    stopClose();
    portal.dock = undefined;
  };
}

function DetachedTab({ portal }: { portal: PortalTab }) {
  const { m, target } = portal;
  const layout = useTerms((s) => s.machines[m]?.layout);
  const machine = useStore((s) => s.machines[m]);
  const paletteOpen = useWindowUI((s) => !!s.mode);
  const dialogOpen = useDialog((s) => !!s.current);
  const found = locate(
    layout,
    portal.panes.map((p) => terms.presentationKey(m, p, portal.winId)),
  );
  useLayoutEffect(() => followWindow(portal), [portal]);
  useLayoutEffect(() => {
    if (found) syncPortal(portal, L.tabPanes(found.tab));
  }, [portal, found?.tab]);
  useEffect(() => {
    const check = () => {
      if (
        terms.syncedVersion(m) !== undefined &&
        !terms.closingPresentations(m) &&
        !locate(
          terms.presented(m),
          portal.panes.map((p) => terms.presentationKey(m, p, portal.winId)),
        )
      )
        void portal.dock?.(false);
    };
    check();
    const off = terms.onLayoutSettled(check);
    return () => void off();
  }, [portal, m, layout]);
  const label = useViewsOf(() => {
    if (!found) return '';
    const { tab } = found;
    const leaf = L.leafOf(tab.root, tab.focused);
    return tab.name || (leaf ? paneTitle(m, leaf, tab.focused) : tabName(m, tab));
  });
  useEffect(() => {
    if (!target.closed) target.document.title = [label, machine?.label].filter(Boolean).join(' · ');
  }, [target, label, machine?.label]);
  return (
    <div className="detached-app">
      <main className="workspace detached-workspace">
        <div className="workspace-body">{found && <TabView m={m} ws={found.ws.id} tab={found.tab} />}</div>
      </main>
      <PluginOverlays />
      {dialogOpen && (
        <Suspense fallback={null}>
          <Dialogs />
        </Suspense>
      )}
      {paletteOpen && (
        <Suspense fallback={null}>
          <Palette />
        </Suspense>
      )}
      <ContextMenu />
      <Notifications corner />
      <ChordHints corner />
    </div>
  );
}
