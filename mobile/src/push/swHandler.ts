// Service Worker HPKE Push Decryption & Safe Generic Fallback Handler (PLAN.md §8.4).
//
// Decoupled from global `self` so it is both bundled directly into `dist/sw.js`
// AND thoroughly unit-tested in Vitest/Bun without needing a real browser SW host.
//
// Security invariants:
//   - Locally decrypts HPKE ciphertext using non-extractable Web Crypto `CryptoKey`s
//     stored in IndexedDB (`MobileNamespaceStore`).
//   - On ANY decryption failure (wrong key, missing key, tampered ciphertext, corrupt
//     envelope, eventId AAD mismatch), NEVER throws unhandled errors and NEVER leaks
//     raw ciphertext or exception prose — displays a safe generic reminder instead.

import { openPushNotification, type PushNotificationPayload, type WebPushWireEnvelope } from '../../../backend/shared/push/payload.ts';
import { APP_NAME } from '../brand.ts';
import type { MobileNamespaceStore } from '../storage/idb.ts';

export const DEFAULT_GENERIC_NOTIFICATION_TITLE = APP_NAME;
export const DEFAULT_GENERIC_NOTIFICATION_BODY = 'New agent activity — open the app to view details.';

export interface ResolvedPushNotification {
  readonly title: string;
  readonly body: string;
  readonly tag: string;
  readonly icon: string;
  readonly badge: string;
  readonly decrypted: boolean;
  readonly fallback: boolean;
  readonly payload?: PushNotificationPayload;
  readonly data: {
    readonly decrypted: boolean;
    readonly fallback: boolean;
    readonly eventId?: string;
    readonly hubId?: string;
    readonly machineId?: string;
    readonly chatId?: string;
    readonly terminal?: string;
    readonly kind?: string;
    readonly url: string;
  };
}

export interface ResolvePushOptions {
  readonly genericTitle?: string;
  readonly genericBody?: string;
  readonly iconUrl?: string;
  readonly badgeUrl?: string;
}

function buildGenericFallback(opts?: ResolvePushOptions): ResolvedPushNotification {
  return {
    title: opts?.genericTitle ?? DEFAULT_GENERIC_NOTIFICATION_TITLE,
    body: opts?.genericBody ?? DEFAULT_GENERIC_NOTIFICATION_BODY,
    tag: 'generic-alert',
    icon: opts?.iconUrl ?? '/icon-192.png',
    badge: opts?.badgeUrl ?? '/icon-192.png',
    decrypted: false,
    fallback: true,
    data: {
      decrypted: false,
      fallback: true,
      url: '/',
    },
  };
}

/**
 * Extracts `{ v: 1, eventId, ciphertext }` from either:
 *   1. Cloud Worker standard Web Push envelope (`{ v: 1, eventId, ciphertext }`)
 *   2. iOS 18.4+ Declarative Web Push envelope (`{ web_push: 8030, notification, data: { v: 1, eventId, ciphertext } }`)
 */
export function extractPushEnvelope(rawText: string | null | undefined): WebPushWireEnvelope | null {
  if (!rawText || typeof rawText !== 'string') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;

  // Support both direct envelope and iOS 18.4+ declarative wrapper.
  const candidate =
    obj.web_push === 8030 && obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)
      ? (obj.data as Record<string, unknown>)
      : obj;

  if (candidate.v !== 1) return null;
  if (typeof candidate.eventId !== 'string' || !candidate.eventId.trim()) return null;
  if (typeof candidate.ciphertext !== 'string' || !candidate.ciphertext.trim()) return null;

  return {
    v: 1,
    eventId: candidate.eventId.trim(),
    ciphertext: candidate.ciphertext.trim(),
  };
}

/** Builds a safe deep-link route within the PWA origin from a decrypted notification payload. */
export function buildNotificationNavigateUrl(payload: PushNotificationPayload): string {
  const params = new URLSearchParams();
  params.set('hub', payload.hubId);
  params.set('m', payload.machineId);
  if (payload.chatId) params.set('chat', payload.chatId);
  if (payload.terminal) params.set('terminal', payload.terminal);
  return `/?${params.toString()}`;
}

/**
 * Resolves raw incoming Web Push data into a displayable notification descriptor:
 *   - Decrypts HPKE ciphertext locally with non-extractable keys in IndexedDB.
 *   - Returns rich preview on valid decryption.
 *   - Falls back cleanly to a non-sensitive generic reminder on ANY failure.
 */
export async function resolvePushNotificationDisplay(
  rawText: string | null | undefined,
  store: MobileNamespaceStore,
  opts?: ResolvePushOptions,
): Promise<ResolvedPushNotification> {
  const envelope = extractPushEnvelope(rawText);
  if (!envelope) {
    return buildGenericFallback(opts);
  }

  let keys;
  try {
    keys = await store.listAllPushKeys();
  } catch {
    return buildGenericFallback(opts);
  }

  if (keys.length === 0) {
    return buildGenericFallback(opts);
  }

  for (const keyRecord of keys) {
    try {
      const payload = await openPushNotification({
        recipient: {
          privateKey: keyRecord.privateKey,
          publicKey: keyRecord.publicKeyRaw,
        },
        eventId: envelope.eventId,
        ciphertext: envelope.ciphertext,
      });

      return {
        title: payload.title,
        body: payload.body,
        tag: payload.tag,
        icon: opts?.iconUrl ?? '/icon-192.png',
        badge: opts?.badgeUrl ?? '/icon-192.png',
        decrypted: true,
        fallback: false,
        payload,
        data: {
          decrypted: true,
          fallback: false,
          eventId: payload.eventId,
          hubId: payload.hubId,
          machineId: payload.machineId,
          ...(payload.chatId ? { chatId: payload.chatId } : {}),
          ...(payload.terminal ? { terminal: payload.terminal } : {}),
          kind: payload.kind,
          url: buildNotificationNavigateUrl(payload),
        },
      };
    } catch {
      // Try next stored key (e.g. multi-hub / multi-account). Never leak raw error or ciphertext.
    }
  }

  return buildGenericFallback(opts);
}

export type ShowNotificationFn = (
  title: string,
  options: {
    readonly body: string;
    readonly tag: string;
    readonly icon: string;
    readonly badge: string;
    readonly data: ResolvedPushNotification['data'];
  },
) => Promise<void> | void;

/** Full Service Worker `push` event handler entry point. */
export async function handleServiceWorkerPush(
  rawText: string | null | undefined,
  store: MobileNamespaceStore,
  showNotification: ShowNotificationFn,
  opts?: ResolvePushOptions,
): Promise<ResolvedPushNotification> {
  const resolved = await resolvePushNotificationDisplay(rawText, store, opts);
  await showNotification(resolved.title, {
    body: resolved.body,
    tag: resolved.tag,
    icon: resolved.icon,
    badge: resolved.badge,
    data: resolved.data,
  });
  return resolved;
}
