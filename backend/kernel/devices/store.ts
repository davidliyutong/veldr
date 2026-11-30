// SQLite persistence for paired_devices (PLAN.md §6.3, §7), stored in the
// shared hub database (`hub-<host>.db`, #shared/store/hubdb.ts) under feature
// namespace "devices".
//
// Table schema:
//   paired_devices (id, pubkey, name, user, device_class, created_at, last_seen)
//
// Retention: revoking a device deletes its row immediately; at most 32 paired
// devices per backend Hub.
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
];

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

  private constructor(path: string, readOnly: boolean) {
    this.path = path;
    this.readOnly = readOnly;
  }

  static open(path: string): PairedDevicesStore {
    const db = openShared(path);
    try {
      let readOnly = db.readOnly;
      try {
        db.migrate('devices', MIGRATIONS);
      } catch (e) {
        if (e instanceof NewerError && e.version >= 1) readOnly = true;
        else throw e;
      }
      return new PairedDevicesStore(path, readOnly);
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

  touchLastSeen(id: string, now: number = Date.now()): void {
    if (this.readOnly) return;
    this.withDB((db) => {
      db.update(() => {
        db.run('UPDATE paired_devices SET last_seen = ? WHERE id = ?', now, id);
      });
    });
  }
}
