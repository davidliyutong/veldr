// @state device-registry | Running hub and paired identities | committed changes and reload | publish complete device and push records together | revoke the key and close its sessions | Hub authentication
// @state-input paired-devices | Replace in-memory identities only after a successful read or write
// Paired devices persist independently of a hub restart.
//   - Revoking a device deletes its row immediately and notifies listeners so
//     all active hublink sessions of that device disconnect immediately.
//   - Tracks recently revoked pubkeys in a bounded in-memory ring so reconnecting
//     revoked peers receive `device_revoked` instead of entering pairing mode.
//   - Keeps each Cloud-paired phone's push target (its push key from the Cloud
//     pairing, the routing id the phone reports over its own session), which
//     goes with the device when it is revoked
//     (docs/features/53-mobile-pwa.md#notifications).
import { Fail } from '../fail.ts';
import { normalizeX25519Pubkey } from './identity.ts';
import {
  PairedDevicesStore,
  registeredDevice,
  validateRegisterInput,
  type DevicePush,
  type PairedDevice,
  type RegisterDeviceInput,
} from './store.ts';

export * from './identity.ts';
export * from './presence.ts';
export * from './store.ts';

/** Bounded in-memory ring of recently revoked pubkeys (for `device_revoked` replies). */
const MAX_REVOKED_CACHE = 256;
/** Minimum interval between persisting last_seen touches for one device (ms). */
const LAST_SEEN_PERSIST_MS = 60_000;

/** A Cloud push routing id (`rt_` and base64url in the Cloud's own). */
export const PUSH_ROUTING_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/** The canonical form of a push key (32-byte X25519, hex or base64[url]): unpadded base64url; null when invalid. */
export function normalizePushPubkey(raw: string): string | null {
  const hex = normalizeX25519Pubkey(raw.trim());
  return hex ? Buffer.from(hex, 'hex').toString('base64url') : null;
}

/** A device's push target the dispatcher posts to. */
export interface DevicePushTarget {
  readonly device: PairedDevice;
  readonly routingId: string;
  readonly pushPubkey: string;
}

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
  private readonly pushById = new Map<string, DevicePush>();
  private readonly pushListeners = new Set<() => void>();

  constructor(opts: PairedDevicesOptions = {}) {
    this.store = opts.store;
    this.now = opts.now ?? (() => Date.now());
    const saved = this.store?.load();
    this.restore(opts.devices ?? saved?.devices ?? [], saved?.push);
  }

  /** Opens a SQLite-backed live PairedDevices registry at dbPath. */
  static open(dbPath: string, opts: Omit<PairedDevicesOptions, 'store' | 'devices'> = {}): PairedDevices {
    return new PairedDevices({ ...opts, store: new PairedDevicesStore(dbPath) });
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

  /** Calls fn after the push targets may have changed (a target set,
   * cleared or disabled, a device revoked, the registry reloaded); returns
   * what stops it. */
  onPushChange(fn: () => void): () => void {
    this.pushListeners.add(fn);
    return () => void this.pushListeners.delete(fn);
  }

  private pushChanged(): void {
    for (const fn of [...this.pushListeners]) {
      try {
        fn();
      } catch {
        // a listener's failure is its own
      }
    }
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
  register(input: RegisterDeviceInput, pendingId?: string): PairedDevice {
    const now = this.now();
    let saved: PairedDevice;
    if (this.store) {
      saved = this.store.upsert(input, now, pendingId);
    } else {
      const registration = validateRegisterInput(input);
      saved = registeredDevice(registration, this.byPubkey.get(registration.pubkey), now, () => this.byId.size);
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
    this.pushById.delete(id);
    this.rememberRevoked(existing.pubkey);
    this._rev++;
    let disconnected = 0;
    for (const fn of [...this.revokeListeners]) {
      const n = fn({ ...existing });
      if (typeof n === 'number' && Number.isFinite(n) && n > 0) disconnected += n;
    }
    this.pushChanged();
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
    if (this.store && now - prev >= LAST_SEEN_PERSIST_MS) {
      this.lastPersisted.set(id, now);
      try {
        this.store.touchLastSeen(id, now);
      } catch {
        // best-effort metadata timestamp update
      }
    }
  }

  private restore(devices: readonly PairedDevice[], push?: ReadonlyMap<string, DevicePush>): void {
    this.byId.clear();
    this.byPubkey.clear();
    this.pushById.clear();
    this.lastPersisted.clear();
    for (const d of devices) this.putLocal(d);
    for (const [id, target] of push ?? []) if (this.byId.has(id)) this.pushById.set(id, target);
  }

  /** Keep the current registry intact if the replacement cannot be read. */
  reload(): void {
    if (!this.store) return;
    const { devices, push } = this.store.load();
    this.restore(devices, push);
    this._rev++;
    this.pushChanged();
  }

  // ---- Push targets (docs/features/53-mobile-pwa.md#notifications) ----

  /** Device id's push target, if it has a push key. */
  pushOf(id: string): DevicePush | undefined {
    const p = this.pushById.get(id);
    return p ? { ...p } : undefined;
  }

  private putPush(id: string, push: DevicePush | null): void {
    this.store?.setPush(id, push);
    if (push) this.pushById.set(id, push);
    else this.pushById.delete(id);
    this.pushChanged();
  }

  /** Records the push key a mobile device's Cloud pairing carried (any form
   * normalizePushPubkey takes). A new key drops the routing id, which
   * belonged to the old one, until the phone reports one again. */
  setPushKey(id: string, pushPubkey: string): DevicePush {
    const d = this.byId.get(id);
    if (!d) throw new Fail('not_found', 404, `unknown paired device ${id}`);
    if (d.deviceClass !== 'mobile') throw new Fail('push_unavailable', 409, 'push targets are for mobile devices');
    const key = normalizePushPubkey(pushPubkey);
    if (!key) throw new Fail('invalid', 400, 'invalid push public key (expected a 32-byte X25519 key)');
    const prev = this.pushById.get(id);
    if (prev?.pushPubkey === key) return { ...prev };
    const next: DevicePush = { pushPubkey: key, routingId: null, enabled: false };
    this.putPush(id, next);
    return { ...next };
  }

  /** Sets (or, with null, clears) the Cloud routing id of a device that has
   * a push key: what the phone reports of its own subscription. */
  setPushRoute(id: string, routingId: string | null): DevicePush {
    const prev = this.pushById.get(id);
    if (!this.byId.has(id) || !prev) throw new Fail('push_unavailable', 409, 'this device has no push key: pair it through the Cloud');
    if (routingId !== null && !PUSH_ROUTING_ID_RE.test(routingId)) throw new Fail('invalid', 400, 'invalid push routing id');
    const next: DevicePush = { pushPubkey: prev.pushPubkey, routingId, enabled: routingId !== null };
    if (prev.routingId !== next.routingId || prev.enabled !== next.enabled) this.putPush(id, next);
    return { ...next };
  }

  /** Stops pushing to device id's subscription routingId, which the Cloud
   * reported gone; a routing id reported since stays. */
  disablePush(id: string, routingId: string): void {
    const prev = this.pushById.get(id);
    if (!prev || prev.routingId !== routingId || !prev.enabled) return;
    this.putPush(id, { ...prev, enabled: false });
  }

  /** The enabled push targets of the paired mobile devices. */
  pushTargets(): DevicePushTarget[] {
    const out: DevicePushTarget[] = [];
    for (const [id, p] of this.pushById) {
      const device = this.byId.get(id);
      if (!device || device.deviceClass !== 'mobile' || !p.enabled || !p.routingId) continue;
      out.push({ device: { ...device }, routingId: p.routingId, pushPubkey: p.pushPubkey });
    }
    return out;
  }
}
