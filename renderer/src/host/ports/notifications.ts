import type { DesktopNotificationOptions, NotificationTarget } from '@workspace/desktop-contract';

/** Native OS notifications and application icon badge count. */
export interface NotificationsPort {
  /** Whether the host provides native OS notifications outside Web Notification API. */
  readonly available: boolean;
  /** Whether the host exposes native app/dock badge count synchronization. */
  readonly canSetBadge: boolean;
  /** Reports whether the OS currently supports native notifications. */
  supported(): Promise<boolean>;
  /** Shows a native notification; resolves to whether it was shown. */
  show(opts: DesktopNotificationOptions): Promise<boolean>;
  /** Closes an active notification by deduplication tag. */
  close(tag: string): void;
  /** Sets the native app/dock badge count (0 clears it). */
  setBadgeCount(count: number): void;
  /** Subscribes to native notification click routing targets. */
  onClick(fn: (target: NotificationTarget) => void): () => void;
}
