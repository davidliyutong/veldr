// Paired devices registry for remote hublink clients (PLAN.md §6.3, §7):
//
//   - Persists devices in SQLite (`paired_devices`, max 32 per backend Hub).
//   - Maps each device's X25519 static public key to a concrete user id and
//     device class ('desktop' | 'mobile').
//   - Wires into Access.setOnPairApproved so approving a pending pairing request
//     atomically inserts the device into paired_devices.
//   - Revoking a device deletes its row immediately and notifies listeners so
//     all active hublink sessions of that device disconnect immediately.
//   - Tracks recently revoked pubkeys in a bounded in-memory ring so reconnecting
//     revoked peers receive `device_revoked` instead of entering pairing mode.
import { randomBytes } from 'node:crypto';
import type { Access } from '../access/index.ts';
import type { Audit } from '../audit.ts';
import { Fail } from '../fail.ts';
import { normalizeX25519Pubkey } from './identity.ts';
import { MAX_PAIRED_DEVICES, PairedDevicesStore, validateRegisterInput, type PairedDevice, type RegisterDeviceInput } from './store.ts';

export * from './identity.ts';
export * from './store.ts';

/** Bounded in-memory ring of recently revoked pubkeys (for `device_revoked` replies). */
const MAX_REVOKED_CACHE = 256;
/** Minimum interval between persisting last_seen touches for one device (ms). */
const LAST_SEEN_PERSIST_MS = 60_000;

export interface PairedDevicesOptions {
  store?: PairedDevicesStore;
  devices?: readonly PairedDevice[];
  now?: () => number;
}

export type RevokeListener = (device: PairedDevice) => number | void;

export interface RevokeResult {
  readonly device: PairedDevice;
  /** Number of active hublink sessions closed immediately by revoke listeners. */
  readonly disconnected: number;
}

export class PairedDevices {
  private readonly store?: PairedDevicesStore;
  private readonly now: () => number;
  private _rev = 1;
  private readonly byId = new Map<string, PairedDevice>();
  private readonly byPubkey = new Map<string, PairedDevice>();
  private readonly lastPersisted = new Map<string, number>();
  /** Insertion-ordered set of recently revoked pubkeys (bounded to MAX_REVOKED_CACHE). */
  private readonly revokedPubkeys = new Set<string>();
  private readonly revokeListeners = new Set<RevokeListener>();

  constructor(opts: PairedDevicesOptions = {}) {
    this.store = opts.store;
    this.now = opts.now ?? (() => Date.now());
    for (const d of opts.devices ?? []) this.putLocal(d);
  }

  /** Opens a SQLite-backed live PairedDevices registry at dbPath. */
  static open(dbPath: string, opts: Omit<PairedDevicesOptions, 'store' | 'devices'> = {}): PairedDevices {
    const store = PairedDevicesStore.open(dbPath);
    const devices = store.list();
    return new PairedDevices({ ...opts, store, devices });
  }

  get rev(): number {
    return this._rev;
  }

  get readOnly(): boolean {
    return this.store?.readOnly ?? false;
  }

  get size(): number {
    return this.byId.size;
  }

  private putLocal(d: PairedDevice): void {
    const prev = this.byId.get(d.id);
    if (prev && prev.pubkey !== d.pubkey) this.byPubkey.delete(prev.pubkey);
    const copy: PairedDevice = { ...d };
    this.byId.set(copy.id, copy);
    this.byPubkey.set(copy.pubkey, copy);
  }

  private rememberRevoked(pubkey: string): void {
    this.revokedPubkeys.delete(pubkey);
    this.revokedPubkeys.add(pubkey);
    while (this.revokedPubkeys.size > MAX_REVOKED_CACHE) {
      const oldest = this.revokedPubkeys.values().next().value;
      if (oldest === undefined) break;
      this.revokedPubkeys.delete(oldest);
    }
  }

  /** Registers a listener called synchronously whenever a device is revoked.
   * Listeners that disconnect active sessions may return the number closed. */
  onRevoke(fn: RevokeListener): () => void {
    this.revokeListeners.add(fn);
    return () => void this.revokeListeners.delete(fn);
  }

  list(): PairedDevice[] {
    return [...this.byId.values()]
      .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((d) => ({ ...d }));
  }

  get(id: string): PairedDevice | undefined {
    const d = this.byId.get(id);
    return d ? { ...d } : undefined;
  }

  findByPubkey(pubkey: string | Uint8Array): PairedDevice | undefined {
    const norm = normalizeX25519Pubkey(pubkey);
    if (!norm) return undefined;
    const d = this.byPubkey.get(norm);
    return d ? { ...d } : undefined;
  }

  isRevoked(pubkey: string | Uint8Array): boolean {
    const norm = normalizeX25519Pubkey(pubkey);
    return norm !== null && this.revokedPubkeys.has(norm);
  }

  /** Registers (or updates an existing pubkey's metadata) in paired_devices. */
  register(input: RegisterDeviceInput): PairedDevice {
    const now = this.now();
    let saved: PairedDevice;
    if (this.store) {
      saved = this.store.upsert(input, now);
    } else {
      const { pubkey, name, user, deviceClass } = validateRegisterInput(input);
      const existing = this.byPubkey.get(pubkey);
      if (existing) {
        saved = {
          id: existing.id,
          pubkey,
          name,
          user,
          deviceClass,
          createdAt: existing.createdAt,
          lastSeen: now,
        };
      } else {
        if (this.byId.size >= MAX_PAIRED_DEVICES) {
          throw new Fail('limit_exceeded', 400, `at most ${MAX_PAIRED_DEVICES} paired devices allowed`);
        }
        saved = {
          id: randomBytes(8).toString('hex'),
          pubkey,
          name,
          user,
          deviceClass,
          createdAt: now,
          lastSeen: now,
        };
      }
    }
    this.revokedPubkeys.delete(saved.pubkey);
    this.putLocal(saved);
    this.lastPersisted.set(saved.id, now);
    this._rev++;
    return { ...saved };
  }

  /** Deletes device id from paired_devices and notifies revoke listeners so all
   * active hublink sessions of that device disconnect immediately. */
  revoke(id: string): RevokeResult {
    const existing = this.byId.get(id);
    if (!existing) throw new Fail('not_found', 404, `unknown paired device ${id}`);
    if (this.store) {
      if (!this.store.deleteById(id)) throw new Fail('not_found', 404, `unknown paired device ${id}`);
    }
    this.byId.delete(id);
    this.byPubkey.delete(existing.pubkey);
    this.lastPersisted.delete(id);
    this.rememberRevoked(existing.pubkey);
    this._rev++;
    let disconnected = 0;
    for (const fn of [...this.revokeListeners]) {
      const n = fn({ ...existing });
      if (typeof n === 'number' && Number.isFinite(n) && n > 0) disconnected += n;
    }
    return { device: { ...existing }, disconnected };
  }

  /** Updates last_seen for device id (in memory immediately, persisted at most
   * once per LAST_SEEN_PERSIST_MS to avoid write amplification). */
  touchLastSeen(id: string): void {
    const existing = this.byId.get(id);
    if (!existing) return;
    const now = this.now();
    const updated: PairedDevice = { ...existing, lastSeen: now };
    this.putLocal(updated);
    const prev = this.lastPersisted.get(id) ?? 0;
    if (this.store && !this.store.readOnly && now - prev >= LAST_SEEN_PERSIST_MS) {
      this.lastPersisted.set(id, now);
      try {
        this.store.touchLastSeen(id, now);
      } catch {
        // best-effort metadata timestamp update
      }
    }
  }

  /** Reloads devices from SQLite when store-backed. */
  reload(): void {
    if (!this.store) return;
    this.byId.clear();
    this.byPubkey.clear();
    for (const d of this.store.list()) this.putLocal(d);
    this._rev++;
  }

  /** Wires Access.setOnPairApproved so approving a pending pairing request
   * or a pairing code's claim atomically registers the device in
   * paired_devices before the request or claim is settled (PLAN.md §7);
   * the hook returns the device's id. */
  wireAccessApproval(access: Access, audit?: Audit): () => void {
    access.setOnPairApproved((approved) => {
      const dev = this.register({
        pubkey: approved.pubkey,
        name: approved.deviceName,
        user: approved.userId,
        deviceClass: approved.deviceClass,
      });
      audit?.log({ user: approved.userId }, 'device.pair', {
        subject: dev.user,
        device: dev.id,
        device_class: dev.deviceClass,
        ...(approved.via === 'pair_code'
          ? { code_id: approved.requestId, via: 'pair_code' }
          : { request_id: approved.requestId, via: 'pair_approval' }),
      });
      return { deviceId: dev.id };
    });
    return () => access.setOnPairApproved(undefined);
  }
}

/** Restores owner admin privileges during local `socket-owner` pairing
 * (`<slug> pair` owner recovery, PLAN.md §7). Only mutates Access when `owner`
 * is disabled or currently lacks global `admin`. */
export function ensureOwnerRecovery(access: Access): void {
  if (access.readOnly) return;
  const ownerUser = access.getUser('owner');
  if (ownerUser?.disabled) {
    access.updateUser('owner', { disabled: false });
  }
  if (access.levelOf({ user: 'owner' }, 'browser', []) !== 'admin') {
    access.setGrant({ subject: 'owner', tag: '*', level: 'admin' });
  }
}
