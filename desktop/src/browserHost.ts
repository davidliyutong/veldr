// Browser-only policy and commands. NativeViewHost owns placement and lifetime.
import { NativeViewHost } from './nativeViewHost';
import type { WebPreferences } from 'electron';
import {
  CONTRACT_LIMITS,
  type BrowserCreateOptions,
  type BrowserFindInPageArgs,
  type BrowserStopFindInPageArgs,
  type BrowserViewResult,
} from '@workspace/desktop-contract';
import {
  buildBrowserViewOptions,
  MAX_BROWSER_VIEWS_PER_WINDOW,
  type BrowserDownloadItemLike,
  type BrowserHostAutomationEvent,
  type BrowserHostDeps,
  type BrowserHostWindowLike,
  type BrowserInputEventLike,
  type BrowserRawInputEventLike,
  type BrowserScriptSource,
  type BrowserSessionLike,
  type BrowserViewEntry,
  type BrowserWebContentsLike,
  type BrowserWebContentsViewLike,
  type CreateBrowserViewOptions,
  type TrackedBrowserViewHandle,
  type TrackedBrowserViewSummary,
} from './browser/hostTypes';
import { PageHosts } from './browser/pageHosts';
import { BrowserSessionPolicy } from './browser/sessionPolicy';
import { pushNavState, wireBrowserWebContents, type BrowserViewWiringContext } from './browser/viewWiring';
import {
  BROWSER_PARTITION,
  browserViewPreferences,
  isValidProfileId,
  popupGate,
  PROFILE_PARTITION_PREFIX,
  safeWebUrl,
  type BrowserUserAgentMode,
} from './policy';
import { nativeSummary } from './viewLifecycle';

export {
  buildBrowserViewOptions,
  MAX_BROWSER_VIEWS_PER_WINDOW,
  type BrowserDownloadItemLike,
  type BrowserHostAutomationEvent,
  type BrowserHostDeps,
  type BrowserHostWindowLike,
  type BrowserInputEventLike,
  type BrowserRawInputEventLike,
  type BrowserScriptSource,
  type BrowserSessionLike,
  type BrowserWebContentsLike,
  type BrowserWebContentsViewLike,
  type CreateBrowserViewOptions,
  type TrackedBrowserViewHandle,
  type TrackedBrowserViewSummary,
};

/** Chromium's error of a proxy it cannot use, for a load that was not tried. */
const NO_ROUTES = { code: -130, text: 'ERR_PROXY_CONNECTION_FAILED' };

/** Manages native browser WebContentsViews across the main and detached windows. */
export class BrowserHost extends NativeViewHost<BrowserWebContentsViewLike, BrowserHostWindowLike, BrowserViewEntry> {
  /** Per-window app shortcuts intercepted from `before-input-event` (max 64). */
  private readonly shortcuts = new Map<string, Set<string>>();
  /** Views with an active agent CDP automation operation (exempt from background freeze). */
  private readonly automationActive = new Map<string, number>();
  /** Observers notified of tracked view input, DevTools, and destruction events (for P9 takeover). */
  private readonly automationListeners = new Set<(ev: BrowserHostAutomationEvent) => void>();
  private readonly sessions: BrowserSessionPolicy;
  private readonly hosts = new PageHosts();
  private popupSeq = 0;

  constructor(private readonly deps: BrowserHostDeps) {
    super(deps, MAX_BROWSER_VIEWS_PER_WINDOW);
    this.sessions = new BrowserSessionPolicy(deps, {
      listEntries: () => this.byViewId.values(),
      requestSent: (request) => this.hosts.sent(request),
      trackDownload: this.trackDownload,
    });
  }

  /** Whether `session` is a browser partition managed by this host (`persist:browser`
   * or a whitelisted `persist:profile-*`). */
  isManagedSession(session: unknown): boolean {
    return this.sessions.isManagedSession(session);
  }

  /** Ensures the session for `partition` has the uniform browser policy installed. */
  configureSession(partition: string): BrowserSessionLike {
    return this.sessions.configureSession(partition);
  }

  /** The user agent of sessions in `mode` (once a session is configured). */
  userAgentFor(mode: BrowserUserAgentMode): string | undefined {
    return this.sessions.userAgentFor(mode);
  }

  /** Applies the profiles' user agents after a whitelist sync (a Web App's option changed). */
  applyUserAgentModes(): void {
    this.sessions.applyUserAgentModes();
  }

  /** The proxy rules changed, and `moved` tells the hosts with another route.
   * A page connected to one is loaded again: what it holds open would stay on
   * the old route. A hidden one is unloaded until it is shown. */
  applyProxy(moved: (host: string) => boolean): void {
    for (const entry of [...this.byViewId.values()]) {
      const wc = entry.life.view?.webContents;
      if (!wc || wc.isDestroyed()) continue;
      wc.setProxiedOnly?.(!!this.deps.proxy?.active);
      if (!entry.unrouted && !moved(URL.parse(entry.url)?.hostname ?? '') && !this.hosts.some(wc, moved)) continue;
      if (entry.life.kind !== 'visible') {
        this.release(entry, 'unload');
        continue;
      }
      entry.rerouting = true;
      this.reloadEntry(entry, wc);
    }
  }

  /** Settles once the partition's session has the current proxy routes. */
  proxyReady(partition: string): Promise<void> | undefined {
    return this.deps.proxy?.ready(this.configureSession(partition));
  }

  disableProfile(profileId: string): void {
    const toDestroy: BrowserViewEntry[] = [];
    for (const entry of this.byViewId.values()) {
      if (entry.profile === profileId) toDestroy.push(entry);
    }
    for (const entry of toDestroy) this.release(entry, 'close');
  }

  async clearProfile(profileId: string): Promise<boolean> {
    this.disableProfile(profileId);
    return this.sessions.clearProfileSession(profileId);
  }

  /** Clears site storage & cache for `profileId` (`''` for Default) and unloads
   * hidden views / reloads visible views in that partition so in-memory state
   * cannot re-persist cleared data. */
  async clearPartitionData(profileId: string): Promise<boolean> {
    if (profileId !== '' && !isValidProfileId(profileId)) return false;
    const targetProfile = profileId === '' ? undefined : profileId;
    const partition = profileId === '' ? BROWSER_PARTITION : `${PROFILE_PARTITION_PREFIX}${profileId}`;
    const visibleToReload: BrowserViewEntry[] = [];
    for (const entry of [...this.byViewId.values()]) {
      if (entry.profile !== targetProfile) continue;
      if (!entry.life.view || entry.life.view.webContents.isDestroyed()) continue;
      if (entry.life.kind !== 'visible') {
        this.release(entry, 'unload');
      } else {
        visibleToReload.push(entry);
      }
    }
    const cleared = await this.sessions.clearPartitionSession(partition);
    for (const entry of visibleToReload) {
      if (!entry.life.view || entry.life.view.webContents.isDestroyed()) continue;
      if (entry.life.kind === 'frozen') await this.unfreezeEntry(entry);
      if (!entry.life.view || entry.life.view.webContents.isDestroyed()) continue;
      entry.life.view.webContents.reload();
    }
    return cleared;
  }

  /** Returns the owning windowId for a live browser WebContents, if tracked. */
  windowIdOfWebContents(wc: BrowserWebContentsLike): string | undefined {
    return this.byWebContents.get(wc)?.windowId;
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
      const samePage =
        existing.partition === part.partition && existing.isApp === (opts.isApp === true) && (!existing.isApp || existing.app === opts.app);
      // Popups belong to their opener. Even a matching partition cannot
      // turn one into a regular tab or transfer it on a create request.
      if (existing.isPopup)
        return samePage && existing.windowId === windowId && !opts.adopt ? { ok: true } : { ok: false, error: 'not_found' };
      if (samePage && opts.adopt === true) {
        const error = this.transfer(existing, win);
        return error ? { ok: false, error } : { ok: true };
      }
      if (existing.windowId !== windowId) return { ok: false, error: 'not_found' };
      if (samePage) {
        if (existing.url !== opts.url) {
          existing.url = opts.url;
          this.loadEntryUrl(existing, opts.url);
        }
        return { ok: true };
      }
      this.release(existing, 'close');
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
      life: { kind: 'lazy' },
      title: '',
      favicon: '',
      loading: false,
      canGoBack: false,
      canGoForward: false,
      mayPopup: popupGate(this.now),
    };
    this.byViewId.set(opts.viewId, entry);
    return { ok: true };
  }

  /** Navigates an owned browser view to a validated http(s) URL. */
  navigate(windowId: string, viewId: string, url: string): BrowserViewResult {
    const entry = this.owned(windowId, viewId);
    if (!entry) return { ok: false, error: 'not_found' };
    if (!safeWebUrl(url, this.deps.origin)) return { ok: false, error: 'invalid_url' };
    entry.url = url;
    entry.error = undefined;
    if (entry.life.view && !entry.life.view.webContents.isDestroyed()) {
      if (entry.life.kind === 'frozen') void this.unfreezeEntry(entry);
      this.loadEntryUrl(entry, url);
    }
    return { ok: true };
  }

  goBack(windowId: string, viewId: string): boolean {
    const entry = this.owned(windowId, viewId);
    const wc = this.liveContents(windowId, viewId);
    if (!entry || !wc || !wc.canGoBack()) return false;
    this.whenRouted(entry, wc, () => wc.goBack());
    return true;
  }

  goForward(windowId: string, viewId: string): boolean {
    const entry = this.owned(windowId, viewId);
    const wc = this.liveContents(windowId, viewId);
    if (!entry || !wc || !wc.canGoForward()) return false;
    this.whenRouted(entry, wc, () => wc.goForward());
    return true;
  }

  reload(windowId: string, viewId: string): boolean {
    const entry = this.owned(windowId, viewId);
    if (!entry) return false;
    const wc = this.liveContents(windowId, viewId);
    if (!wc) return false;
    if (entry.life.kind === 'frozen') void this.unfreezeEntry(entry);
    this.reloadEntry(entry, wc);
    return true;
  }

  stop(windowId: string, viewId: string): boolean {
    const wc = this.liveContents(windowId, viewId);
    if (!wc) return false;
    wc.stop();
    return true;
  }

  /** Runs Chromium's native find-in-page on a tracked view owned by `windowId`. */
  findInPage(windowId: string, args: BrowserFindInPageArgs): boolean {
    const entry = this.owned(windowId, args.viewId);
    if (!entry) return false;
    const wc = this.liveContents(windowId, args.viewId);
    if (!wc || typeof wc.findInPage !== 'function') return false;
    if (!args.text || args.text.length > CONTRACT_LIMITS.maxFindTextLen) return false;
    if (entry.life.kind === 'frozen') void this.unfreezeEntry(entry);
    wc.findInPage(args.text, {
      ...(args.forward !== undefined ? { forward: args.forward } : {}),
      ...(args.findNext !== undefined ? { findNext: args.findNext } : {}),
      ...(args.matchCase !== undefined ? { matchCase: args.matchCase } : {}),
    });
    return true;
  }

  /** Stops an active find-in-page session on a tracked view owned by `windowId`. */
  stopFindInPage(windowId: string, args: BrowserStopFindInPageArgs): boolean {
    const entry = this.owned(windowId, args.viewId);
    if (!entry) return false;
    const wc = this.liveContents(windowId, args.viewId);
    if (!wc || typeof wc.stopFindInPage !== 'function') return false;
    wc.stopFindInPage(args.action ?? 'clearSelection');
    return true;
  }

  /** Opens detached DevTools ONLY after verifying `viewId` belongs to `callerWindowId`. */
  openDevTools(callerWindowId: string, viewId: string): boolean {
    const entry = this.owned(callerWindowId, viewId);
    if (!entry || !entry.life.view || entry.life.view.webContents.isDestroyed()) return false;
    if (entry.life.kind === 'frozen') void this.unfreezeEntry(entry);
    entry.life.activity.devtoolsOpen = true;
    entry.life.view.webContents.openDevTools({ mode: 'detach' });
    this.sweepLifecycle();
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

  /** Explicitly closes a popup view and returns focus to its opener if still open. */
  closePopup(windowId: string, viewId: string): boolean {
    const entry = this.owned(windowId, viewId);
    if (!entry) return false;
    const openerId = entry.openerViewId;
    const ownerWindowId = entry.windowId;
    this.release(entry, 'close');
    this.refocusOpener(ownerWindowId, openerId);
    this.sweepLifecycle();
    return true;
  }

  /** Immediately destroys every view owned by `windowId` and forgets its shortcuts. */
  destroyWindow(windowId: string): void {
    this.shortcuts.delete(windowId);
    super.destroyWindow(windowId);
  }

  protected docked(entry: BrowserViewEntry) {
    pushNavState(this.deps, entry);
  }

  protected busy(entry: BrowserViewEntry) {
    return this.automationActive.has(entry.viewId);
  }

  protected released(entry: BrowserViewEntry) {
    this.automationActive.delete(entry.viewId);
    this.emitAutomation({ kind: 'view_destroyed', viewId: entry.viewId });
    entry.loading = false;
  }

  private summary(entry: BrowserViewEntry): TrackedBrowserViewSummary {
    const wc = entry.life.view?.webContents;
    const live = wc && !wc.isDestroyed() ? wc : undefined;
    return {
      ...nativeSummary(entry),
      url: live?.getURL() || entry.url,
      title: live?.getTitle() || entry.title,
      ...(entry.profile ? { profile: entry.profile } : {}),
      isApp: entry.isApp,
    };
  }

  /** Lists every browser view tracked by this host across all windows. */
  listViews(): TrackedBrowserViewSummary[] {
    return [...this.byViewId.values()].map((entry) => this.summary(entry));
  }

  /** Returns a handle to a view tracked by this host, or undefined for untracked views. */
  getTrackedView(viewId: string): TrackedBrowserViewHandle | undefined {
    const e = this.byViewId.get(viewId);
    if (!e) return undefined;
    const summary = this.summary(e);
    return {
      ...summary,
      webContents: summary.hasLiveView ? e.life.view?.webContents : undefined,
      ensureUnfrozen: async (signal) => {
        if (this.byViewId.get(viewId) === e && e.life.kind === 'frozen') {
          await this.unfreezeEntry(e, signal);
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
    const count = this.automationActive.get(viewId) ?? 0;
    if (active) this.automationActive.set(viewId, count + 1);
    else if (count > 1) this.automationActive.set(viewId, count - 1);
    else if (this.automationActive.delete(viewId)) this.sweepLifecycle();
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
  inspect(viewId: string) {
    const e = this.byViewId.get(viewId);
    if (!e) return;
    return {
      ...nativeSummary(e),
      url: e.url,
      profile: e.profile,
      partition: e.partition,
      isApp: e.isApp,
      isPopup: e.isPopup,
      openerViewId: e.openerViewId,
    };
  }

  dispose(): void {
    super.dispose();
    this.shortcuts.clear();
  }

  private liveContents(windowId: string, viewId: string): BrowserWebContentsLike | undefined {
    const entry = this.owned(windowId, viewId);
    if (!entry?.life.view || entry.life.view.webContents.isDestroyed()) return undefined;
    return entry.life.view.webContents;
  }

  private wiringContext(): BrowserViewWiringContext {
    return {
      deps: this.deps,
      byViewId: this.byViewId,
      shortcuts: this.shortcuts,
      now: this.now,
      nextPopupId: () => (this.deps.nextPopupId ? this.deps.nextPopupId() : `popup-${++this.popupSeq}-${Date.now().toString(36)}`),
      getSessionForPartition: (partition) => this.sessions.getCachedSession(partition) ?? this.deps.getSession(partition),
      userAgentFor: (mode) => this.sessions.userAgentFor(mode),
      countForWindow: (windowId) => this.countForWindow(windowId),
      materialize: (entry, win, popup) => this.createView(entry, win, popup),
      emitAutomation: (ev) => this.emitAutomation(ev),
      guestClosed: (entry) => this.release(entry, 'guest-closed'),
      refocusOpener: (winId, openerId) => this.refocusOpener(winId, openerId),
      sweepLifecycle: () => {
        this.sweepLifecycle();
      },
      navigated: (wc) => this.hosts.navigated(wc),
    };
  }

  protected materialize(entry: BrowserViewEntry, win: BrowserHostWindowLike) {
    // A profile may have been disabled since the view was last visible.
    if (!this.deps.profiles.resolve(entry.profile).ok) return;
    return this.createView(entry, win);
  }

  private createView(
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
    if (this.deps.proxy?.active) view.webContents.setProxiedOnly?.(true);
    this.mount(entry, view, win, () => wireBrowserWebContents(this.wiringContext(), entry, view.webContents));
    // For popups created via `setWindowOpenHandler.createWindow`, Chromium performs
    // the `window.open` navigation on the returned WebContents itself.
    if (!popup) {
      this.loadEntryUrl(entry, entry.url);
    }
    return view;
  }

  private loadEntryUrl(entry: BrowserViewEntry, url: string): void {
    const wc = entry.life.view?.webContents;
    if (!wc || wc.isDestroyed()) return;
    this.whenRouted(entry, wc, () => {
      if (entry.url === url) void Promise.resolve(wc.loadURL(url)).catch(() => {});
    });
  }

  private reloadEntry(entry: BrowserViewEntry, wc: BrowserWebContentsLike): void {
    // An address that was never requested is not what reload() would load.
    if (entry.unrouted) this.loadEntryUrl(entry, entry.url);
    else this.whenRouted(entry, wc, () => wc.reload());
  }

  /** Loads a view once its session has the current proxy routes: before
   * that it would connect directly, and without them it loads nothing and
   * says so. */
  private whenRouted(entry: BrowserViewEntry, wc: BrowserWebContentsLike, load: () => void): void {
    const ready = this.proxyReady(entry.partition);
    if (!ready) return load();
    const live = () => entry.life.view?.webContents === wc && !wc.isDestroyed();
    void ready.then(
      () => {
        if (!live()) return;
        entry.unrouted = undefined;
        load();
      },
      () => {
        if (!live()) return;
        entry.unrouted = true;
        entry.rerouting = undefined;
        entry.loading = false;
        entry.error = { ...NO_ROUTES, url: entry.url };
        pushNavState(this.deps, entry);
      },
    );
  }

  private refocusOpener(windowId: string, openerViewId: string | undefined): void {
    if (!openerViewId) return;
    const opener = this.owned(windowId, openerViewId);
    if (!opener?.life.view || opener.life.view.webContents.isDestroyed()) return;
    if (opener.life.kind === 'frozen') void this.unfreezeEntry(opener);
    opener.life.view.webContents.focus();
  }
}
