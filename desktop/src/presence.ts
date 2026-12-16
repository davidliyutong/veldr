// Desktop shell human-presence aggregator (docs/features/07-agent-native-workflow.md):
// combines main/detached BrowserWindow focus/blur, embedded BrowserHost and
// VscodeHost WebContentsView focus/input (throttled), OS powerMonitor lock/suspend
// events, and periodic OS-wide idle time polling into unified snapshots pushed to
// app renderer windows and background RemoteHubManager `/ws` channels.
import type { DesktopPresenceState } from '@workspace/desktop-contract';

/** Desktop active lease threshold mirrored from backend PresenceArbitrator (90s). */
export const DESKTOP_ACTIVE_LEASE_MS = 90_000;
/** Default throttle interval for continuous sub-view keyboard/mouse input (2s). */
export const PRESENCE_INPUT_THROTTLE_MS = 2_000;
/** Default interval for polling OS-wide idle time via powerMonitor.getSystemIdleTime (15s). */
export const PRESENCE_POLL_INTERVAL_MS = 15_000;
const MAX_IDLE_MS = 30 * 24 * 3600_000;

export type MobilePushPolicy = 'always' | 'suppress_when_desktop_active' | 'never_when_desktop_open';

export interface DesktopPresencePayload extends DesktopPresenceState {
  readonly mobilePolicy: MobilePushPolicy;
}

export interface DesktopPresenceMonitorOptions {
  /** Returns OS-wide idle time in seconds (`powerMonitor.getSystemIdleTime`). */
  readonly getSystemIdleTime?: () => number;
  /** Called whenever a presence state transition or periodic heartbeat should be
   * dispatched to open windows and remote hub background `/ws` channels.
   * `urgent` is true on OS lock/suspend/unlock/resume or policy change. */
  readonly onChange: (payload: DesktopPresencePayload, urgent: boolean) => void;
  /** Injectable clock in ms (defaults to `Date.now`). */
  readonly now?: () => number;
  /** Injectable interval scheduler (returns a cancel callback). */
  readonly setInterval?: (fn: () => void, ms: number) => () => void;
  readonly inputThrottleMs?: number;
  readonly pollIntervalMs?: number;
}

/** Maps the UI setting `notifications.mobileWhenDesktop` (or wire value) to
 * the canonical hub policy string. */
export function mobilePushPolicyFromSetting(raw: unknown): MobilePushPolicy {
  switch (raw) {
    case 'always':
      return 'always';
    case 'suppress_open':
    case 'never_when_desktop_open':
      return 'never_when_desktop_open';
    default:
      return 'suppress_when_desktop_active';
  }
}

const defaultSetInterval = (fn: () => void, ms: number): (() => void) => {
  const timer = setInterval(fn, ms);
  (timer as { unref?: () => void }).unref?.();
  return () => clearInterval(timer);
};

export class DesktopPresenceMonitor {
  private readonly getSystemIdleTime?: () => number;
  private readonly onChange: (payload: DesktopPresencePayload, urgent: boolean) => void;
  private readonly now: () => number;
  private readonly scheduleInterval: (fn: () => void, ms: number) => () => void;
  private readonly inputThrottleMs: number;
  private readonly pollIntervalMs: number;

  private readonly focusedWindows = new Set<string>();
  private screenLocked = false;
  private suspended = false;
  private lastLocalInputAt: number;
  private lastInputEmitAt = -Infinity;
  private reportedIdleInactive = false;
  private mobilePolicy: MobilePushPolicy = 'suppress_when_desktop_active';
  private stopPoll?: () => void;
  private disposed = false;

  constructor(opts: DesktopPresenceMonitorOptions) {
    this.getSystemIdleTime = opts.getSystemIdleTime;
    this.onChange = opts.onChange;
    this.now = opts.now ?? (() => Date.now());
    this.scheduleInterval = opts.setInterval ?? defaultSetInterval;
    this.inputThrottleMs = Math.max(0, opts.inputThrottleMs ?? PRESENCE_INPUT_THROTTLE_MS);
    this.pollIntervalMs = Math.max(0, opts.pollIntervalMs ?? PRESENCE_POLL_INTERVAL_MS);
    this.lastLocalInputAt = this.now();
  }

  /** Starts periodic OS idle polling (when `getSystemIdleTime` is available). */
  start(): void {
    if (this.disposed || this.stopPoll || !this.getSystemIdleTime || this.pollIntervalMs <= 0) return;
    this.stopPoll = this.scheduleInterval(() => this.pollIdle(), this.pollIntervalMs);
  }

  /** Current snapshot (without policy) sent to renderer windows via IPC. */
  snapshot(): DesktopPresenceState {
    return {
      idleMs: this.computeIdleMs(),
      focused: this.isFocused(),
      screenLocked: this.isLocked(),
    };
  }

  /** Current full payload (including mobile push policy) for direct hub `/ws` channels. */
  payload(): DesktopPresencePayload {
    return {
      ...this.snapshot(),
      mobilePolicy: this.mobilePolicy,
    };
  }

  /** Updates the user's `notifications.mobileWhenDesktop` policy from local UI settings. */
  setMobilePolicy(setting: unknown): void {
    if (this.disposed) return;
    const next = mobilePushPolicyFromSetting(setting);
    if (next === this.mobilePolicy) return;
    this.mobilePolicy = next;
    this.emit(this.payload(), true);
  }

  /** Tracks main or detached `BrowserWindow` focus/blur transitions. */
  setWindowFocused(windowId: string, focused: boolean): void {
    if (this.disposed) return;
    const now = this.now();
    const wasFocused = this.isFocused();
    if (focused) {
      this.focusedWindows.add(windowId);
      this.lastLocalInputAt = now;
      this.reportedIdleInactive = false;
    } else {
      this.focusedWindows.delete(windowId);
    }
    if (this.isLocked()) return;
    const nowFocused = this.isFocused();
    if (nowFocused !== wasFocused) {
      if (focused) this.lastInputEmitAt = now;
      this.emit(
        {
          idleMs: focused ? 0 : this.computeIdleMs(),
          focused: nowFocused,
          screenLocked: false,
          mobilePolicy: this.mobilePolicy,
        },
        false,
      );
    } else if (focused && now - this.lastInputEmitAt >= this.inputThrottleMs) {
      this.lastInputEmitAt = now;
      this.emit({ idleMs: 0, focused: true, screenLocked: false, mobilePolicy: this.mobilePolicy }, false);
    }
  }

  /** Removes a closed window from focus tracking. */
  removeWindow(windowId: string): void {
    if (this.disposed) return;
    const wasFocused = this.isFocused();
    this.focusedWindows.delete(windowId);
    if (!this.isLocked() && wasFocused && !this.isFocused()) {
      this.emit(
        {
          idleMs: this.computeIdleMs(),
          focused: false,
          screenLocked: false,
          mobilePolicy: this.mobilePolicy,
        },
        false,
      );
    }
  }

  /** Records focus moving into an embedded VS Code or Browser `WebContentsView`. */
  noteViewFocus(windowId: string): void {
    this.setWindowFocused(windowId, true);
  }

  /** Records throttled keyboard/mouse input inside an embedded `WebContentsView`. */
  noteViewInput(_windowId: string): void {
    if (this.disposed || this.isLocked()) return;
    const now = this.now();
    this.lastLocalInputAt = now;
    this.reportedIdleInactive = false;
    if (now - this.lastInputEmitAt < this.inputThrottleMs) return;
    this.lastInputEmitAt = now;
    this.emit({ idleMs: 0, focused: this.isFocused(), screenLocked: false, mobilePolicy: this.mobilePolicy }, false);
  }

  /** Immediately marks the OS screen locked and flushes an urgent update. */
  onLockScreen(): void {
    if (this.disposed) return;
    this.screenLocked = true;
    this.emit({ idleMs: this.computeIdleMs(), focused: false, screenLocked: true, mobilePolicy: this.mobilePolicy }, true);
  }

  /** Immediately treats OS suspend as locked and flushes an urgent update. */
  onSuspend(): void {
    if (this.disposed) return;
    this.suspended = true;
    this.emit({ idleMs: this.computeIdleMs(), focused: false, screenLocked: true, mobilePolicy: this.mobilePolicy }, true);
  }

  /** Clears screen lock on OS unlock and marks desktop active. */
  onUnlockScreen(): void {
    if (this.disposed) return;
    const now = this.now();
    this.screenLocked = false;
    this.suspended = false;
    this.lastLocalInputAt = now;
    this.lastInputEmitAt = now;
    this.reportedIdleInactive = false;
    this.emit({ idleMs: 0, focused: this.isFocused(), screenLocked: false, mobilePolicy: this.mobilePolicy }, true);
  }

  /** Clears suspend state on OS resume: if the OS screen is still locked
   * (e.g., lid-closed dark wake), stays locked until `onUnlockScreen()`;
   * otherwise uses current OS idle time so unattended wake does not falsely
   * renew desktop activity. */
  onResume(): void {
    if (this.disposed) return;
    this.suspended = false;
    if (this.screenLocked) return;
    const idleMs = this.computeIdleMs();
    this.reportedIdleInactive = idleMs >= DESKTOP_ACTIVE_LEASE_MS;
    this.emit({ idleMs, focused: this.isFocused(), screenLocked: false, mobilePolicy: this.mobilePolicy }, true);
  }

  /** Samples OS idle time once and emits a heartbeat while active (or once on
   * transitioning to idle >= 90s). */
  pollIdle(): void {
    if (this.disposed || this.isLocked()) return;
    const idleMs = this.computeIdleMs();
    const inactive = idleMs >= DESKTOP_ACTIVE_LEASE_MS;
    if (inactive) {
      if (this.reportedIdleInactive) return;
      this.reportedIdleInactive = true;
      this.emit({ idleMs, focused: this.isFocused(), screenLocked: false, mobilePolicy: this.mobilePolicy }, false);
      return;
    }
    this.reportedIdleInactive = false;
    this.emit({ idleMs, focused: this.isFocused(), screenLocked: false, mobilePolicy: this.mobilePolicy }, false);
  }

  /** Stops polling and clears tracked state. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopPoll?.();
    this.stopPoll = undefined;
    this.focusedWindows.clear();
  }

  private isLocked(): boolean {
    return this.screenLocked || this.suspended;
  }

  private isFocused(): boolean {
    return !this.isLocked() && this.focusedWindows.size > 0;
  }

  private computeIdleMs(): number {
    const now = this.now();
    const localIdleMs = Math.max(0, Math.min(MAX_IDLE_MS, Math.round(now - this.lastLocalInputAt)));
    if (!this.getSystemIdleTime) return localIdleMs;
    try {
      const sec = this.getSystemIdleTime();
      if (typeof sec === 'number' && Number.isFinite(sec) && sec >= 0) {
        const osIdleMs = Math.min(MAX_IDLE_MS, Math.round(sec * 1000));
        return Math.min(osIdleMs, localIdleMs);
      }
    } catch {
      // fall back to local tracked input timestamp
    }
    return localIdleMs;
  }

  private emit(payload: DesktopPresencePayload, urgent: boolean): void {
    this.onChange(payload, urgent);
  }
}
