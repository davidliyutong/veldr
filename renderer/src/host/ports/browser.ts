import type {
  BrowserCreateOptions,
  BrowserFindInPageArgs,
  BrowserFoundInPageEvent,
  BrowserNavState,
  BrowserPopupClosed,
  BrowserPopupOpen,
  BrowserShortcutEvent,
  BrowserStopFindAction,
  BrowserViewFocus,
  BrowserViewResult,
  ProxyRuleResult,
  ProxyRuleSet,
  ProxyRulesSnapshot,
  SwipeKey,
  ViewRect,
} from '@workspace/desktop-contract';

/** Embedded browser host port backed by Electron native WebContentsViews
 * (unavailable in a window without it). */
export interface BrowserHostPort {
  /** Whether the host supports embedded arbitrary-origin browser panes. */
  readonly available: boolean;
  /** True when the host renders browser tabs in native WebContentsViews. */
  readonly nativeView: boolean;
  /** Whether the host relays modifier key-up events from embedded browser views. */
  readonly canTrackKeyUp: boolean;
  /** Registers a native browser view (lazily instantiated on first non-null place). */
  create(opts: BrowserCreateOptions): Promise<BrowserViewResult>;
  /** Alias for `create` to open/register a native browser view. */
  open(opts: BrowserCreateOptions): Promise<BrowserViewResult>;
  /** Positions a native browser view in CSS pixels relative to the window viewport; `null` hides it. */
  place(viewId: string, rect: ViewRect | null): void;
  /** Navigates an existing native browser view to an allowed http(s) URL. */
  navigate(viewId: string, url: string): Promise<BrowserViewResult>;
  /** Navigates back in the view's history. */
  goBack(viewId: string): void;
  /** Navigates forward in the view's history. */
  goForward(viewId: string): void;
  /** Reloads the view. */
  reload(viewId: string): void;
  /** Stops an in-flight navigation. */
  stop(viewId: string): void;
  /** Opens detached DevTools for a view owned by this window. */
  devtools(viewId: string): Promise<boolean>;
  /** Registers up to 64 canonical app shortcut strokes intercepted from browser views in this window. */
  setShortcuts(shortcuts: string[]): void;
  /** Destroys a native browser view immediately (tab close, workspace delete). */
  destroy(viewId: string): void;
  /** Explicitly closes a popup view and returns focus to its opener. */
  closePopup(viewId: string): void;
  /** Moves keyboard focus into a visible native browser view. */
  focus(viewId: string): void;
  /** Runs Chromium native find-in-page inside a native browser view. */
  findInPage(args: BrowserFindInPageArgs): void;
  /** Stops an active find-in-page session inside a native browser view. */
  stopFindInPage(viewId: string, action?: BrowserStopFindAction): void;
  /** Subscribes to swipe/push-to-talk modifier key releases inside browser views. */
  onKeyUp(fn: (key: SwipeKey) => void): () => void;
  /** Subscribes to navigation state snapshots pushed by native browser views. */
  onNavState(fn: (state: BrowserNavState) => void): () => void;
  /** Subscribes to popups opened via window.open (inheriting opener's profile & window.opener). */
  onPopupOpen(fn: (popup: BrowserPopupOpen) => void): () => void;
  /** Subscribes to popup tabs closing themselves via window.close(). */
  onPopupClosed(fn: (closed: BrowserPopupClosed) => void): () => void;
  /** Subscribes to keyboard focus entering a native browser view. */
  onViewFocus(fn: (focus: BrowserViewFocus) => void): () => void;
  /** Subscribes to app shortcuts intercepted inside native browser views. */
  onShortcut(fn: (shortcut: BrowserShortcutEvent) => void): () => void;
  /** Subscribes to find-in-page match counts pushed by native browser views. */
  onFoundInPage(fn: (result: BrowserFoundInPageEvent) => void): () => void;
  /** The hosts this computer's browser views reach through a node. */
  proxyRules(): Promise<ProxyRulesSnapshot>;
  /** Adds or changes a rule for a machine of this window's hub. */
  setProxyRule(rule: ProxyRuleSet): Promise<ProxyRuleResult>;
  enableProxyRule(pattern: string, enabled: boolean): Promise<ProxyRuleResult>;
  removeProxyRule(pattern: string): Promise<ProxyRuleResult>;
  /** Subscribes to the rules changing, in any window. */
  onProxyRulesChanged(fn: () => void): () => void;
}
