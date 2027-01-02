// Main window & detached tab window creation, hub switching, and sequential quit coordination.
import { app, BrowserWindow, dialog, screen } from 'electron';
import crypto from 'node:crypto';
import { join } from 'node:path';
import { NAME } from '../../../backend/shared/lib/brand';
import type { OpenTabWindowOptions } from '@workspace/desktop-contract';
import { channels } from '../bridge';
import { closeGuard, type CloseGuard } from '../closeGuard';
import { clampWindowBounds, DETACHED_MIN_HEIGHT, DETACHED_MIN_WIDTH, MAX_DETACHED_WINDOWS } from '../detached';
import { DesktopError } from '../hub';
import { quitsWithLastWindow } from '../platform';
import { answered, unattended } from './unattended';
import { mainWindowPreferences } from '../policy';
import { applyScreenshotWindow, screenshotWindowOptions } from '../screenshotMode';
import { detachedRevealGate, startupGate } from '../startup';
import { MAIN_DEFAULT_HEIGHT, MAIN_DEFAULT_WIDTH, MAIN_MIN_HEIGHT, MAIN_MIN_WIDTH, resolveStartupBounds } from '../startupState';
import { windowFrameOptions } from '../titlebar';
import { DEFAULT_LOCAL_HUB_ID } from '../vscodeHost';
import { syncMenuEnabled } from './menu';
import { applyMaterial, applyWindowButtons, applyZoom, drawnMaterial, materialOptions, translateFor, windowBackground } from './prefs';
import { ensureRemoteHubRouter } from './protocol';
import {
  detachedWindowId,
  MAIN_WINDOW_ID,
  advanceQuit,
  canShowHub,
  captureMainWindowGeometry,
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
  readonly openDetachedTabWindow: (req: OpenTabWindowOptions, callerHubId?: string) => string;
  readonly switchMainWindowHub: (targetHubId: string) => boolean;
  readonly requestHubSwitch: (targetHubId: string) => Promise<boolean>;
}

export function createWindowController(state: MainState, onFail: (error: unknown) => Promise<void>): WindowController {
  function showMain(): void {
    if (!state.serving || state.quitting) return;
    const main = state.windows.get(MAIN_WINDOW_ID);
    if (main?.kind === 'main' && !main.win.isDestroyed()) {
      if (!main.revealed && main.showWindow) main.showWindow();
      bringForward(main.win);
    } else createWindow();
  }

  /** Callers already asked the pages, or the hub they show is gone. */
  function switchMainWindowHub(targetHubId: string): boolean {
    if (!canShowHub(state, targetHubId)) return false;
    const previous = state.windows.get(MAIN_WINDOW_ID);
    const win = previous?.win;
    if (targetHubId === state.mainHubId && win && !win.isDestroyed()) return true;

    if (win && !win.isDestroyed()) state.auxiliary.revoke(win.webContents);
    state.plugins?.emitMainHubSwitch(targetHubId);
    for (const entry of liveWindows(state)) if (entry.kind === 'detached') entry.win.destroy();
    const bounds = win && !win.isDestroyed() ? win.getNormalBounds() : undefined;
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
    let resolved = opts;
    if (!resolved && !state.screenshotMode.enabled) {
      const saved = state.startupState?.current();
      if (saved?.bounds) {
        const workArea = screen.getDisplayMatching(saved.bounds).workArea;
        resolved = { bounds: resolveStartupBounds(saved.bounds, workArea), maximized: saved.maximized };
      } else if (saved?.maximized) {
        resolved = { maximized: true };
      }
    }
    const win = new BrowserWindow({
      ...defaults(NAME),
      ...(!state.screenshotMode.enabled && resolved?.bounds ? { x: resolved.bounds.x, y: resolved.bounds.y } : {}),
      width: state.screenshotMode.enabled ? state.screenshotMode.width : (resolved?.bounds?.width ?? MAIN_DEFAULT_WIDTH),
      height: state.screenshotMode.enabled ? state.screenshotMode.height : (resolved?.bounds?.height ?? MAIN_DEFAULT_HEIGHT),
      minWidth: MAIN_MIN_WIDTH,
      minHeight: MAIN_MIN_HEIGHT,
      ...windowFrameOptions(state.platform, state.uiFontSize, state.zoomFactor),
      ...screenshotWindowOptions(state.screenshotMode, state.platform),
      webPreferences: {
        ...mainWindowPreferences(state.preloadPath, windowPartitionFor(hubId)),
        ...(state.zoomFactor !== 1 ? { zoomFactor: state.zoomFactor } : {}),
      },
    });
    if (state.screenshotMode.enabled) applyScreenshotWindow(win, state.screenshotMode, state.platform);
    register(win, hubId, `${windowOriginFor(state, hubId)}/`, undefined, !state.screenshotMode.enabled && Boolean(resolved?.maximized));
  }

  function openDetachedTabWindow(req: OpenTabWindowOptions, hubId = state.mainHubId): string {
    const opener = state.mainWindow?.webContents;
    if (
      !opener ||
      opener.isDestroyed() ||
      state.switchingMainWindow ||
      state.quitting ||
      hubId !== state.mainHubId ||
      !canShowHub(state, hubId) ||
      state.quitAfterClose ||
      state.auxiliary.pending + liveWindows(state).filter((e) => e.kind === 'detached').length >= MAX_DETACHED_WINDOWS
    )
      return '';
    const display =
      req.x !== undefined && req.y !== undefined ? screen.getDisplayNearestPoint({ x: req.x, y: req.y }) : screen.getPrimaryDisplay();
    const token = state.auxiliary.issue({
      opener,
      hub: hubId,
      options: {
        ...defaults(req.title || NAME),
        ...clampWindowBounds(req, display.workArea),
        minWidth: DETACHED_MIN_WIDTH,
        minHeight: DETACHED_MIN_HEIGHT,
      },
      register(win) {
        const child = win.webContents;
        child.setWindowOpenHandler(() => ({ action: 'deny' }));
        child.on('will-frame-navigate', (e) => e.preventDefault());
        child.on('will-redirect', (e) => e.preventDefault());
        let initial = true;
        child.once('did-finish-load', () => {
          initial = false;
        });
        child.on('did-start-navigation', (e) => {
          if (initial && e.isMainFrame && e.url === 'about:blank') {
            initial = false;
            return;
          }
          if (win.isDestroyed()) return;
          state.diagnostics.record({
            channel: 'shell:window',
            level: 'error',
            code: 'navigation',
            message: 'Auxiliary navigation blocked',
          });
          win.destroy();
        });
        register(win, hubId, undefined, token);
      },
    });
    return token;
  }

  function register(win: BrowserWindow, hubId: string, url?: string, key?: string, pendingMaximize = false): void {
    const id = key === undefined ? MAIN_WINDOW_ID : detachedWindowId(key);
    const name = key === undefined ? 'main window' : `detached window ${key}`;
    const previous = state.windows.get(id);
    if (previous) retireWindow(state, previous);
    const contents = win.webContents;
    // Hub switches deliberately leave the old BrowserWindow alive until
    // the IPC response. Its events must never act on the new owner of id.
    const current = () => state.windows.get(id) === entry && !win.isDestroyed();
    const guard = (): CloseGuard =>
      closeGuard({
        ask(purpose) {
          if (!current()) return;
          if (entry.kind !== 'main') return;
          bringForward(win);
          contents.send(channels.closeRequest, purpose === 'switch' ? 'switch' : undefined);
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
    const shared = { id, hubId, win, disabledCommands: new Set<string>() };
    let shouldMaximize = pendingMaximize;
    const showWindow = () => {
      if (!current() || state.reportingError || state.quitting) return;
      if (entry.kind === 'detached' && state.screenshotMode.enabled) return;
      if (entry.kind === 'main' && shouldMaximize) {
        shouldMaximize = false;
        win.maximize();
      }
      win.show();
      if (entry.kind === 'main') entry.revealed = true;
    };
    const entry: TrackedWindow =
      key === undefined ? { ...shared, kind: 'main', guard: guard(), showWindow, revealed: false } : { ...shared, kind: 'detached' };
    state.windows.set(id, entry);
    if (drawnMaterial(state)) applyMaterial(state, win);
    if (hubId !== DEFAULT_LOCAL_HUB_ID) state.remoteHubs?.attachWindow(id, hubId);

    // Coordinate first-frame reveal: main windows wait for hub + windows.ready
    // (with 2.5s safety fallback after ready-to-show and immediate fallback on
    // did-fail-load); detached windows wait for windows.ready after stylesheet
    // clone + rAF (with 300ms safety fallback after did-finish-load).
    const mainGate =
      entry.kind === 'main'
        ? (state.bootGate ??
          (() => {
            const g = startupGate(showWindow);
            g.hubReady();
            return g;
          })())
        : undefined;
    const detachedGate = entry.kind === 'detached' ? detachedRevealGate(showWindow) : undefined;
    entry.revealPage = mainGate ? () => mainGate.pageReady() : () => detachedGate?.ready();
    entry.cancelReveal = mainGate
      ? () => {
          mainGate.abort();
          if (state.bootGate === mainGate) state.bootGate = undefined;
        }
      : () => detachedGate?.abort();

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
      if (!current()) return;
      if (entry.kind === 'detached') {
        if (state.systemShutdown || state.quitting || state.quitAfterClose) return;
        event.preventDefault();
        if (!entry.closeRequest) {
          entry.closeRequest = crypto.randomUUID();
          state.mainWindow?.webContents.send(channels.closeRequest, 'close', id, entry.closeRequest);
        }
        return;
      }
      if (!state.screenshotMode.enabled && state.startupState) {
        const geom = entry.revealed && !shouldMaximize ? captureMainWindowGeometry(win) : undefined;
        state.startupState.flush(geom?.bounds, geom?.maximized);
      }
      if (!entry.guard.onClose(state.systemShutdown)) event.preventDefault();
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
      if (mainGate) mainGate.pageFailed();
      else detachedGate?.ready();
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
      if (entry.kind === 'detached') return win.destroy();
      entry.guard.reset();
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
      if (!current()) return;
      applyZoom(state);
      mainGate?.windowReady();
      detachedGate?.armFallback();
    });
    if (detachedGate && !contents.isLoading()) detachedGate.armFallback();
    if (entry.kind === 'main') {
      const recordGeometry = () => {
        if (!current() || !entry.revealed || shouldMaximize || state.screenshotMode.enabled || !state.startupState) return;
        const geom = captureMainWindowGeometry(win);
        if (geom) state.startupState.noteWindow(geom.bounds, geom.maximized);
      };
      win.on('resize', recordGeometry);
      win.on('move', recordGeometry);
      win.on('maximize', recordGeometry);
      win.on('unmaximize', recordGeometry);
      contents.on('did-start-navigation', (details) => {
        if (current() && details.isMainFrame && !details.isSameDocument) {
          state.auxiliary.revoke(contents);
          for (const other of liveWindows(state)) if (other.kind === 'detached') other.win.destroy();
          forgetMainPage(state);
        }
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
      if (mainGate) mainGate.windowReady();
      else detachedGate?.armFallback();
    });
    win.once('closed', () => {
      if (!retireWindow(state, entry)) return;
      syncMenuEnabled(state);
      if (state.reportingError || state.switchingMainWindow) return;
      if (state.quitAfterClose) advanceQuit(state, () => app.quit());
      else if (entry.kind === 'main' && quitsWithLastWindow(state.platform)) app.quit();
    });
    if (url)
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
