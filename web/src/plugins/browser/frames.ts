// The frames of browser panes (view {plugin: 'browser', kind: 'page'}):
//
// Each browser tab maps to a native Electron `WebContentsView` managed in the
// main process (`desktop/src/browserHost.ts`) and placed over the pane's slot
// via `NativeViewCoordinator` (`lib/nativeViews.ts`) with rAF coalescing and
// `[data-float]` occlusion. Hidden views stay alive in the main process (which
// handles freezing/unloading), and closing a tab or removing its view from the
// layout destroys the view immediately.

import { create } from 'zustand';
import { host, type BrowserViewError } from '../../host';

/** A browser view's frame in the page. */
export interface Frame {
  m: string;
  /** The view's id (PluginView.id). */
  id: string;
  /** When it went off screen; none while shown. */
  hidden?: number;
  /** Counts the reloads asked for. */
  load: number;
}

/** A browser pane on screen. */
export interface ShownView {
  m: string;
  id: string;
}

/** What a frame loads. */
export interface Page {
  /** The address loaded (through the forward on localhost). */
  src: string;
  /** The address as the user means it (http://localhost:3000/docs). */
  url: string;
  /** The machine's port it is a page of, and the local port that reaches
   * it, when it is forwarded. */
  forward?: { m: string; port: number; local: number };
  /** Identity profile id for native browser views (undefined = Default). */
  profile?: string;
  /** True when this view represents a Web App tab. */
  isApp?: boolean;
  /** The Web App it shows (its id): its running favicon may become the app's icon. */
  app?: string;
}

/** A load of a native browser view's page that failed. */
export interface LoadFailure {
  /** Chromium's net error code (-105: the name did not resolve). */
  code?: number;
  /** Its description (ERR_NAME_NOT_RESOLVED). */
  text: string;
  /** The address that failed, as the view had it. */
  url?: string;
}

/** What the toolbar shows of a frame. */
export interface Nav {
  /** The last address loaded, as the user means it. */
  url?: string;
  title?: string;
  favicon?: string;
  loading?: boolean;
  back: boolean;
  forward: boolean;
  /** A load that failed. */
  error?: LoadFailure;
  /** A native view left its forwarded page for another address. */
  away?: boolean;
}

export const frameKey = (m: string, id: string) => `${m}|${id}`;
export const forwardKey = (m: string, port: number) => `${m}|${port}`;

interface FramesState {
  frames: Record<string, Frame>;
  /** The browser panes on screen, by frameKey. */
  shown: Record<string, ShownView>;
  /** What each frame loads, once the pane has it (a forward is made first). */
  pages: Record<string, Page>;
  nav: Record<string, Nav>;
  /** Counts the reloads asked of a pane that has no page to reload. */
  retries: Record<string, number>;
  /** Forwards (`m|port`) explicitly stopped; panes show "Re-forward" and do not auto-rebuild. */
  stoppedForwards: Record<string, true>;
  /** Native view error per frameKey (e.g. 'deleted_profile', 'unknown_profile'). */
  viewErrors: Record<string, BrowserViewError>;
  /** Currently focused native browser frameKey (from browser.onViewFocus). */
  nativeFocused?: string;
}

export const useFrames = create<FramesState>(() => ({
  frames: {},
  shown: {},
  pages: {},
  nav: {},
  retries: {},
  stoppedForwards: {},
  viewErrors: {},
}));

/**
 * The frames to keep: one for each pane on screen, and all alive hidden frames
 * so the main process's lifecycle scheduler manages freeze/unload without
 * discarding views whose layout entry still exists (`alive` says false when
 * closed; undefined while its machine's layout is unknown).
 */
export function nextFrames(
  frames: Record<string, Frame>,
  shown: Record<string, ShownView>,
  alive: (fr: Frame) => boolean | undefined,
  now: number,
): Record<string, Frame> {
  const next: Record<string, Frame> = {};
  for (const [k, fr] of Object.entries(frames)) {
    if (shown[k]) {
      next[k] = fr.hidden === undefined ? fr : { m: fr.m, id: fr.id, load: fr.load };
    } else if (alive(fr) !== false) {
      const h = fr.hidden ?? now;
      next[k] = fr.hidden === h ? fr : { ...fr, hidden: h };
    }
  }
  for (const [k, v] of Object.entries(shown)) if (!next[k]) next[k] = { m: v.m, id: v.id, load: 0 };
  const same = Object.keys(next).length === Object.keys(frames).length && Object.entries(next).every(([k, fr]) => frames[k] === fr);
  return same ? frames : next;
}

// Native view ID bindings for popups (`window.open` pre-creates a viewId in main).

const popupViewIds = new Map<string, string>();
const popupFrameKeys = new Map<string, string>();
const popupOpeners = new Map<string, string>();

/** Associates a layout frameKey (`m|id`) with a pre-created popup native viewId. */
export function bindPopupView(k: string, viewId: string, openerViewId?: string) {
  popupViewIds.set(k, viewId);
  popupFrameKeys.set(viewId, k);
  if (openerViewId) popupOpeners.set(k, openerViewId);
}

/** Removes any popup binding for frameKey `k`. */
export function unbindPopupView(k: string) {
  const vid = popupViewIds.get(k);
  if (vid) {
    popupViewIds.delete(k);
    popupFrameKeys.delete(vid);
  }
  popupOpeners.delete(k);
}

/** Returns the main-process native viewId for frameKey `k`. */
export function nativeViewId(k: string): string {
  return popupViewIds.get(k) ?? k;
}

/** Maps a main-process native viewId back to its layout frameKey. */
export function frameKeyOfNativeViewId(viewId: string): string {
  return popupFrameKeys.get(viewId) ?? viewId;
}

/** True when frameKey `k` is backed by a `window.open` popup native view. */
export function isPopupFrame(k: string): boolean {
  return popupViewIds.has(k);
}

/** Returns the opener's native viewId for a popup frameKey, if known. */
export function openerOfFrame(k: string): string | undefined {
  return popupOpeners.get(k);
}

/** Snapshot of all currently bound popup `[frameKey, viewId]` pairs (including
 * pre-bound popups whose BrowserPane has not yet called showPage). */
export function boundPopupViews(): Array<[string, string]> {
  return [...popupViewIds.entries()];
}

/** Updates which native browser frame currently holds keyboard focus. */
export function setNativeFocused(k: string | undefined) {
  if (useFrames.getState().nativeFocused === k) return;
  useFrames.setState({ nativeFocused: k });
}

// Address bar focus callbacks registered by mounted BrowserPane toolbars.

const addressFocusers = new Map<string, () => void>();

/** Registers a callback to focus and select the address bar of frame `k`. */
export function registerAddressFocus(k: string, fn: () => void): () => void {
  addressFocusers.set(k, fn);
  return () => {
    if (addressFocusers.get(k) === fn) addressFocusers.delete(k);
  };
}

/** Focuses and selects the address bar of frame `k` (browser.focusAddress). */
export function focusBrowserAddress(k: string): boolean {
  const fn = addressFocusers.get(k);
  if (!fn) return false;
  fn();
  return true;
}

// The slots (pane bodies) on screen for NativeViewCoordinator placement.

const slots = new Map<string, HTMLElement>();

/** Returns the currently mounted slot element for frameKey `k`. */
export const slotElement = (k: string): HTMLElement | undefined => slots.get(k);

/** A browser pane on screen: registers its slot element for native
 * WebContentsView placement. Returns a function that takes the pane off screen. */
export function showSlot(view: ShownView, el: HTMLElement): () => void {
  const k = frameKey(view.m, view.id);
  slots.set(k, el);
  useFrames.setState((s) => ({ shown: { ...s.shown, [k]: { m: view.m, id: view.id } } }));
  return () => {
    if (slots.get(k) !== el) return;
    slots.delete(k);
    useFrames.setState((s) => {
      const { [k]: _, ...shown } = s.shown;
      return { shown };
    });
  };
}

/** The frame that has the keyboard, reported by `host().browser.onViewFocus`. */
export function focusedFrame(): string | undefined {
  return useFrames.getState().nativeFocused;
}

function setNav(k: string, patch: Partial<Nav>) {
  useFrames.setState((s) => {
    const cur = s.nav[k] ?? { back: false, forward: false };
    const next = { ...cur, ...patch };
    const same = (Object.keys(next) as (keyof Nav)[]).every((f) => next[f] === cur[f]) && k in s.nav;
    return same ? s : { nav: { ...s.nav, [k]: next } };
  });
}

/** Updates what a native browser view reports (its navigation state snapshots). */
export function reportNav(k: string, patch: Partial<Nav>) {
  setNav(k, patch);
}

/** Sets or clears a native view creation error for frame `k`. */
export function setViewError(k: string, error: BrowserViewError | undefined) {
  useFrames.setState((s) => {
    if (error === undefined) {
      if (!(k in s.viewErrors)) return s;
      const { [k]: _, ...viewErrors } = s.viewErrors;
      return { viewErrors };
    }
    if (s.viewErrors[k] === error) return s;
    return { viewErrors: { ...s.viewErrors, [k]: error } };
  });
}

/** Marks a port forward (`m`, `port`) as explicitly stopped. */
export function markForwardStopped(m: string, port: number) {
  const fk = forwardKey(m, port);
  useFrames.setState((s) => (s.stoppedForwards[fk] ? s : { stoppedForwards: { ...s.stoppedForwards, [fk]: true } }));
}

/** Clears the stopped marker for a port forward (`m`, `port`) once re-forwarded. */
export function clearForwardStopped(m: string, port: number) {
  const fk = forwardKey(m, port);
  useFrames.setState((s) => {
    if (!s.stoppedForwards[fk]) return s;
    const { [fk]: _, ...stoppedForwards } = s.stoppedForwards;
    return { stoppedForwards };
  });
}

/** Shows a page in frame k. */
export function showPage(k: string, page: Page) {
  setViewError(k, undefined);
  useFrames.setState((s) => ({ pages: { ...s.pages, [k]: page } }));
  // A native view keeps its own history and pushes navState snapshots.
  setNav(k, { url: page.url, error: undefined });
}

/** Takes the page off a frame (its pane shows a start page, placeholder, or error)
 * and destroys the underlying WebContentsView so any subsequent recovery
 * ("Re-forward", "Open with default profile") creates a fresh view with the new
 * URL/profile instead of adopting a stale view via same-window reparent. */
export function clearPage(k: string) {
  if (!(k in useFrames.getState().pages)) return;
  const vid = nativeViewId(k);
  const b = host().browser;
  if (isPopupFrame(k)) b.closePopup(vid);
  else b.destroy(vid);
  unbindPopupView(k);
  useFrames.setState((s) => {
    const { [k]: _, ...pages } = s.pages;
    const { [k]: __, ...nav } = s.nav;
    return { pages, nav };
  });
}

/** Takes the page off a frame whose forward ended and is not this page's to
 * make again, and has its pane look at its view again: it asks the user or
 * shows "Re-forward". */
export function unloadPage(k: string) {
  clearPage(k);
  useFrames.setState((s) => ({ retries: { ...s.retries, [k]: (s.retries[k] ?? 0) + 1 } }));
}

/** Takes off every page shown through the forward of machine m's port, which
 * was stopped: their panes show "Re-forward" and do not auto-rebuild. */
export function unloadForward(m: string, port: number) {
  for (const [k, page] of Object.entries(useFrames.getState().pages)) {
    if (page.forward?.m === m && page.forward.port === port) unloadPage(k);
  }
}

/** Updates mounted pages whose forward was rebound to a new local port. */
export function updateForwardLocal(m: string, port: number, local: number) {
  const pages = useFrames.getState().pages;
  for (const [k, page] of Object.entries(pages)) {
    if (page.forward?.m === m && page.forward.port === port && page.forward.local !== local) {
      const src = page.src.replace(/:\d+(?=\/|$)/, `:${local}`);
      showPage(k, { ...page, src, forward: { ...page.forward, local } });
    }
  }
}

/** Moves back or forward in native browser view `k`. */
export function stepPage(k: string, step: -1 | 1): void {
  const vid = nativeViewId(k);
  if (step < 0) host().browser.goBack(vid);
  else host().browser.goForward(vid);
}

/** Reloads native browser view `k`. Without a page (a start page, an error)
 * the pane is asked to try again. */
export function reloadPage(k: string) {
  const s = useFrames.getState();
  if (!(k in s.pages)) {
    useFrames.setState({ retries: { ...s.retries, [k]: (s.retries[k] ?? 0) + 1 } });
    return;
  }
  host().browser.reload(nativeViewId(k));
}

/** Stops an in-flight navigation on a native browser view. */
export function stopPage(k: string) {
  host().browser.stop(nativeViewId(k));
}

/** Opens detached DevTools for a native browser view. */
export function openDevTools(k: string): Promise<boolean> {
  return host().browser.devtools(nativeViewId(k));
}

/** Moves keyboard focus into a native browser view. */
export function focusNativePage(k: string) {
  host().browser.focus(nativeViewId(k));
}

/** A frame went (its view left the layout): its nav and popup bindings go. */
export function forgetFrames(keep: Record<string, Frame>) {
  const s = useFrames.getState();
  const gone = new Set<string>();
  for (const k of Object.keys(s.pages)) if (!(k in keep)) gone.add(k);
  for (const k of Object.keys(s.nav)) if (!(k in keep)) gone.add(k);
  for (const k of Object.keys(s.viewErrors)) if (!(k in keep)) gone.add(k);
  if (gone.size === 0) return;
  for (const k of gone) {
    unbindPopupView(k);
  }
  useFrames.setState((st) => {
    const pages = { ...st.pages };
    const nav = { ...st.nav };
    const viewErrors = { ...st.viewErrors };
    for (const k of gone) {
      delete pages[k];
      delete nav[k];
      delete viewErrors[k];
    }
    const nativeFocused = st.nativeFocused && gone.has(st.nativeFocused) ? undefined : st.nativeFocused;
    return { pages, nav, viewErrors, nativeFocused };
  });
}

/** Resets the frames (tests). */
export function resetFrames() {
  slots.clear();
  popupViewIds.clear();
  popupFrameKeys.clear();
  popupOpeners.clear();
  addressFocusers.clear();
  useFrames.setState({
    frames: {},
    shown: {},
    pages: {},
    nav: {},
    retries: {},
    stoppedForwards: {},
    viewErrors: {},
    nativeFocused: undefined,
  });
}
