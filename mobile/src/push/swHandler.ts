// Service Worker HPKE Push Decryption & Safe Generic Fallback Handler
// (docs/features/53-mobile-pwa.md#notifications).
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
import { en } from '../i18n/en.ts';
import type { MobileNamespaceStore } from '../storage/idb.ts';
import { genericNotificationBody, notificationText } from './notificationText.ts';

export const DEFAULT_GENERIC_NOTIFICATION_TITLE = APP_NAME;
/** The generic reminder in English (genericNotificationBody words it in the phone's language). */
export const DEFAULT_GENERIC_NOTIFICATION_BODY = en['push.genericBody'];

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
  /** The languages to word the notification in (default: the one chosen in
   * the app, kept in IndexedDB, else the browser's). */
  readonly languages?: readonly string[];
}

const browserLanguages = (): readonly string[] =>
  typeof navigator === 'undefined' ? [] : navigator.languages?.length ? navigator.languages : [navigator.language];

/** The languages a notification is worded in: those asked for, else the one
 * chosen in the app (app/language.ts keeps it in IndexedDB, which the Service
 * Worker reads, its localStorage it cannot), then the browser's ('auto', or
 * nothing kept). */
export async function notificationLanguages(
  store: Pick<MobileNamespaceStore, 'getLanguage'>,
  opts?: ResolvePushOptions,
): Promise<readonly string[]> {
  if (opts?.languages) return opts.languages;
  let chosen: string | undefined;
  try {
    chosen = await store.getLanguage();
  } catch {
    chosen = undefined;
  }
  return chosen && chosen !== 'auto' ? [chosen, ...browserLanguages()] : browserLanguages();
}

function buildGenericFallback(languages: readonly string[], opts?: ResolvePushOptions): ResolvedPushNotification {
  return {
    title: opts?.genericTitle ?? DEFAULT_GENERIC_NOTIFICATION_TITLE,
    body: opts?.genericBody ?? genericNotificationBody(languages),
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

/** Extracts the Cloud's Web Push envelope `{ v: 1, eventId, ciphertext }` (`cloud/src/core/push.ts`). */
export function extractPushEnvelope(rawText: string | null | undefined): WebPushWireEnvelope | null {
  if (!rawText || typeof rawText !== 'string') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const candidate = parsed as Record<string, unknown>;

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
  const languages = await notificationLanguages(store, opts);
  const envelope = extractPushEnvelope(rawText);
  if (!envelope) {
    return buildGenericFallback(languages, opts);
  }

  let keys;
  try {
    keys = await store.listAllPushKeys();
  } catch {
    return buildGenericFallback(languages, opts);
  }

  if (keys.length === 0) {
    return buildGenericFallback(languages, opts);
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

      const text = notificationText(payload, languages);
      return {
        title: text.title,
        body: text.body,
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

  return buildGenericFallback(languages, opts);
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
