// Native desktop browser host backed by Electron WebContentsView (PLAN.md §5.1, §5.3, §5.4):
// - Registry of WebContentsView keyed by (windowId, viewId), lazily created on first show.
// - Placement scaled by window zoom/scale factor (`place(viewId, rect | null)`).
// - Uniform session policy across `persist:browser` and whitelisted `persist:profile-<id>`
//   partitions (via `./browser/sessionPolicy`).
// - Lifecycle tiers shared via `viewLifecycle.ts`: hidden -> freeze after 2 min -> unload
//   after 15 min, max 3 unfrozen hidden tabs, App tabs unload only beyond 6 most recently
//   shown, exemptions for audio / DevTools / active downloads, immediate destroy on close.
// - Keyboard shortcut forwarding, find-in-page, detach reparenting, popups, and DevTools
//   ownership (via `./browser/viewWiring`).
import type { WebPreferences } from 'electron';
import {
  CONTRACT_LIMITS,
  type BrowserCreateOptions,
  type BrowserFindInPageArgs,
  type BrowserStopFindInPageArgs,
  type BrowserViewResult,
  type ViewRect,
} from '../../web/src/host/contract';
import {
  buildBrowserViewOptions,
  MAX_BROWSER_VIEWS_PER_WINDOW,
  regKey,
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
import { BrowserSessionPolicy } from './browser/sessionPolicy';
import { buildLifecycleItems, pushNavState, wireBrowserWebContents, type BrowserViewWiringContext } from './browser/viewWiring';
import {
  BROWSER_PARTITION,
  browserViewPreferences,
  popupGate,
  PROFILE_PARTITION_PREFIX,
  safeWebUrl,
  type BrowserUserAgentMode,
} from './policy';
import { freezeWebContents, LifecycleScheduler, scaleBounds, unfreezeWebContents, type ViewLifecycleState } from './viewLifecycle';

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
  /** Views with an active agent CDP automation operation (exempt from background freeze). */
  private readonly automationActive = new Set<string>();
  /** Observers notified of tracked view input, DevTools, and destruction events (for P9 takeover). */
  private readonly automationListeners = new Set<(ev: BrowserHostAutomationEvent) => void>();
  private readonly now: () => number;
  private readonly scheduler: LifecycleScheduler;
  private readonly sessions: BrowserSessionPolicy;
  private popupSeq = 0;

  constructor(private readonly deps: BrowserHostDeps) {
    this.now = deps.now ?? Date.now;
    this.scheduler = new LifecycleScheduler(() => buildLifecycleItems(this.wiringContext()), this.now, deps.setTimer);
    this.sessions = new BrowserSessionPolicy(deps, {
      lookupEntryByWebContents: (wc) => this.byWebContents.get(wc),
      listEntries: () => this.byViewId.values(),
      unfreezeEntry: (entry) => this.unfreezeEntry(entry),
      sweepLifecycle: () => {
        this.scheduler.sweep();
      },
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

  /** Destroys all live views in `profileId` and clears its Electron session
   * storage & cache (called when a profile is deleted). */
  async clearProfile(profileId: string): Promise<void> {
    const toDestroy: BrowserViewEntry[] = [];
    for (const entry of this.byViewId.values()) {
      if (entry.profile === profileId) toDestroy.push(entry);
    }
    for (const entry of toDestroy) this.destroyEntry(entry);
    await this.sessions.clearProfileSession(profileId);
  }

  /** Clears site storage & cache for `profileId` (`''` for Default) and unloads
   * hidden views / reloads visible views in that partition so in-memory state
   * cannot re-persist cleared data. */
  async clearPartitionData(profileId: string): Promise<void> {
    const targetProfile = profileId === '' ? undefined : profileId;
    const partition = profileId === '' ? BROWSER_PARTITION : `${PROFILE_PARTITION_PREFIX}${profileId}`;
    const visibleToReload: BrowserViewEntry[] = [];
    for (const entry of [...this.byViewId.values()]) {
      if (entry.profile !== targetProfile) continue;
      if (!entry.view || entry.view.webContents.isDestroyed()) continue;
      if (!entry.visible) {
        this.unloadEntry(entry);
      } else {
        visibleToReload.push(entry);
      }
    }
    const ses = this.deps.getSession(partition);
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
    for (const entry of visibleToReload) {
      if (!entry.view || entry.view.webContents.isDestroyed()) continue;
      if (entry.state === 'frozen') await this.unfreezeEntry(entry);
      if (!entry.view || entry.view.webContents.isDestroyed()) continue;
      entry.view.webContents.reload();
    }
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
      if (entry.visible) {
        if (entry.view && !entry.view.webContents.isDestroyed()) {
          entry.view.setVisible(false);
        }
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

    const view = entry.view;
    const wasFrozen = entry.state === 'frozen';
    const wasVisible = entry.visible;
    entry.visible = true;
    entry.hiddenAt = undefined;
    entry.lastShownAt = this.now();
    const scaled = scaleBounds(rect, win.getScaleFactor());
    if (
      !entry.lastBounds ||
      entry.lastBounds.x !== scaled.x ||
      entry.lastBounds.y !== scaled.y ||
      entry.lastBounds.width !== scaled.width ||
      entry.lastBounds.height !== scaled.height
    ) {
      entry.lastBounds = scaled;
      view.setBounds(scaled);
    }
    if (wasFrozen) {
      void this.showAfterUnfreeze(entry, view);
    } else if (!wasVisible) {
      view.setVisible(true);
    }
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
    entry.lastBounds = undefined;
    entry.hiddenAt = entry.state === 'loaded' || entry.state === 'frozen' ? this.now() : undefined;
    this.registry.set(regKey(targetWindowId, viewId), entry);
    pushNavState(this.deps, entry);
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

  /** Updates the solid theme background color on all live WebContentsViews. */
  applyBackgroundColor(color: string): void {
    for (const entry of this.byViewId.values()) {
      if (entry.view && !entry.view.webContents.isDestroyed()) {
        entry.view.setBackgroundColor?.(color);
      }
    }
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

  private wiringContext(): BrowserViewWiringContext {
    return {
      deps: this.deps,
      registry: this.registry,
      byViewId: this.byViewId,
      shortcuts: this.shortcuts,
      automationActive: this.automationActive,
      now: this.now,
      nextPopupId: () => (this.deps.nextPopupId ? this.deps.nextPopupId() : `popup-${++this.popupSeq}-${Date.now().toString(36)}`),
      getSessionForPartition: (partition) => this.sessions.getCachedSession(partition) ?? this.deps.getSession(partition),
      userAgentFor: (mode) => this.sessions.userAgentFor(mode),
      countForWindow: (windowId) => this.countForWindow(windowId),
      materialize: (entry, win, popup) => this.materialize(entry, win, popup),
      emitAutomation: (ev) => this.emitAutomation(ev),
      unfreezeEntry: (entry) => this.unfreezeEntry(entry),
      freezeEntry: (entry) => this.freezeEntry(entry),
      unloadEntry: (entry) => this.unloadEntry(entry),
      cleanupEntryState: (entry, closeWc) => this.cleanupEntryState(entry, closeWc),
      refocusOpener: (winId, openerId) => this.refocusOpener(winId, openerId),
      sweepLifecycle: () => {
        this.scheduler.sweep();
      },
    };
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
    entry.lastBounds = undefined;
    entry.state = 'loaded';
    entry.tearingDown = false;
    this.byWebContents.set(view.webContents, entry);
    wireBrowserWebContents(this.wiringContext(), entry, view.webContents);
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

  private async showAfterUnfreeze(entry: BrowserViewEntry, view: BrowserWebContentsViewLike): Promise<void> {
    await this.unfreezeEntry(entry);
    if (entry.visible && entry.view === view && !view.webContents.isDestroyed()) {
      view.setVisible(true);
    }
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
    entry.lastBounds = undefined;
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
    // Only its own registrations go: a view registered again under the id
    // (closed and opened again) has an entry of its own.
    const key = regKey(entry.windowId, entry.viewId);
    if (this.registry.get(key) === entry) this.registry.delete(key);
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
}
