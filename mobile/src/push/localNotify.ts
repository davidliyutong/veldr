// Live local notifications & App Badge helpers for Mobile PWA.
//
// When the PWA has an active connection to the Hub and an agent finishes a turn
// or requires a user decision (approval / question / terminal blocked), fires a
// browser/OS notification via `ServiceWorkerRegistration.showNotification`
// (required for iOS/Android standalone PWAs) with a fallback to `new Notification`.

export interface LocalNotificationInput {
  readonly title: string;
  readonly body: string;
  readonly tag: string;
  readonly hubId: string;
  readonly machineId: string;
  readonly chatId?: string;
  readonly terminal?: string;
}

export type LocalNotificationPermission = NotificationPermission | 'unsupported';

export function getNotificationPermission(): LocalNotificationPermission {
  if (typeof Notification === 'undefined') return 'unsupported';
  return Notification.permission;
}

export async function requestLocalNotificationPermission(): Promise<LocalNotificationPermission> {
  if (typeof Notification === 'undefined') return 'unsupported';
  if (Notification.permission === 'granted' || Notification.permission === 'denied') {
    return Notification.permission;
  }
  try {
    return await Notification.requestPermission();
  } catch {
    return Notification.permission;
  }
}

/** The tag of a session's notification: the one the Hub's lock-screen
 * notifications of that chat or terminal carry (`<hub>|chat:<m>:<chat>`,
 * `<hub>|term:<m>:<terminal>`, backend/shared/push/dedup.ts). A page that
 * still runs while hidden (Android) and tells of a transition the Hub tells
 * too shows one notification, the later in place of the earlier. */
export function sessionNotificationTag(input: {
  readonly hubId: string;
  readonly source: 'chat' | 'terminal';
  readonly machineId: string;
  readonly chatId?: string;
  readonly terminal?: string;
}): string {
  const target =
    input.source === 'chat' ? `chat:${input.machineId}:${input.chatId ?? ''}` : `term:${input.machineId}:${input.terminal ?? ''}`;
  return `${input.hubId}|${target}`.slice(0, 160);
}

export function buildTargetUrl(input: {
  readonly hubId: string;
  readonly machineId: string;
  readonly chatId?: string;
  readonly terminal?: string;
}): string {
  const params = new URLSearchParams();
  params.set('hub', input.hubId);
  params.set('m', input.machineId);
  if (input.chatId) params.set('chat', input.chatId);
  if (input.terminal) params.set('terminal', input.terminal);
  return `/?${params.toString()}`;
}

export async function showLocalNotification(input: LocalNotificationInput): Promise<boolean> {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return false;
  const url = buildTargetUrl(input);
  const data = {
    hubId: input.hubId,
    machineId: input.machineId,
    ...(input.chatId ? { chatId: input.chatId } : {}),
    ...(input.terminal ? { terminal: input.terminal } : {}),
    url,
  };

  // Prefer ServiceWorkerRegistration.showNotification (works on iOS Home Screen & Android PWAs).
  if (typeof navigator !== 'undefined' && navigator.serviceWorker) {
    try {
      const reg = await navigator.serviceWorker.getRegistration?.();
      if (reg && typeof reg.showNotification === 'function') {
        await reg.showNotification(input.title, {
          body: input.body,
          tag: input.tag,
          icon: '/icon-192.png',
          badge: '/icon-192.png',
          data,
        });
        return true;
      }
    } catch {
      // Fall through to window Notification constructor.
    }
  }

  try {
    const n = new Notification(input.title, {
      body: input.body,
      tag: input.tag,
      icon: '/icon-192.png',
      data,
    });
    n.onclick = () => {
      if (typeof window !== 'undefined') {
        window.focus();
        window.dispatchEvent(new CustomEvent('mobile:open-target', { detail: data }));
      }
      n.close();
    };
    return true;
  } catch {
    return false;
  }
}

/** Updates the PWA home screen / dock badge count when supported (iOS 16.4+, Android, desktop). */
export function updateAppBadge(count: number): void {
  if (typeof navigator === 'undefined') return;
  const nav = navigator as Navigator & {
    setAppBadge?: (contents?: number) => Promise<void>;
    clearAppBadge?: () => Promise<void>;
  };
  try {
    if (count > 0 && typeof nav.setAppBadge === 'function') {
      void nav.setAppBadge(count).catch(() => {});
    } else if (count <= 0 && typeof nav.clearAppBadge === 'function') {
      void nav.clearAppBadge().catch(() => {});
    }
  } catch {
    // ignore unsupported environments
  }
}
