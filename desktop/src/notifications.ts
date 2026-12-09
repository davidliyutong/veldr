// Native OS notifications for the desktop shell (Electron Notification API),
// with strict payload validation, tag-based deduplication, bounded active
// tracking, and queued click routing back to the main window's page.
import {
  CONTRACT_LIMITS,
  decodeNotificationOptions,
  decodeNotificationTarget,
  type DesktopNotificationOptions,
  type NotificationTarget,
} from '../../web/src/host/contract';

export const MAX_NOTIFY_TITLE = CONTRACT_LIMITS.maxNotifyTitle;
export const MAX_NOTIFY_BODY = CONTRACT_LIMITS.maxNotifyBody;
export const MAX_NOTIFY_TAG = CONTRACT_LIMITS.maxNotifyTag;
export const MAX_NOTIFY_ID = CONTRACT_LIMITS.maxNotifyId;
export const MAX_NOTIFY_AGENT = CONTRACT_LIMITS.maxNotifyAgent;
export const MAX_ACTIVE_NOTIFICATIONS = 100;
export const MAX_BADGE_COUNT = CONTRACT_LIMITS.maxBadgeCount;

/** Validates a non-negative integer badge count, clamped to MAX_BADGE_COUNT. */
export function parseBadgeCount(v: unknown): number | undefined {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) return undefined;
  return Math.min(v, MAX_BADGE_COUNT);
}

/** Identifier or tag without control characters, bounded to max chars. */
export function sanitizeTag(v: unknown, max = MAX_NOTIFY_TAG): string | undefined {
  if (typeof v !== 'string' || !v || v.length > max) return undefined;
  if (/[\u0000-\u001f\u007f-\u009f]/.test(v)) return undefined;
  return v;
}

/** Validates and copies a notification click target; returns undefined for anything malformed. */
export function parseNotificationTarget(v: unknown): NotificationTarget | undefined {
  return decodeNotificationTarget(v);
}

/** Validates and normalizes notification options into a fresh plain object. */
export function parseNotificationOptions(v: unknown): DesktopNotificationOptions | undefined {
  return decodeNotificationOptions(v, false);
}

export interface NativeNotificationHandle {
  on(event: 'click' | 'close' | 'failed', listener: () => void): unknown;
  show(): void;
  close(): void;
}

export interface NotificationDeps {
  isSupported(): boolean;
  create(opts: { title: string; body?: string; silent?: boolean; urgency?: 'normal' | 'critical' | 'low' }): NativeNotificationHandle;
  showMain(): void;
  setBadgeCount?(count: number): void;
  maxActive?: number;
}

/** Manages native Electron notifications, deduplicating by tag and queuing
 * click targets until the main page is ready to receive them. */
export function createNotifications(deps: NotificationDeps) {
  const maxActive = deps.maxActive ?? MAX_ACTIVE_NOTIFICATIONS;
  const active = new Map<string, NativeNotificationHandle>();
  const pendingClicks: NotificationTarget[] = [];
  let sendClick: ((target: NotificationTarget) => void) | undefined;
  let seq = 0;

  function deliverClicks() {
    if (!sendClick) return;
    for (const target of pendingClicks.splice(0)) sendClick(target);
  }

  function enqueueClick(target: NotificationTarget) {
    if (pendingClicks.length >= maxActive) pendingClicks.shift();
    pendingClicks.push(target);
    deliverClicks();
  }

  function removeHandle(key: string, handle: NativeNotificationHandle) {
    if (active.get(key) === handle) active.delete(key);
  }

  return {
    supported(): boolean {
      try {
        return deps.isSupported();
      } catch {
        return false;
      }
    },

    show(raw: unknown): boolean {
      const opts = parseNotificationOptions(raw);
      if (!opts) return false;
      try {
        if (!deps.isSupported()) return false;
      } catch {
        return false;
      }
      const key = opts.tag ?? `__anon_${++seq}`;
      if (opts.tag) {
        const prev = active.get(opts.tag);
        if (prev) {
          active.delete(opts.tag);
          try {
            prev.close();
          } catch {}
        }
      }
      if (active.size >= maxActive) {
        const oldestKey = active.keys().next().value;
        if (oldestKey !== undefined) {
          const oldest = active.get(oldestKey);
          active.delete(oldestKey);
          try {
            oldest?.close();
          } catch {}
        }
      }
      let handle: NativeNotificationHandle;
      try {
        handle = deps.create({
          title: opts.title,
          ...(opts.body !== undefined ? { body: opts.body } : {}),
          ...(opts.silent !== undefined ? { silent: opts.silent } : {}),
          ...(opts.urgency !== undefined ? { urgency: opts.urgency } : {}),
        });
      } catch {
        return false;
      }
      active.set(key, handle);
      handle.on('click', () => {
        removeHandle(key, handle);
        deps.showMain();
        if (opts.target) enqueueClick(opts.target);
      });
      handle.on('close', () => removeHandle(key, handle));
      handle.on('failed', () => removeHandle(key, handle));
      try {
        handle.show();
        return true;
      } catch {
        removeHandle(key, handle);
        return false;
      }
    },

    close(rawTag: unknown): void {
      const tag = sanitizeTag(rawTag);
      if (!tag) return;
      const handle = active.get(tag);
      if (!handle) return;
      active.delete(tag);
      try {
        handle.close();
      } catch {}
    },

    setBadgeCount(raw: unknown): void {
      const count = parseBadgeCount(raw);
      if (count === undefined) return;
      try {
        deps.setBadgeCount?.(count);
      } catch {}
    },

    closeAll(): void {
      const handles = [...active.values()];
      active.clear();
      for (const h of handles) {
        try {
          h.close();
        } catch {}
      }
      try {
        deps.setBadgeCount?.(0);
      } catch {}
    },

    takenBy(send: ((target: NotificationTarget) => void) | undefined): void {
      sendClick = send;
      deliverClicks();
    },

    /** Exposed for tests. */
    activeCount(): number {
      return active.size;
    },
  };
}
