import { waitForResult } from '../../backend/shared/lib/wait';
import type { ViewRect } from '@workspace/desktop-contract';

export const FREEZE_AFTER_MS = 2 * 60_000;
export const UNLOAD_AFTER_MS = 15 * 60_000;
export const MAX_UNFROZEN_HIDDEN = 3;
export const MAX_KEPT_APP_TABS = 6;

export type ViewLifecycleState = 'lazy' | 'loaded' | 'frozen' | 'unloaded';

/** Minimal CDP debugger interface on Electron WebContents. */
export interface DebuggerLike {
  isAttached(): boolean;
  attach(protocolVersion?: string): void;
  detach(): void;
  sendCommand(method: string, commandParams?: Record<string, unknown>): Promise<unknown>;
  on?(event: 'detach', listener: (event: unknown, reason: string) => void): void;
  off?(event: 'detach', listener: (event: unknown, reason: string) => void): void;
}

/** Minimal WebContents surface shared by lifecycle helpers. */
export interface LifecycleWebContentsLike {
  isDestroyed(): boolean;
  isCurrentlyAudible(): boolean;
  isDevToolsOpened(): boolean;
  debugger: DebuggerLike;
}

/** Scales renderer CSS pixel coordinates by the window's zoom/scale factor into
 * integer DIP bounds for Electron `View.setBounds`. Each edge is rounded, as
 * the page snaps its boxes' edges, not the size: a rounded size puts the far
 * edge up to a whole DIP off the slot's (a pane at a fractional position),
 * a strip of the page beside the view or the view over the pane's divider. */
export function scaleBounds(rect: ViewRect, scaleFactor: number): ViewRect {
  const s = Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;
  const x = Math.round(rect.x * s);
  const y = Math.round(rect.y * s);
  return {
    x,
    y,
    width: Math.max(0, Math.round((rect.x + rect.width) * s) - x),
    height: Math.max(0, Math.round((rect.y + rect.height) * s) - y),
  };
}

/** Freezes a live WebContents via CDP `Page.setWebLifecycleState('frozen')`. */
export async function freezeWebContents(wc: LifecycleWebContentsLike): Promise<boolean> {
  if (wc.isDestroyed()) return false;
  try {
    if (!wc.debugger.isAttached()) wc.debugger.attach('1.3');
    await wc.debugger.sendCommand('Page.setWebLifecycleState', { state: 'frozen' });
    return true;
  } catch {
    return false;
  }
}

/** Restores a frozen WebContents via CDP `Page.setWebLifecycleState('active')`
 * and detaches the programmatic debugger session. */
export async function unfreezeWebContents(wc: LifecycleWebContentsLike, signal?: AbortSignal): Promise<void> {
  if (wc.isDestroyed() || signal?.aborted) return;
  // A takeover can immediately authorize a successor. Release the wake
  // debugger synchronously on cancellation, before that successor starts.
  let pending = true;
  const detach = () => {
    if (!pending) return;
    pending = false;
    try {
      if (!wc.isDestroyed() && wc.debugger.isAttached()) wc.debugger.detach();
    } catch {
      // Electron may have closed the view.
    }
  };
  try {
    if (!wc.debugger.isAttached()) wc.debugger.attach('1.3');
    signal?.addEventListener('abort', detach, { once: true });
    await waitForResult(wc.debugger.sendCommand('Page.setWebLifecycleState', { state: 'active' }), signal);
  } catch {
    // ignore if already detached/destroyed
  } finally {
    signal?.removeEventListener('abort', detach);
    detach();
  }
}

export interface NativeView {
  readonly webContents: LifecycleWebContentsLike & {
    close(): void;
    focus(): void;
    on(event: 'media-started-playing', listener: () => void): void;
    on(event: 'media-paused', listener: () => void): void;
    on(event: 'devtools-opened', listener: () => void): void;
    on(event: 'devtools-closed', listener: () => void): void;
  };
  setBounds(rect: ViewRect): void;
  setVisible(visible: boolean): void;
  setBackgroundColor?(color: string): void;
}

export interface NativeWindow<V> {
  readonly id: string;
  isDestroyed(): boolean;
  getScaleFactor(): number;
  addChildView(view: V): void;
  removeChildView(view: V): void;
  send(channel: string, payload: unknown): void;
}

// Activity belongs to one native instance. It follows that instance through
// visibility changes, but a replacement under the same id starts fresh.
interface Mounted<V> {
  readonly view: V;
  readonly lastShownAt: number;
  readonly activity: { playingAudio: boolean; devtoolsOpen: boolean; downloads: number };
}

type Hidden<V> = Mounted<V> & { kind: 'hidden' | 'frozen'; hiddenAt: number; bounds?: ViewRect };
type Active<V> = (Mounted<V> & { kind: 'visible'; bounds: ViewRect }) | Hidden<V>;
type Life<V> = { kind: 'lazy' | 'unloaded'; view?: never; bounds?: never } | Active<V>;

export function mounted<V>(life: Life<V>): life is Active<V> {
  return life.kind !== 'lazy' && life.kind !== 'unloaded';
}

export interface NativeEntry<V extends NativeView = NativeView> {
  windowId: string;
  readonly viewId: string;
  readonly isApp: boolean;
  life: Life<V>;
}

export function nativeSummary({ windowId, viewId, life }: NativeEntry) {
  const state: ViewLifecycleState = life.kind === 'hidden' || life.kind === 'visible' ? 'loaded' : life.kind;
  return { windowId, viewId, state, visible: life.kind === 'visible', hasLiveView: !!life.view && !life.view.webContents.isDestroyed() };
}

// A dock keeps frozen children frozen. Bounds from the old window cannot
// suppress placement in the new one, even if both windows have the same zoom.
export function hidden<V>(life: Life<V>, now: number, dock = false): Life<V> {
  if (!mounted(life)) return life;
  return { ...life, kind: life.kind === 'frozen' ? 'frozen' : 'hidden', hiddenAt: now, bounds: dock ? undefined : life.bounds };
}

function exempt({ view, activity }: Hidden<NativeView>) {
  const wc = view.webContents;
  return (
    activity.playingAudio ||
    activity.devtoolsOpen ||
    activity.downloads > 0 ||
    (!wc.isDestroyed() && (wc.isCurrentlyAudible() || wc.isDevToolsOpened()))
  );
}

/** Rank all mounted App tabs, including visible tabs and exempt ones.
 * An exempt hidden tab still counts towards the unfrozen limit. */
export function evaluateLifecycle<E extends NativeEntry>(items: Iterable<E>, now: number, busy: (entry: E) => boolean) {
  const all = [...items];
  const kept = new Set<E>(
    all
      .filter((e): e is E & { life: Active<NativeView> } => e.isApp && mounted(e.life))
      .sort((a, b) => b.life.lastShownAt - a.life.lastShownAt || a.viewId.localeCompare(b.viewId))
      .slice(0, MAX_KEPT_APP_TABS),
  );

  const freeze: E[] = [];
  const unload: E[] = [];
  const fresh: { entry: E; since: number }[] = [];
  let slots = MAX_UNFROZEN_HIDDEN;
  let wake = Infinity;
  for (const entry of all) {
    const { life } = entry;
    if (life.kind !== 'hidden' && life.kind !== 'frozen') continue;
    if (busy(entry) || exempt(life)) {
      if (life.kind === 'hidden') slots--;
      continue;
    }
    if (!kept.has(entry)) {
      const due = life.hiddenAt + UNLOAD_AFTER_MS;
      if (due <= now) {
        unload.push(entry);
        continue;
      }
      wake = Math.min(wake, due);
    }
    if (life.kind === 'frozen') continue;
    if (life.hiddenAt + FREEZE_AFTER_MS <= now) freeze.push(entry);
    else fresh.push({ entry, since: life.hiddenAt });
  }
  fresh.sort((a, b) => a.since - b.since || a.entry.viewId.localeCompare(b.entry.viewId));
  const overflow = fresh.length - Math.max(0, slots);
  for (const [i, { entry, since }] of fresh.entries()) {
    if (i < overflow) freeze.push(entry);
    else wake = Math.min(wake, since + FREEZE_AFTER_MS);
  }
  return { freeze, unload, nextWakeMs: wake < Infinity ? Math.max(0, wake - now) : undefined };
}

export type TimerScheduler = (fn: () => void, ms: number) => () => void;

export const defaultSetTimer: TimerScheduler = (fn, ms) => {
  const handle = setTimeout(fn, ms);
  handle.unref?.();
  return () => clearTimeout(handle);
};
