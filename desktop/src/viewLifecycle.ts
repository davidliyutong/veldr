// Shared placement geometry and lifecycle tiers for native WebContentsViews
// (used by both browserHost.ts and vscodeHost.ts):
// - Hidden tabs stay loaded for up to 2 min (at most 3 unfrozen hidden tabs at once).
// - Hidden tabs freeze after 2 min via CDP Page.setWebLifecycleState('frozen').
// - Hidden tabs unload after 15 min (App tabs unload only beyond the 6 most recently shown).
// - Tabs playing audio, with DevTools open, or actively downloading are NEVER frozen or unloaded.
// - Closing a tab, deleting a workspace, or closing a window destroys views immediately.
import type { ViewRect } from '../../web/src/host/contract';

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
export async function unfreezeWebContents(wc: LifecycleWebContentsLike): Promise<void> {
  if (wc.isDestroyed()) return;
  try {
    if (!wc.debugger.isAttached()) wc.debugger.attach('1.3');
    await wc.debugger.sendCommand('Page.setWebLifecycleState', { state: 'active' });
  } catch {
    // ignore if already detached/destroyed
  } finally {
    try {
      if (!wc.isDestroyed() && wc.debugger.isAttached()) wc.debugger.detach();
    } catch {
      // ignore
    }
  }
}

export interface LifecycleItem {
  readonly viewId: string;
  readonly isApp: boolean;
  state: ViewLifecycleState;
  visible: boolean;
  hiddenAt: number | undefined;
  lastShownAt: number;
  playingAudio: boolean;
  devtoolsOpen: boolean;
  activeDownloads: number;
  isLiveExempt?(): boolean;
  freeze(): Promise<void> | void;
  unload(): void;
}

export interface LifecycleDecision {
  readonly freeze: LifecycleItem[];
  readonly unload: LifecycleItem[];
  readonly nextWakeMs: number | undefined;
}

export function isLifecycleExempt(item: LifecycleItem): boolean {
  return item.playingAudio || item.devtoolsOpen || item.activeDownloads > 0 || (item.isLiveExempt?.() ?? false);
}

/** Pure lifecycle tier evaluator for all managed views across windows. */
export function evaluateLifecycle(items: Iterable<LifecycleItem>, now: number): LifecycleDecision {
  const all = [...items];

  // App tabs unload only beyond the 6 most recently shown (ranked across all
  // live/frozen App tabs by lastShownAt descending).
  const liveApps = all
    .filter((item) => item.isApp && (item.state === 'loaded' || item.state === 'frozen'))
    .sort((a, b) => b.lastShownAt - a.lastShownAt || a.viewId.localeCompare(b.viewId));
  const protectedApps = new Set(liveApps.slice(0, MAX_KEPT_APP_TABS).map((item) => item.viewId));

  const unload: LifecycleItem[] = [];
  const unloading = new Set<string>();
  let nextWakeMs: number | undefined;
  const wakeIn = (ms: number) => {
    const clamped = Math.max(0, ms);
    nextWakeMs = nextWakeMs === undefined ? clamped : Math.min(nextWakeMs, clamped);
  };

  // 1. Unload hidden tabs past 15 min (unless exempt or within top 6 App tabs).
  for (const item of all) {
    if (item.visible || item.hiddenAt === undefined) continue;
    if (item.state !== 'loaded' && item.state !== 'frozen') continue;
    if (isLifecycleExempt(item)) continue;
    if (item.isApp && protectedApps.has(item.viewId)) continue;
    const elapsed = now - item.hiddenAt;
    if (elapsed >= UNLOAD_AFTER_MS) {
      unload.push(item);
      unloading.add(item.viewId);
    } else {
      wakeIn(UNLOAD_AFTER_MS - elapsed);
    }
  }

  // 2. Freeze hidden loaded tabs past 2 min OR beyond MAX_UNFROZEN_HIDDEN (3),
  //    skipping exempt tabs (audio, DevTools, active downloads).
  const freeze: LifecycleItem[] = [];
  const freshCandidates: LifecycleItem[] = [];
  let exemptUnfrozenCount = 0;

  for (const item of all) {
    if (item.visible || item.hiddenAt === undefined) continue;
    if (item.state !== 'loaded' || unloading.has(item.viewId)) continue;
    if (isLifecycleExempt(item)) {
      exemptUnfrozenCount++;
      continue;
    }
    const elapsed = now - item.hiddenAt;
    if (elapsed >= FREEZE_AFTER_MS) {
      freeze.push(item);
    } else {
      freshCandidates.push(item);
    }
  }

  // Oldest hidden tabs freeze first when more than MAX_UNFROZEN_HIDDEN remain unfrozen.
  freshCandidates.sort((a, b) => (a.hiddenAt ?? 0) - (b.hiddenAt ?? 0) || a.viewId.localeCompare(b.viewId));
  let unfrozenTotal = exemptUnfrozenCount + freshCandidates.length;
  let keptStart = 0;
  while (unfrozenTotal > MAX_UNFROZEN_HIDDEN && keptStart < freshCandidates.length) {
    freeze.push(freshCandidates[keptStart]!);
    keptStart++;
    unfrozenTotal--;
  }
  for (let i = keptStart; i < freshCandidates.length; i++) {
    const item = freshCandidates[i]!;
    wakeIn(FREEZE_AFTER_MS - (now - (item.hiddenAt ?? now)));
  }

  return { freeze, unload, nextWakeMs };
}

export type TimerScheduler = (fn: () => void, ms: number) => () => void;

const defaultSetTimer: TimerScheduler = (fn, ms) => {
  const handle = setTimeout(fn, ms);
  handle.unref?.();
  return () => clearTimeout(handle);
};

/** Coalesced timer driver around `evaluateLifecycle`. */
export class LifecycleScheduler {
  private cancelTimer?: () => void;
  private disposed = false;

  constructor(
    private readonly getItems: () => Iterable<LifecycleItem>,
    private readonly now: () => number = Date.now,
    private readonly setTimer: TimerScheduler = defaultSetTimer,
  ) {}

  /** Evaluates lifecycle tiers immediately, applies freeze/unload actions, and
   * schedules the next wake timer if any hidden tab has a pending transition. */
  sweep(): LifecycleDecision {
    this.cancelTimer?.();
    this.cancelTimer = undefined;
    if (this.disposed) return { freeze: [], unload: [], nextWakeMs: undefined };
    const decision = evaluateLifecycle(this.getItems(), this.now());
    for (const item of decision.unload) item.unload();
    for (const item of decision.freeze) void item.freeze();
    if (!this.disposed && decision.nextWakeMs !== undefined) {
      this.cancelTimer = this.setTimer(() => {
        this.cancelTimer = undefined;
        this.sweep();
      }, decision.nextWakeMs);
    }
    return decision;
  }

  dispose(): void {
    this.disposed = true;
    this.cancelTimer?.();
    this.cancelTimer = undefined;
  }
}
