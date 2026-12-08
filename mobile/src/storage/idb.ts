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

/** 2 added `prefs`; an upgrade only creates the stores a database lacks. */
export const IDB_VERSION = 2;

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
  readonly deviceName: string;
  readonly directEndpoints: readonly DirectEndpointRecord[];
  readonly pushRoutingId: string | null;
  readonly pushPubkey: string | null;
  readonly pairedAt: number;
  readonly revoked: boolean;
}

export interface UncertainActionRecord {
  readonly id: string;
  readonly kind: 'approval' | 'chat' | 'terminal' | 'session';
  readonly targetId: string;
  readonly summary: string;
  readonly payload: Record<string, unknown>;
  readonly sentAt: number;
  readonly disconnectedAt: number;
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
export interface IsolatedUiStateRecord {
  readonly nsKey: string;
  readonly accountId: string;
  readonly hubId: string;
  /** The page shown: a chat's, a terminal's, else the home list. */
  readonly activeTab: 'home' | 'chat' | 'terminal';
  readonly selectedChatId: string | null;
  readonly selectedChatMachineId?: string | null;
  readonly selectedTerminalId: string | null;
  readonly selectedTerminalMachineId?: string | null;
  readonly updatedAt: number;
}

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

/** Low-level key-value store abstraction implemented by both real IndexedDB and in-memory test driver. */
export interface MobileIdbDriver {
  get<T>(store: StoreName, key: string): Promise<T | undefined>;
  put<T>(store: StoreName, key: string, value: T): Promise<void>;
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
      req.onupgradeneeded = () => {
        const db = req.result;
        for (const name of ALL_STORES) {
          if (!db.objectStoreNames.contains(name)) {
            db.createObjectStore(name);
          }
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

  async saveDeviceKeys(bundle: MobileDeviceKeyBundle): Promise<void> {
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
      await this.driver.put('device_keys', key, record);
    } else {
      await this.driver.put('device_keys', key, bundle);
    }
    // Verify the persisted record reads back cleanly (catches browser structured-clone
    // bugs such as Safari Private/Lockdown Mode before pairing pins an unusable key).
    const readBack = await this.driver.get<unknown>('device_keys', key);
    if (!readBack) {
      throw new Error('Device key persistence verification failed (browser IndexedDB returned empty record)');
    }
  }

  // ---- Scoped non-extractable HPKE push keys (accessible from Service Worker) ----

  async savePushKey(record: HpkePushKeyRecord): Promise<void> {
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
      await this.driver.put('push_keys', key, persisted);
    } else {
      await this.driver.put('push_keys', key, record);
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

  async savePairing(record: Omit<HubPairingRecord, 'nsKey'>): Promise<HubPairingRecord> {
    const nsKey = encodeNamespaceKey(record.accountId, record.hubId);
    const full: HubPairingRecord = { ...record, nsKey };
    await this.driver.put('pairings', nsKey, full);
    return full;
  }

  async getPairing(accountId: string, hubId: string): Promise<HubPairingRecord | undefined> {
    const rec = await this.driver.get<HubPairingRecord>('pairings', encodeNamespaceKey(accountId, hubId));
    if (!rec || rec.accountId !== accountId || rec.hubId !== hubId) return undefined;
    return rec;
  }

  /** Changes the names of a stored pairing, read again first (the Service
   * Worker may have changed its routing id meanwhile): the Hub's own name,
   * and the user's (null: none, the Hub's own is shown). Undefined when the
   * pairing is gone; the record unchanged when nothing changes. */
  async renamePairing(
    accountId: string,
    hubId: string,
    names: { readonly hubName?: string; readonly customName?: string | null; readonly hostName?: string },
  ): Promise<HubPairingRecord | undefined> {
    const rec = await this.getPairing(accountId, hubId);
    if (!rec) return undefined;
    const hubName = names.hubName ?? rec.hubName;
    const customName = names.customName === undefined ? rec.customName : (names.customName ?? undefined);
    const hostName = names.hostName ?? rec.hostName;
    if (hubName === rec.hubName && customName === rec.customName && hostName === rec.hostName) return rec;
    const { nsKey: _nsKey, customName: _custom, hostName: _host, ...rest } = rec;
    return this.savePairing({ ...rest, hubName, ...(customName ? { customName } : {}), ...(hostName ? { hostName } : {}) });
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

  async saveSession(record: Omit<IsolatedSessionRecord, 'nsKey'>): Promise<IsolatedSessionRecord> {
    const nsKey = encodeNamespaceKey(record.accountId, record.hubId);
    const full: IsolatedSessionRecord = { ...record, nsKey };
    await this.driver.put('sessions', nsKey, full);
    return full;
  }

  async getSession(accountId: string, hubId: string): Promise<IsolatedSessionRecord | undefined> {
    const rec = await this.driver.get<IsolatedSessionRecord>('sessions', encodeNamespaceKey(accountId, hubId));
    if (!rec || rec.accountId !== accountId || rec.hubId !== hubId) return undefined;
    return rec;
  }

  // ---- UI state isolated by (accountId, hubId) ----

  async saveUiState(record: Omit<IsolatedUiStateRecord, 'nsKey'>): Promise<IsolatedUiStateRecord> {
    const nsKey = encodeNamespaceKey(record.accountId, record.hubId);
    const full: IsolatedUiStateRecord = { ...record, nsKey };
    await this.driver.put('ui_state', nsKey, full);
    return full;
  }

  async getUiState(accountId: string, hubId: string): Promise<IsolatedUiStateRecord | undefined> {
    const rec = await this.driver.get<IsolatedUiStateRecord>('ui_state', encodeNamespaceKey(accountId, hubId));
    if (!rec || rec.accountId !== accountId || rec.hubId !== hubId) return undefined;
    return rec;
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
    const v = await this.driver.get<unknown>('prefs', PENDING_UNREGISTER_PREF);
    return Array.isArray(v)
      ? v.filter(
          (e): e is PendingPushUnregistration =>
            !!e && typeof e.accountId === 'string' && typeof e.routingId === 'string' && typeof e.since === 'number',
        )
      : [];
  }

  async savePendingPushUnregistrations(list: readonly PendingPushUnregistration[]): Promise<void> {
    if (list.length === 0) await this.driver.delete('prefs', PENDING_UNREGISTER_PREF);
    else await this.driver.put('prefs', PENDING_UNREGISTER_PREF, list);
  }

  // ---- Namespace & Account Purge ----

  /** Deletes all pairing, session, push-key, and UI state for one `(accountId, hubId)` namespace. */
  async purgeHubNamespace(accountId: string, hubId: string): Promise<void> {
    const nsKey = encodeNamespaceKey(accountId, hubId);
    await Promise.all([
      this.driver.delete('pairings', nsKey),
      this.driver.delete('sessions', nsKey),
      this.driver.delete('ui_state', nsKey),
      this.driver.delete('push_keys', nsKey),
    ]);
  }

  /** Deletes all local data belonging to `accountId` without touching any other account's namespaces. */
  async purgeAccount(accountId: string): Promise<void> {
    const [pairings, sessions, uiStates, pushKeys] = await Promise.all([
      this.driver.getAll<HubPairingRecord>('pairings'),
      this.driver.getAll<IsolatedSessionRecord>('sessions'),
      this.driver.getAll<IsolatedUiStateRecord>('ui_state'),
      this.driver.getAll<HpkePushKeyRecord>('push_keys'),
    ]);
    await Promise.all([
      this.driver.delete('device_keys', accountId.trim()),
      ...pairings.filter((p) => p.accountId === accountId).map((p) => this.driver.delete('pairings', p.nsKey)),
      ...sessions.filter((s) => s.accountId === accountId).map((s) => this.driver.delete('sessions', s.nsKey)),
      ...uiStates.filter((u) => u.accountId === accountId).map((u) => this.driver.delete('ui_state', u.nsKey)),
      ...pushKeys
        .filter((k) => k.accountId === accountId)
        .map((k) => this.driver.delete('push_keys', encodeNamespaceKey(k.accountId, k.hubId))),
    ]);
  }

  close(): void {
    this.driver.close();
  }
}
