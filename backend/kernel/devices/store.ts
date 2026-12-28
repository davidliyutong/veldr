// @state paired-devices | Hub device ID and public key | pairing, push changes and revocation | load the registry and push targets together | commit registration or revocation before publishing it | Hub device registry
// @state-input pairing-tables | Device records and push columns belong to the current database and schema
// @state-input hub-access | Consume a matching pending request in the same transaction as registration
import type { PairedDevice } from '../../../packages/hub-contract/src/remote.ts';
export type { PairedDevice } from '../../../packages/hub-contract/src/remote.ts';
import { randomBytes } from 'node:crypto';
import { freezeDevice } from '#shared/store/service.ts';
import { PairingTables } from './database.ts';
import { consumePairRequest } from '../access/store.ts';
import { isDeviceClass, OWNER_USER, type DeviceClass } from '../access/types.ts';
import { sanitizeDeviceName } from '../access/pairingInput.ts';
import { Fail } from '../fail.ts';
import { normalizeX25519Pubkey } from './identity.ts';

export const MAX_PAIRED_DEVICES = 32;

export const MIGRATIONS: readonly string[] = [
  `CREATE TABLE paired_devices (
		id TEXT PRIMARY KEY,
		pubkey TEXT NOT NULL UNIQUE,
		name TEXT NOT NULL,
		user TEXT NOT NULL,
		device_class TEXT NOT NULL DEFAULT 'desktop',
		created_at INTEGER NOT NULL,
		last_seen INTEGER NOT NULL
	);
	CREATE INDEX paired_devices_user ON paired_devices (user);`,
  `ALTER TABLE paired_devices ADD COLUMN push_pubkey TEXT;
	ALTER TABLE paired_devices ADD COLUMN routing_id TEXT;
	ALTER TABLE paired_devices ADD COLUMN push_enabled INTEGER NOT NULL DEFAULT 0;`,
];

/** The migration that added the push columns. */
const PUSH_VERSION = 2;

/** A paired phone's lock-screen notification target. */
export interface DevicePush {
  /** Canonical base64url 32-byte X25519 key its notifications are encrypted to. */
  readonly pushPubkey: string;
  /** The Cloud's opaque routing id of its Web Push subscription; null until the phone reports one. */
  readonly routingId: string | null;
  /** False once the Cloud reported the subscription gone, until the phone reports one again. */
  readonly enabled: boolean;
}

export interface RegisterDeviceInput {
  pubkey: string | Uint8Array;
  name: string;
  user?: string;
  deviceClass?: DeviceClass;
}

interface DeviceRow {
  id: string;
  pubkey: string;
  name: string;
  user: string;
  device_class: string;
  created_at: number;
  last_seen: number;
  push_pubkey?: string | null;
  routing_id?: string | null;
  push_enabled?: number;
}

function mapDevice(r: DeviceRow): PairedDevice | null {
  const pubkey = normalizeX25519Pubkey(String(r.pubkey));
  if (!pubkey) return null;
  const dc = isDeviceClass(r.device_class) ? r.device_class : 'desktop';
  return {
    id: String(r.id),
    pubkey,
    name: String(r.name),
    user: String(r.user),
    deviceClass: dc,
    createdAt: Number(r.created_at),
    lastSeen: Number(r.last_seen),
  };
}

/** Validates and normalizes input fields for pairing a device. */
export function validateRegisterInput(input: RegisterDeviceInput): {
  pubkey: string;
  name: string;
  user: string;
  deviceClass: DeviceClass;
} {
  const pubkey = normalizeX25519Pubkey(input.pubkey);
  if (!pubkey) throw new Fail('invalid', 400, 'invalid X25519 device public key (expected 32 bytes as hex or base64)');
  const name = sanitizeDeviceName(input.name);
  if (!name) throw new Fail('invalid', 400, 'invalid device name');
  const user = (input.user ?? OWNER_USER).trim();
  if (!user || user.length > 128 || user === '*' || /[\s\u0000-\u001f\u007f]/.test(user)) throw new Fail('invalid', 400, 'invalid user id');
  const deviceClass = input.deviceClass ?? 'desktop';
  if (!isDeviceClass(deviceClass)) throw new Fail('invalid', 400, 'invalid device class');
  return { pubkey, name, user, deviceClass };
}

type PairingIdentity = Pick<PairedDevice, 'id' | 'user' | 'createdAt'>;

/** Re-pairing can refresh metadata but must keep the original owner's data attached until revocation. */
export function registeredDevice(
  registration: ReturnType<typeof validateRegisterInput>,
  existing: PairingIdentity | undefined,
  now: number,
  count: () => number,
): PairedDevice {
  if (existing) {
    const { id, user, createdAt } = existing;
    return { ...registration, id, user, createdAt, lastSeen: now };
  }
  if (count() >= MAX_PAIRED_DEVICES) throw new Fail('limit_exceeded', 400, `at most ${MAX_PAIRED_DEVICES} paired devices allowed`);
  return { ...registration, id: randomBytes(8).toString('hex'), createdAt: now, lastSeen: now };
}

export class PairedDevicesStore extends PairingTables {
  constructor(path: string) {
    super(path, 'devices', MIGRATIONS);
  }

  /** Device records and their optional push targets come from one SQLite statement. */
  load() {
    return this.withDB(({ db, version }) => {
      const columns = version >= PUSH_VERSION ? ', push_pubkey, routing_id, push_enabled' : '';
      const rows = db.all<DeviceRow>(
        `SELECT id, pubkey, name, user, device_class, created_at, last_seen${columns} FROM paired_devices ORDER BY created_at, id`,
      );
      const devices: PairedDevice[] = [];
      const push = new Map<string, DevicePush>();
      for (const row of rows) {
        const device = mapDevice(row);
        if (!device) continue;
        devices.push(device);
        if (row.push_pubkey != null)
          push.set(device.id, {
            pushPubkey: String(row.push_pubkey),
            routingId: row.routing_id == null ? null : String(row.routing_id),
            enabled: Number(row.push_enabled) === 1,
          });
      }
      return { devices, push };
    });
  }

  upsert(input: RegisterDeviceInput, now: number, pendingId?: string): PairedDevice {
    const registration = validateRegisterInput(input);
    return this.durable((db) => {
      if (pendingId) consumePairRequest(db, pendingId, registration.pubkey);
      const existing = db.get<PairingIdentity>(
        'SELECT id, user, created_at AS createdAt FROM paired_devices WHERE pubkey = ?',
        registration.pubkey,
      );
      const device = registeredDevice(registration, existing, now, () =>
        Number(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM paired_devices')?.n ?? 0),
      );
      db.run(
        `INSERT INTO paired_devices (id, pubkey, name, user, device_class, created_at, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(pubkey) DO UPDATE SET name = excluded.name, device_class = excluded.device_class, last_seen = excluded.last_seen`,
        device.id,
        device.pubkey,
        device.name,
        device.user,
        device.deviceClass,
        device.createdAt,
        device.lastSeen,
      );
      return device;
    });
  }

  deleteById(id: string): boolean {
    return this.durable((db) => {
      freezeDevice(this.path, id);
      const res = db.run('DELETE FROM paired_devices WHERE id = ?', id);
      return Number(res.changes) > 0;
    });
  }

  /** Writes device id's push target (null: none). */
  setPush(id: string, push: DevicePush | null): void {
    // A writable database is migrated to the code's version, push columns included.
    this.durable((db) => {
      db.run(
        'UPDATE paired_devices SET push_pubkey = ?, routing_id = ?, push_enabled = ? WHERE id = ?',
        push?.pushPubkey ?? null,
        push?.routingId ?? null,
        push?.enabled ? 1 : 0,
        id,
      );
    });
  }

  touchLastSeen(id: string, now: number = Date.now()): void {
    this.withDB(({ db, writable }) => {
      if (writable) db.run('UPDATE paired_devices SET last_seen = ? WHERE id = ?', now, id);
    }, 'update');
  }
}
