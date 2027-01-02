// Electron WebContents, Session, BrowserWindow, and WebContentsView adapters
// bridging native Electron instances to BrowserHost and VscodeHost interfaces.
import type { BrowserWindow, ContextMenuParams, Session, WebContents, WebContentsView } from 'electron';
import type { BrowserHostWindowLike, BrowserSessionLike, BrowserWebContentsLike, BrowserWebContentsViewLike } from '../browserHost';
import type { VscodeHostWindowLike, VscodeSessionLike, VscodeWebContentsLike, VscodeWebContentsViewLike } from '../vscodeHost';
import { BrowserVibrancy } from '../browser/vibrancy';
import type { MainState } from './state';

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

  adaptHostWindow(id: string, win: BrowserWindow, opener?: BrowserWindow): BrowserHostWindowLike & VscodeHostWindowLike {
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
          if (win.isDestroyed()) return;
          if (opener) {
            if (!opener.isDestroyed()) opener.webContents.send(channel, payload, id);
          } else if (!win.webContents.isDestroyed()) win.webContents.send(channel, payload);
        },
      };
      this.windowAdapters.set(win, adapted);
    }
    return adapted;
  }

  getHostWindow(state: MainState, windowId: string): (BrowserHostWindowLike & VscodeHostWindowLike) | undefined {
    const win = state.windows.get(windowId)?.win;
    return win && !win.isDestroyed()
      ? this.adaptHostWindow(windowId, win, win === state.mainWindow ? undefined : state.mainWindow)
      : undefined;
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
        setProxiedOnly: (on) => {
          if (!wc.isDestroyed()) wc.setWebRTCIPHandlingPolicy(on ? 'disable_non_proxied_udp' : 'default');
        },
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
        onSendHeaders: (listener) =>
          ses.webRequest.onSendHeaders(({ url, resourceType, referrer, webContents: wc }) =>
            listener({ url, resourceType, referrer, ...(wc && !wc.isDestroyed() ? { webContents: this.adaptBrowserContents(wc) } : {}) }),
          ),
        onHeadersReceived: (listener) => ses.webRequest.onHeadersReceived((details, callback) => listener(details, callback)),
        onWillDownload: (listener) => {
          ses.on('will-download', (_ev, item, wc) => listener(item, this.adaptBrowserContents(wc)));
        },
        fetch: (url, init) => ses.fetch(url, init),
        clearStorageData: () => ses.clearStorageData(),
        clearCache: () => ses.clearCache(),
        setProxy: (config) => ses.setProxy(config),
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

  private readonly codeViews = new WeakSet<WebContents>();
  isVscodeView(wc: WebContents) {
    return this.codeViews.has(wc);
  }
  adaptVscodeView(raw: WebContentsView): VscodeWebContentsViewLike {
    this.codeViews.add(raw.webContents);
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
