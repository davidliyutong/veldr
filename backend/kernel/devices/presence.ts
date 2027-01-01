// Multi-device human presence arbitration and mobile push delivery policy
// (docs/features/07-agent-native-workflow.md, docs/features/53-mobile-pwa.md).
//
// Zero I/O, injectable clock and timer scheduler:
//   - Normalizes built-in desktop stdio sessions (`client === 'desktop' | 'local'`,
//     `user === undefined`) to OWNER_USER ('owner') so they match Cloud-paired
//     owner phones while strictly isolating multi-user hubs by authenticated user.
//   - Tracks desktop /ws pages (idle time, window/subview focus, OS screen lock,
//     user's mobile push policy carried on /ws heartbeats) and implicit desktop
//     input (terminal keystrokes excluding automatic input, chat commands).
//   - Tracks mobile foreground state per paired mobile device id.
//   - Selects the most recently used desktop page for notification sounds
//     (replacing Pages's isolated soundPage tracking).
//   - Arbitrates each mobile push target into deliver_now, hold_mobile_foreground,
//     hold_desktop_active, or drop_desktop_open. Listeners hear when the user
//     interacts with the app (what was held is then dropped) and when a
//     user's desktop transitions from active to inactive (lock screen, lease
//     expiry, disconnect, or policy change) so held alerts re-validate and flush.
import { OWNER_USER, type DeviceClass } from '../access/types.ts';
import type { PairedDevice } from './store.ts';

/** How long after the last input the user still counts as at the desktop. */
export const DEFAULT_ACTIVE_LEASE_MS = 90_000;
/** The same while the app is in front: its output is read without input. */
export const FOREGROUND_LEASE_MS = 5 * 60_000;

/** Upper bound for clamping client-reported idle durations (30 days). */
export const MAX_PRESENCE_IDLE_MS = 30 * 24 * 3600_000;

export type MobilePushPolicy = 'always' | 'suppress_when_desktop_active' | 'never_when_desktop_open';

export interface DesktopPresenceReport {
  readonly sessionId: string;
  readonly client: 'desktop' | 'local' | 'remote';
  readonly user?: string;
  readonly deviceClass?: DeviceClass;
  /** Optional physical/paired device identifier so lock-screen from one channel
   * locks every session of the same computer without affecting other computers. */
  readonly deviceId?: string;
  readonly idleMs: number;
  readonly focused: boolean;
  readonly screenLocked?: boolean;
  readonly mobilePolicy?: MobilePushPolicy;
}

export type MobileDeliveryDecision = 'deliver_now' | 'hold_mobile_foreground' | 'hold_desktop_active' | 'drop_desktop_open';

/** Injectable timer scheduler (returns a cancel function). */
export type PresenceTimer = (fn: () => void, ms: number) => () => void;

export interface PresenceArbitratorOptions {
  readonly activeLeaseMs?: number;
  readonly maxIdleMs?: number;
  readonly now?: () => number;
  readonly setTimer?: PresenceTimer;
}

interface DesktopSession {
  readonly sessionId: string;
  readonly client: 'desktop' | 'local' | 'remote';
  readonly user: string | undefined;
  readonly deviceKey: string;
  readonly isPage: boolean;
  /** Timestamp (ms) of last activity (`now - idleMs`); 0 before first report. */
  lastActiveAt: number;
  activeSeq: number;
  focused: boolean;
  screenLocked: boolean;
  reported: boolean;
  mobilePolicy?: MobilePushPolicy;
  policySeq: number;
}

interface ImplicitActivity {
  readonly key: string;
  readonly user: string;
  readonly deviceKey: string;
  readonly sessionId?: string;
  readonly anonymous: boolean;
  at: number;
}

interface UserTimer {
  deadline: number;
  cancel: () => void;
}

const defaultSetTimer: PresenceTimer = (fn, ms) => {
  const t = setTimeout(fn, Math.max(0, ms));
  (t as { unref?: () => void }).unref?.();
  return () => clearTimeout(t);
};

/** Maps either the UI setting value (`suppress_active` / `suppress_open` / `always`)
 * or wire policy string to a canonical MobilePushPolicy; undefined for unknown values. */
export function normalizeMobilePushPolicy(raw: unknown): MobilePushPolicy | undefined {
  switch (raw) {
    case 'always':
      return 'always';
    case 'suppress_active':
    case 'suppress_when_desktop_active':
      return 'suppress_when_desktop_active';
    case 'suppress_open':
    case 'never_when_desktop_open':
      return 'never_when_desktop_open';
    default:
      return undefined;
  }
}

/** Normalizes a desktop session's user id: built-in stdio (`desktop` / `local`)
 * sessions with no explicit user map to OWNER_USER ('owner'); remote sessions
 * MUST carry an authenticated user id (never defaulting to 'owner'). */
export function normalizeDesktopUser(client: string, user?: string): string | undefined {
  const trimmed = typeof user === 'string' ? user.trim() : '';
  if (trimmed) return trimmed;
  if (client === 'desktop' || client === 'local') return OWNER_USER;
  return undefined;
}

function deviceKeyFor(client: string, sessionId: string, deviceId?: string): string {
  if (deviceId) return `dev:${deviceId}`;
  if (client === 'desktop' || client === 'local') return `local:${client}`;
  return `sess:${sessionId}`;
}

function implicitKeyFor(
  user: string,
  client: string,
  deviceId?: string,
  sessionId?: string,
): { key: string; deviceKey: string; anonymous: boolean } {
  if (deviceId) {
    const deviceKey = `dev:${deviceId}`;
    return { key: sessionId ? `sess:${sessionId}` : `dev:${user}\0${deviceKey}`, deviceKey, anonymous: false };
  }
  if (client === 'desktop' || client === 'local') {
    const deviceKey = `local:${client}`;
    return { key: sessionId ? `sess:${sessionId}` : `dev:${user}\0${deviceKey}`, deviceKey, anonymous: false };
  }
  if (sessionId) {
    const deviceKey = `sess:${sessionId}`;
    return { key: `sess:${sessionId}`, deviceKey, anonymous: false };
  }
  const deviceKey = `anon:${user}:${client}`;
  return { key: `dev:${user}\0${deviceKey}`, deviceKey, anonymous: true };
}

export class PresenceArbitrator {
  private readonly activeLeaseMs: number;
  private readonly maxIdleMs: number;
  private readonly now: () => number;
  private readonly setTimer: PresenceTimer;

  private readonly desktopSessions = new Map<string, DesktopSession>();
  /** Latest implicit desktop input per device/connection so disconnecting or
   * locking one computer clears only that computer's implicit activity. */
  private readonly implicitInputs = new Map<string, ImplicitActivity>();
  /** Paired mobile devices currently showing their app in the foreground. */
  private readonly mobileForeground = new Set<string>();
  /** Users currently held under desktop-active suppression (tracked to emit
   * onDesktopInactive on active -> inactive transitions). */
  private readonly holdingUsers = new Set<string>();
  /** Per-user lease expiry timer, rescheduled lazily to avoid per-keystroke churn. */
  private readonly userTimers = new Map<string, UserTimer>();

  /** When each user last interacted with the app at a desktop (ms). */
  private readonly interactedAt = new Map<string, number>();

  private readonly interactionListeners = new Set<(user: string, at: number) => void>();
  private readonly desktopInactiveListeners = new Set<(user: string) => void>();
  private readonly mobilePresenceListeners = new Set<(deviceId: string) => void>();

  private seq = 0;
  private closed = false;

  constructor(opts?: PresenceArbitratorOptions) {
    this.activeLeaseMs = Math.max(1, opts?.activeLeaseMs ?? DEFAULT_ACTIVE_LEASE_MS);
    this.maxIdleMs = Math.max(0, opts?.maxIdleMs ?? MAX_PRESENCE_IDLE_MS);
    this.now = opts?.now ?? (() => Date.now());
    this.setTimer = opts?.setTimer ?? defaultSetTimer;
  }

  /** Registers a newly connected desktop /ws page before its first activity report
   * so soundPage selection and `never_when_desktop_open` know it is open. */
  registerDesktopSession(
    sessionId: string,
    meta: {
      readonly client: 'desktop' | 'local' | 'remote';
      readonly user?: string;
      readonly deviceClass?: DeviceClass;
      readonly deviceId?: string;
      readonly isPage?: boolean;
    },
  ): void {
    if (this.closed || meta.deviceClass === 'mobile') return;
    if (this.desktopSessions.has(sessionId)) return;
    const user = normalizeDesktopUser(meta.client, meta.user);
    this.desktopSessions.set(sessionId, {
      sessionId,
      client: meta.client,
      user,
      deviceKey: deviceKeyFor(meta.client, sessionId, meta.deviceId),
      isPage: meta.isPage !== false,
      lastActiveAt: 0,
      activeSeq: 0,
      focused: false,
      screenLocked: false,
      reported: false,
      policySeq: 0,
    });
  }

  /** Records a desktop presence heartbeat or state transition (activity, focus,
   * OS screen lock, or mobile push policy update). */
  reportDesktop(report: DesktopPresenceReport): void {
    if (this.closed || report.deviceClass === 'mobile') return;
    const now = this.now();
    const user = normalizeDesktopUser(report.client, report.user);
    const idle = Number.isFinite(report.idleMs) ? Math.min(Math.max(report.idleMs, 0), this.maxIdleMs) : 0;
    const screenLocked = report.screenLocked === true;
    const focused = screenLocked ? false : Boolean(report.focused);
    const policy = report.mobilePolicy !== undefined ? normalizeMobilePushPolicy(report.mobilePolicy) : undefined;
    const existing = this.desktopSessions.get(report.sessionId);
    const seq = ++this.seq;
    const deviceKey = existing?.deviceKey ?? deviceKeyFor(report.client, report.sessionId, report.deviceId);
    const session: DesktopSession = {
      sessionId: report.sessionId,
      client: report.client,
      user,
      deviceKey,
      isPage: existing?.isPage ?? true,
      lastActiveAt: now - idle,
      activeSeq: seq,
      focused,
      screenLocked,
      reported: true,
      mobilePolicy: policy ?? existing?.mobilePolicy,
      policySeq: policy !== undefined ? seq : (existing?.policySeq ?? 0),
    };
    this.desktopSessions.set(report.sessionId, session);

    if (screenLocked) {
      // Lock/suspend applies to every session and implicit input channel
      // belonging to the same computer (built-in desktop or same paired desktop
      // device) so a frozen renderer cannot keep a stale active lease alive,
      // while other unlocked computers of the same user stay unaffected.
      for (const s of this.desktopSessions.values()) {
        if (s.deviceKey === deviceKey && s.user === user) {
          s.screenLocked = true;
          s.focused = false;
        }
      }
      if (user) {
        const allLocked = this.desktopSessionsOf(user).every((s) => s.screenLocked);
        for (const [k, entry] of [...this.implicitInputs.entries()]) {
          if (entry.user !== user || entry.at > now) continue;
          if (entry.deviceKey === deviceKey || (entry.anonymous && allLocked)) {
            this.implicitInputs.delete(k);
          }
        }
      }
    }

    if (user) {
      // Input elsewhere on the computer (the app not in front) shows only that
      // the user is there, not that they saw the app.
      if (focused) this.interacted(user, session.lastActiveAt);
      this.reconcileUser(user, now);
    }
  }

  /** Removes a closed desktop session (or implicit input connection) and
   * clears any implicit activity tied to that session or to a computer whose
   * last desktop session just disconnected. */
  removeDesktopSession(sessionId: string): void {
    const affectedUsers = new Set<string>();
    const existing = this.desktopSessions.get(sessionId);
    if (existing) {
      this.desktopSessions.delete(sessionId);
      if (existing.user) {
        affectedUsers.add(existing.user);
        const remainingForUser = this.desktopSessionsOf(existing.user);
        const remainingForDevice = remainingForUser.some((s) => s.deviceKey === existing.deviceKey);
        const noDesktopsLeft = remainingForUser.length === 0;
        for (const [k, entry] of [...this.implicitInputs.entries()]) {
          if (entry.user !== existing.user) continue;
          if (
            entry.sessionId === sessionId ||
            (!remainingForDevice && entry.deviceKey === existing.deviceKey) ||
            (noDesktopsLeft && entry.anonymous)
          ) {
            this.implicitInputs.delete(k);
          }
        }
      }
    }
    const directImplicit = this.implicitInputs.get(`sess:${sessionId}`);
    if (directImplicit) {
      this.implicitInputs.delete(`sess:${sessionId}`);
      affectedUsers.add(directImplicit.user);
    }
    if (this.closed || affectedUsers.size === 0) return;
    const now = this.now();
    for (const user of affectedUsers) this.reconcileUser(user, now);
  }

  /** Implicitly renews a desktop device/connection's activity lease when
   * non-mobile terminal input (excluding automatic input) or chat commands
   * arrive at the hub. */
  touchImplicitDesktopInput(who: {
    readonly client: string;
    readonly user?: string;
    readonly deviceClass?: DeviceClass;
    readonly deviceId?: string;
    readonly sessionId?: string;
  }): void {
    if (this.closed || who.deviceClass === 'mobile') return;
    const user = normalizeDesktopUser(who.client, who.user);
    if (!user) return;
    const now = this.now();
    const { key, deviceKey, anonymous } = implicitKeyFor(user, who.client, who.deviceId, who.sessionId);
    this.implicitInputs.set(key, {
      key,
      user,
      deviceKey,
      ...(who.sessionId ? { sessionId: who.sessionId } : {}),
      anonymous,
      at: now,
    });
    this.interacted(user, now);
    this.reconcileUser(user, now);
  }

  /** Records whether a paired mobile device currently displays its app in the foreground. */
  reportMobileForeground(deviceId: string, foreground: boolean): void {
    if (this.closed || !deviceId) return;
    const had = this.mobileForeground.has(deviceId);
    if (foreground === had) return;
    if (foreground) this.mobileForeground.add(deviceId);
    else this.mobileForeground.delete(deviceId);
    for (const fn of [...this.mobilePresenceListeners]) {
      try {
        fn(deviceId);
      } catch {
        // listener failure is isolated
      }
    }
  }

  /** Whether paired mobile deviceId is currently tracked as foreground. */
  isMobileForeground(deviceId: string): boolean {
    return this.mobileForeground.has(deviceId);
  }

  /** Returns the sessionId of the desktop page that should play notification sounds:
   * the most recently used page (tie-breaking on report sequence). */
  activeSoundPageId(): string | undefined {
    let best: DesktopSession | undefined;
    for (const s of this.desktopSessions.values()) {
      if (!s.isPage) continue;
      if (!best || s.lastActiveAt > best.lastActiveAt || (s.lastActiveAt === best.lastActiveAt && s.activeSeq > best.activeSeq)) {
        best = s;
      }
    }
    return best?.sessionId;
  }

  /** Arbitrates how a lock-screen push notification for `device` should be handled right now. */
  decideMobilePush(device: PairedDevice): MobileDeliveryDecision {
    if (this.mobileForeground.has(device.id)) return 'hold_mobile_foreground';
    const user = device.user;
    const now = this.now();
    // Lazily reconcile expiry for this user (important when clock advances in tests
    // or before the OS timer fires).
    this.reconcileUser(user, now);

    const openSessions = this.desktopSessionsOf(user);
    const hasOpenDesktop = openSessions.length > 0;
    const hasImplicitActive = this.hasActiveImplicitInput(user, now);
    if (!hasOpenDesktop && !hasImplicitActive) return 'deliver_now';

    const policy = this.effectivePolicy(openSessions);
    if (policy === 'always') return 'deliver_now';
    if (policy === 'never_when_desktop_open') {
      return hasOpenDesktop ? 'drop_desktop_open' : 'deliver_now';
    }
    // Default: 'suppress_when_desktop_active'
    const expiresAt = this.desktopLeaseExpiresAt(openSessions, user, now);
    return expiresAt !== undefined && expiresAt > now ? 'hold_desktop_active' : 'deliver_now';
  }

  /** Subscribes to a user's interactions with the app at a desktop, with when
   * each happened. */
  onDesktopInteraction(fn: (user: string, at: number) => void): () => void {
    this.interactionListeners.add(fn);
    return () => void this.interactionListeners.delete(fn);
  }

  /** Subscribes to transitions where a user's desktop leaves active suppression
   * (screen lock, lease expiry, disconnect, or policy change). */
  onDesktopInactive(fn: (user: string) => void): () => void {
    this.desktopInactiveListeners.add(fn);
    return () => void this.desktopInactiveListeners.delete(fn);
  }

  /** Subscribes to changes in a paired mobile device's foreground state. */
  onMobilePresence(fn: (deviceId: string) => void): () => void {
    this.mobilePresenceListeners.add(fn);
    return () => void this.mobilePresenceListeners.delete(fn);
  }

  /** Stops all timers and drops listeners. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const t of this.userTimers.values()) t.cancel();
    this.userTimers.clear();
    this.holdingUsers.clear();
    this.interactedAt.clear();
    this.interactionListeners.clear();
    this.desktopInactiveListeners.clear();
    this.mobilePresenceListeners.clear();
  }

  private interacted(user: string, at: number): void {
    if (at <= (this.interactedAt.get(user) ?? 0)) return;
    this.interactedAt.set(user, at);
    for (const fn of [...this.interactionListeners]) {
      try {
        fn(user, at);
      } catch {
        // listener failure is isolated
      }
    }
  }

  private desktopSessionsOf(user: string): DesktopSession[] {
    const out: DesktopSession[] = [];
    for (const s of this.desktopSessions.values()) {
      if (s.user === user) out.push(s);
    }
    return out;
  }

  private effectivePolicy(sessions: readonly DesktopSession[]): MobilePushPolicy {
    let best: DesktopSession | undefined;
    for (const s of sessions) {
      if (s.mobilePolicy !== undefined && (!best || s.policySeq > best.policySeq)) best = s;
    }
    return best?.mobilePolicy ?? 'suppress_when_desktop_active';
  }

  /** Returns the latest active-lease expiration timestamp (ms) among user's
   * unlocked desktop sessions and implicit desktop input, or undefined if none
   * is currently active at `now`. */
  private desktopLeaseExpiresAt(sessions: readonly DesktopSession[], user: string, now: number): number | undefined {
    let maxExpiry: number | undefined;
    for (const s of sessions) {
      if (!s.reported || s.screenLocked) continue;
      const exp = s.lastActiveAt + (s.focused ? Math.max(FOREGROUND_LEASE_MS, this.activeLeaseMs) : this.activeLeaseMs);
      if (exp > now && (maxExpiry === undefined || exp > maxExpiry)) maxExpiry = exp;
    }
    for (const [k, entry] of [...this.implicitInputs.entries()]) {
      if (entry.user !== user) continue;
      const exp = entry.at + this.activeLeaseMs;
      if (exp > now) {
        if (maxExpiry === undefined || exp > maxExpiry) maxExpiry = exp;
      } else {
        this.implicitInputs.delete(k);
      }
    }
    return maxExpiry;
  }

  private hasActiveImplicitInput(user: string, now: number): boolean {
    for (const [k, entry] of [...this.implicitInputs.entries()]) {
      if (entry.user !== user) continue;
      if (now - entry.at < this.activeLeaseMs) return true;
      this.implicitInputs.delete(k);
    }
    return false;
  }

  /** Updates a user's active-holding state and expiry timer, emitting
   * `onDesktopInactive(user)` when leaving desktop-active suppression. */
  private reconcileUser(user: string, now: number): void {
    if (this.closed) return;
    const sessions = this.desktopSessionsOf(user);
    const policy = this.effectivePolicy(sessions);
    const expiresAt = policy === 'suppress_when_desktop_active' ? this.desktopLeaseExpiresAt(sessions, user, now) : undefined;
    const activeNow = expiresAt !== undefined && expiresAt > now;
    const wasHolding = this.holdingUsers.has(user);

    if (activeNow) {
      this.holdingUsers.add(user);
      const existingTimer = this.userTimers.get(user);
      // Schedule a timer if none exists, or reschedule early if the deadline moved sooner.
      // Extending the deadline later does not churn the timer: when the current timer fires,
      // reconcileUser re-checks the true expiresAt and reschedules once for the remaining delta.
      if (!existingTimer || expiresAt < existingTimer.deadline) {
        existingTimer?.cancel();
        const delay = Math.max(0, expiresAt - now);
        const timer: UserTimer = {
          deadline: expiresAt,
          cancel: () => {},
        };
        this.userTimers.set(user, timer);
        timer.cancel = this.setTimer(() => {
          if (this.userTimers.get(user) !== timer) return;
          this.userTimers.delete(user);
          this.reconcileUser(user, this.now());
        }, delay);
      }
      return;
    }

    const existingTimer = this.userTimers.get(user);
    if (existingTimer) {
      existingTimer.cancel();
      this.userTimers.delete(user);
    }
    if (wasHolding) {
      this.holdingUsers.delete(user);
      for (const fn of [...this.desktopInactiveListeners]) {
        try {
          fn(user);
        } catch {
          // listener failure is isolated
        }
      }
    }
  }
}
