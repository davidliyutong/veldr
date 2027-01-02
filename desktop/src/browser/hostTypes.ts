// Shared types, interfaces, and WebContentsView option builder for BrowserHost.
import type { BrowserProxy, ProxiedSession } from './proxy';
import type { WebPreferences, WindowOpenHandlerResponse } from 'electron';
import type { BrowserNavError, BrowserStopFindAction } from '@workspace/desktop-contract';
import type { ShellDiagnosticInput } from '../diagnostics';
import type { BrowserUserAgents } from '../policy';
import type { LifecycleWebContentsLike, NativeEntry, NativeView, NativeWindow, TimerScheduler, ViewLifecycleState } from '../viewLifecycle';
import type { FaviconCache, ProfileWhitelist } from '../webApps';

export const MAX_BROWSER_VIEWS_PER_WINDOW = 64;

export interface BrowserInputEventLike {
  readonly type: string;
  readonly key: string;
  readonly code: string;
  readonly meta: boolean;
  readonly control: boolean;
  readonly alt: boolean;
  readonly shift: boolean;
}

export interface BrowserRawInputEventLike {
  readonly type?: string;
}

export interface BrowserScriptSource {
  readonly code: string;
  readonly url?: string;
}

export type BrowserHostAutomationEvent =
  | { readonly kind: 'before_input'; readonly viewId: string; readonly inputType: string; readonly key: string; readonly code: string }
  | { readonly kind: 'input_event'; readonly viewId: string; readonly inputType: string }
  | { readonly kind: 'devtools_opened'; readonly viewId: string }
  | { readonly kind: 'view_destroyed'; readonly viewId: string };

export interface TrackedBrowserViewSummary {
  readonly windowId: string;
  readonly viewId: string;
  readonly url: string;
  readonly title: string;
  readonly profile?: string;
  readonly isApp: boolean;
  readonly state: ViewLifecycleState;
  readonly visible: boolean;
  readonly hasLiveView: boolean;
}

export interface TrackedBrowserViewHandle extends TrackedBrowserViewSummary {
  readonly webContents?: BrowserWebContentsLike;
  ensureUnfrozen(signal?: AbortSignal): Promise<void>;
}

export interface BrowserDownloadItemLike {
  once(event: 'done', listener: () => void): void;
}

export interface BrowserSessionLike extends ProxiedSession {
  getUserAgent(): string;
  setUserAgent(ua: string): void;
  setPermissionRequestHandler(handler: (contents: unknown, permission: string, callback: (granted: boolean) => void) => void): void;
  setPermissionCheckHandler(handler: (contents: unknown, permission: string) => boolean): void;
  /** Electron's `webRequest.onHeadersReceived` (documents get WEBAUTHN_DENY_POLICY). */
  onHeadersReceived?(
    listener: (
      details: { resourceType: string; responseHeaders?: Record<string, string[]> },
      callback: (res: { responseHeaders?: Record<string, string[]> }) => void,
    ) => void,
  ): void;
  /** Electron's `webRequest.onSendHeaders`: every request, of a page or a worker. */
  onSendHeaders?(
    listener: (details: { url: string; resourceType: string; referrer?: string; webContents?: BrowserWebContentsLike }) => void,
  ): void;
  onWillDownload(listener: (item: BrowserDownloadItemLike, webContents: BrowserWebContentsLike) => void): void;
  fetch(url: string, init?: RequestInit): Promise<Response>;
  clearStorageData(): Promise<void>;
  clearCache(): Promise<void>;
}

interface BrowserEvents {
  'will-navigate': [event: { preventDefault(): void }, url: string];
  'will-redirect': [event: { preventDefault(): void }, url: string];
  'will-prevent-unload': [event: { preventDefault(): void }];
  'did-start-loading': [];
  'did-stop-loading': [];
  'did-navigate': [event: unknown, url: string];
  'did-navigate-in-page': [event: unknown, url: string, isMainFrame: boolean];
  'page-title-updated': [event: unknown, title: string];
  'page-favicon-updated': [event: unknown, favicons: string[]];
  'did-fail-load': [event: unknown, errorCode: number, errorDescription: string, validatedURL: string, isMainFrame: boolean];
  'render-process-gone': [event: unknown, details: { reason: string; exitCode: number }];
  'before-input-event': [event: { preventDefault(): void }, input: BrowserInputEventLike];
  'input-event': [event: unknown, inputEvent: BrowserRawInputEventLike];
  focus: [];
  'found-in-page': [event: unknown, result: { activeMatchOrdinal: number; matches: number; finalUpdate: boolean }];
  'media-started-playing': [];
  'media-paused': [];
  'devtools-opened': [];
  'devtools-closed': [];
  destroyed: [];
}

export interface BrowserWebContentsLike extends LifecycleWebContentsLike {
  loadURL(url: string): Promise<void> | void;
  /** Keeps WebRTC from connecting around the proxy, or lets it connect freely. */
  setProxiedOnly?(on: boolean): void;
  getURL(): string;
  getTitle(): string;
  canGoBack(): boolean;
  canGoForward(): boolean;
  goBack(): void;
  goForward(): void;
  reload(): void;
  stop(): void;
  focus(): void;
  close(): void;
  setUserAgent(ua: string): void;
  openDevTools(options: { mode: 'detach' }): void;
  findInPage?(text: string, options?: { forward?: boolean; findNext?: boolean; matchCase?: boolean }): number;
  stopFindInPage?(action: BrowserStopFindAction): void;
  executeJavaScriptInIsolatedWorld?(worldId: number, scripts: ReadonlyArray<BrowserScriptSource>, userGesture?: boolean): Promise<unknown>;
  setWindowOpenHandler(handler: (details: { url: string; frameName: string; disposition: string }) => WindowOpenHandlerResponse): void;
  on<K extends keyof BrowserEvents>(event: K, listener: (...args: BrowserEvents[K]) => void): void;
  off?(event: string, listener: (...args: unknown[]) => void): void;
}

export interface BrowserWebContentsViewLike extends NativeView {
  readonly webContents: BrowserWebContentsLike;
  /** Underlying native `Electron.WebContents` handle, returned to Electron
   * callbacks such as `setWindowOpenHandler.createWindow` that require the
   * real native WebContents rather than a JS adapter. */
  readonly rawWebContents?: unknown;
}

export interface BrowserHostWindowLike extends NativeWindow<BrowserWebContentsViewLike> {
  focusContents(): void;
}

export interface CreateBrowserViewOptions {
  webPreferences: WebPreferences;
  /** Pre-created WebContents passed by Electron's `setWindowOpenHandler.createWindow`
   * so `window.opener` is preserved on popups. */
  adoptWebContents?: unknown;
  /** Electron-supplied `options.webPreferences` from `setWindowOpenHandler.createWindow`,
   * carrying internal popup opener linkage when `adoptWebContents` is absent. */
  openerWebPreferences?: WebPreferences;
}

/** Builds Electron `WebContentsView` constructor options for a native browser view:
 * - Adopts Electron's pre-created popup `WebContents` directly (`{ webContents }`)
 *   when present so `window.opener` is preserved without conflicting `webPreferences`.
 * - Otherwise merges any Electron-supplied `openerWebPreferences` beneath hardened
 *   `browserViewPreferences` (preserving internal popup opener linkage while
 *   guaranteeing hardened security flags win and no `preload` is ever attached). */
export function buildBrowserViewOptions(opts: CreateBrowserViewOptions): {
  webContents?: unknown;
  webPreferences?: WebPreferences;
} {
  if (opts.adoptWebContents) {
    return { webContents: opts.adoptWebContents };
  }
  if (opts.openerWebPreferences) {
    const merged: Record<string, unknown> = { ...opts.openerWebPreferences, ...opts.webPreferences };
    delete merged.preload;
    delete merged.preloadURL;
    return { webPreferences: merged as WebPreferences };
  }
  return { webPreferences: opts.webPreferences };
}

export interface BrowserHostDeps {
  /** The app's origin (`APP_ORIGIN`), refused as a browser destination. */
  origin: string;
  appName: string;
  appSlug: string;
  /** The user agents of browser sessions (policy.ts browserUserAgents of
   * Electron's own; the main process makes the standard one
   * `app.userAgentFallback`); without it they come from the first session's. */
  userAgents?: BrowserUserAgents;
  /** Whether documents get WEBAUTHN_DENY_POLICY (policy.ts blocksWebAuthn). */
  blockWebAuthn?: boolean;
  /** A Web App view's page gave a favicon (webAppIcons.ts adopts it when the
   * app has no detected icon). */
  onAppFavicon?: (app: string, dataUrl: string) => void;
  profiles: ProfileWhitelist;
  /** The hosts reached through a node. */
  proxy?: Pick<BrowserProxy, 'active' | 'attach' | 'ready'>;
  favicons: FaviconCache;
  getWindow(windowId: string): BrowserHostWindowLike | undefined;
  getSession(partition: string): BrowserSessionLike;
  createView(options: CreateBrowserViewOptions): BrowserWebContentsViewLike;
  /** Optional custom view id generator for popups (deterministic in tests). */
  nextPopupId?: () => string;
  /** Optional diagnostic sink for browser renderer crashes and load failures. */
  onDiagnostic?: (entry: ShellDiagnosticInput) => void;
  /** Optional human-presence sink notified on sub-view focus or input. */
  onUserActivity?: (windowId: string, kind: 'focus' | 'input') => void;
  now?: () => number;
  setTimer?: TimerScheduler;
}

export interface BrowserViewEntry extends NativeEntry<BrowserWebContentsViewLike> {
  url: string;
  readonly profile?: string;
  readonly partition: string;
  /** The Web App the view shows. */
  readonly app?: string;
  openerViewId?: string;
  isPopup: boolean;
  title: string;
  favicon: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  error?: BrowserNavError;
  /** Its session could not be given the proxy routes: `url` was not requested. */
  unrouted?: boolean;
  /** Being loaded again because its routes changed: the page may not object. */
  rerouting?: boolean;
  readonly mayPopup: () => boolean;
}
