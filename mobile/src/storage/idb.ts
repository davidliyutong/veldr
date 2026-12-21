// @state mobile-sessions | Account, hub and pairing generation | reconnect, review, expiry or pairing replacement | merge deltas within the pairing transaction | exclude terminal input and expire replay details independently | Mobile lease and unresolved user actions
// IndexedDB storage with strict `(accountId, hubId)` namespace isolation (PLAN.md §8.4).
//
// Stores:
//   - `device_keys`: non-extractable Web Crypto key bundles per account
//   - `push_keys`:   non-extractable HPKE push private keys per `(accountId, hubId)` (read by Service Worker!)
//   - `pairings`:    paired Hub records with pinned Hub static public key, scoped by `(accountId, hubId)`
//   - `sessions`:    active session lease & uncertain-action queue, scoped by `(accountId, hubId)`
//   - `ui_state`:    the page shown and the workspace, chat or terminal selected, scoped by `(accountId, hubId)`
//   - `prefs`:       the phone's own choices the Service Worker needs (the language notifications are worded in)
//
// Zero DOM-only dependencies so both the main PWA and Service Worker (`sw.ts`)
// open and read the exact same IndexedDB stores cleanly.

import { MOBILE_IDB_NAME } from '../brand.ts';
import {
  unwrapDeviceKeyRecord,
  unwrapScopedPushKeyRecord,
  type HpkePushKeyRecord,
  type MobileDeviceKeyBundle,
  type PersistedDeviceKeyRecord,
  type PersistedPushKeyRecord,
} from './keys.ts';

/** 2 added preferences. 3 removes typed input. 4 excludes writers that replace whole review lists. */
export const IDB_VERSION = 4;

/** The namespace's account of hubs paired directly by code over their WSS
 * endpoint (`../auth/directPairing.ts`), which belong to no cloud account.
 * Cloud account ids never take this value. */
export const LOCAL_ACCOUNT_ID = 'local';

export type StoreName = 'device_keys' | 'push_keys' | 'pairings' | 'sessions' | 'ui_state' | 'prefs';

const ALL_STORES: readonly StoreName[] = ['device_keys', 'push_keys', 'pairings', 'sessions', 'ui_state', 'prefs'];

/** The key of the language choice in `prefs`. */
const LANGUAGE_PREF = 'language';
const PENDING_UNREGISTER_PREF = 'push.pendingUnregister';

/** A push subscription's Cloud registration this phone has to end still. */
export interface PendingPushUnregistration {
  readonly accountId: string;
  readonly routingId: string;
  /** When it was put aside (ms): one too old is dropped. */
  readonly since: number;
  readonly generation?: string;
}

export interface DirectEndpointRecord {
  readonly kind: 'wss' | 'rtc' | 'lan';
  readonly url?: string;
  readonly certPin?: string;
  readonly priority: number;
}

/** Paired Hub record strictly scoped to `(accountId, hubId)`. */
export interface HubPairingRecord {
  readonly nsKey: string;
  /** The cloud account of a pairing made through the cloud (v1 QR payload),
   * or LOCAL_ACCOUNT_ID for one made directly with the Hub by code. */
  readonly accountId: string;
  readonly hubId: string;
  /** The Hub's own name: its pairing offer's, the Cloud directory's, then
   * what the Hub tells on each connection (`hub_name`); '' while none did.
   * A cloud pairing of an earlier release kept the Hub's id here instead.
   * Shown through `model/hubName.ts` `hubLabel`, never as it is. */
  readonly hubName: string;
  /** The name the user gave the Hub on this phone, shown instead of its own. */
  readonly customName?: string;
  /** The name of the Hub's host as its machines tell it, for a Hub of an
   * earlier release that tells no name of its own: shown only while
   * hubName is none, never kept as it. */
  readonly hostName?: string;
  /** Pinned 32-byte Hub static X25519 public key (base64url) captured from QR pairing. */
  readonly hubPubkey: string;
  /** The Hub's id of this device; '' when a direct pairing found the device
   * already paired and the Hub did not say. */
  readonly deviceId: string;
  /** The confirmed Cloud session, so removal cannot revoke a newer pairing. */
  readonly cloudPairingId?: string;
  readonly deviceName: string;
  readonly directEndpoints: readonly DirectEndpointRecord[];
  readonly pushRoutingId: string | null;
  readonly pushPubkey: string | null;
  /** Local generations. Older records acquire them on replacement or a routing change. */
  readonly pairingGeneration?: string;
  /** Older installations already have drafts under the account and hub alone. */
  readonly viewScopeVersion?: 2;
  readonly routingGeneration?: string;
  readonly pairedAt: number;
  readonly revoked: boolean;
}

export function samePairing(a: HubPairingRecord, b: HubPairingRecord) {
  return (
    a.nsKey === b.nsKey &&
    a.accountId === b.accountId &&
    a.hubId === b.hubId &&
    a.pairingGeneration === b.pairingGeneration &&
    a.pairedAt === b.pairedAt &&
    a.hubPubkey === b.hubPubkey &&
    a.deviceId === b.deviceId &&
    a.cloudPairingId === b.cloudPairingId &&
    a.pushPubkey === b.pushPubkey &&
    a.revoked === b.revoked
  );
}

export interface UncertainActionRecord {
  /** Retain the unknown outcome for review without enabling replay. */
  readonly reviewOnly?: 'retry' | 'previous_pairing' | 'expired';
  readonly id: string;
  readonly kind: 'approval' | 'chat' | 'terminal' | 'session';
  readonly targetId: string;
  readonly summary: string;
  readonly payload: Record<string, unknown>;
  readonly sentAt: number;
  readonly disconnectedAt: number;
}

// The user resolves the outcome. Replay data has a shorter lifetime and
// is never renewed by reloading a page, reconnecting or undoing a dismissal.
const REVIEW_WINDOW_MS = 7 * 86400000;
function expired(item: UncertainActionRecord, now: number) {
  return (
    item.reviewOnly === 'expired' ||
    !Number.isSafeInteger(item.disconnectedAt) ||
    item.disconnectedAt > now ||
    now - item.disconnectedAt >= REVIEW_WINDOW_MS
  );
}

function reviewMarker(item: UncertainActionRecord, reviewOnly: 'previous_pairing' | 'expired'): UncertainActionRecord {
  const { id, kind, sentAt, disconnectedAt } = item;
  return { id, kind, sentAt, disconnectedAt, reviewOnly, targetId: '', summary: '', payload: {} };
}

// Only fields that identify the destination or are needed for the reviewed
// action can cross into storage. In particular, never persist terminal input
// or its preview. Keep operation-specific fields out of retry markers.
function persistentActions(items: readonly UncertainActionRecord[], now = Date.now()): UncertainActionRecord[] {
  return items.map((item) => {
    if (item.reviewOnly === 'previous_pairing') return reviewMarker(item, 'previous_pairing');
    if (expired(item, now)) return reviewMarker(item, 'expired');
    const { id, kind, sentAt, disconnectedAt } = item;
    const payload: Record<string, unknown> = {};
    const copy = (...names: string[]) => {
      for (const name of names) {
        const value = item.payload?.[name];
        if (typeof value === 'string') payload[name] = value;
      }
    };
    copy('machineId');
    if (kind === 'terminal' || kind === 'session') copy('terminal');
    else copy('chatId');
    if (!item.reviewOnly) {
      if (kind === 'session') copy('session');
      if (kind === 'chat') copy('text', 'clientId', 'delivery');
      if (kind === 'approval') {
        copy('decision', 'approvalId', 'questionId', 'optionId');
        if (item.payload?.cancelled === true) payload.cancelled = true;
        const answers = item.payload?.answers;
        if (
          answers &&
          typeof answers === 'object' &&
          !Array.isArray(answers) &&
          Object.values(answers).every((a) => Array.isArray(a) && a.every((v) => typeof v === 'string'))
        )
          payload.answers = answers;
      }
    }
    return {
      id,
      kind,
      sentAt,
      disconnectedAt,
      ...(item.reviewOnly ? { reviewOnly: item.reviewOnly } : {}),
      targetId: kind === 'terminal' ? String(payload.terminal ?? '') : item.targetId,
      summary: kind === 'terminal' || item.reviewOnly ? '' : item.summary,
      payload,
    };
  });
}

/** Active session lease & reconnect safety state strictly scoped to `(accountId, hubId)`. */
export interface IsolatedSessionRecord {
  readonly nsKey: string;
  readonly accountId: string;
  readonly hubId: string;
  readonly leaseId: string | null;
  readonly leaseToken: string | null;
  readonly leaseExpiresAt: number | null;
  readonly lastTransportKind: 'rtc' | 'wss' | null;
  readonly lastConnectedAt: number | null;
  /** Actions whose outcome became unknown on disconnect — NEVER auto-resent on reconnect. */
  readonly uncertainActions: readonly UncertainActionRecord[];
}

/** Where the user was on a Hub, strictly scoped to `(accountId, hubId)`:
 * shown again at the next start (app/uiState.ts). */
type UiStateWrite = {
  readonly accountId: string;
  readonly hubId: string;
  readonly updatedAt: number;
} & (
  | { activeTab: 'home'; selectedChatId: null; selectedChatMachineId?: null; selectedTerminalId: null; selectedTerminalMachineId?: null }
  | { activeTab: 'chat'; selectedChatId: string; selectedChatMachineId: string; selectedTerminalId: null; selectedTerminalMachineId?: null }
  | {
      activeTab: 'terminal';
      selectedChatId: null;
      selectedChatMachineId?: null;
      selectedTerminalId: string;
      selectedTerminalMachineId: string;
    }
);

export type IsolatedUiStateRecord = Readonly<UiStateWrite> & { readonly superseded?: true; readonly nsKey: string };

/**
 * Collision-free, length-prefixed composite key for `(accountId, hubId)`.
 * Guarantees that `("a|b", "c")` and `("a", "b|c")` ALWAYS produce distinct keys.
 */
export function encodeNamespaceKey(accountId: string, hubId: string): string {
  const acc = accountId.trim();
  const hub = hubId.trim();
  if (!acc || !hub) {
    throw new Error('accountId and hubId must be non-empty for namespace isolation');
  }
  return `${acc.length}:${acc}|${hub.length}:${hub}`;
}

const accountStores = ['device_keys', 'pairings', 'sessions', 'ui_state', 'push_keys'] as const;
type AccountStore = (typeof accountStores)[number];
function accountPrefix(id: string) {
  return id.length + ':' + id + '|';
}

// Only the store's actual key can locate a record for deletion. A record
// disagreeing with that key invalidates the whole account transaction.
function matchesAccountKey(store: AccountStore, accountId: string, key: unknown, value: unknown) {
  const row = value as { accountId?: unknown; hubId?: unknown; nsKey?: unknown } | null;
  if (!row || row.accountId !== accountId || typeof key !== 'string') return false;
  if (store === 'device_keys') return key === accountId;
  return (
    typeof row.hubId === 'string' &&
    !!row.hubId.trim() &&
    row.hubId === row.hubId.trim() &&
    encodeNamespaceKey(accountId, row.hubId) === key &&
    (store === 'push_keys' || row.nsKey === key)
  );
}

// A confirmed removal can only retire the selected pairing and its own rows.
// A staged push key has a separate lifetime, checked by ownsPushKey.
function removalTarget(expected: HubPairingRecord, key: string, current: unknown, session: unknown, place: unknown) {
  const { accountId } = expected;
  if (!matchesAccountKey('pairings', accountId, key, current) || !samePairing(current as HubPairingRecord, expected)) return;
  if (session !== undefined && !matchesAccountKey('sessions', accountId, key, session)) return;
  if (place !== undefined && !matchesAccountKey('ui_state', accountId, key, place)) return;
  return current as HubPairingRecord;
}

// A fresh pairing can reuse both identifiers and keys. Previous commands
// and leases must never become actionable for that new pairing. Preserve
// evidence that an unresolved operation existed, without its destination.
function retireSession(pairing: HubPairingRecord, previous: unknown, session?: IsolatedSessionRecord): IsolatedSessionRecord | undefined {
  const { accountId, nsKey } = pairing;
  if (
    !matchesAccountKey('pairings', accountId, nsKey, pairing) ||
    (previous !== undefined && !matchesAccountKey('pairings', accountId, nsKey, previous))
  )
    throw Error('Invalid pairing namespace');
  if (session === undefined) return;
  if (!matchesAccountKey('sessions', accountId, nsKey, session) || !Array.isArray(session.uncertainActions))
    throw Error('Invalid session namespace');
  const seen = new Set<string>();
  const uncertainActions = session.uncertainActions.map((row): UncertainActionRecord => {
    if (
      !row ||
      typeof row.id !== 'string' ||
      !row.id ||
      seen.has(row.id) ||
      !['approval', 'chat', 'terminal', 'session'].includes(row.kind) ||
      !Number.isFinite(row.sentAt) ||
      !Number.isFinite(row.disconnectedAt)
    )
      throw Error('Invalid review record');
    seen.add(row.id);
    return reviewMarker(row, 'previous_pairing');
  });
  return {
    ...session,
    leaseId: null,
    leaseToken: null,
    leaseExpiresAt: null,
    lastTransportKind: null,
    lastConnectedAt: null,
    uncertainActions,
  };
}

function retirePlace(record: HubPairingRecord, ui?: IsolatedUiStateRecord) {
  if (ui === undefined) return;
  if (!matchesAccountKey('ui_state', record.accountId, record.nsKey, ui)) throw Error('Invalid UI state namespace');
  return { ...ui, superseded: true as const };
}

export interface PairingAttempt {
  readonly previous: HubPairingRecord | undefined;
  readonly devicePublicKey: string;
  readonly signal?: AbortSignal;
}

// Check the inputs that authorized this replacement inside the transaction
// that retires the lease and the old view. Names can change independently.
function confirmedPairing(
  record: HubPairingRecord,
  attempt: PairingAttempt | undefined,
  previous: HubPairingRecord | undefined,
  device: unknown,
  push: unknown,
) {
  if (!attempt) return record;
  attempt.signal?.throwIfAborted();
  const expected = attempt.previous;
  if (
    (expected ? !previous || !samePairing(previous, expected) : previous !== undefined) ||
    !(isPersistedDeviceKeyRecord(device) || isDirectDeviceKeyBundle(device)) ||
    device.accountId !== record.accountId ||
    !attempt.devicePublicKey ||
    device.noisePublicKeyB64Url !== attempt.devicePublicKey ||
    (record.accountId !== LOCAL_ACCOUNT_ID && !ownsPushKey(record, push))
  )
    throw Object.assign(new Error('pairing_changed'), { code: 'pairing_changed' });
  if (!previous || previous.hubPubkey !== record.hubPubkey) return record;
  const next = { ...record };
  if (!next.hubName && previous.hubName !== previous.hubId) next.hubName = previous.hubName;
  if (previous.customName) next.customName = previous.customName;
  else delete next.customName;
  return next;
}

/** Low-level key-value store abstraction implemented by both real IndexedDB and in-memory test driver. */
export interface MobileIdbDriver {
  get<T>(store: StoreName, key: string): Promise<T | undefined>;
  put<T>(store: StoreName, key: string, value: T): Promise<void>;
  /** Returning undefined from change leaves the key untouched. */
  update<T>(store: StoreName, key: string, change: (value: T | undefined) => T | undefined, expected?: HubPairingRecord): Promise<void>;
  replacePairing(record: HubPairingRecord, attempt?: PairingAttempt): Promise<HubPairingRecord>;
  removePairing(expected: HubPairingRecord): Promise<HubPairingRecord | undefined>;
  removeAccount(accountId: string): Promise<void>;
  delete(store: StoreName, key: string): Promise<void>;
  getAll<T>(store: StoreName): Promise<T[]>;
  clear(store: StoreName): Promise<void>;
  close(): void;
}

/** Real browser & Service Worker IndexedDB driver (stores non-extractable CryptoKeys natively). */
export class BrowserIndexedDbDriver implements MobileIdbDriver {
  private readonly dbName: string;
  private dbPromise: Promise<IDBDatabase> | null = null;

  constructor(dbName: string = MOBILE_IDB_NAME) {
    this.dbName = dbName;
  }

  private open(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise;
    if (typeof indexedDB === 'undefined') {
      return Promise.reject(new Error('IndexedDB is unavailable in this environment'));
    }
    const opening = new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(this.dbName, IDB_VERSION);
      req.onupgradeneeded = (event) => {
        const db = req.result;
        for (const name of ALL_STORES) {
          if (!db.objectStoreNames.contains(name)) {
            db.createObjectStore(name);
          }
        }
        if (event.oldVersion > 0 && event.oldVersion < 4) {
          const scan = req.transaction!.objectStore('sessions').openCursor();
          scan.onsuccess = () => {
            const cursor = scan.result;
            if (!cursor) return;
            const session = cursor.value as IsolatedSessionRecord;
            if (matchesAccountKey('sessions', session?.accountId, cursor.key, session) && Array.isArray(session?.uncertainActions)) {
              cursor.update({ ...session, uncertainActions: persistentActions(session.uncertainActions) });
            }
            cursor.continue();
          };
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        // A newer version of the app (a page, or its Service Worker) upgrades
        // the database: this connection steps aside, and the next use opens
        // it again.
        db.onversionchange = () => {
          db.close();
          if (this.dbPromise === opening) this.dbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        this.dbPromise = null;
        reject(req.error ?? new Error('Failed to open IndexedDB'));
      };
    });
    this.dbPromise = opening;
    return opening;
  }

  async get<T>(store: StoreName, key: string): Promise<T | undefined> {
    const db = await this.open();
    return new Promise<T | undefined>((resolve, reject) => {
      const tx = db.transaction(store, 'readonly');
      const req = tx.objectStore(store).get(key);
      req.onsuccess = () => resolve(req.result as T | undefined);
      req.onerror = () => reject(req.error ?? new Error(`IDB get failed on ${store}`));
    });
  }

  async put<T>(store: StoreName, key: string, value: T): Promise<void> {
    const db = await this.open();
    return new Promise<void>((resolve, reject) => {
      const tx = db.transaction(store, 'readwrite');
      tx.objectStore(store).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error(`IDB put failed on ${store}`));
      tx.onabort = () => reject(tx.error ?? new Error(`IDB put aborted on ${store}`));
    });
  }

  async update<T>(
    store: StoreName,
    key: string,
    change: (value: T | undefined) => T | undefined,
    expected?: HubPairingRecord,
  ): Promise<void> {
    const db = await this.open();
    return new Promise<void>((resolve, reject) => {
      const tx = db.transaction(expected ? ['pairings', store] : store, 'readwrite');
      const pairing = expected ? tx.objectStore('pairings').get(key) : undefined;
      const target = tx.objectStore(store);
      const req = target.get(key);
      req.onsuccess = () => {
        try {
          if (expected && (expected.nsKey !== key || !pairing?.result || !samePairing(pairing.result, expected) || pairing.result.revoked))
            return;
          const next = change(req.result as T | undefined);
          if (next !== undefined) target.put(next, key);
        } catch (error) {
          tx.abort();
          reject(error);
        }
      };
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error('IDB update aborted'));
    });
  }

  async replacePairing(record: HubPairingRecord, attempt?: PairingAttempt): Promise<HubPairingRecord> {
    const db = await this.open();
    const signal = attempt?.signal;
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(['pairings', 'sessions', 'ui_state', 'device_keys', 'push_keys'], 'readwrite');
      const abort = () => {
        try {
          tx.abort();
        } catch {
          /* already committed */
        }
      };
      signal?.addEventListener('abort', abort, { once: true });
      const device = attempt && tx.objectStore('device_keys').get(record.accountId);
      const push = attempt && tx.objectStore('push_keys').get(record.nsKey);
      let saved: HubPairingRecord;
      const pairings = tx.objectStore('pairings'),
        sessions = tx.objectStore('sessions');
      const previous = pairings.get(record.nsKey);
      const session = sessions.get(record.nsKey);
      const places = tx.objectStore('ui_state');
      const place = places.get(record.nsKey);
      place.onsuccess = () => {
        try {
          saved = confirmedPairing(record, attempt, previous.result, device?.result, push?.result);
          const next = retireSession(saved, previous.result, session.result);
          const retired = retirePlace(record, place.result);
          if (retired) places.put(retired, record.nsKey);
          if (next) sessions.put(next, record.nsKey);
          pairings.put(saved, record.nsKey);
        } catch (error) {
          tx.abort();
          reject(error);
        }
      };
      tx.oncomplete = () => {
        signal?.removeEventListener('abort', abort);
        resolve(saved);
      };
      tx.onabort = () => {
        signal?.removeEventListener('abort', abort);
        reject(signal?.reason ?? tx.error ?? new Error('IDB pairing replacement aborted'));
      };
    });
  }

  async removePairing(expected: HubPairingRecord): Promise<HubPairingRecord | undefined> {
    const db = await this.open();
    const key = encodeNamespaceKey(expected.accountId, expected.hubId);
    return new Promise((resolve, reject) => {
      const tx = db.transaction(['pairings', 'sessions', 'ui_state', 'push_keys'], 'readwrite');
      const pairing = tx.objectStore('pairings').get(key);
      const session = tx.objectStore('sessions').get(key);
      const place = tx.objectStore('ui_state').get(key);
      const push = tx.objectStore('push_keys').get(key);
      let removed: HubPairingRecord | undefined;
      push.onsuccess = () => {
        removed = removalTarget(expected, key, pairing.result, session.result, place.result);
        if (!removed) return;
        for (const store of ['pairings', 'sessions', 'ui_state']) tx.objectStore(store).delete(key);
        if (ownsPushKey(removed, push.result)) tx.objectStore('push_keys').delete(key);
      };
      tx.oncomplete = () => resolve(removed);
      tx.onabort = () => reject(tx.error ?? new Error('IDB removal aborted'));
    });
  }

  async removeAccount(accountId: string): Promise<void> {
    const db = await this.open();
    const prefix = accountPrefix(accountId);
    return new Promise((resolve, reject) => {
      const tx = db.transaction([...accountStores], 'readwrite');
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error('Invalid account namespace'));
      for (const store of accountStores) {
        const range = store === 'device_keys' ? IDBKeyRange.only(accountId) : IDBKeyRange.bound(prefix, prefix + '\uffff');
        const request = tx.objectStore(store).openCursor(range);
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) return;
          if (!matchesAccountKey(store, accountId, cursor.primaryKey, cursor.value)) {
            tx.abort();
            return;
          }
          cursor.delete();
          cursor.continue();
        };
      }
    });
  }

  async delete(store: StoreName, key: string): Promise<void> {
    const db = await this.open();
    return new Promise<void>((resolve, reject) => {
      const tx = db.transaction(store, 'readwrite');
      tx.objectStore(store).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error(`IDB delete failed on ${store}`));
    });
  }

  async getAll<T>(store: StoreName): Promise<T[]> {
    const db = await this.open();
    return new Promise<T[]>((resolve, reject) => {
      const tx = db.transaction(store, 'readonly');
      const req = tx.objectStore(store).getAll();
      req.onsuccess = () => resolve((req.result as T[]) ?? []);
      req.onerror = () => reject(req.error ?? new Error(`IDB getAll failed on ${store}`));
    });
  }

  async clear(store: StoreName): Promise<void> {
    const db = await this.open();
    return new Promise<void>((resolve, reject) => {
      const tx = db.transaction(store, 'readwrite');
      tx.objectStore(store).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error(`IDB clear failed on ${store}`));
    });
  }

  close(): void {
    if (!this.dbPromise) return;
    const p = this.dbPromise;
    this.dbPromise = null;
    void p.then((db) => db.close()).catch(() => {});
  }
}

/**
 * In-memory IndexedDB-compatible driver for tests and fallback environments.
 * Preserves live non-extractable `CryptoKey` handles just like IndexedDB structured cloning.
 */
export class MemoryIndexedDbDriver implements MobileIdbDriver {
  private readonly stores = new Map<StoreName, Map<string, unknown>>(ALL_STORES.map((s) => [s, new Map()]));

  async get<T>(store: StoreName, key: string): Promise<T | undefined> {
    return this.stores.get(store)?.get(key) as T | undefined;
  }

  async put<T>(store: StoreName, key: string, value: T): Promise<void> {
    this.stores.get(store)!.set(key, value);
  }

  async update<T>(
    store: StoreName,
    key: string,
    change: (value: T | undefined) => T | undefined,
    expected?: HubPairingRecord,
  ): Promise<void> {
    const current = this.stores.get('pairings')!.get(key) as HubPairingRecord | undefined;
    if (expected && (expected.nsKey !== key || !current || !samePairing(current, expected) || current.revoked)) return;
    const target = this.stores.get(store)!;
    const next = change(target.get(key) as T | undefined);
    if (next !== undefined) target.set(key, next);
  }

  async replacePairing(record: HubPairingRecord, attempt?: PairingAttempt) {
    const pairings = this.stores.get('pairings')!,
      sessions = this.stores.get('sessions')!;
    const saved = confirmedPairing(
      record,
      attempt,
      pairings.get(record.nsKey) as HubPairingRecord | undefined,
      this.stores.get('device_keys')!.get(record.accountId),
      this.stores.get('push_keys')!.get(record.nsKey),
    );
    const next = retireSession(saved, pairings.get(record.nsKey), sessions.get(record.nsKey) as IsolatedSessionRecord | undefined);
    const places = this.stores.get('ui_state')!;
    const retired = retirePlace(record, places.get(record.nsKey) as IsolatedUiStateRecord | undefined);
    if (retired) places.set(record.nsKey, retired);
    if (next) sessions.set(record.nsKey, next);
    pairings.set(record.nsKey, saved);
    return saved;
  }

  async removePairing(expected: HubPairingRecord) {
    const key = encodeNamespaceKey(expected.accountId, expected.hubId);
    const read = (store: StoreName) => this.stores.get(store)!.get(key);
    const current = removalTarget(expected, key, read('pairings'), read('sessions'), read('ui_state'));
    if (!current) return;
    for (const store of ['pairings', 'sessions', 'ui_state'] as const) this.stores.get(store)!.delete(key);
    const push = this.stores.get('push_keys')!;
    if (ownsPushKey(current, push.get(key))) push.delete(key);
    return current;
  }

  async removeAccount(accountId: string) {
    const keys: [AccountStore, string][] = [];
    for (const store of accountStores) {
      for (const [key, row] of this.stores.get(store)!) {
        if (store === 'device_keys' ? key !== accountId : !key.startsWith(accountPrefix(accountId))) continue;
        if (!matchesAccountKey(store, accountId, key, row)) throw new Error('Invalid account namespace');
        keys.push([store, key]);
      }
    }
    for (const [store, key] of keys) this.stores.get(store)!.delete(key);
  }

  async delete(store: StoreName, key: string): Promise<void> {
    this.stores.get(store)!.delete(key);
  }

  async getAll<T>(store: StoreName): Promise<T[]> {
    return [...(this.stores.get(store)?.values() ?? [])] as T[];
  }

  async clear(store: StoreName): Promise<void> {
    this.stores.get(store)!.clear();
  }

  close(): void {
    // No-op for memory driver.
  }
}

// A new claim may already have staged its key before confirmation.
function ownsPushKey(current: HubPairingRecord, value: unknown) {
  const key = value as Partial<HpkePushKeyRecord> | undefined;
  return (
    !!current.pushPubkey &&
    key?.accountId === current.accountId &&
    key.hubId === current.hubId &&
    key.publicKeyB64Url === current.pushPubkey
  );
}

function isPersistedDeviceKeyRecord(val: unknown): val is PersistedDeviceKeyRecord {
  if (!val || typeof val !== 'object') return false;
  const o = val as Record<string, unknown>;
  return (
    o.version === 1 &&
    Boolean(o.wrapKey) &&
    Boolean(o.wrappedNoise) &&
    Boolean(o.wrappedSigning) &&
    Boolean(o.wrappedPush) &&
    typeof o.accountId === 'string'
  );
}

function isPersistedPushKeyRecord(val: unknown): val is PersistedPushKeyRecord {
  if (!val || typeof val !== 'object') return false;
  const o = val as Record<string, unknown>;
  return o.version === 1 && Boolean(o.wrapKey) && Boolean(o.wrappedKey) && typeof o.accountId === 'string' && typeof o.hubId === 'string';
}

function isDirectDeviceKeyBundle(val: unknown): val is MobileDeviceKeyBundle {
  if (!val || typeof val !== 'object') return false;
  const o = val as Record<string, unknown>;
  return (
    Boolean(o.noisePrivateKey) &&
    Boolean(o.signingPrivateKey) &&
    Boolean(o.pushPrivateKey) &&
    typeof o.accountId === 'string' &&
    typeof o.noisePublicKeyB64Url === 'string'
  );
}

function isDirectPushKeyRecord(val: unknown): val is HpkePushKeyRecord {
  if (!val || typeof val !== 'object') return false;
  const o = val as Record<string, unknown>;
  return Boolean(o.privateKey) && typeof o.accountId === 'string' && typeof o.hubId === 'string';
}

/**
 * High-level Mobile vault & state store enforcing strict `(accountId, hubId)`
 * isolation across pairings, sessions, UI state, and non-extractable keys.
 */
export class MobileNamespaceStore {
  private readonly driver: MobileIdbDriver;

  constructor(driver?: MobileIdbDriver) {
    this.driver = driver ?? (typeof indexedDB !== 'undefined' ? new BrowserIndexedDbDriver() : new MemoryIndexedDbDriver());
  }

  // Two tabs may create the same identity before either one finishes
  // generating keys. Both claim with the winner of the first insertion.
  private async persistKey(store: 'device_keys' | 'push_keys', key: string, value: unknown, creation?: { signal?: AbortSignal }) {
    if (!creation) return this.driver.put(store, key, value);
    return this.driver.update(store, key, (current) => {
      creation.signal?.throwIfAborted();
      return current === undefined ? value : undefined;
    });
  }

  // ---- Per-account non-extractable device keys ----

  async getDeviceKeys(accountId: string): Promise<MobileDeviceKeyBundle | undefined> {
    const raw = await this.driver.get<unknown>('device_keys', accountId.trim());
    if (!raw) return undefined;
    if (isPersistedDeviceKeyRecord(raw)) {
      return unwrapDeviceKeyRecord(raw);
    }
    if (isDirectDeviceKeyBundle(raw)) {
      return raw;
    }
    return undefined;
  }

  async saveDeviceKeys(bundle: MobileDeviceKeyBundle, creation?: { signal?: AbortSignal }): Promise<void> {
    if (bundle.noisePrivateKey.extractable || bundle.signingPrivateKey.extractable || bundle.pushPrivateKey.extractable) {
      throw new Error('Refusing to persist extractable private CryptoKey');
    }
    const key = bundle.accountId.trim();
    if (bundle.wrappedPersistence) {
      if (bundle.wrappedPersistence.wrapKey.extractable) {
        throw new Error('Refusing to persist extractable wrapping CryptoKey');
      }
      const record: PersistedDeviceKeyRecord = {
        version: 1,
        accountId: bundle.accountId,
        createdAt: bundle.createdAt,
        wrapKey: bundle.wrappedPersistence.wrapKey,
        wrappedNoise: bundle.wrappedPersistence.noise,
        noisePublicKeyRaw: bundle.noisePublicKeyRaw,
        noisePublicKeyB64Url: bundle.noisePublicKeyB64Url,
        signingAlg: bundle.signingAlg,
        wrappedSigning: bundle.wrappedPersistence.signing,
        signingPublicKeyRaw: bundle.signingPublicKeyRaw,
        signingPublicKeyB64Url: bundle.signingPublicKeyB64Url,
        wrappedPush: bundle.wrappedPersistence.push,
        pushPublicKeyRaw: bundle.pushPublicKeyRaw,
        pushPublicKeyB64Url: bundle.pushPublicKeyB64Url,
      };
      await this.persistKey('device_keys', key, record, creation);
    } else {
      await this.persistKey('device_keys', key, bundle, creation);
    }
    // Verify the persisted record reads back cleanly (catches browser structured-clone
    // bugs such as Safari Private/Lockdown Mode before pairing pins an unusable key).
    const readBack = await this.driver.get<unknown>('device_keys', key);
    if (!readBack) {
      throw new Error('Device key persistence verification failed (browser IndexedDB returned empty record)');
    }
  }

  // ---- Scoped non-extractable HPKE push keys (accessible from Service Worker) ----

  async savePushKey(record: HpkePushKeyRecord, creation?: { signal?: AbortSignal }): Promise<void> {
    if (record.privateKey.extractable) {
      throw new Error('Refusing to persist extractable HPKE push private CryptoKey');
    }
    const key = encodeNamespaceKey(record.accountId, record.hubId);
    if (record.wrappedPersistence) {
      if (record.wrappedPersistence.wrapKey.extractable) {
        throw new Error('Refusing to persist extractable HPKE push wrapping CryptoKey');
      }
      const persisted: PersistedPushKeyRecord = {
        version: 1,
        id: record.id,
        accountId: record.accountId,
        hubId: record.hubId,
        wrapKey: record.wrappedPersistence.wrapKey,
        wrappedKey: record.wrappedPersistence.key,
        publicKeyRaw: record.publicKeyRaw,
        publicKeyB64Url: record.publicKeyB64Url,
        createdAt: record.createdAt,
      };
      await this.persistKey('push_keys', key, persisted, creation);
    } else {
      await this.persistKey('push_keys', key, record, creation);
    }
  }

  async getPushKey(accountId: string, hubId: string): Promise<HpkePushKeyRecord | undefined> {
    const raw = await this.driver.get<unknown>('push_keys', encodeNamespaceKey(accountId, hubId));
    if (!raw) return undefined;
    if (isPersistedPushKeyRecord(raw)) {
      return unwrapScopedPushKeyRecord(raw);
    }
    if (isDirectPushKeyRecord(raw)) {
      return raw;
    }
    return undefined;
  }

  /** Lists all stored non-extractable HPKE push keys (used by Service Worker on incoming push). */
  async listAllPushKeys(): Promise<HpkePushKeyRecord[]> {
    const [rawScoped, rawBundles] = await Promise.all([
      this.driver.getAll<unknown>('push_keys'),
      this.driver.getAll<unknown>('device_keys'),
    ]);
    const combined: HpkePushKeyRecord[] = [];
    const seen = new Set<string>();

    for (const item of rawScoped) {
      try {
        const rec = isPersistedPushKeyRecord(item) ? await unwrapScopedPushKeyRecord(item) : isDirectPushKeyRecord(item) ? item : null;
        if (rec && !seen.has(rec.publicKeyB64Url)) {
          seen.add(rec.publicKeyB64Url);
          combined.push(rec);
        }
      } catch {
        // Ignore unreadable legacy/corrupt records so other valid push keys still decrypt.
      }
    }

    for (const item of rawBundles) {
      try {
        const b = isPersistedDeviceKeyRecord(item) ? await unwrapDeviceKeyRecord(item) : isDirectDeviceKeyBundle(item) ? item : null;
        if (b && !seen.has(b.pushPublicKeyB64Url)) {
          seen.add(b.pushPublicKeyB64Url);
          combined.push({
            id: `acct:${b.accountId}`,
            accountId: b.accountId,
            hubId: '*',
            privateKey: b.pushPrivateKey,
            publicKeyRaw: b.pushPublicKeyRaw,
            publicKeyB64Url: b.pushPublicKeyB64Url,
            createdAt: b.createdAt,
          });
        }
      } catch {
        // Ignore unreadable legacy/corrupt records.
      }
    }
    return combined;
  }

  // ---- Pairings isolated by (accountId, hubId) ----

  async savePairing(record: Omit<HubPairingRecord, 'nsKey'>, attempt?: PairingAttempt): Promise<HubPairingRecord> {
    const nsKey = encodeNamespaceKey(record.accountId, record.hubId);
    const full: HubPairingRecord = { ...record, nsKey, pairingGeneration: crypto.randomUUID(), viewScopeVersion: 2 };
    return this.driver.replacePairing(full, attempt);
  }

  async getPairing(accountId: string, hubId: string): Promise<HubPairingRecord | undefined> {
    const rec = await this.driver.get<HubPairingRecord>('pairings', encodeNamespaceKey(accountId, hubId));
    if (!rec || rec.accountId !== accountId || rec.hubId !== hubId || rec.nsKey !== encodeNamespaceKey(accountId, hubId)) return undefined;
    return rec;
  }

  private async updatePairing(
    accountId: string,
    hubId: string,
    expected: HubPairingRecord | undefined,
    change: (value: HubPairingRecord) => HubPairingRecord | undefined,
  ) {
    const nsKey = encodeNamespaceKey(accountId, hubId);
    let result: HubPairingRecord | undefined;
    await this.driver.update<HubPairingRecord>('pairings', nsKey, (current) => {
      if (
        !current ||
        current.accountId !== accountId ||
        current.hubId !== hubId ||
        current.nsKey !== nsKey ||
        (expected && !samePairing(current, expected))
      )
        return;
      result = change(current);
      return result === current ? undefined : result;
    });
    return result;
  }

  /** Change only the specified names. Directory entries are a fallback
   * and may have become obsolete while a hub answered directly. */
  async renamePairing(
    accountId: string,
    hubId: string,
    names: { readonly hubName?: string; readonly customName?: string | null; readonly hostName?: string; readonly fallback?: boolean },
    expected?: HubPairingRecord,
  ) {
    return this.updatePairing(accountId, hubId, expected, (rec) => {
      if (rec.revoked) return;
      if (names.fallback && rec.hubName.trim() && rec.hubName.trim() !== rec.hubId) return rec;
      const hubName = names.hubName ?? rec.hubName;
      const customName = names.customName === undefined ? rec.customName : (names.customName ?? undefined);
      const hostName = names.hostName ?? rec.hostName;
      if (hubName === rec.hubName && customName === rec.customName && hostName === rec.hostName) return rec;
      const { customName: _custom, hostName: _host, ...rest } = rec;
      return { ...rest, hubName, ...(customName ? { customName } : {}), ...(hostName ? { hostName } : {}) };
    });
  }

  /** Apply a Cloud result only to the pairing and route it started on. */
  async changePushRoute(expected: HubPairingRecord, routingId: string | null) {
    return this.updatePairing(expected.accountId, expected.hubId, expected, (current) => {
      if (current.revoked || current.pushRoutingId !== expected.pushRoutingId || current.routingGeneration !== expected.routingGeneration)
        return;
      return { ...current, pushRoutingId: routingId, routingGeneration: crypto.randomUUID() };
    });
  }

  /** Invalidate even a pending first subscription when signing out.
   * Return the route actually cleared, including a concurrent renewal. */
  async clearPushForSignOut(expected: HubPairingRecord) {
    let removed: string | null = null;
    await this.updatePairing(expected.accountId, expected.hubId, expected, (current) => {
      removed = current.pushRoutingId;
      return { ...current, pushRoutingId: null, routingGeneration: crypto.randomUUID() };
    });
    return removed;
  }

  async listPairingsForAccount(accountId: string): Promise<HubPairingRecord[]> {
    const all = await this.driver.getAll<HubPairingRecord>('pairings');
    return all.filter((p) => p.accountId === accountId).sort((a, b) => b.pairedAt - a.pairedAt);
  }

  /** Every account's pairings (the Service Worker renews their push subscription). */
  async listAllPairings(): Promise<HubPairingRecord[]> {
    return this.driver.getAll<HubPairingRecord>('pairings');
  }

  // ---- Sessions isolated by (accountId, hubId) ----

  async initializeSession(record: Omit<IsolatedSessionRecord, 'nsKey'>): Promise<IsolatedSessionRecord> {
    const nsKey = encodeNamespaceKey(record.accountId, record.hubId);
    const full: IsolatedSessionRecord = { ...record, nsKey, uncertainActions: persistentActions(record.uncertainActions) };
    const owner = await this.getPairing(record.accountId, record.hubId);
    if (!owner) throw new Error('Missing session pairing');
    let created = false;
    await this.driver.update<IsolatedSessionRecord>(
      'sessions',
      nsKey,
      (previous) => {
        if (previous !== undefined) throw new Error('Session already exists');
        created = true;
        return full;
      },
      owner,
    );
    if (!created) throw new Error('Session pairing changed');
    return full;
  }

  /** Merge with the latest committed session, even across pages. The
   * connection owns its lease fields, the review queue owns its records. */
  async updateSession(
    expected: HubPairingRecord,
    update:
      | { added: readonly UncertainActionRecord[]; removed: readonly string[] }
      | { transport: 'wss' | 'rtc'; connectedAt: number; leaseExpiresAt: number | null },
  ) {
    const { accountId, hubId } = expected;
    const nsKey = encodeNamespaceKey(accountId, hubId);
    const removed = new Set<string>();
    await this.driver.update<IsolatedSessionRecord>(
      'sessions',
      nsKey,
      (previous) => {
        if (previous !== undefined && !matchesAccountKey('sessions', accountId, nsKey, previous)) throw Error('Invalid session namespace');
        const current = previous ?? {
          accountId,
          hubId,
          nsKey,
          leaseId: null,
          leaseToken: null,
          leaseExpiresAt: null,
          lastTransportKind: null,
          lastConnectedAt: null,
          uncertainActions: [],
        };
        if ('added' in update) {
          // A page has only observed a subset. Absence from its list cannot
          // remove another page's rows, and an unchanged row cannot reappear.
          const rows = new Map(current.uncertainActions.map((item) => [item.id, item]));
          for (const id of update.removed) if (rows.delete(id)) removed.add(id);
          for (const item of update.added) if (!rows.has(item.id)) rows.set(item.id, item);
          return { ...current, uncertainActions: persistentActions([...rows.values()].sort((a, b) => a.sentAt - b.sentAt)) };
        }
        return {
          ...current,
          lastTransportKind: update.transport,
          lastConnectedAt: update.connectedAt,
          leaseExpiresAt: update.leaseExpiresAt ?? current.leaseExpiresAt,
          uncertainActions: persistentActions(current.uncertainActions),
        };
      },
      expected,
    );
    return removed;
  }

  /** Compare and replace the reviewed row inside the pairing transaction.
   * The new id prevents a second page's stale dismissal or confirmation
   * from acting on the reservation. Only a failed admission may restore it. */
  async reserveReview(expected: HubPairingRecord, item: UncertainActionRecord) {
    if (item.reviewOnly) return;
    // An expired live review must still enter the transaction to strip the
    // stored payload on this access, even though it cannot be reserved.
    const original = persistentActions([item])[0]!;
    const marker = persistentActions([{ ...original, id: crypto.randomUUID(), reviewOnly: 'retry' }])[0]!;
    const replace = async (from: UncertainActionRecord, to?: UncertainActionRecord, successor?: string) => {
      let committed = false;
      const nsKey = encodeNamespaceKey(expected.accountId, expected.hubId);
      await this.driver.update<IsolatedSessionRecord>(
        'sessions',
        nsKey,
        (session) => {
          if (!session || session.nsKey !== nsKey || session.accountId !== expected.accountId || session.hubId !== expected.hubId) return;
          const now = Date.now();
          const rows = persistentActions(session.uncertainActions, now);
          if (expired(original, now)) return { ...session, uncertainActions: rows };
          const pos = rows.findIndex((r) => r.id === from.id);
          if (pos < 0 || JSON.stringify(rows[pos]) !== JSON.stringify(from) || (to && rows.some((r) => r.id === to.id))) return;
          if (successor && !rows.some((r) => r.id === successor)) return;
          if (to) rows[pos] = to;
          else rows.splice(pos, 1);
          committed = true;
          return { ...session, uncertainActions: rows };
        },
        expected,
      );
      return committed;
    };
    if (!(await replace(original, marker))) return;
    return {
      markerId: marker.id,
      restore: () => replace(marker, original),
      settle: (successor?: string) => replace(marker, undefined, successor),
    };
  }

  private async readOwned<T extends IsolatedSessionRecord | IsolatedUiStateRecord>(
    store: 'sessions' | 'ui_state',
    accountId: string,
    hubId: string,
    expected?: HubPairingRecord,
  ) {
    const key = encodeNamespaceKey(accountId, hubId);
    let rec: T | undefined;
    if (expected || store === 'sessions')
      await this.driver.update<T>(
        store,
        key,
        (current) => {
          rec = current;
          if (current && store === 'sessions' && matchesAccountKey(store, accountId, key, current) && 'uncertainActions' in current) {
            const now = Date.now();
            if (current.uncertainActions.some((item) => (!item.reviewOnly || item.reviewOnly === 'retry') && expired(item, now))) {
              rec = { ...current, uncertainActions: persistentActions(current.uncertainActions, now) };
              return rec;
            }
          }
          return undefined;
        },
        expected,
      );
    else rec = await this.driver.get<T>(store, key);
    if (rec === undefined) return;
    if (matchesAccountKey(store, accountId, key, rec)) return rec;
    // For a current pairing a conflicting row is a failed read. An empty
    // result would otherwise erase this page's unresolved actions on resume.
    if (expected && store === 'sessions') throw Error('Invalid session namespace');
  }

  async getSession(accountId: string, hubId: string, expected?: HubPairingRecord): Promise<IsolatedSessionRecord | undefined> {
    const rec = await this.readOwned<IsolatedSessionRecord>('sessions', accountId, hubId, expected);
    if (!rec) return;
    return { ...rec, uncertainActions: persistentActions(rec.uncertainActions) };
  }

  // ---- UI state isolated by (accountId, hubId) ----

  async saveUiState(record: UiStateWrite, expected?: HubPairingRecord) {
    const nsKey = encodeNamespaceKey(record.accountId, record.hubId);
    const full: IsolatedUiStateRecord = { ...record, nsKey };
    await this.driver.update(
      'ui_state',
      nsKey,
      (previous) => {
        if (previous !== undefined && !matchesAccountKey('ui_state', record.accountId, nsKey, previous))
          throw Error('Invalid UI state namespace');
        return full;
      },
      expected,
    );
  }

  async getUiState(accountId: string, hubId: string, expected?: HubPairingRecord): Promise<IsolatedUiStateRecord | undefined> {
    const rec = await this.readOwned<IsolatedUiStateRecord>('ui_state', accountId, hubId, expected);
    return rec?.superseded ? undefined : rec;
  }

  // ---- The phone's own choices (not of an account or a Hub) ----

  /** Keeps the app's language choice ('auto', or a locale), which the
   * Service Worker words notifications in: it cannot read the page's
   * localStorage. */
  async saveLanguage(choice: string): Promise<void> {
    await this.driver.put('prefs', LANGUAGE_PREF, choice);
  }

  /** The language choice kept by saveLanguage, if any. */
  async getLanguage(): Promise<string | undefined> {
    const v = await this.driver.get<unknown>('prefs', LANGUAGE_PREF);
    return typeof v === 'string' ? v : undefined;
  }

  /** The Cloud registrations of push subscriptions still to be ended
   * (a pairing removed while the Cloud could not be reached;
   * push/forget.ts bounds them). */
  async getPendingPushUnregistrations(): Promise<PendingPushUnregistration[]> {
    return pendingRegistrations(await this.driver.get<unknown>('prefs', PENDING_UNREGISTER_PREF));
  }

  async updatePendingPushUnregistrations(change: (list: PendingPushUnregistration[]) => PendingPushUnregistration[]) {
    let count = 0;
    await this.driver.update<unknown>('prefs', PENDING_UNREGISTER_PREF, (value) => {
      const next = change(pendingRegistrations(value));
      count = next.length;
      return next;
    });
    return count;
  }

  // ---- Namespace & Account Purge ----

  /** Remove only the pairing the user selected. Return the route actually
   * retired in the transaction, even if the Service Worker renewed it. */
  async purgeHubNamespace(expected: HubPairingRecord) {
    return this.driver.removePairing(expected);
  }

  /** Deletes all local data belonging to `accountId` without touching any other account's namespaces. */
  async purgeAccount(accountId: string): Promise<void> {
    if (!accountId || accountId !== accountId.trim()) throw new Error('Invalid account namespace');
    await this.driver.removeAccount(accountId);
  }

  close(): void {
    this.driver.close();
  }
}

function pendingRegistrations(v: unknown): PendingPushUnregistration[] {
  return Array.isArray(v)
    ? v.filter(
        (e): e is PendingPushUnregistration =>
          !!e && typeof e.accountId === 'string' && typeof e.routingId === 'string' && typeof e.since === 'number',
      )
    : [];
}
