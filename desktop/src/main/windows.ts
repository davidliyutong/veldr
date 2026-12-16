// Main window & detached tab window creation, hub switching, and sequential quit coordination.
import { app, BrowserWindow, dialog, screen } from 'electron';
import { join } from 'node:path';
import { NAME } from '../../../backend/shared/lib/brand';
import type { OpenTabWindowOptions } from '@workspace/desktop-contract';
import { channels } from '../bridge';
import { closeGuard, type CloseGuard } from '../closeGuard';
import { clampWindowBounds, DETACHED_MIN_HEIGHT, DETACHED_MIN_WIDTH, detachedWindowUrl, MAX_DETACHED_WINDOWS } from '../detached';
import { DesktopError } from '../hub';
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
  advanceQuit,
  closeReason,
  canShowHub,
  windowHubSwitch,
  windowOriginFor,
  windowPartitionFor,
  liveWindows,
  forgetMainPage,
  retireWindow,
  resetWindowPage,
  type TrackedWindow,
  type MainState,
} from './state';

function cancelQuit(state: MainState): void {
  state.quitAfterClose = false;
  state.quitTarget = undefined;
}

function bringForward(win: BrowserWindow): void {
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function leavePrompt(state: MainState): Electron.MessageBoxOptions {
  return {
    type: 'warning',
    buttons: [translateFor(state, 'unsaved.leave'), translateFor(state, 'dialog.cancel')],
    defaultId: 1,
    cancelId: 1,
    message: translateFor(state, 'unsaved.title'),
    detail: translateFor(state, 'unsaved.leaveDetail'),
  };
}

function leaveUnattended(state: MainState, question: string): boolean {
  if (!unattended(state.dev)) return false;
  answered(question);
  return true;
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
    if (!state.serving || state.quitting) return;
    const win = state.mainWindow;
    if (win && !win.isDestroyed()) bringForward(win);
    else createWindow();
  }

  /** Callers already asked the pages, or the hub they show is gone. */
  function switchMainWindowHub(targetHubId: string): boolean {
    if (!canShowHub(state, targetHubId)) return false;
    const previous = state.windows.get(MAIN_WINDOW_ID);
    const win = previous?.win;
    if (targetHubId === state.mainHubId && win && !win.isDestroyed()) return true;

    if (state.layoutScope?.session.bound) state.layoutScope.session.stop();
    for (const entry of liveWindows(state)) if (entry.kind === 'detached') entry.win.destroy();
    const bounds = win && !win.isDestroyed() ? win.getBounds() : undefined;
    const maximized = win && !win.isDestroyed() && win.isMaximized();

    // Release ownership before reusing the id in a different partition.
    if (previous) retireWindow(state, previous);
    state.mainHubId = targetHubId;
    state.switchingMainWindow = true;
    try {
      createWindow({ bounds, maximized });
    } finally {
      state.switchingMainWindow = false;
    }
    // Allow the switch IPC to reply before destroying the caller.
    if (win)
      setImmediate(() => {
        if (!win.isDestroyed()) win.destroy();
      });
    return true;
  }

  const hubSwitcher = windowHubSwitch(state, switchMainWindowHub);

  function defaults(title: string) {
    return {
      title,
      show: false,
      backgroundColor: windowBackground(state),
      ...materialOptions(state),
      ...(state.platform === 'linux' && { icon: join(app.getAppPath(), 'assets', 'icon.png') }),
    };
  }

  function createWindow(opts?: { bounds?: Electron.Rectangle; maximized?: boolean }): void {
    // Reopening on macOS can outlive the selected hub's pairing.
    if (state.mainHubId !== DEFAULT_LOCAL_HUB_ID && !ensureRemoteHubRouter(state, state.mainHubId)) state.mainHubId = DEFAULT_LOCAL_HUB_ID;
    const hubId = state.mainHubId;
    const win = new BrowserWindow({
      ...defaults(NAME),
      ...(!state.screenshotMode.enabled && { x: opts?.bounds?.x, y: opts?.bounds?.y }),
      width: state.screenshotMode.enabled ? state.screenshotMode.width : (opts?.bounds?.width ?? 1440),
      height: state.screenshotMode.enabled ? state.screenshotMode.height : (opts?.bounds?.height ?? 900),
      minWidth: 800,
      minHeight: 500,
      ...windowFrameOptions(state.platform, state.uiFontSize, state.zoomFactor),
      ...screenshotWindowOptions(state.screenshotMode, state.platform),
      webPreferences: mainWindowPreferences(state.preloadPath, windowPartitionFor(hubId)),
    });
    if (state.screenshotMode.enabled) applyScreenshotWindow(win, state.screenshotMode, state.platform);
    else if (opts?.maximized) win.maximize();
    register(win, hubId, `${windowOriginFor(state, hubId)}/`);
  }

  function openDetachedTabWindow(req: OpenTabWindowOptions, hubId = state.mainHubId): boolean {
    if (!canShowHub(state, hubId)) return false;
    const key = `${req.m}\n${req.pane}`;
    const existing = state.windows.get(detachedWindowId(key));
    if (existing && !existing.win.isDestroyed()) {
      if (existing.hubId !== hubId) return false;
      bringForward(existing.win);
      return true;
    }
    if (liveWindows(state).filter((entry) => entry.kind === 'detached').length >= MAX_DETACHED_WINDOWS) return false;
    if (hubId !== DEFAULT_LOCAL_HUB_ID && !ensureRemoteHubRouter(state, hubId)) return false;
    const display =
      req.x !== undefined && req.y !== undefined ? screen.getDisplayNearestPoint({ x: req.x, y: req.y }) : screen.getPrimaryDisplay();
    const win = new BrowserWindow({
      ...defaults(req.title || NAME),
      ...clampWindowBounds(req, display.workArea),
      minWidth: DETACHED_MIN_WIDTH,
      minHeight: DETACHED_MIN_HEIGHT,
      webPreferences: detachedWindowPreferences(state.preloadPath, windowPartitionFor(hubId)),
    });
    register(win, hubId, detachedWindowUrl(windowOriginFor(state, hubId), req.m, req.pane), key);
    return true;
  }

  function register(win: BrowserWindow, hubId: string, url: string, key?: string): void {
    const id = key === undefined ? MAIN_WINDOW_ID : detachedWindowId(key);
    const name = key === undefined ? 'main window' : `detached window ${key}`;
    const previous = state.windows.get(id);
    if (previous) retireWindow(state, previous);
    const contents = win.webContents;
    // Hub switches deliberately leave the old BrowserWindow alive until
    // the IPC response. Its events must never act on the new owner of id.
    const current = () => state.windows.get(id) === entry && !win.isDestroyed();
    const guard: CloseGuard = closeGuard({
      ask(purpose) {
        if (!current()) return;
        // A clean detached tab still needs a close request, without stealing focus.
        if (entry.kind === 'main' || guard.hasUnsaved()) bringForward(win);
        contents.send(channels.closeRequest, closeReason(state, entry, purpose));
      },
      close: () => {
        if (current()) win.close();
      },
      cancelled: () => {
        if (state.quitTarget === win) cancelQuit(state);
      },
      async confirmNative() {
        if (!current() || contents.isDestroyed()) return false;
        if (leaveUnattended(state, 'unsaved changes (hub switch)')) return true;
        const frame = contents.mainFrame;
        const { response } = await dialog.showMessageBox(win, leavePrompt(state));
        return response === 0 && current() && !contents.isDestroyed() && frame === contents.mainFrame;
      },
      unattended: () => leaveUnattended(state, 'unsaved changes'),
      setTimer(fn, ms) {
        const timer = setTimeout(fn, ms);
        return () => clearTimeout(timer);
      },
    });
    const shared = { id, hubId, win, guard, disabledCommands: new Set<string>() };
    const entry: TrackedWindow = key === undefined ? { ...shared, kind: 'main' } : { ...shared, kind: 'detached' };
    state.windows.set(id, entry);
    if (drawnMaterial(state)) applyMaterial(state, win);
    if (hubId !== DEFAULT_LOCAL_HUB_ID) state.remoteHubs?.attachWindow(id, hubId);

    const focus = (focused: boolean) => {
      if (!current()) return;
      syncMenuEnabled(state);
      state.presence?.setWindowFocused(id, focused);
    };
    win.on('focus', () => focus(true));
    win.on('blur', () => focus(false));
    win.on('session-end', () => {
      if (current()) state.systemShutdown = true;
    });
    win.on('close', (event) => {
      if (!current() || (entry.kind === 'detached' && entry.dockTimer)) return;
      // Direct close removes the detached tab. Quitting preserves it.
      if (!guard.onClose(state.systemShutdown, closeReason(state, entry, 'close') === 'close')) event.preventDefault();
    });
    contents.on('will-prevent-unload', (event) => {
      // preventDefault here accepts the unload despite a frame's objection.
      if (!current() || state.systemShutdown || leaveUnattended(state, 'unsaved changes (unload)')) return event.preventDefault();
      if (dialog.showMessageBoxSync(win, leavePrompt(state)) === 0) event.preventDefault();
      else if (state.quitTarget === win) cancelQuit(state);
    });
    contents.on('did-fail-load', (_ev, errorCode, description, validatedURL, isMainFrame) => {
      if (!current() || isMainFrame === false || errorCode === -3) return;
      state.diagnostics.record({
        channel: 'shell:window',
        level: 'error',
        code: String(errorCode),
        message: `${name} failed to load (${description || errorCode})`,
        ...(validatedURL ? { detail: validatedURL } : {}),
      });
    });
    contents.on('render-process-gone', (_ev, details) => {
      if (!current()) return;
      if (details.reason !== 'clean-exit') {
        state.diagnostics.record({
          channel: 'shell:window',
          level: 'error',
          code: details.reason,
          message: `${name} renderer gone (${details.reason}, exit ${details.exitCode})`,
        });
      }
      guard.reset();
      if (entry.kind === 'detached') return win.destroy();
      forgetMainPage(state);
      if (!state.quitting) void onFail(new DesktopError('desktop.rendererGone', details.reason));
    });

    // A navigation that never commits keeps the old page's close guard.
    contents.on('did-navigate', () => {
      if (!current()) return;
      resetWindowPage(entry);
      syncMenuEnabled(state);
    });
    contents.on('did-finish-load', () => {
      if (current()) applyZoom(state);
    });
    if (entry.kind === 'main') {
      contents.on('did-start-navigation', (details) => {
        if (current() && details.isMainFrame && !details.isSameDocument) forgetMainPage(state);
      });
      if (state.platform === 'darwin') {
        const fullScreen = (full: boolean) => {
          if (!current() || contents.isDestroyed()) return;
          // macOS resets traffic light coordinates on leaving full screen.
          if (!full) applyWindowButtons(state);
          contents.send(channels.fullScreen, full);
        };
        win.on('enter-full-screen', () => fullScreen(true));
        win.on('leave-full-screen', () => fullScreen(false));
      }
    }
    win.once('ready-to-show', () => {
      if (!current() || state.reportingError || state.quitting) return;
      if (entry.kind === 'main' && state.bootGate) state.bootGate.windowReady();
      else win.show();
    });
    win.once('closed', () => {
      if (!retireWindow(state, entry)) return;
      syncMenuEnabled(state);
      if (state.reportingError || state.switchingMainWindow) return;
      if (state.quitAfterClose) advanceQuit(state, () => app.quit());
      else if (entry.kind === 'main' && quitsWithLastWindow(state.platform)) app.quit();
    });
    void win.loadURL(url).catch((error) => {
      if (!current()) return;
      if (entry.kind === 'detached') win.destroy();
      else if (!state.quitting) return onFail(error);
    });
  }

  return {
    showMain,
    createWindow,
    openDetachedTabWindow,
    switchMainWindowHub,
    requestHubSwitch: (targetHubId) => hubSwitcher.request(targetHubId),
  };
}
