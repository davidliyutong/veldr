// Native desktop browser host backed by Electron WebContentsView (PLAN.md §5.1, §5.3, §5.4):
// - Registry of WebContentsView keyed by (windowId, viewId), lazily created on first show.
// - Placement scaled by window zoom/scale factor (`place(viewId, rect | null)`).
// - Uniform session policy across `persist:browser` and whitelisted `persist:profile-<id>`
//   partitions (full screen and clipboard writes only, system DNS/proxy, default cert checks, no preload,
//   one User-Agent per session for every page, frame, redirect and request; WebAuthn refused
//   at once where Electron has no UI for it).
// - Lifecycle tiers shared via `viewLifecycle.ts`: hidden -> freeze after 2 min -> unload
//   after 15 min, max 3 unfrozen hidden tabs, App tabs unload only beyond 6 most recently
//   shown, exemptions for audio / DevTools / active downloads, immediate destroy on close.
// - Keyboard shortcut forwarding (up to 64 shortcuts per window) + Meta/Alt keyUp relay.
// - Detach reparenting across windows without reloading the page.
// - Popups via `setWindowOpenHandler` (`createWindow` + `outlivesOpener: true`, preserving
//   `window.opener`, inheriting opener's profile, `window.close()` refocuses opener, max 3/10s,
//   `safeWebUrl`, never grants port forwarding).
// - DevTools (`mode: 'detach'`) verified to belong to the calling window.
import type { WebPreferences, WindowOpenHandlerResponse } from 'electron';
import {
  CONTRACT_LIMITS,
  type BrowserCreateOptions,
  type BrowserFindInPageArgs,
  type BrowserFoundInPageEvent,
  type BrowserNavError,
  type BrowserNavState,
  type BrowserPopupClosed,
  type BrowserPopupOpen,
  type BrowserShortcutEvent,
  type BrowserStopFindAction,
  type BrowserStopFindInPageArgs,
  type BrowserViewResult,
  type ViewRect,
} from '../../web/src/host/contract';
import { strokeOf } from '../../web/src/keys';
import { channels } from './bridge';
import {
  allowGuestPermission,
  BROWSER_PARTITION,
  browserUserAgents,
  browserViewPreferences,
  DEFAULT_BROWSER_USER_AGENT_MODE,
  PROFILE_PARTITION_PREFIX,
  popupGate,
  safeWebUrl,
  withWebAuthnDenied,
  type BrowserUserAgentMode,
  type BrowserUserAgents,
} from './policy';
import {
  freezeWebContents,
  LifecycleScheduler,
  scaleBounds,
  unfreezeWebContents,
  type LifecycleItem,
  type LifecycleWebContentsLike,
  type TimerScheduler,
  type ViewLifecycleState,
} from './viewLifecycle';
import { FaviconCache, ProfileWhitelist } from './webApps';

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
  ensureUnfrozen(): Promise<void>;
}

export interface BrowserDownloadItemLike {
  once(event: 'done', listener: () => void): void;
}

export interface BrowserSessionLike {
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
  onWillDownload(listener: (item: BrowserDownloadItemLike, webContents: BrowserWebContentsLike) => void): void;
  fetch(url: string, init?: RequestInit): Promise<Response>;
  clearStorageData(): Promise<void>;
  clearCache(): Promise<void>;
}

export interface BrowserWebContentsLike extends LifecycleWebContentsLike {
  loadURL(url: string): Promise<void> | void;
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
  on(event: 'will-navigate', listener: (event: { preventDefault(): void }, url: string) => void): void;
  on(event: 'will-redirect', listener: (event: { preventDefault(): void }, url: string) => void): void;
  on(event: 'did-start-loading', listener: () => void): void;
  on(event: 'did-stop-loading', listener: () => void): void;
  on(event: 'did-navigate', listener: (event: unknown, url: string) => void): void;
  on(event: 'did-navigate-in-page', listener: (event: unknown, url: string, isMainFrame: boolean) => void): void;
  on(event: 'page-title-updated', listener: (event: unknown, title: string) => void): void;
  on(event: 'page-favicon-updated', listener: (event: unknown, favicons: string[]) => void): void;
  on(
    event: 'did-fail-load',
    listener: (event: unknown, errorCode: number, errorDescription: string, validatedURL: string, isMainFrame: boolean) => void,
  ): void;
  on(event: 'before-input-event', listener: (event: { preventDefault(): void }, input: BrowserInputEventLike) => void): void;
  on(event: 'input-event', listener: (event: unknown, inputEvent: BrowserRawInputEventLike) => void): void;
  on(event: 'focus', listener: () => void): void;
  on(
    event: 'found-in-page',
    listener: (event: unknown, result: { activeMatchOrdinal: number; matches: number; finalUpdate: boolean }) => void,
  ): void;
  on(event: 'media-started-playing', listener: () => void): void;
  on(event: 'media-paused', listener: () => void): void;
  on(event: 'devtools-opened', listener: () => void): void;
  on(event: 'devtools-closed', listener: () => void): void;
  on(event: 'destroyed', listener: () => void): void;
  off?(event: string, listener: (...args: unknown[]) => void): void;
}

export interface BrowserWebContentsViewLike {
  readonly webContents: BrowserWebContentsLike;
  /** Underlying native `Electron.WebContents` handle, returned to Electron
   * callbacks such as `setWindowOpenHandler.createWindow` that require the
   * real native WebContents rather than a JS adapter. */
  readonly rawWebContents?: unknown;
  setBounds(rect: ViewRect): void;
  setVisible(visible: boolean): void;
}

export interface BrowserHostWindowLike {
  readonly id: string;
  isDestroyed(): boolean;
  getScaleFactor(): number;
  addChildView(view: BrowserWebContentsViewLike): void;
  removeChildView(view: BrowserWebContentsViewLike): void;
  focusContents(): void;
  send(channel: string, payload: unknown): void;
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
  favicons: FaviconCache;
  getWindow(windowId: string): BrowserHostWindowLike | undefined;
  getSession(partition: string): BrowserSessionLike;
  createView(options: CreateBrowserViewOptions): BrowserWebContentsViewLike;
  /** Optional custom view id generator for popups (deterministic in tests). */
  nextPopupId?: () => string;
  now?: () => number;
  setTimer?: TimerScheduler;
}

interface BrowserViewEntry {
  windowId: string;
  readonly viewId: string;
  url: string;
  readonly profile?: string;
  readonly partition: string;
  readonly isApp: boolean;
  /** The Web App the view shows. */
  readonly app?: string;
  openerViewId?: string;
  isPopup: boolean;
  view?: BrowserWebContentsViewLike;
  state: ViewLifecycleState;
  visible: boolean;
  hiddenAt: number | undefined;
  lastShownAt: number;
  title: string;
  favicon: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  error?: BrowserNavError;
  playingAudio: boolean;
  devtoolsOpen: boolean;
  activeDownloads: number;
  /** True while intentionally unloading or destroying so `destroyed` handler doesn't treat it as window.close(). */
  tearingDown: boolean;
  readonly mayPopup: () => boolean;
}

const regKey = (windowId: string, viewId: string) => `${windowId}\0${viewId}`;

/** Manages native browser WebContentsViews across the main and detached windows. */
export class BrowserHost {
  /** Registry keyed by `(windowId, viewId)`. */
  private readonly registry = new Map<string, BrowserViewEntry>();
  /** Fast lookup by `viewId` across windows (enforces global uniqueness & reparenting). */
  private readonly byViewId = new Map<string, BrowserViewEntry>();
  /** Fast lookup from live `webContents` to its entry (for session download tracking). */
  private readonly byWebContents = new WeakMap<BrowserWebContentsLike, BrowserViewEntry>();
  /** Per-window app shortcuts intercepted from `before-input-event` (max 64). */
  private readonly shortcuts = new Map<string, Set<string>>();
  /** Browser sessions already hardened with uniform policy (idempotent). */
  private readonly configuredSessions = new WeakSet<BrowserSessionLike>();
  /** The user agent mode each configured session has. */
  private readonly sessionModes = new WeakMap<BrowserSessionLike, BrowserUserAgentMode>();
  /** The user agents of browser sessions (deps.userAgents, or the first session's). */
  private userAgents?: BrowserUserAgents;
  /** Partition -> Session instances created during this process (for cleanup/isManagedSession). */
  private readonly sessionsByPartition = new Map<string, BrowserSessionLike>();
  /** Views with an active agent CDP automation operation (exempt from background freeze). */
  private readonly automationActive = new Set<string>();
  /** Observers notified of tracked view input, DevTools, and destruction events (for P9 takeover). */
  private readonly automationListeners = new Set<(ev: BrowserHostAutomationEvent) => void>();
  private readonly now: () => number;
  private readonly scheduler: LifecycleScheduler;
  private popupSeq = 0;

  constructor(private readonly deps: BrowserHostDeps) {
    this.now = deps.now ?? Date.now;
    this.scheduler = new LifecycleScheduler(() => this.lifecycleItems(), this.now, deps.setTimer);
  }

  /** Whether `session` is a browser partition managed by this host (`persist:browser`
   * or a whitelisted `persist:profile-*`). */
  isManagedSession(session: unknown): boolean {
    if (!session || typeof session !== 'object') return false;
    return this.configuredSessions.has(session as BrowserSessionLike);
  }

  /** Ensures the session for `partition` has the uniform browser policy installed
   * (GUEST_PERMISSIONS only: full screen and clipboard writes, never reads; the
   * partition's one User-Agent, WebAuthn refused
   * where Electron has no UI, download tracking, no preload, system DNS/proxy &
   * default Chromium certs). */
  configureSession(partition: string): BrowserSessionLike {
    const ses = this.deps.getSession(partition);
    this.sessionsByPartition.set(partition, ses);
    if (this.configuredSessions.has(ses)) return ses;
    this.configuredSessions.add(ses);

    ses.setPermissionRequestHandler((_contents, permission, callback) => {
      callback(allowGuestPermission(permission));
    });
    ses.setPermissionCheckHandler((_contents, permission) => allowGuestPermission(permission));

    // One user agent for the session: every view created in it takes it (Electron
    // copies the session's to each new WebContents), so its pages, frames,
    // redirects and requests all say the same; nothing is switched per address.
    const mode = this.partitionMode(partition);
    this.userAgents ??= this.deps.userAgents ?? browserUserAgents(ses.getUserAgent(), this.deps.appName, this.deps.appSlug);
    this.sessionModes.set(ses, mode);
    ses.setUserAgent(this.userAgents[mode]);

    if (this.deps.blockWebAuthn) {
      ses.onHeadersReceived?.((details, callback) => {
        if (details.resourceType !== 'mainFrame' && details.resourceType !== 'subFrame') return callback({});
        callback({ responseHeaders: withWebAuthnDenied(details.responseHeaders) });
      });
    }

    ses.onWillDownload((item, wc) => {
      const entry = this.byWebContents.get(wc);
      if (!entry) return;
      entry.activeDownloads++;
      if (entry.state === 'frozen') void this.unfreezeEntry(entry);
      item.once('done', () => {
        entry.activeDownloads = Math.max(0, entry.activeDownloads - 1);
        this.scheduler.sweep();
      });
    });

    return ses;
  }

  /** The user agent mode of a partition: the Default one's is always
   * DEFAULT_BROWSER_USER_AGENT_MODE, a named profile's what its Web Apps ask for. */
  private partitionMode(partition: string): BrowserUserAgentMode {
    if (partition === BROWSER_PARTITION || !partition.startsWith(PROFILE_PARTITION_PREFIX)) return DEFAULT_BROWSER_USER_AGENT_MODE;
    return this.deps.profiles.userAgentMode(partition.slice(PROFILE_PARTITION_PREFIX.length));
  }

  /** The user agent of sessions in `mode` (once a session is configured). */
  userAgentFor(mode: BrowserUserAgentMode): string | undefined {
    return this.userAgents?.[mode];
  }

  /** Applies the profiles' user agents after a whitelist sync (a Web App's
   * option changed): a session whose mode changed gets the new one, and so do
   * its live views, from their next navigation (a page shown keeps the one it
   * loaded with for all its requests). Popups keep the app-wide one. */
  applyUserAgentModes(): void {
    if (!this.userAgents) return;
    for (const [partition, ses] of this.sessionsByPartition) {
      if (!this.configuredSessions.has(ses)) continue;
      const mode = this.partitionMode(partition);
      if (this.sessionModes.get(ses) === mode) continue;
      this.sessionModes.set(ses, mode);
      const ua = this.userAgents[mode];
      ses.setUserAgent(ua);
      for (const entry of this.byViewId.values()) {
        if (entry.partition !== partition || entry.isPopup) continue;
        const wc = entry.view?.webContents;
        if (wc && !wc.isDestroyed()) wc.setUserAgent(ua);
      }
    }
  }

  /** Destroys all live views in `profileId` and clears its Electron session
   * storage & cache (called when a profile is deleted). */
  async clearProfile(profileId: string): Promise<void> {
    const toDestroy: BrowserViewEntry[] = [];
    for (const entry of this.byViewId.values()) {
      if (entry.profile === profileId) toDestroy.push(entry);
    }
    for (const entry of toDestroy) this.destroyEntry(entry);

    const part = `persist:profile-${profileId}`;
    const ses = this.sessionsByPartition.get(part);
    this.sessionsByPartition.delete(part);
    if (ses) {
      try {
        await ses.clearStorageData();
      } catch {
        // ignore if session already torn down
      }
      try {
        await ses.clearCache();
      } catch {
        // ignore
      }
    }
  }

  /** Registers a native browser view for `(windowId, viewId)` without instantiating
   * the underlying WebContentsView until its first non-null `place`. */
  create(windowId: string, opts: BrowserCreateOptions): BrowserViewResult {
    const win = this.deps.getWindow(windowId);
    if (!win || win.isDestroyed()) return { ok: false, error: 'window_closed' };
    if (!safeWebUrl(opts.url, this.deps.origin)) return { ok: false, error: 'invalid_url' };

    const part = this.deps.profiles.resolve(opts.profile);
    if (!part.ok) return { ok: false, error: part.error };

    const existing = this.byViewId.get(opts.viewId);
    if (existing) {
      // If the same viewId is already registered in this window (e.g. a popup
      // created by window.open or re-registering the same profile), update URL if needed.
      if (existing.windowId === windowId && existing.partition === part.partition) {
        if (!existing.isPopup && existing.url !== opts.url) {
          existing.url = opts.url;
          if (existing.view && !existing.view.webContents.isDestroyed()) {
            this.loadEntryUrl(existing, opts.url);
          }
        }
        return { ok: true };
      }
      // Profile changed on the same viewId in this window: destroy old view cleanly first.
      if (existing.windowId === windowId) {
        this.destroyEntry(existing);
      } else {
        return { ok: false, error: 'not_found' };
      }
    }

    if (this.countForWindow(windowId) >= MAX_BROWSER_VIEWS_PER_WINDOW) {
      return { ok: false, error: 'limit_reached' };
    }

    const entry: BrowserViewEntry = {
      windowId,
      viewId: opts.viewId,
      url: opts.url,
      profile: part.profile,
      partition: part.partition,
      isApp: opts.isApp === true,
      ...(opts.isApp === true && opts.app ? { app: opts.app } : {}),
      isPopup: false,
      state: 'lazy',
      visible: false,
      hiddenAt: undefined,
      lastShownAt: 0,
      title: '',
      favicon: '',
      loading: false,
      canGoBack: false,
      canGoForward: false,
      playingAudio: false,
      devtoolsOpen: false,
      activeDownloads: 0,
      tearingDown: false,
      mayPopup: popupGate(this.now),
    };
    this.registry.set(regKey(windowId, opts.viewId), entry);
    this.byViewId.set(opts.viewId, entry);
    return { ok: true };
  }

  /** Positions or hides `(windowId, viewId)`. Lazily instantiates (or reloads an
   * unloaded) WebContentsView on first non-null rect with positive dimensions. */
  place(windowId: string, viewId: string, rect: ViewRect | null): boolean {
    const entry = this.registry.get(regKey(windowId, viewId));
    if (!entry) return false;
    const win = this.deps.getWindow(windowId);
    if (!win || win.isDestroyed()) return false;

    const show = rect !== null && rect.width > 0 && rect.height > 0;
    if (!show) {
      if (entry.view && !entry.view.webContents.isDestroyed()) {
        entry.view.setVisible(false);
      }
      if (entry.visible) {
        entry.visible = false;
        entry.hiddenAt = this.now();
        this.scheduler.sweep();
      } else if (entry.state === 'loaded' && entry.hiddenAt === undefined) {
        entry.hiddenAt = this.now();
        this.scheduler.sweep();
      }
      return true;
    }

    // Re-check profile whitelist before materializing a lazy or unloaded view.
    if (!entry.view || entry.view.webContents.isDestroyed()) {
      const check = this.deps.profiles.resolve(entry.profile);
      if (!check.ok) return false;
      this.materialize(entry, win);
    }
    if (!entry.view) return false;

    if (entry.state === 'frozen') void this.unfreezeEntry(entry);
    entry.visible = true;
    entry.hiddenAt = undefined;
    entry.lastShownAt = this.now();
    const scaled = scaleBounds(rect, win.getScaleFactor());
    entry.view.setBounds(scaled);
    entry.view.setVisible(true);
    this.scheduler.sweep();
    return true;
  }

  /** Navigates an owned browser view to a validated http(s) URL. */
  navigate(windowId: string, viewId: string, url: string): BrowserViewResult {
    const entry = this.registry.get(regKey(windowId, viewId));
    if (!entry) return { ok: false, error: 'not_found' };
    if (!safeWebUrl(url, this.deps.origin)) return { ok: false, error: 'invalid_url' };
    entry.url = url;
    entry.error = undefined;
    if (entry.view && !entry.view.webContents.isDestroyed()) {
      if (entry.state === 'frozen') void this.unfreezeEntry(entry);
      this.loadEntryUrl(entry, url);
    }
    return { ok: true };
  }

  goBack(windowId: string, viewId: string): boolean {
    const wc = this.liveContents(windowId, viewId);
    if (!wc || !wc.canGoBack()) return false;
    wc.goBack();
    return true;
  }

  goForward(windowId: string, viewId: string): boolean {
    const wc = this.liveContents(windowId, viewId);
    if (!wc || !wc.canGoForward()) return false;
    wc.goForward();
    return true;
  }

  reload(windowId: string, viewId: string): boolean {
    const entry = this.registry.get(regKey(windowId, viewId));
    if (!entry) return false;
    const wc = this.liveContents(windowId, viewId);
    if (!wc) return false;
    if (entry.state === 'frozen') void this.unfreezeEntry(entry);
    wc.reload();
    return true;
  }

  stop(windowId: string, viewId: string): boolean {
    const wc = this.liveContents(windowId, viewId);
    if (!wc) return false;
    wc.stop();
    return true;
  }

  focus(windowId: string, viewId: string): boolean {
    const entry = this.registry.get(regKey(windowId, viewId));
    if (!entry || !entry.visible) return false;
    const wc = this.liveContents(windowId, viewId);
    if (!wc) return false;
    if (entry.state === 'frozen') void this.unfreezeEntry(entry);
    wc.focus();
    return true;
  }

  /** Runs Chromium's native find-in-page on a tracked view owned by `windowId`. */
  findInPage(windowId: string, args: BrowserFindInPageArgs): boolean {
    const entry = this.registry.get(regKey(windowId, args.viewId));
    if (!entry) return false;
    const wc = this.liveContents(windowId, args.viewId);
    if (!wc || typeof wc.findInPage !== 'function') return false;
    if (!args.text || args.text.length > CONTRACT_LIMITS.maxFindTextLen) return false;
    if (entry.state === 'frozen') void this.unfreezeEntry(entry);
    wc.findInPage(args.text, {
      ...(args.forward !== undefined ? { forward: args.forward } : {}),
      ...(args.findNext !== undefined ? { findNext: args.findNext } : {}),
      ...(args.matchCase !== undefined ? { matchCase: args.matchCase } : {}),
    });
    return true;
  }

  /** Stops an active find-in-page session on a tracked view owned by `windowId`. */
  stopFindInPage(windowId: string, args: BrowserStopFindInPageArgs): boolean {
    const entry = this.registry.get(regKey(windowId, args.viewId));
    if (!entry) return false;
    const wc = this.liveContents(windowId, args.viewId);
    if (!wc || typeof wc.stopFindInPage !== 'function') return false;
    wc.stopFindInPage(args.action ?? 'clearSelection');
    return true;
  }

  /** Opens detached DevTools ONLY after verifying `viewId` belongs to `callerWindowId`. */
  openDevTools(callerWindowId: string, viewId: string): boolean {
    const entry = this.registry.get(regKey(callerWindowId, viewId));
    if (!entry || !entry.view || entry.view.webContents.isDestroyed()) return false;
    if (entry.state === 'frozen') void this.unfreezeEntry(entry);
    entry.devtoolsOpen = true;
    entry.view.webContents.openDevTools({ mode: 'detach' });
    this.scheduler.sweep();
    return true;
  }

  /** Stores up to 64 canonical app shortcut strokes for `windowId`. */
  setShortcuts(windowId: string, list: readonly string[]): void {
    const next = new Set<string>();
    for (const s of list.slice(0, CONTRACT_LIMITS.maxBrowserShortcuts)) {
      if (typeof s === 'string' && s.length > 0) next.add(s);
    }
    this.shortcuts.set(windowId, next);
  }

  /** Moves an existing view to `targetWindowId` without reloading its WebContents.
   * Caller must be either the current owning window or the destination window. */
  reparent(callerWindowId: string, viewId: string, targetWindowId: string): boolean {
    const entry = this.byViewId.get(viewId);
    if (!entry) return false;
    if (entry.windowId !== callerWindowId && targetWindowId !== callerWindowId) return false;
    const targetWin = this.deps.getWindow(targetWindowId);
    if (!targetWin || targetWin.isDestroyed()) return false;
    if (entry.windowId === targetWindowId) return true;

    const oldWindowId = entry.windowId;
    const oldWin = this.deps.getWindow(oldWindowId);
    if (entry.view && !entry.view.webContents.isDestroyed()) {
      entry.view.setVisible(false);
      if (oldWin && !oldWin.isDestroyed()) oldWin.removeChildView(entry.view);
      targetWin.addChildView(entry.view);
      entry.view.setVisible(false);
    }

    this.registry.delete(regKey(oldWindowId, viewId));
    entry.windowId = targetWindowId;
    entry.visible = false;
    entry.hiddenAt = entry.state === 'loaded' || entry.state === 'frozen' ? this.now() : undefined;
    this.registry.set(regKey(targetWindowId, viewId), entry);
    this.pushNavState(entry);
    this.scheduler.sweep();
    return true;
  }

  /** Destroys `(windowId, viewId)` immediately (tab close, workspace delete). */
  destroy(windowId: string, viewId: string): boolean {
    const entry = this.registry.get(regKey(windowId, viewId));
    if (!entry) return false;
    this.destroyEntry(entry);
    this.scheduler.sweep();
    return true;
  }

  /** Explicitly closes a popup view and returns focus to its opener if still open. */
  closePopup(windowId: string, viewId: string): boolean {
    const entry = this.registry.get(regKey(windowId, viewId));
    if (!entry) return false;
    const openerId = entry.openerViewId;
    const ownerWindowId = entry.windowId;
    this.destroyEntry(entry);
    this.refocusOpener(ownerWindowId, openerId);
    this.scheduler.sweep();
    return true;
  }

  /** Immediately destroys every view owned by `windowId` and forgets its shortcuts. */
  destroyWindow(windowId: string): void {
    this.shortcuts.delete(windowId);
    const owned: BrowserViewEntry[] = [];
    for (const entry of this.byViewId.values()) {
      if (entry.windowId === windowId) owned.push(entry);
    }
    for (const entry of owned) this.destroyEntry(entry);
    this.scheduler.sweep();
  }

  /** Runs a lifecycle sweep now (exposed for deterministic unit testing). */
  sweepLifecycle() {
    return this.scheduler.sweep();
  }

  /** Lists every browser view tracked by this host across all windows. */
  listViews(): TrackedBrowserViewSummary[] {
    const out: TrackedBrowserViewSummary[] = [];
    for (const e of this.byViewId.values()) {
      const live = Boolean(e.view && !e.view.webContents.isDestroyed());
      const url = (live ? e.view!.webContents.getURL() : '') || e.url;
      const title = (live ? e.view!.webContents.getTitle() : '') || e.title;
      out.push({
        windowId: e.windowId,
        viewId: e.viewId,
        url,
        title,
        ...(e.profile ? { profile: e.profile } : {}),
        isApp: e.isApp,
        state: e.state,
        visible: e.visible,
        hasLiveView: live,
      });
    }
    return out;
  }

  /** Returns a handle to a view tracked by this host, or undefined for untracked views. */
  getTrackedView(viewId: string): TrackedBrowserViewHandle | undefined {
    const e = this.byViewId.get(viewId);
    if (!e) return undefined;
    const wc = e.view && !e.view.webContents.isDestroyed() ? e.view.webContents : undefined;
    const url = (wc ? wc.getURL() : '') || e.url;
    const title = (wc ? wc.getTitle() : '') || e.title;
    return {
      windowId: e.windowId,
      viewId: e.viewId,
      url,
      title,
      ...(e.profile ? { profile: e.profile } : {}),
      isApp: e.isApp,
      state: e.state,
      visible: e.visible,
      hasLiveView: Boolean(wc),
      webContents: wc,
      ensureUnfrozen: async () => {
        if (this.byViewId.get(viewId) === e && e.state === 'frozen') {
          await this.unfreezeEntry(e);
        }
      },
    };
  }

  /** Subscribes to tracked-view user input, DevTools, and teardown events for CDP takeover. */
  onAutomationEvent(listener: (ev: BrowserHostAutomationEvent) => void): () => void {
    this.automationListeners.add(listener);
    return () => {
      this.automationListeners.delete(listener);
    };
  }

  /** Marks a view as actively running a CDP operation so background lifecycle sweeps skip freezing it. */
  setAutomationActive(viewId: string, active: boolean): void {
    if (active) this.automationActive.add(viewId);
    else this.automationActive.delete(viewId);
    if (!active) this.scheduler.sweep();
  }

  private emitAutomation(ev: BrowserHostAutomationEvent): void {
    for (const fn of [...this.automationListeners]) {
      try {
        fn(ev);
      } catch {
        // observer errors never disrupt browser host lifecycle
      }
    }
  }

  /** Snapshot of a view's state (for tests and diagnostics). */
  inspect(viewId: string):
    | {
        windowId: string;
        viewId: string;
        url: string;
        profile?: string;
        partition: string;
        isApp: boolean;
        isPopup: boolean;
        openerViewId?: string;
        state: ViewLifecycleState;
        visible: boolean;
        hasLiveView: boolean;
      }
    | undefined {
    const e = this.byViewId.get(viewId);
    if (!e) return undefined;
    return {
      windowId: e.windowId,
      viewId: e.viewId,
      url: e.url,
      profile: e.profile,
      partition: e.partition,
      isApp: e.isApp,
      isPopup: e.isPopup,
      openerViewId: e.openerViewId,
      state: e.state,
      visible: e.visible,
      hasLiveView: Boolean(e.view && !e.view.webContents.isDestroyed()),
    };
  }

  dispose(): void {
    this.scheduler.dispose();
    for (const entry of [...this.byViewId.values()]) this.destroyEntry(entry);
    this.shortcuts.clear();
  }

  private countForWindow(windowId: string): number {
    let n = 0;
    for (const e of this.byViewId.values()) if (e.windowId === windowId) n++;
    return n;
  }

  private liveContents(windowId: string, viewId: string): BrowserWebContentsLike | undefined {
    const entry = this.registry.get(regKey(windowId, viewId));
    if (!entry?.view || entry.view.webContents.isDestroyed()) return undefined;
    return entry.view.webContents;
  }

  private materialize(
    entry: BrowserViewEntry,
    win: BrowserHostWindowLike,
    popup?: { adoptWebContents?: unknown; openerWebPreferences?: WebPreferences },
  ): BrowserWebContentsViewLike {
    this.configureSession(entry.partition);
    const prefs = browserViewPreferences(entry.partition);
    const view = this.deps.createView({
      webPreferences: prefs,
      ...(popup?.adoptWebContents !== undefined ? { adoptWebContents: popup.adoptWebContents } : {}),
      ...(popup?.openerWebPreferences !== undefined ? { openerWebPreferences: popup.openerWebPreferences } : {}),
    });
    entry.view = view;
    entry.state = 'loaded';
    entry.tearingDown = false;
    this.byWebContents.set(view.webContents, entry);
    this.wireWebContents(entry, view.webContents);
    win.addChildView(view);
    view.setVisible(false);
    // For popups created via `setWindowOpenHandler.createWindow`, Chromium performs
    // the `window.open` navigation on the returned WebContents itself.
    if (!popup) {
      this.loadEntryUrl(entry, entry.url);
    }
    return view;
  }

  private loadEntryUrl(entry: BrowserViewEntry, url: string): void {
    const wc = entry.view?.webContents;
    if (!wc || wc.isDestroyed()) return;
    void Promise.resolve(wc.loadURL(url)).catch(() => {});
  }

  private wireWebContents(entry: BrowserViewEntry, wc: BrowserWebContentsLike): void {
    wc.on('will-navigate', (event, url) => {
      if (!safeWebUrl(url, this.deps.origin)) event.preventDefault();
    });

    wc.on('will-redirect', (event, url) => {
      if (!safeWebUrl(url, this.deps.origin)) event.preventDefault();
    });

    wc.on('did-start-loading', () => {
      entry.loading = true;
      this.pushNavState(entry);
    });

    wc.on('did-stop-loading', () => {
      entry.loading = false;
      this.syncNavSnapshot(entry, wc);
      this.pushNavState(entry);
    });

    wc.on('did-navigate', (_event, url) => {
      entry.url = url;
      entry.error = undefined;
      this.syncNavSnapshot(entry, wc);
      this.pushNavState(entry);
    });

    wc.on('did-navigate-in-page', (_event, url, isMainFrame) => {
      if (isMainFrame === false) return;
      entry.url = url;
      this.syncNavSnapshot(entry, wc);
      this.pushNavState(entry);
    });

    wc.on('page-title-updated', (_event, title) => {
      entry.title = String(title ?? '').slice(0, CONTRACT_LIMITS.maxNavTitleLen);
      this.pushNavState(entry);
    });

    wc.on('page-favicon-updated', (_event, favicons) => {
      if (!Array.isArray(favicons) || favicons.length === 0) return;
      const first = favicons.find((u) => typeof u === 'string' && u.length > 0);
      if (!first) return;
      const ses = this.sessionsByPartition.get(entry.partition) ?? this.deps.getSession(entry.partition);
      void this.deps.favicons
        .capture(first, (url, signal) => ses.fetch(url, { signal }), this.deps.origin)
        .then((dataUrl) => {
          if (!dataUrl || this.byViewId.get(entry.viewId) !== entry) return;
          if (entry.app) this.deps.onAppFavicon?.(entry.app, dataUrl);
          if (entry.favicon !== dataUrl) {
            entry.favicon = dataUrl;
            this.pushNavState(entry);
          }
        })
        .catch(() => {});
    });

    wc.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      // -3 (ERR_ABORTED) is a load cancelled by a newer navigation.
      if (isMainFrame === false || errorCode === -3) return;
      entry.loading = false;
      entry.error = {
        code: Number.isInteger(errorCode) ? errorCode : undefined,
        text: String(errorDescription || errorCode).slice(0, CONTRACT_LIMITS.maxNavErrorTextLen),
        url: typeof validatedURL === 'string' ? validatedURL.slice(0, CONTRACT_LIMITS.maxWebUrlLen) : undefined,
      };
      this.pushNavState(entry);
    });

    wc.on('before-input-event', (event, input) => {
      this.emitAutomation({
        kind: 'before_input',
        viewId: entry.viewId,
        inputType: input.type,
        key: input.key,
        code: input.code,
      });
      const win = this.deps.getWindow(entry.windowId);
      if (!win || win.isDestroyed()) return;
      if (input.type === 'keyUp' && (input.key === 'Meta' || input.key === 'Alt')) {
        win.send(channels.browserKeyUp, input.key);
        return;
      }
      if (input.type !== 'keyDown') return;
      const registered = this.shortcuts.get(entry.windowId);
      if (!registered || registered.size === 0) return;
      const stroke = strokeOf({
        key: input.key,
        code: input.code,
        metaKey: input.meta,
        ctrlKey: input.control,
        altKey: input.alt,
        shiftKey: input.shift,
      });
      if (!stroke || !registered.has(stroke)) return;
      event.preventDefault();
      win.focusContents();
      const payload: BrowserShortcutEvent = {
        viewId: entry.viewId,
        stroke,
        key: input.key.slice(0, CONTRACT_LIMITS.maxShortcutKeyLen),
        code: input.code.slice(0, CONTRACT_LIMITS.maxShortcutKeyLen),
        meta: input.meta,
        ctrl: input.control,
        alt: input.alt,
        shift: input.shift,
      };
      win.send(channels.browserShortcut, payload);
    });

    wc.on('input-event', (_event, inputEvent) => {
      this.emitAutomation({
        kind: 'input_event',
        viewId: entry.viewId,
        inputType: typeof inputEvent?.type === 'string' ? inputEvent.type : '',
      });
    });

    wc.on('focus', () => {
      const win = this.deps.getWindow(entry.windowId);
      if (win && !win.isDestroyed()) {
        win.send(channels.browserViewFocus, { viewId: entry.viewId });
      }
    });

    wc.on('found-in-page', (_event, result) => {
      const win = this.deps.getWindow(entry.windowId);
      if (!win || win.isDestroyed() || !result) return;
      const clamp = (n: number) => (Number.isFinite(n) ? Math.max(0, Math.min(CONTRACT_LIMITS.maxFindMatches, Math.trunc(n))) : 0);
      const payload: BrowserFoundInPageEvent = {
        viewId: entry.viewId,
        activeMatchOrdinal: clamp(result.activeMatchOrdinal),
        matches: clamp(result.matches),
        finalUpdate: Boolean(result.finalUpdate),
      };
      win.send(channels.browserFoundInPage, payload);
    });

    wc.on('media-started-playing', () => {
      entry.playingAudio = true;
      if (entry.state === 'frozen') void this.unfreezeEntry(entry);
    });

    wc.on('media-paused', () => {
      entry.playingAudio = false;
      this.scheduler.sweep();
    });

    wc.on('devtools-opened', () => {
      entry.devtoolsOpen = true;
      if (entry.state === 'frozen') void this.unfreezeEntry(entry);
      this.emitAutomation({ kind: 'devtools_opened', viewId: entry.viewId });
    });

    wc.on('devtools-closed', () => {
      entry.devtoolsOpen = false;
      this.scheduler.sweep();
    });

    wc.on('destroyed', () => {
      if (entry.tearingDown) return;
      // Guest closed itself (e.g. popup calling window.close()): remove from
      // registry, notify host window to close the tab, and refocus opener.
      const ownerWindowId = entry.windowId;
      const openerId = entry.openerViewId;
      const wasPopup = entry.isPopup;
      this.cleanupEntryState(entry, false);
      if (wasPopup) {
        this.refocusOpener(ownerWindowId, openerId);
        const win = this.deps.getWindow(ownerWindowId);
        if (win && !win.isDestroyed()) {
          const payload: BrowserPopupClosed = openerId ? { viewId: entry.viewId, openerViewId: openerId } : { viewId: entry.viewId };
          win.send(channels.browserPopupClosed, payload);
        }
      }
      this.scheduler.sweep();
    });

    wc.setWindowOpenHandler(({ url }) => {
      if (!safeWebUrl(url, this.deps.origin)) return { action: 'deny' };
      const win = this.deps.getWindow(entry.windowId);
      if (!win || win.isDestroyed()) return { action: 'deny' };
      if (!entry.mayPopup()) return { action: 'deny' };
      if (this.countForWindow(entry.windowId) >= MAX_BROWSER_VIEWS_PER_WINDOW) return { action: 'deny' };
      // Re-verify opener's profile is still whitelisted before opening a popup in it.
      const partCheck = this.deps.profiles.resolve(entry.profile);
      if (!partCheck.ok) return { action: 'deny' };

      const popupPrefs = browserViewPreferences(entry.partition);
      return {
        action: 'allow',
        outlivesOpener: true,
        overrideBrowserWindowOptions: { webPreferences: popupPrefs },
        createWindow: (options) => {
          const popupViewId = this.deps.nextPopupId ? this.deps.nextPopupId() : `popup-${++this.popupSeq}-${Date.now().toString(36)}`;
          const popupEntry: BrowserViewEntry = {
            windowId: entry.windowId,
            viewId: popupViewId,
            url,
            profile: entry.profile,
            partition: entry.partition,
            isApp: false,
            openerViewId: entry.viewId,
            isPopup: true,
            state: 'loaded',
            visible: false,
            hiddenAt: this.now(),
            lastShownAt: 0,
            title: '',
            favicon: '',
            loading: true,
            canGoBack: false,
            canGoForward: false,
            playingAudio: false,
            devtoolsOpen: false,
            activeDownloads: 0,
            tearingDown: false,
            mayPopup: popupGate(this.now),
          };
          this.registry.set(regKey(entry.windowId, popupViewId), popupEntry);
          this.byViewId.set(popupViewId, popupEntry);
          const adopted = (options as { webContents?: unknown } | undefined)?.webContents;
          const openerWebPreferences = options?.webPreferences;
          const popupView = this.materialize(popupEntry, win, { adoptWebContents: adopted, openerWebPreferences });
          // A popup's documents have the app-wide user agent (`app.userAgentFallback`,
          // the standard one): Electron gives a window.open WebContents no session's,
          // and one set now would reach only its later browser-initiated loads. Its
          // override is that same one, so it keeps one user agent throughout, which in
          // the Default partition and every standard profile is its opener's.
          const fallbackUa = this.userAgentFor(DEFAULT_BROWSER_USER_AGENT_MODE);
          if (fallbackUa) popupView.webContents.setUserAgent(fallbackUa);
          const openPayload: BrowserPopupOpen = popupEntry.profile
            ? { viewId: popupViewId, openerViewId: entry.viewId, url, profile: popupEntry.profile }
            : { viewId: popupViewId, openerViewId: entry.viewId, url };
          win.send(channels.browserPopupOpen, openPayload);
          this.scheduler.sweep();
          return (popupView.rawWebContents ?? popupView.webContents) as unknown as Electron.WebContents;
        },
      };
    });
  }

  private syncNavSnapshot(entry: BrowserViewEntry, wc: BrowserWebContentsLike): void {
    if (wc.isDestroyed()) return;
    const currentUrl = wc.getURL();
    if (currentUrl) entry.url = currentUrl;
    const title = wc.getTitle();
    if (title) entry.title = title.slice(0, CONTRACT_LIMITS.maxNavTitleLen);
    entry.canGoBack = wc.canGoBack();
    entry.canGoForward = wc.canGoForward();
  }

  private pushNavState(entry: BrowserViewEntry): void {
    const win = this.deps.getWindow(entry.windowId);
    if (!win || win.isDestroyed()) return;
    const state: BrowserNavState = {
      viewId: entry.viewId,
      url: entry.url.slice(0, CONTRACT_LIMITS.maxWebUrlLen),
      title: entry.title.slice(0, CONTRACT_LIMITS.maxNavTitleLen),
      favicon: entry.favicon.slice(0, CONTRACT_LIMITS.maxFaviconLen),
      loading: entry.loading,
      canGoBack: entry.canGoBack,
      canGoForward: entry.canGoForward,
      ...(entry.error ? { error: entry.error } : {}),
    };
    win.send(channels.browserNavState, state);
  }

  private refocusOpener(windowId: string, openerViewId: string | undefined): void {
    if (!openerViewId) return;
    const opener = this.registry.get(regKey(windowId, openerViewId));
    if (!opener?.view || opener.view.webContents.isDestroyed()) return;
    if (opener.state === 'frozen') void this.unfreezeEntry(opener);
    opener.view.webContents.focus();
  }

  private async freezeEntry(entry: BrowserViewEntry): Promise<void> {
    if (entry.visible || entry.state !== 'loaded' || !entry.view) return;
    const wc = entry.view.webContents;
    if (wc.isDestroyed()) return;
    entry.state = 'frozen';
    const ok = await freezeWebContents(wc);
    if (!ok && entry.state === 'frozen' && !wc.isDestroyed()) {
      entry.state = 'loaded';
    }
  }

  private async unfreezeEntry(entry: BrowserViewEntry): Promise<void> {
    if (entry.state !== 'frozen' || !entry.view) return;
    entry.state = 'loaded';
    await unfreezeWebContents(entry.view.webContents);
  }

  /** Destroys the underlying WebContentsView to release renderer memory while
   * keeping the registry entry in `'unloaded'` state for instant recreation. */
  private unloadEntry(entry: BrowserViewEntry): void {
    this.automationActive.delete(entry.viewId);
    this.emitAutomation({ kind: 'view_destroyed', viewId: entry.viewId });
    if (!entry.view) {
      entry.state = 'unloaded';
      return;
    }
    entry.tearingDown = true;
    const view = entry.view;
    entry.view = undefined;
    entry.state = 'unloaded';
    entry.visible = false;
    entry.loading = false;
    entry.playingAudio = false;
    entry.devtoolsOpen = false;
    entry.activeDownloads = 0;
    this.byWebContents.delete(view.webContents);
    const win = this.deps.getWindow(entry.windowId);
    if (win && !win.isDestroyed()) win.removeChildView(view);
    if (!view.webContents.isDestroyed()) {
      try {
        if (view.webContents.debugger.isAttached()) view.webContents.debugger.detach();
      } catch {
        // ignore
      }
      view.webContents.close();
    }
    entry.tearingDown = false;
  }

  private destroyEntry(entry: BrowserViewEntry): void {
    this.cleanupEntryState(entry, true);
  }

  private cleanupEntryState(entry: BrowserViewEntry, closeWebContents: boolean): void {
    entry.tearingDown = true;
    this.automationActive.delete(entry.viewId);
    this.emitAutomation({ kind: 'view_destroyed', viewId: entry.viewId });
    this.registry.delete(regKey(entry.windowId, entry.viewId));
    if (this.byViewId.get(entry.viewId) === entry) this.byViewId.delete(entry.viewId);
    const view = entry.view;
    entry.view = undefined;
    entry.visible = false;
    if (view) {
      this.byWebContents.delete(view.webContents);
      const win = this.deps.getWindow(entry.windowId);
      if (win && !win.isDestroyed()) win.removeChildView(view);
      if (closeWebContents && !view.webContents.isDestroyed()) {
        try {
          if (view.webContents.debugger.isAttached()) view.webContents.debugger.detach();
        } catch {
          // ignore
        }
        view.webContents.close();
      }
    }
  }

  private lifecycleItems(): LifecycleItem[] {
    const items: LifecycleItem[] = [];
    for (const entry of this.byViewId.values()) {
      items.push({
        viewId: entry.viewId,
        isApp: entry.isApp,
        get state() {
          return entry.state;
        },
        set state(v) {
          entry.state = v;
        },
        get visible() {
          return entry.visible;
        },
        set visible(v) {
          entry.visible = v;
        },
        get hiddenAt() {
          return entry.hiddenAt;
        },
        set hiddenAt(v) {
          entry.hiddenAt = v;
        },
        get lastShownAt() {
          return entry.lastShownAt;
        },
        set lastShownAt(v) {
          entry.lastShownAt = v;
        },
        get playingAudio() {
          return entry.playingAudio;
        },
        set playingAudio(v) {
          entry.playingAudio = v;
        },
        get devtoolsOpen() {
          return entry.devtoolsOpen;
        },
        set devtoolsOpen(v) {
          entry.devtoolsOpen = v;
        },
        get activeDownloads() {
          return entry.activeDownloads;
        },
        set activeDownloads(v) {
          entry.activeDownloads = v;
        },
        isLiveExempt: () => {
          if (this.automationActive.has(entry.viewId)) return true;
          const wc = entry.view?.webContents;
          return Boolean(wc && !wc.isDestroyed() && (wc.isCurrentlyAudible() || wc.isDevToolsOpened()));
        },
        freeze: () => this.freezeEntry(entry),
        unload: () => this.unloadEntry(entry),
      });
    }
    return items;
  }
}
