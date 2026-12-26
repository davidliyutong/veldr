// Coordinates parallel desktop startup: the main process spawns the hub
// executable and creates the hidden BrowserWindow at the same time so Chromium
// renderer boot overlaps hub boot, while guaranteeing the window is shown only
// once both the hub is ready and the renderer committed its first frame (with
// bounded safety fallbacks on ready-to-show and did-fail-load), and never
// flashed if the hub fails to start.
import type { Binding } from './menu';

/** Maximum time to wait after `ready-to-show` before revealing the main window
 * even if the renderer's `windows.ready` IPC has not arrived. */
export const PAGE_READY_FALLBACK_MS = 2500;

/** Maximum time to wait after a detached window finishes loading `about:blank`
 * before revealing it even if `windows.ready` has not arrived. */
export const DETACHED_REVEAL_FALLBACK_MS = 300;

export type GateTimer = (fn: () => void, ms: number) => () => void;

function defaultTimer(fn: () => void, ms: number): () => void {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
}

export interface StartupGateOptions {
  fallbackMs?: number;
  setTimer?: GateTimer;
}

export interface StartupGate {
  readonly serving: boolean;
  /** Marks the hub as ready; reveals the window once the page is also ready. */
  hubReady(): void;
  /** Marks BrowserWindow `ready-to-show`; starts the safety fallback timer so
   * broken or slow pages never remain hidden indefinitely. */
  windowReady(): void;
  /** Marks the renderer's first frame as committed (`windows.ready` IPC);
   * cancels any safety fallback timer and reveals once the hub is ready. */
  pageReady(): void;
  /** Satisfies the page gate immediately on load error (`did-fail-load`) so
   * error pages or failed routes are never stranded hidden. */
  pageFailed(): void;
  /** Prevents any future reveal and cancels pending timers (quit or startup error). */
  abort(): void;
}

/** Coordinates hub readiness and renderer first-frame readiness (`pageReady`)
 * so show() runs at most once, only after both signals arrive (or a safety
 * fallback fires after `windowReady` / `pageFailed`) and neither quit nor
 * failure aborted startup. */
export function startupGate(show: () => void, opts: StartupGateOptions = {}): StartupGate {
  const fallbackMs = opts.fallbackMs ?? PAGE_READY_FALLBACK_MS;
  const setTimer = opts.setTimer ?? defaultTimer;
  let serving = false;
  let painted = false;
  let pageDone = false;
  let shown = false;
  let aborted = false;
  let cancelFallback: (() => void) | undefined;

  const clearFallback = () => {
    cancelFallback?.();
    cancelFallback = undefined;
  };

  const maybeShow = () => {
    if (aborted || shown || !serving || !pageDone) return;
    shown = true;
    clearFallback();
    show();
  };

  const completePage = () => {
    if (aborted || shown || pageDone) return;
    pageDone = true;
    clearFallback();
    maybeShow();
  };

  const armFallback = () => {
    if (aborted || shown || pageDone || cancelFallback || !serving || !painted) return;
    cancelFallback = setTimer(() => {
      cancelFallback = undefined;
      completePage();
    }, fallbackMs);
  };

  return {
    get serving() {
      return serving;
    },
    hubReady() {
      if (aborted) return;
      serving = true;
      maybeShow();
      armFallback();
    },
    windowReady() {
      if (aborted || shown || pageDone) return;
      painted = true;
      armFallback();
    },
    pageReady() {
      completePage();
    },
    pageFailed() {
      completePage();
    },
    abort() {
      aborted = true;
      clearFallback();
    },
  };
}

export interface DetachedRevealGate {
  /** Starts the short safety fallback timer once `about:blank` finishes loading. */
  armFallback(): void;
  /** Reveals immediately when `windows.ready` arrives from the mounted portal. */
  ready(): void;
  /** Cancels any pending timer and suppresses future reveals (window closed). */
  abort(): void;
}

/** Coordinates zero-flash reveal of a detached tab BrowserWindow: waits for
 * `windows.ready` after the opener clones stylesheets and commits a rAF, with
 * a short safety fallback timer so the window can never hang hidden. */
export function detachedRevealGate(show: () => void, opts: StartupGateOptions = {}): DetachedRevealGate {
  const fallbackMs = opts.fallbackMs ?? DETACHED_REVEAL_FALLBACK_MS;
  const setTimer = opts.setTimer ?? defaultTimer;
  let shown = false;
  let aborted = false;
  let cancelFallback: (() => void) | undefined;

  const clearFallback = () => {
    cancelFallback?.();
    cancelFallback = undefined;
  };

  const reveal = () => {
    if (aborted || shown) return;
    shown = true;
    clearFallback();
    show();
  };

  return {
    armFallback() {
      if (aborted || shown || cancelFallback) return;
      cancelFallback = setTimer(() => {
        cancelFallback = undefined;
        reveal();
      }, fallbackMs);
    },
    ready() {
      reveal();
    },
    abort() {
      aborted = true;
      clearFallback();
    },
  };
}

/** Whether two keybinding lists are identical in order and fields, so
 * applyBindings skips rebuilding the native application menu on boot when the
 * hub reports the built-in defaults already applied. */
export function sameBindings(a: readonly Binding[], b: readonly Binding[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (x.key !== y.key || x.command !== y.command || x.when !== y.when) return false;
  }
  return true;
}
