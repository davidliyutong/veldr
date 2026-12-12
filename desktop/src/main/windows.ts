// Main window & detached tab window creation, hub switching, and sequential quit coordination.
import { app, BrowserWindow, dialog, nativeTheme, screen } from 'electron';
import { join } from 'node:path';
import { NAME } from '../../../backend/shared/lib/brand';
import type { CloseReason, OpenTabWindowOptions } from '../../../web/src/host/contract';
import { channels } from '../bridge';
import { closeGuard, type CloseGuard } from '../closeGuard';
import {
  clampWindowBounds,
  DETACHED_MIN_HEIGHT,
  DETACHED_MIN_WIDTH,
  detachedWindowUrl,
  MAX_DETACHED_WINDOWS,
  nextQuitTarget,
} from '../detached';
import { DesktopError } from '../hub';
import { isKnownAddressKind } from '../hubs';
import { hubSwitch } from '../hubSwitch';
import { quitsWithLastWindow } from '../platform';
import { answered, unattended } from './unattended';
import { detachedWindowPreferences, mainWindowPreferences } from '../policy';
import { applyScreenshotWindow, screenshotWindowOptions } from '../screenshotMode';
import { windowFrameOptions } from '../titlebar';
import { DEFAULT_LOCAL_HUB_ID } from '../vscodeHost';
import { syncMenuEnabled } from './menu';
import { applyMaterial, applyWindowButtons, applyZoom, drawnMaterial, materialOptions, translateFor, windowBackground } from './prefs';
import { ensureRemoteHubRouter } from './protocol';
import {
  detachedWindowId,
  MAIN_WINDOW_ID,
  trackedQuitWindows,
  windowOriginFor,
  windowPartitionFor,
  type DetachedEntry,
  type MainState,
} from './state';

export function cancelQuit(state: MainState): void {
  state.quitAfterClose = false;
  state.quitTarget = undefined;
}

export function advanceQuit(state: MainState): void {
  if (!state.quitAfterClose || state.reportingError) return;
  const next = nextQuitTarget(trackedQuitWindows(state));
  if (!next) {
    state.quitTarget = undefined;
    app.quit();
    return;
  }
  state.quitTarget = next.window;
  next.window.close();
}

/** A page that did not take a hub switch's question (one that hangs):
 * whether its unsaved changes may go, asked natively over its window. */
async function leaveNatively(state: MainState, win: BrowserWindow): Promise<boolean> {
  if (win.isDestroyed()) return false;
  if (unattended(state.dev)) {
    answered('unsaved changes (hub switch)');
    return true;
  }
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning',
    buttons: [translateFor(state, 'unsaved.leave'), translateFor(state, 'dialog.cancel')],
    defaultId: 1,
    cancelId: 1,
    message: translateFor(state, 'unsaved.title'),
    detail: translateFor(state, 'unsaved.leaveDetail'),
  });
  return response === 0 && !win.isDestroyed();
}

/** Whether the main window may show hubId now. */
export function canShowHub(state: MainState, hubId: string): boolean {
  if (!state.serving || state.quitting || state.reportingError) return false;
  if (hubId === DEFAULT_LOCAL_HUB_ID) return true;
  const rec = state.remoteHubs?.store.get(hubId);
  return !!rec && isKnownAddressKind(rec.address);
}

/** The close guards of the windows a hub switch replaces. */
function switchedGuards(state: MainState): CloseGuard[] {
  const out: CloseGuard[] = [];
  for (const entry of state.detachedWindows.values()) if (!entry.win.isDestroyed()) out.push(entry.guard);
  if (state.mainWindow && !state.mainWindow.isDestroyed() && state.guard) out.push(state.guard);
  return out;
}

export interface WindowController {
  readonly showMain: () => void;
  readonly createWindow: (opts?: { bounds?: Electron.Rectangle; maximized?: boolean }) => void;
  readonly openDetachedTabWindow: (req: OpenTabWindowOptions, callerHubId?: string) => boolean;
  readonly switchMainWindowHub: (targetHubId: string) => boolean;
  readonly requestHubSwitch: (targetHubId: string) => Promise<boolean>;
}

export function createWindowController(state: MainState, onFail: (error: unknown) => Promise<void>): WindowController {
  function showMain(): void {
    if (!state.mainWindow) {
      if (state.serving && !state.quitting) createWindow();
      return;
    }
    if (!state.serving) return;
    if (state.mainWindow.isMinimized()) state.mainWindow.restore();
    state.mainWindow.show();
    state.mainWindow.focus();
  }

  /** Replaces the main window (and closes the detached tab windows) with
   * targetHubId's, without asking their pages: callers ask first
   * (hubSwitcher), or the hub they show is gone. */
  function switchMainWindowHub(targetHubId: string): boolean {
    if (!canShowHub(state, targetHubId)) return false;
    if (targetHubId !== DEFAULT_LOCAL_HUB_ID) ensureRemoteHubRouter(state, targetHubId);
    if (targetHubId === state.mainHubId && state.mainWindow && !state.mainWindow.isDestroyed()) return true;

    // Close detached windows belonging to the previous Hub before switching partitions.
    for (const entry of [...state.detachedWindows.values()]) {
      if (!entry.win.isDestroyed()) entry.win.destroy();
    }
    const prevWin = state.mainWindow;
    const prevBounds = prevWin && !prevWin.isDestroyed() ? prevWin.getBounds() : undefined;
    const prevMax = prevWin && !prevWin.isDestroyed() ? prevWin.isMaximized() : false;

    // Release native views and session attachment owned by the previous main window
    // before overwriting `mainWindow` with the new partition's window.
    state.browserHost?.destroyWindow(MAIN_WINDOW_ID);
    state.vscodeHost?.destroyWindow(MAIN_WINDOW_ID);
    state.folders.takenBy(undefined);
    state.notifications.takenBy(undefined);
    state.notifications.setBadgeCount(0);
    state.presence?.removeWindow(MAIN_WINDOW_ID);
    state.remoteHubs?.detachWindow(MAIN_WINDOW_ID);

    state.mainHubId = targetHubId;
    if (targetHubId !== DEFAULT_LOCAL_HUB_ID) {
      state.remoteHubs?.attachWindow(MAIN_WINDOW_ID, targetHubId);
    }

    state.switchingMainWindow = true;
    try {
      createWindow({ bounds: prevBounds, maximized: prevMax });
    } finally {
      state.switchingMainWindow = false;
    }
    // Destroy the replaced window on the next turn so an active `ipcMain.handle`
    // (`hubs.switchWindowHub`) resolves cleanly back to the caller first.
    if (prevWin && !prevWin.isDestroyed()) {
      setImmediate(() => {
        if (!prevWin.isDestroyed()) prevWin.destroy();
      });
    }
    return true;
  }

  const hubSwitcher = hubSwitch({
    canSwitch: (hubId) => canShowHub(state, hubId),
    current: () => (state.mainWindow && !state.mainWindow.isDestroyed() ? state.mainHubId : undefined),
    guards: () => switchedGuards(state),
    replace: switchMainWindowHub,
  });

  function createWindow(opts?: { bounds?: Electron.Rectangle; maximized?: boolean }): void {
    // When reopening on macOS (`showMain()`), verify the selected remote Hub still
    // exists and re-attach this window so its hublink session resumes/stays active.
    if (state.mainHubId !== DEFAULT_LOCAL_HUB_ID) {
      const rec = state.remoteHubs?.store.get(state.mainHubId);
      if (!rec || !isKnownAddressKind(rec.address)) {
        state.mainHubId = DEFAULT_LOCAL_HUB_ID;
      } else {
        ensureRemoteHubRouter(state, state.mainHubId);
        state.remoteHubs?.attachWindow(MAIN_WINDOW_ID, state.mainHubId);
      }
    }
    const winOrigin = windowOriginFor(state, state.mainHubId);
    const winPartition = windowPartitionFor(state.mainHubId);
    const win = new BrowserWindow({
      title: NAME,
      ...(!state.screenshotMode.enabled && { x: opts?.bounds?.x, y: opts?.bounds?.y }),
      width: state.screenshotMode.enabled ? state.screenshotMode.width : (opts?.bounds?.width ?? 1440),
      height: state.screenshotMode.enabled ? state.screenshotMode.height : (opts?.bounds?.height ?? 900),
      minWidth: 800,
      minHeight: 500,
      show: false,
      backgroundColor: windowBackground(state),
      ...materialOptions(state),
      ...windowFrameOptions(state.platform, state.uiFontSize, state.zoomFactor),
      ...screenshotWindowOptions(state.screenshotMode, state.platform),
      // Linux takes the window's icon from the window (macOS and Windows from
      // the application).
      ...(state.platform === 'linux' && { icon: join(app.getAppPath(), 'assets', 'icon.png') }),
      webPreferences: mainWindowPreferences(state.preloadPath, winPartition),
    });
    if (state.screenshotMode.enabled) applyScreenshotWindow(win, state.screenshotMode, state.platform);
    else if (opts?.maximized) win.maximize();
    state.mainWindow = win;
    if (drawnMaterial(state)) applyMaterial(state, win);
    const g = closeGuard({
      ask: (purpose) => {
        // The question shows in the window: in front, also from the Dock's Quit.
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
        win.webContents.send(channels.closeRequest, purpose === 'switch' ? 'switch' : undefined);
      },
      close: () => {
        if (!win.isDestroyed()) win.close();
      },
      cancelled: () => cancelQuit(state),
      confirmNative: () => leaveNatively(state, win),
      unattended: () => {
        if (!unattended(state.dev)) return false;
        answered('unsaved changes');
        return true;
      },
      setTimer: (fn, ms) => {
        const t = setTimeout(fn, ms);
        return () => clearTimeout(t);
      },
    });
    state.guard = g;
    const onTheme = () => win.setBackgroundColor(windowBackground(state));
    nativeTheme.on('updated', onTheme);
    const syncMenu = () => syncMenuEnabled(state);
    win.on('focus', () => {
      syncMenu();
      if (state.mainWindow === win) state.presence?.setWindowFocused(MAIN_WINDOW_ID, true);
    });
    win.on('blur', () => {
      syncMenu();
      if (state.mainWindow === win) state.presence?.setWindowFocused(MAIN_WINDOW_ID, false);
    });
    // Folders opened from now on wait for the next page, which asks for them;
    // this runs before that page can.
    win.webContents.on('render-process-gone', (_ev, details) => {
      if (details?.reason === 'clean-exit') return;
      state.diagnostics.record({
        channel: 'shell:window',
        level: 'error',
        code: details?.reason || 'crashed',
        message: `main window renderer gone (${details?.reason || 'crashed'}, exit ${details?.exitCode ?? -1})`,
      });
    });
    win.webContents.on('did-fail-load', (_ev, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (isMainFrame === false || errorCode === -3) return;
      state.diagnostics.record({
        channel: 'shell:window',
        level: 'error',
        code: String(errorCode),
        message: `main window failed to load (${errorDescription || errorCode})`,
        ...(validatedURL ? { detail: validatedURL } : {}),
      });
    });
    win.webContents.on('did-start-navigation', (details) => {
      if (details.isMainFrame && !details.isSameDocument) {
        state.folders.takenBy(undefined);
        state.notifications.takenBy(undefined);
        state.notifications.setBadgeCount(0);
      }
    });
    // What a page said of its unsaved changes goes with it, once another one
    // is there (a navigation that never commits keeps it).
    win.webContents.on('did-navigate', () => g.reset());
    // Closing (also quitting) with unsaved changes: the page lists them and
    // asks; a system shutdown never waits.
    win.on('close', (event) => {
      if (!g.onClose(state.systemShutdown)) event.preventDefault();
    });
    win.webContents.on('render-process-gone', (_event, details) => {
      state.folders.takenBy(undefined);
      state.notifications.takenBy(undefined);
      state.notifications.setBadgeCount(0);
      g.reset();
      if (!state.quitting) void onFail(new DesktopError('desktop.rendererGone', details.reason));
    });
    // A frame objects to unloading (the page with unsaved changes it did not
    // ask about: a reload, a page that did not answer; a VS Code window): the
    // user decides, natively; a system shutdown never waits.
    win.webContents.on('will-prevent-unload', (event) => {
      if (state.systemShutdown) return event.preventDefault();
      if (unattended(state.dev)) {
        answered('unsaved changes (unload)');
        return event.preventDefault();
      }
      const choice = dialog.showMessageBoxSync(win, {
        type: 'warning',
        buttons: [translateFor(state, 'unsaved.leave'), translateFor(state, 'dialog.cancel')],
        defaultId: 1,
        cancelId: 1,
        message: translateFor(state, 'unsaved.title'),
        detail: translateFor(state, 'unsaved.leaveDetail'),
      });
      // preventDefault here ignores the page's objection: the window goes.
      if (choice === 0) event.preventDefault();
      else cancelQuit(state);
    });
    // Windows ends a session (log off, restart, shut down) with this.
    win.on('session-end', () => {
      state.systemShutdown = true;
    });
    // Each page loaded (also after a reload) gets the zoom.
    win.webContents.on('did-finish-load', () => applyZoom(state));
    if (state.platform === 'darwin') {
      const sendFullScreen = (full: boolean) => {
        if (!win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(channels.fullScreen, full);
      };
      win.on('enter-full-screen', () => sendFullScreen(true));
      win.on('leave-full-screen', () => {
        // macOS resets custom traffic light coordinates after exiting full screen.
        applyWindowButtons(state);
        sendFullScreen(false);
      });
    }
    win.once('ready-to-show', () => {
      if (state.bootGate) state.bootGate.windowReady();
      else if (!state.reportingError && !state.quitting && !win.isDestroyed()) win.show();
    });
    win.on('closed', () => {
      const isCurrentMain = state.mainWindow === win;
      if (isCurrentMain) {
        state.browserHost?.destroyWindow(MAIN_WINDOW_ID);
        state.vscodeHost?.destroyWindow(MAIN_WINDOW_ID);
        state.presence?.removeWindow(MAIN_WINDOW_ID);
        state.remoteHubs?.detachWindow(MAIN_WINDOW_ID);
      }
      g.reset();
      if (state.guard === g) state.guard = undefined;
      nativeTheme.off('updated', onTheme);
      if (isCurrentMain) {
        state.folders.takenBy(undefined);
        state.notifications.takenBy(undefined);
        state.notifications.setBadgeCount(0);
        state.mainWindow = undefined;
      }
      if (state.quitTarget === win) state.quitTarget = undefined;
      syncMenuEnabled(state);
      // Program windows do not keep the app open; on Windows/Linux closing the
      // main window quits the app (closing detached windows cleanly as part of quit).
      if (!state.reportingError && !state.switchingMainWindow && isCurrentMain) {
        if (state.quitAfterClose) {
          advanceQuit(state);
        } else if (quitsWithLastWindow(state.platform)) {
          app.quit();
        }
      }
    });
    void win.loadURL(`${winOrigin}/`).catch(onFail);
  }

  /** Opens (or focuses) a standalone native-frame window showing only the core
   * pane(s) of a detached tab. Closing it directly asks its page to check
   * unsaved changes and close the tab; quitting the app preserves tabs. */
  function openDetachedTabWindow(req: OpenTabWindowOptions, callerHubId: string = state.mainHubId): boolean {
    if (!state.serving || state.quitting || state.reportingError) return false;
    const key = `${req.m}\n${req.pane}`;
    const existing = state.detachedWindows.get(key);
    if (existing && !existing.win.isDestroyed()) {
      if (existing.win.isMinimized()) existing.win.restore();
      existing.win.show();
      existing.win.focus();
      return true;
    }
    if (state.detachedWindows.size >= MAX_DETACHED_WINDOWS) return false;
    const display =
      req.x !== undefined && req.y !== undefined ? screen.getDisplayNearestPoint({ x: req.x, y: req.y }) : screen.getPrimaryDisplay();
    const bounds = clampWindowBounds(req, display.workArea);
    const detOrigin = windowOriginFor(state, callerHubId);
    const detPartition = windowPartitionFor(callerHubId);
    if (callerHubId !== DEFAULT_LOCAL_HUB_ID) ensureRemoteHubRouter(state, callerHubId);
    const win = new BrowserWindow({
      title: req.title || NAME,
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      minWidth: DETACHED_MIN_WIDTH,
      minHeight: DETACHED_MIN_HEIGHT,
      show: false,
      backgroundColor: windowBackground(state),
      ...materialOptions(state),
      ...(state.platform === 'linux' && { icon: join(app.getAppPath(), 'assets', 'icon.png') }),
      webPreferences: detachedWindowPreferences(state.preloadPath, detPartition),
    });
    if (drawnMaterial(state)) applyMaterial(state, win);
    const g = closeGuard({
      ask: (purpose) => {
        // Only bring the detached window in front when it actually has unsaved
        // edits to ask about (avoiding focus flashes during clean close/dock).
        if (g.hasUnsaved()) {
          if (win.isMinimized()) win.restore();
          win.show();
          win.focus();
        }
        // A switch keeps the window's tab (as a quit does) and leaves it
        // detached should the switch not happen.
        const reason: CloseReason = purpose === 'switch' ? 'switch' : state.quitting || state.quitAfterClose ? 'quit' : 'close';
        win.webContents.send(channels.closeRequest, reason);
      },
      close: () => {
        if (!win.isDestroyed()) win.close();
      },
      cancelled: () => cancelQuit(state),
      confirmNative: () => leaveNatively(state, win),
      unattended: () => {
        if (!unattended(state.dev)) return false;
        answered('unsaved changes');
        return true;
      },
      setTimer: (fn, ms) => {
        const t = setTimeout(fn, ms);
        return () => clearTimeout(t);
      },
    });
    const entry: DetachedEntry = { key, hubId: callerHubId, win, guard: g, docking: false };
    state.detachedWindows.set(key, entry);
    win.webContents.on('render-process-gone', (_ev, details) => {
      if (details?.reason === 'clean-exit') return;
      state.diagnostics.record({
        channel: 'shell:window',
        level: 'error',
        code: details?.reason || 'crashed',
        message: `detached window ${key} renderer gone (${details?.reason || 'crashed'}, exit ${details?.exitCode ?? -1})`,
      });
    });
    win.webContents.on('did-fail-load', (_ev, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (isMainFrame === false || errorCode === -3) return;
      state.diagnostics.record({
        channel: 'shell:window',
        level: 'error',
        code: String(errorCode),
        message: `detached window ${key} failed to load (${errorDescription || errorCode})`,
        ...(validatedURL ? { detail: validatedURL } : {}),
      });
    });
    if (callerHubId !== DEFAULT_LOCAL_HUB_ID) {
      state.remoteHubs?.attachWindow(detachedWindowId(key), callerHubId);
    }
    const onTheme = () => {
      if (!win.isDestroyed()) win.setBackgroundColor(windowBackground(state));
    };
    nativeTheme.on('updated', onTheme);
    const syncMenu = () => syncMenuEnabled(state);
    const detWinId = detachedWindowId(key);
    win.on('focus', () => {
      syncMenu();
      state.presence?.setWindowFocused(detWinId, true);
    });
    win.on('blur', () => {
      syncMenu();
      state.presence?.setWindowFocused(detWinId, false);
    });
    win.webContents.on('did-navigate', () => g.reset());
    win.webContents.on('did-finish-load', () => applyZoom(state));
    win.on('close', (event) => {
      if (entry.docking) return;
      // Direct close asks the detached page so it can confirm unsaved changes
      // and close the tab; app quit asks only when unsaved > 0 (keeping tabs).
      const directClose = !state.quitting && !state.quitAfterClose;
      if (!g.onClose(state.systemShutdown, directClose)) event.preventDefault();
    });
    win.webContents.on('will-prevent-unload', (event) => {
      if (state.systemShutdown) return event.preventDefault();
      if (unattended(state.dev)) {
        answered('unsaved changes (unload)');
        return event.preventDefault();
      }
      const choice = dialog.showMessageBoxSync(win, {
        type: 'warning',
        buttons: [translateFor(state, 'unsaved.leave'), translateFor(state, 'dialog.cancel')],
        defaultId: 1,
        cancelId: 1,
        message: translateFor(state, 'unsaved.title'),
        detail: translateFor(state, 'unsaved.leaveDetail'),
      });
      if (choice === 0) event.preventDefault();
      else cancelQuit(state);
    });
    win.webContents.on('render-process-gone', () => {
      g.reset();
      if (!win.isDestroyed()) win.destroy();
    });
    win.on('session-end', () => {
      state.systemShutdown = true;
    });
    win.once('ready-to-show', () => {
      if (!state.reportingError && !state.quitting && !win.isDestroyed()) win.show();
    });
    win.on('closed', () => {
      const winId = detachedWindowId(key);
      state.browserHost?.destroyWindow(winId);
      state.vscodeHost?.destroyWindow(winId);
      state.presence?.removeWindow(winId);
      state.remoteHubs?.detachWindow(winId);
      clearTimeout(entry.dockTimer);
      g.reset();
      nativeTheme.off('updated', onTheme);
      if (state.detachedWindows.get(key)?.win === win) state.detachedWindows.delete(key);
      if (state.quitTarget === win) state.quitTarget = undefined;
      syncMenuEnabled(state);
      if (!state.reportingError && state.quitAfterClose) advanceQuit(state);
    });
    void win.loadURL(detachedWindowUrl(detOrigin, req.m, req.pane)).catch(() => {
      if (!win.isDestroyed()) win.destroy();
    });
    return true;
  }

  return {
    showMain,
    createWindow,
    openDetachedTabWindow,
    switchMainWindowHub,
    requestHubSwitch: (targetHubId) => hubSwitcher.request(targetHubId),
  };
}
