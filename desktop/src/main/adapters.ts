// Electron WebContents, Session, BrowserWindow, and WebContentsView adapters
// bridging native Electron instances to BrowserHost and VscodeHost interfaces.
import type { BrowserWindow, ContextMenuParams, Session, WebContents, WebContentsView } from 'electron';
import type { BrowserHostWindowLike, BrowserSessionLike, BrowserWebContentsLike, BrowserWebContentsViewLike } from '../browserHost';
import type { VscodeHostWindowLike, VscodeSessionLike, VscodeWebContentsLike, VscodeWebContentsViewLike } from '../vscodeHost';
import { BrowserVibrancy } from '../browser/vibrancy';
import { MAIN_WINDOW_ID, type MainState } from './state';

export class ElectronAdapters {
  readonly browserVibrancy = new BrowserVibrancy();
  private readonly managedBrowserSessions = new WeakSet<Session>();
  private readonly managedVscodeSessions = new WeakSet<Session>();
  private readonly rawViews = new WeakMap<object, WebContentsView>();
  private readonly windowAdapters = new WeakMap<BrowserWindow, BrowserHostWindowLike & VscodeHostWindowLike>();
  private readonly browserSessionAdapters = new WeakMap<Session, BrowserSessionLike>();
  private readonly vscodeSessionAdapters = new WeakMap<Session, VscodeSessionLike>();
  private readonly browserContentsAdapters = new WeakMap<WebContents, BrowserWebContentsLike>();
  private readonly vscodeContentsAdapters = new WeakMap<WebContents, VscodeWebContentsLike>();
  /** A right-click in a browser view's page (main/contextMenu.ts). */
  onBrowserContextMenu?: (wc: WebContents, params: ContextMenuParams) => void;

  isManagedGuestSession(ses: Session): boolean {
    return this.managedBrowserSessions.has(ses) || this.managedVscodeSessions.has(ses);
  }

  adaptHostWindow(id: string, win: BrowserWindow): BrowserHostWindowLike & VscodeHostWindowLike {
    let adapted = this.windowAdapters.get(win);
    if (!adapted) {
      const rawViews = this.rawViews;
      adapted = {
        id,
        isDestroyed: () => win.isDestroyed(),
        getScaleFactor: () => (win.isDestroyed() || win.webContents.isDestroyed() ? 1 : win.webContents.getZoomFactor()),
        addChildView(view) {
          const raw = rawViews.get(view);
          if (raw && !win.isDestroyed()) win.contentView.addChildView(raw);
        },
        removeChildView(view) {
          const raw = rawViews.get(view);
          if (raw && !win.isDestroyed()) win.contentView.removeChildView(raw);
        },
        focusContents() {
          if (!win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.focus();
        },
        send(channel, payload) {
          if (!win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(channel, payload);
        },
      };
      this.windowAdapters.set(win, adapted);
    }
    return adapted;
  }

  getHostWindow(state: MainState, windowId: string): (BrowserHostWindowLike & VscodeHostWindowLike) | undefined {
    if (windowId === MAIN_WINDOW_ID) {
      return state.mainWindow && !state.mainWindow.isDestroyed() ? this.adaptHostWindow(MAIN_WINDOW_ID, state.mainWindow) : undefined;
    }
    if (!windowId.startsWith('detached:')) return undefined;
    const entry = state.detachedWindows.get(windowId.slice('detached:'.length));
    return entry && !entry.win.isDestroyed() ? this.adaptHostWindow(windowId, entry.win) : undefined;
  }

  lookupBrowserContents(wc: WebContents): BrowserWebContentsLike | undefined {
    return this.browserContentsAdapters.get(wc);
  }

  adaptBrowserContents(wc: WebContents): BrowserWebContentsLike {
    let adapted = this.browserContentsAdapters.get(wc);
    if (!adapted) {
      adapted = {
        isDestroyed: () => wc.isDestroyed(),
        isCurrentlyAudible: () => !wc.isDestroyed() && wc.isCurrentlyAudible(),
        isDevToolsOpened: () => !wc.isDestroyed() && wc.isDevToolsOpened(),
        debugger: wc.debugger,
        loadURL: (url) => wc.loadURL(url),
        getURL: () => (wc.isDestroyed() ? '' : wc.getURL()),
        getTitle: () => (wc.isDestroyed() ? '' : wc.getTitle()),
        canGoBack: () => !wc.isDestroyed() && wc.navigationHistory.canGoBack(),
        canGoForward: () => !wc.isDestroyed() && wc.navigationHistory.canGoForward(),
        goBack: () => {
          if (!wc.isDestroyed()) wc.navigationHistory.goBack();
        },
        goForward: () => {
          if (!wc.isDestroyed()) wc.navigationHistory.goForward();
        },
        reload: () => {
          if (!wc.isDestroyed()) wc.reload();
        },
        stop: () => {
          if (!wc.isDestroyed()) wc.stop();
        },
        focus: () => {
          if (!wc.isDestroyed()) wc.focus();
        },
        close: () => {
          if (!wc.isDestroyed()) wc.close();
        },
        setUserAgent: (ua) => {
          if (!wc.isDestroyed()) wc.setUserAgent(ua);
        },
        openDevTools: (opts) => {
          if (!wc.isDestroyed()) wc.openDevTools(opts);
        },
        findInPage: (text, opts) => (wc.isDestroyed() ? 0 : wc.findInPage(text, opts)),
        stopFindInPage: (action) => {
          if (!wc.isDestroyed()) wc.stopFindInPage(action);
        },
        executeJavaScriptInIsolatedWorld: (worldId, scripts, userGesture) =>
          wc.isDestroyed()
            ? Promise.reject(new Error('webContents destroyed'))
            : wc.executeJavaScriptInIsolatedWorld(
                worldId,
                scripts.map((s) => ({ code: s.code, ...(s.url ? { url: s.url } : {}) })),
                userGesture,
              ),
        setWindowOpenHandler: (handler) => wc.setWindowOpenHandler(handler),
        on: ((event: string, listener: (...args: unknown[]) => void) => {
          wc.on(event as never, listener as never);
        }) as BrowserWebContentsLike['on'],
        off: (event: string, listener: (...args: unknown[]) => void) => {
          wc.off(event as never, listener as never);
        },
      };
      this.browserContentsAdapters.set(wc, adapted);
      // Once per page: the shell's menu for its right-clicks.
      wc.on('context-menu', (_ev, params) => this.onBrowserContextMenu?.(wc, params));
    }
    return adapted;
  }

  adaptBrowserSession(ses: Session): BrowserSessionLike {
    this.managedBrowserSessions.add(ses);
    let adapted = this.browserSessionAdapters.get(ses);
    if (!adapted) {
      adapted = {
        getUserAgent: () => ses.getUserAgent(),
        setUserAgent: (ua) => ses.setUserAgent(ua),
        setPermissionRequestHandler: (handler) => ses.setPermissionRequestHandler(handler),
        setPermissionCheckHandler: (handler) => ses.setPermissionCheckHandler(handler),
        onHeadersReceived: (listener) => ses.webRequest.onHeadersReceived((details, callback) => listener(details, callback)),
        onWillDownload: (listener) => {
          ses.on('will-download', (_ev, item, wc) => listener(item, this.adaptBrowserContents(wc)));
        },
        fetch: (url, init) => ses.fetch(url, init),
        clearStorageData: () => ses.clearStorageData(),
        clearCache: () => ses.clearCache(),
      };
      this.browserSessionAdapters.set(ses, adapted);
    }
    return adapted;
  }

  adaptBrowserView(raw: WebContentsView): BrowserWebContentsViewLike {
    const wrapper: BrowserWebContentsViewLike = {
      webContents: this.adaptBrowserContents(raw.webContents),
      rawWebContents: raw.webContents,
      setBounds: (rect) => raw.setBounds(rect),
      setVisible: (visible) => raw.setVisible(visible),
      setBackgroundColor: (color) => raw.setBackgroundColor(color),
    };
    this.rawViews.set(wrapper, raw);
    return wrapper;
  }

  adaptVscodeContents(wc: WebContents): VscodeWebContentsLike {
    let adapted = this.vscodeContentsAdapters.get(wc);
    if (!adapted) {
      adapted = {
        isDestroyed: () => wc.isDestroyed(),
        isCurrentlyAudible: () => !wc.isDestroyed() && wc.isCurrentlyAudible(),
        isDevToolsOpened: () => !wc.isDestroyed() && wc.isDevToolsOpened(),
        debugger: wc.debugger,
        loadURL: (url) => wc.loadURL(url),
        getURL: () => (wc.isDestroyed() ? '' : wc.getURL()),
        focus: () => {
          if (!wc.isDestroyed()) wc.focus();
        },
        close: () => {
          if (!wc.isDestroyed()) wc.close();
        },
        setZoomFactor: (factor) => {
          if (!wc.isDestroyed()) wc.setZoomFactor(factor);
        },
        setWindowOpenHandler: (handler) => wc.setWindowOpenHandler(handler),
        on: ((event: string, listener: (...args: unknown[]) => void) => {
          wc.on(event as never, listener as never);
        }) as VscodeWebContentsLike['on'],
      };
      this.vscodeContentsAdapters.set(wc, adapted);
    }
    return adapted;
  }

  adaptVscodeSession(ses: Session): VscodeSessionLike {
    this.managedVscodeSessions.add(ses);
    let adapted = this.vscodeSessionAdapters.get(ses);
    if (!adapted) {
      adapted = {
        protocol: ses.protocol,
        fetch: (req, init) => ses.fetch(req, init),
        setPermissionRequestHandler: (handler) => ses.setPermissionRequestHandler(handler),
        setPermissionCheckHandler: (handler) => ses.setPermissionCheckHandler(handler),
        onWillDownload: (listener) => {
          ses.on('will-download', (_ev, item, wc) => listener(item, this.adaptVscodeContents(wc)));
        },
      };
      this.vscodeSessionAdapters.set(ses, adapted);
    }
    return adapted;
  }

  adaptVscodeView(raw: WebContentsView): VscodeWebContentsViewLike {
    const wrapper: VscodeWebContentsViewLike = {
      webContents: this.adaptVscodeContents(raw.webContents),
      setBounds: (rect) => raw.setBounds(rect),
      setVisible: (visible) => raw.setVisible(visible),
      setBackgroundColor: (color) => raw.setBackgroundColor(color),
    };
    this.rawViews.set(wrapper, raw);
    return wrapper;
  }
}
