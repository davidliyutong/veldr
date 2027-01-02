import { lazy, Suspense, useEffect, useLayoutEffect } from 'react';
import { createPortal } from 'react-dom';
import { inWindow, mainWindow, WindowContext } from '@workspace/ui/window';
import { ContextMenu } from '@workspace/ui/Menu';
import { refuseStrayFileDrops } from '../workbench/drop';
import { followViewsSeen } from '../attention/seen';
import { useDialog, cancelWindowDialog } from '@workspace/ui/dialogState';
import { actions, paneTitle, tabName } from '../actions';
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
import { portalById, syncPortal, useDetachedTabs, type PortalTab } from '../workbench/detachedWindow';

const Palette = lazy(() => import('../components/Palette').then((m) => ({ default: m.Palette })));
const Dialogs = lazy(() => import('../components/Dialogs').then((m) => ({ default: m.Dialogs })));

export function DetachedTabs() {
  const records = useDetachedTabs((s) => s.records);
  return Object.keys(records)
    .map((winId) => portalById(winId))
    .filter((p): p is PortalTab => p !== undefined)
    .map((p) => {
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

// A detached window only shows its tab: closing it returns the whole tab to
// the main window, whatever runs there, and ends nothing. Closing the tab is
// Close Tab's (commands.ts), as in the main window.
function followWindow(portal: PortalTab) {
  const { target, ports, m } = portal;
  let moving = false;
  async function exit() {
    if (moving) return false;
    moving = true;
    try {
      if (ports.window.detached && !(await ports.window.dock())) {
        useStore.getState().toast(t('window.dockFailed'), undefined, undefined, 'warning');
        return false;
      }
      const focus = locate(
        terms.presented(m),
        portal.panes.map((p) => terms.presentationKey(m, p, portal.winId)),
      )?.tab.focused;
      portal.dispose();
      if (focus) inWindow(mainWindow(), () => actions.focusPane(m, focus));
      return true;
    } finally {
      moving = false;
    }
  }
  portal.dock = async () => {
    const ok = await exit();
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
    void exit().then(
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
  // Reveal the hidden detached BrowserWindow once mount() has cloned stylesheets,
  // all cloned <link rel="stylesheet"> tags have settled, and this portal has
  // committed its first paint (double-rAF, matching main.tsx).
  useEffect(() => {
    let cancelled = false;
    let raf1 = 0;
    let raf2 = 0;
    const win = !target.closed && typeof target.requestAnimationFrame === 'function' ? target : mainWindow();
    const cleanups: Array<() => void> = [];
    const signal = () => {
      if (cancelled) return;
      portal.ports.window.signalReady();
    };
    const scheduleReveal = () => {
      if (cancelled) return;
      if (typeof win?.requestAnimationFrame === 'function') {
        raf1 = win.requestAnimationFrame(() => {
          raf1 = 0;
          if (cancelled) return;
          raf2 = win.requestAnimationFrame(() => {
            raf2 = 0;
            signal();
          });
        });
      } else {
        signal();
      }
    };
    const pendingLinks = target.closed
      ? []
      : Array.from(target.document.head.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')).filter((link) => !link.sheet);
    if (pendingLinks.length === 0) {
      scheduleReveal();
    } else {
      let remaining = pendingLinks.length;
      const done = () => {
        remaining -= 1;
        if (remaining <= 0) scheduleReveal();
      };
      for (const link of pendingLinks) {
        const onFinish = () => {
          link.removeEventListener('load', onFinish);
          link.removeEventListener('error', onFinish);
          done();
        };
        link.addEventListener('load', onFinish, { once: true });
        link.addEventListener('error', onFinish, { once: true });
        cleanups.push(() => {
          link.removeEventListener('load', onFinish);
          link.removeEventListener('error', onFinish);
        });
      }
    }
    return () => {
      cancelled = true;
      for (const cleanup of cleanups) cleanup();
      if (raf1 && typeof win?.cancelAnimationFrame === 'function') win.cancelAnimationFrame(raf1);
      if (raf2 && typeof win?.cancelAnimationFrame === 'function') win.cancelAnimationFrame(raf2);
    };
  }, [portal, target]);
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
        void portal.dock?.();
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
