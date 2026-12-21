// Pure helper functions and constants for the Mobile PWA shell.
import { localPreferences, parsePreference } from '@workspace/client-core/preferences';
import { CloudApiError, type CloudUser, type MobileCloudClient } from '../auth/index.ts';
import { APP_SLUG } from '../brand.ts';
import { t } from '../i18n/index.ts';
import { LOCAL_ACCOUNT_ID, type HubPairingRecord, type MobileNamespaceStore, type UncertainActionRecord } from '../storage/index.ts';
import { CLOUD_REVOCATION_CODES, MobileNoiseError, MobileTransportError } from '../transport/index.ts';

/** Where the Hub the user last chose on this phone is kept (localStorage). */
export const LAST_CHOSEN_HUB_KEY = `${APP_SLUG}.mobile.lastChosenHubId`;

// Older clients stored only a hub id. A direct and a Cloud pairing can
// identify the same hub, so new selections retain the chosen route too.
export function preferredPairing(pairings: readonly HubPairingRecord[], requireRoute = false) {
  const raw = localPreferences.get(LAST_CHOSEN_HUB_KEY);
  if (!raw) return;
  if (!raw.startsWith('[')) return requireRoute ? undefined : pairings.find((p) => p.hubId === raw);
  const value = parsePreference(raw);
  if (Array.isArray(value) && value.length === 2) return pairings.find((p) => p.hubId === value[0] && p.nsKey === value[1]);
}

export function writeLastChosenHubId(hubId: string | null, pairingKey?: string): void {
  if (!hubId?.trim()) localPreferences.remove(LAST_CHOSEN_HUB_KEY);
  else if (pairingKey) localPreferences.write(LAST_CHOSEN_HUB_KEY, [hubId, pairingKey]);
  else localPreferences.set(LAST_CHOSEN_HUB_KEY, hubId.trim());
}

export interface PendingDeepLink {
  readonly hubId?: string;
  readonly machineId?: string;
  readonly chatId?: string;
  readonly terminal?: string;
}

/** Reconnecting waits 1 s, doubling to 30 s, as long as it takes (the
 * desktop app's hubs back off alike, `desktop/src/hubs/connections.ts`). */
export const BASE_RECONNECT_MS = 1_000;
export const MAX_RECONNECT_MS = 30_000;
/** A session that lasted this long was a good one: the next drop backs off from the start. */
export const STABLE_SESSION_MS = 10_000;
/** How long a session that may have died while the page was away has to answer its PING. */
export const FOREGROUND_PING_TIMEOUT_MS = 5_000;
/** Handshakes in a row that the Hub closed for no reason given after which
 * the phone says its key may have changed. */
export const KEY_HINT_AFTER_CLOSES = 3;

/** The wait before reconnect attempt n (from 0). */
export const reconnectDelay = (attempt: number): number => Math.min(BASE_RECONNECT_MS * 2 ** Math.min(attempt, 16), MAX_RECONNECT_MS);

/** What a failed connection means for the next one: `retry` it with
 * backoff, `stop` (nothing changes by trying again: the person acts), or the
 * phone's access was `revoked`. `unexplainedClose`: the Hub closed the
 * handshake giving no reason, which a key it no longer has looks like too. */
export interface ConnectFailure {
  readonly kind: 'retry' | 'stop' | 'revoked';
  readonly message: string;
  readonly unexplainedClose?: boolean;
}

/** Cloud's answers that mean this phone is not (or no longer) paired with the Hub there. */
const CLOUD_NOT_PAIRED = new Set(['device_not_paired', 'device_not_found', 'hub_not_found']);

/** Says what err, the failure of a connection to a Hub, means; closesBefore:
 * the unexplained handshake closes right before this one. */
export function classifyConnectFailure(err: unknown, closesBefore: number): ConnectFailure {
  if (err instanceof MobileNoiseError) {
    switch (err.code) {
      case 'device_revoked':
        return { kind: 'revoked', message: t('status.revoked') };
      case 'device_unknown':
        return { kind: 'stop', message: t('status.notPaired') };
      case 'proto_mismatch':
      case 'api_mismatch':
        return { kind: 'stop', message: t('status.versionMismatch') };
      case 'hub_pubkey_mismatch':
        return { kind: 'stop', message: t('status.hubKeyMismatch') };
      case 'handshake_timeout':
        return { kind: 'retry', message: t('status.handshakeTimeout') };
      case 'handshake_closed':
        switch (err.closeReason) {
          case 'max_sessions':
            return { kind: 'retry', message: t('status.closed.maxSessions') };
          case 'max_handshakes':
            return { kind: 'retry', message: t('status.closed.maxHandshakes') };
          case 'endpoint_restarted':
            return { kind: 'retry', message: t('status.closed.endpointRestarted') };
          case 'endpoint_stopped':
            return { kind: 'retry', message: t('status.closed.endpointStopped') };
          case 'handshake_timeout':
            return { kind: 'retry', message: t('status.handshakeTimeout') };
          default:
            return {
              kind: 'retry',
              message: closesBefore + 1 >= KEY_HINT_AFTER_CLOSES ? t('status.keyMaybeChanged') : t('status.closedByHub'),
              unexplainedClose: true,
            };
        }
      default:
        return { kind: 'retry', message: t('status.connectFailed', { message: err.code }) };
    }
  }
  if (err instanceof CloudApiError) {
    if (CLOUD_REVOCATION_CODES.has(err.code)) return { kind: 'revoked', message: t('status.revoked') };
    if (CLOUD_NOT_PAIRED.has(err.code)) return { kind: 'stop', message: t('status.notPaired') };
    if (err.status === 401) return { kind: 'stop', message: t('status.signInAgain') };
    return { kind: 'retry', message: t('status.connectFailed', { message: err.code }) };
  }
  if (err instanceof MobileTransportError && err.code === 'hub_unreachable') {
    return { kind: 'retry', message: t('status.hubUnreachable') };
  }
  if (err instanceof MobileTransportError && err.code === 'device_revoked') {
    return { kind: 'revoked', message: t('status.revoked') };
  }
  const code = err instanceof MobileTransportError ? err.code : null;
  return { kind: 'retry', message: code ? t('status.connectFailed', { message: code }) : t('status.connectFailedUnknown') };
}

/** Whether a session's close reason says the Hub revoked this phone. */
export const closedAsRevoked = (reason: string): boolean => /(?:^|[\s:(])device_revoked(?:$|[\s)])/.test(reason.trim());

/** Whether a newer session of this pairing (another tab or window) took this one's place. */
export const closedAsReplaced = (reason: string): boolean => reason.includes('session_replaced');

/** Reads optional notification deep-link query params (`?hub=&m=&chat=&terminal=`). */
export function readInitialDeepLink(): PendingDeepLink | null {
  if (typeof window === 'undefined' || !window.location?.search) return null;
  const params = new URLSearchParams(window.location.search);
  const hubId = params.get('hub')?.trim() || undefined;
  const machineId = params.get('m')?.trim() || undefined;
  const chatId = params.get('chat')?.trim() || undefined;
  const terminal = params.get('terminal')?.trim() || undefined;
  if (!hubId && !machineId && !chatId && !terminal) return null;
  return { hubId, machineId, chatId, terminal };
}

export function canAttemptConnect(
  pairing: HubPairingRecord,
  account: CloudUser | null,
  cloud: MobileCloudClient | null,
  mfaPending: boolean,
): boolean {
  const wssUrls = pairing.directEndpoints.filter((ep) => ep.kind === 'wss' && ep.url?.startsWith('wss://'));
  if (pairing.accountId === LOCAL_ACCOUNT_ID) {
    return wssUrls.length > 0;
  }
  if (!cloud || !account || mfaPending || pairing.accountId !== account.id) return false;
  return wssUrls.length > 0 || typeof RTCPeerConnection !== 'undefined';
}

/** Persists updated uncertain actions into the active `(accountId, hubId)` session record. */
export function persistUncertainActions(
  storage: MobileNamespaceStore,
  pairing: HubPairingRecord,
  items: readonly UncertainActionRecord[],
  previous: readonly UncertainActionRecord[],
): Promise<ReadonlySet<string>> {
  const before = new Set(previous.map((item) => item.id));
  const after = new Set(items.map((item) => item.id));
  const added = items.filter((item) => !before.has(item.id));
  const removed = [...before].filter((id) => !after.has(id));
  return storage.updateSession(pairing, { added, removed });
}

/** Persists `lastConnectedAt`, transport kind, and lease metadata for auto-reconnect on next open. */
export function persistConnectedSession(
  storage: MobileNamespaceStore,
  pairing: HubPairingRecord,
  transportKind: 'wss' | 'rtc',
  leaseExpiresAt: number | null,
): Promise<void> {
  return storage
    .updateSession(pairing, {
      transport: transportKind,
      connectedAt: Date.now(),
      leaseExpiresAt,
    })
    .then(() => {})
    .catch(() => {});
}
