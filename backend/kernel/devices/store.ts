// SQLite persistence for paired_devices (PLAN.md §6.3, §7), stored in the
// shared hub database (`hub-<host>.db`, #shared/store/hubdb.ts) under feature
// namespace "devices".
//
// Table schema:
//   paired_devices (id, pubkey, name, user, device_class, created_at, last_seen,
//                   push_pubkey, routing_id, push_enabled)
//
// The push columns are a phone's lock-screen notification target
// (docs/features/53-mobile-pwa.md#notifications): the X25519 key its
// notifications are encrypted to, from its Cloud pairing, and the Cloud's
// opaque routing id of its Web Push subscription, which the phone itself
// reports over its session.
//
// Retention: revoking a device deletes its row (its push target with it)
// immediately; at most 32 paired devices per backend Hub.
import { randomBytes } from 'node:crypto';
import { NewerError, openShared, type DB } from '#shared/store/index.ts';
import { isDeviceClass, sanitizeDeviceName, validUserId, type DeviceClass } from '../access/index.ts';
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

interface PushRow {
  id: string;
  push_pubkey: string;
  routing_id: string | null;
  push_enabled: number;
}

export interface PairedDevice {
  readonly id: string;
  /** Canonical 64-char lowercase hex X25519 static public key. */
  readonly pubkey: string;
  readonly name: string;
  /** Mapped user id (e.g. 'owner' or a user in access_users). */
  readonly user: string;
  readonly deviceClass: DeviceClass;
  readonly createdAt: number;
  readonly lastSeen: number;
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

function hasTable(db: DB, name: string): boolean {
  return !!db.get<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", name);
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
  const user = (input.user ?? 'owner').trim();
  if (!validUserId(user)) throw new Fail('invalid', 400, 'invalid user id');
  const deviceClass = input.deviceClass ?? 'desktop';
  if (!isDeviceClass(deviceClass)) throw new Fail('invalid', 400, 'invalid device class');
  return { pubkey, name, user, deviceClass };
}

export class PairedDevicesStore {
  readonly path: string;
  readonly readOnly: boolean;
  /** The devices tables' version: a read-only database may hold them older than the code. */
  private readonly version: number;

  private constructor(path: string, readOnly: boolean, version: number) {
    this.path = path;
    this.readOnly = readOnly;
    this.version = version;
  }

  static open(path: string): PairedDevicesStore {
    const db = openShared(path);
    try {
      let readOnly = db.readOnly;
      let version: number;
      try {
        version = db.migrate('devices', MIGRATIONS);
      } catch (e) {
        if (e instanceof NewerError && e.version >= 1) {
          readOnly = true;
          version = e.version;
        } else throw e;
      }
      return new PairedDevicesStore(path, readOnly, version);
    } finally {
      db.close();
    }
  }

  private withDB<T>(fn: (db: DB) => T): T {
    const db = openShared(this.path);
    try {
      return fn(db);
    } finally {
      db.close();
    }
  }

  private requireWritable(): void {
    if (this.readOnly) throw new Fail('database_read_only', 409, 'devices database was migrated by a newer version and is read-only');
  }

  list(): PairedDevice[] {
    return this.withDB((db) => {
      if (!hasTable(db, 'paired_devices')) return [];
      return db
        .all<DeviceRow>(
          'SELECT id, pubkey, name, user, device_class, created_at, last_seen FROM paired_devices ORDER BY created_at ASC, id ASC',
        )
        .flatMap((r) => {
          const d = mapDevice(r);
          return d ? [d] : [];
        });
    });
  }

  /** Inserts a new paired device (enforcing MAX_PAIRED_DEVICES = 32) or updates
   * an existing device matching the same X25519 pubkey in place. */
  upsert(input: RegisterDeviceInput, now: number = Date.now()): PairedDevice {
    this.requireWritable();
    const { pubkey, name, user, deviceClass } = validateRegisterInput(input);
    return this.withDB((db) =>
      db.durable(() => {
        const existing = db.get<DeviceRow>(
          'SELECT id, pubkey, name, user, device_class, created_at, last_seen FROM paired_devices WHERE pubkey = ?',
          pubkey,
        );
        if (existing) {
          db.run(
            'UPDATE paired_devices SET name = ?, user = ?, device_class = ?, last_seen = ? WHERE id = ?',
            name,
            user,
            deviceClass,
            now,
            existing.id,
          );
          return {
            id: String(existing.id),
            pubkey,
            name,
            user,
            deviceClass,
            createdAt: Number(existing.created_at),
            lastSeen: now,
          };
        }
        const count = Number(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM paired_devices')?.n ?? 0);
        if (count >= MAX_PAIRED_DEVICES) {
          throw new Fail('limit_exceeded', 400, `at most ${MAX_PAIRED_DEVICES} paired devices allowed`);
        }
        const id = randomBytes(8).toString('hex');
        db.run(
          'INSERT INTO paired_devices (id, pubkey, name, user, device_class, created_at, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?)',
          id,
          pubkey,
          name,
          user,
          deviceClass,
          now,
          now,
        );
        return { id, pubkey, name, user, deviceClass, createdAt: now, lastSeen: now };
      }),
    );
  }

  deleteById(id: string): boolean {
    this.requireWritable();
    return this.withDB((db) =>
      db.durable(() => {
        const res = db.run('DELETE FROM paired_devices WHERE id = ?', id);
        return Number(res.changes) > 0;
      }),
    );
  }

  /** The push targets of the devices that have a push key. */
  listPush(): Map<string, DevicePush> {
    const out = new Map<string, DevicePush>();
    if (this.version < PUSH_VERSION) return out;
    this.withDB((db) => {
      if (!hasTable(db, 'paired_devices')) return;
      for (const r of db.all<PushRow>('SELECT id, push_pubkey, routing_id, push_enabled FROM paired_devices WHERE push_pubkey IS NOT NULL'))
        out.set(String(r.id), {
          pushPubkey: String(r.push_pubkey),
          routingId: r.routing_id === null ? null : String(r.routing_id),
          enabled: Number(r.push_enabled) === 1,
        });
    });
    return out;
  }

  /** Writes device id's push target (null: none). */
  setPush(id: string, push: DevicePush | null): void {
    // A writable database is migrated to the code's version, push columns included.
    this.requireWritable();
    this.withDB((db) =>
      db.durable(() => {
        db.run(
          'UPDATE paired_devices SET push_pubkey = ?, routing_id = ?, push_enabled = ? WHERE id = ?',
          push?.pushPubkey ?? null,
          push?.routingId ?? null,
          push?.enabled ? 1 : 0,
          id,
        );
      }),
    );
  }

  touchLastSeen(id: string, now: number = Date.now()): void {
    if (this.readOnly) return;
    this.withDB((db) => {
      db.update(() => {
        db.run('UPDATE paired_devices SET last_seen = ? WHERE id = ?', now, id);
      });
    });
  }
}
