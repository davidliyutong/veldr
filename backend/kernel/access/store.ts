// @state hub-access | Hub | pending pairing requests | reopen the per-hub database | expire after 24 hours or remove on decision | Device pairing requests
// @state-input pairing-tables | Expire or consume pending requests only on a supported access schema
// Released migrations remain intact. Only pending pairing requests are read or written.
import { randomBytes } from 'node:crypto';
import { featureAccess, type DB } from '#shared/store/index.ts';
import { PairingTables, writablePairingTables } from '../devices/database.ts';
import { normalizeX25519Pubkey } from '../devices/identity.ts';
import { Fail } from '../fail.ts';
import { sanitizeDeviceName, sanitizeRemote } from './pairingInput.ts';
import {
  isDeviceClass,
  MAX_PENDING_PAIR_REQUESTS,
  PAIR_REQUEST_TTL_MS,
  type PendingPairRequest,
  type SubmitPairRequestInput,
} from './types.ts';

const FEATURE = 'access';
export const MIGRATIONS: readonly string[] = [
  `CREATE TABLE access_grants (
		subject TEXT NOT NULL,
		tag TEXT NOT NULL,
		level TEXT NOT NULL,
		PRIMARY KEY (subject, tag)
	);
	INSERT INTO access_grants (subject, tag, level) VALUES ('*', '*', 'admin');`,
  `CREATE TABLE access_users (
		id TEXT PRIMARY KEY,
		name TEXT NOT NULL,
		default_level TEXT,
		disabled INTEGER NOT NULL DEFAULT 0,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	);
	CREATE TABLE access_resource_tags (
		kind TEXT NOT NULL,
		resource_id TEXT NOT NULL,
		tag TEXT NOT NULL,
		created_at INTEGER NOT NULL,
		PRIMARY KEY (kind, resource_id, tag)
	);
	CREATE INDEX access_resource_tags_tag ON access_resource_tags (tag);
	CREATE TABLE access_pending_pair_requests (
		id TEXT PRIMARY KEY,
		pubkey TEXT NOT NULL UNIQUE,
		device_name TEXT NOT NULL,
		device_class TEXT NOT NULL,
		remote TEXT NOT NULL DEFAULT '',
		created_at INTEGER NOT NULL,
		expires_at INTEGER NOT NULL
	);
	CREATE INDEX access_pending_pair_requests_expires ON access_pending_pair_requests (expires_at);`,
];

interface PairRequestRow {
  id: string;
  pubkey: string;
  device_name: string;
  device_class: string;
  remote: string;
  created_at: number;
  expires_at: number;
}

function mapPairRequest(r: PairRequestRow): PendingPairRequest | null {
  if (!isDeviceClass(r.device_class)) return null;
  const remote = String(r.remote ?? '');
  return {
    id: String(r.id),
    pubkey: String(r.pubkey),
    deviceName: String(r.device_name),
    deviceClass: r.device_class,
    ...(remote ? { remote } : {}),
    createdAt: Number(r.created_at),
    expiresAt: Number(r.expires_at),
  };
}

export function pendingRequest(input: SubmitPairRequestInput, now: number, current: readonly PendingPairRequest[]): PendingPairRequest {
  const pubkey = normalizeX25519Pubkey(input.pubkey);
  if (!pubkey) throw new Fail('invalid', 400, 'invalid device public key');
  const deviceName = sanitizeDeviceName(input.deviceName);
  if (!deviceName) throw new Fail('invalid', 400, 'invalid device name');
  if (!isDeviceClass(input.deviceClass)) throw new Fail('invalid', 400, 'invalid device class');
  const remote = sanitizeRemote(input.remote);
  const existing = current.find((r) => r.pubkey === pubkey);
  if (!existing && current.length >= MAX_PENDING_PAIR_REQUESTS) {
    throw new Fail('pair_requests_full', 429, `at most ${MAX_PENDING_PAIR_REQUESTS} pending pairing requests allowed`);
  }
  // Repeated claims must not extend the lifetime of an unauthenticated device's slot.
  return {
    id: existing?.id ?? randomBytes(8).toString('hex'),
    pubkey,
    deviceName,
    deviceClass: input.deviceClass,
    ...(remote ? { remote } : {}),
    createdAt: existing?.createdAt ?? now,
    expiresAt: existing?.expiresAt ?? now + PAIR_REQUEST_TTL_MS,
  };
}

function listActivePending(db: DB, now: number): PendingPairRequest[] {
  return db
    .all<PairRequestRow>('SELECT * FROM access_pending_pair_requests WHERE expires_at > ? ORDER BY created_at, id', now)
    .map(mapPairRequest)
    .filter((r) => r !== null);
}

function prunePendingRequests(db: DB, now: number): void {
  db.run('DELETE FROM access_pending_pair_requests WHERE expires_at <= ?', now);
}

function deletePending(db: DB, id: string, pubkey: string): void {
  const deleted = db.run('DELETE FROM access_pending_pair_requests WHERE id = ? AND pubkey = ?', id, pubkey);
  if (!deleted.changes) throw new Fail('not_found', 404, 'pairing request no longer pending');
}

// Both approval paths consume the request in the device registration transaction.
export function consumePairRequest(db: DB, id: string, pubkey: string): void {
  const access = featureAccess(db, FEATURE, MIGRATIONS, 1);
  deletePending(writablePairingTables(access), id, pubkey);
}

export class AccessStore extends PairingTables {
  constructor(path: string) {
    super(path, FEATURE, MIGRATIONS);
  }

  listPendingPairRequests(now: number): PendingPairRequest[] {
    return this.withDB(({ db, version }) => (version < 2 ? [] : listActivePending(db, now)));
  }

  submitPairRequest(input: SubmitPairRequestInput, now: number): PendingPairRequest {
    return this.durable((db) => {
      prunePendingRequests(db, now);
      const saved = pendingRequest(input, now, listActivePending(db, now));
      db.run(
        `INSERT INTO access_pending_pair_requests (id, pubkey, device_name, device_class, remote, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(pubkey) DO UPDATE SET device_name=excluded.device_name, device_class=excluded.device_class, remote=excluded.remote`,
        saved.id,
        saved.pubkey,
        saved.deviceName,
        saved.deviceClass,
        saved.remote ?? '',
        saved.createdAt,
        saved.expiresAt,
      );
      return saved;
    });
  }

  reject(req: PendingPairRequest): void {
    this.durable((db) => deletePending(db, req.id, req.pubkey));
  }
}
