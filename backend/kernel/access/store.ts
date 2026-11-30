// SQLite persistence for authorization (hub-<host>[-<id>].db beside settings,
// #shared/store/hubdb.ts), feature "access":
//   - access_grants (migration 1): tag-based grants; seeded with (*, *, admin)
//   - access_users (migration 2): named users, default levels, disabled flag
//   - access_resource_tags (migration 2): tags attached to machines/workspaces/plugins
//   - access_pending_pair_requests (migration 2): pending pairing requests (cap 16, 24h TTL)
//
// Released migrations are never modified. A database migrated further by a
// newer program is read safely and never written (readOnly).
import { randomBytes } from 'node:crypto';
import { NewerError, openShared, type DB } from '#shared/store/index.ts';
import { Fail } from '../fail.ts';
import {
  normalizeTagSelector,
  sanitizeDeviceName,
  sanitizeRemote,
  validPubkey,
  validResourceId,
  validSubject,
  validTagAtom,
  validUserId,
  validUserName,
} from './tags.ts';
import {
  isDeviceClass,
  isLevel,
  isResourceKind,
  MAX_GRANTS,
  MAX_PENDING_PAIR_REQUESTS,
  MAX_TAGS_PER_RESOURCE,
  MAX_USERS,
  PAIR_REQUEST_TTL_MS,
  type AccessSnapshot,
  type AccessUser,
  type CreateUserInput,
  type Grant,
  type PendingPairRequest,
  type ResourceKind,
  type SubmitPairRequestInput,
  type UpdateUserInput,
} from './types.ts';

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

interface UserRow {
  id: string;
  name: string;
  default_level: string | null;
  disabled: number;
  created_at: number;
  updated_at: number;
}

interface GrantRow {
  subject: string;
  tag: string;
  level: string;
}

interface ResourceTagRow {
  kind: string;
  resource_id: string;
  tag: string;
  created_at: number;
}

interface PairRequestRow {
  id: string;
  pubkey: string;
  device_name: string;
  device_class: string;
  remote: string;
  created_at: number;
  expires_at: number;
}

function mapUser(r: UserRow): AccessUser {
  return {
    id: String(r.id),
    name: String(r.name),
    defaultLevel: r.default_level !== null && isLevel(r.default_level) ? r.default_level : null,
    disabled: Number(r.disabled) !== 0,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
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

function hasTable(db: DB, name: string): boolean {
  const r = db.get<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", name);
  return !!r;
}

function readGrantsFrom(db: DB): Grant[] {
  if (!hasTable(db, 'access_grants')) return [];
  return db
    .all<GrantRow>('SELECT subject, tag, level FROM access_grants ORDER BY subject, tag')
    .flatMap((r) => (isLevel(r.level) ? [{ subject: String(r.subject), tag: String(r.tag), level: r.level }] : []));
}

/** The grants in the database at path, created with migrations when missing;
 * a database whose grants a newer program migrated further is read and not
 * written. Throws when the database cannot be read. */
export function loadGrants(path: string): Grant[] {
  const db = openShared(path);
  try {
    try {
      db.migrate('access', MIGRATIONS);
    } catch (e) {
      if (!(e instanceof NewerError && e.version >= 1)) throw e;
    }
    return readGrantsFrom(db);
  } finally {
    db.close();
  }
}

/** Persistent SQLite store for users, tag-based grants, resource tags and
 * pending pairing requests. Opens a shared handle per operation so no file
 * descriptors leak while keeping durable transactional commits. */
export class AccessStore {
  readonly path: string;
  readonly readOnly: boolean;

  private constructor(path: string, readOnly: boolean) {
    this.path = path;
    this.readOnly = readOnly;
  }

  /** Opens and migrates the access tables in the shared hub database at path. */
  static open(path: string): AccessStore {
    const db = openShared(path);
    try {
      let readOnly = db.readOnly;
      try {
        db.migrate('access', MIGRATIONS);
      } catch (e) {
        if (e instanceof NewerError && e.version >= 1) readOnly = true;
        else throw e;
      }
      return new AccessStore(path, readOnly);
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
    if (this.readOnly) throw new Fail('database_read_only', 409, 'access database was migrated by a newer version and is read-only');
  }

  /** Reads the full authorization snapshot; filters out expired pairing requests. */
  loadSnapshot(now: number = Date.now()): AccessSnapshot {
    return this.withDB((db) => {
      const grants = readGrantsFrom(db);
      const users = hasTable(db, 'access_users')
        ? db.all<UserRow>('SELECT id, name, default_level, disabled, created_at, updated_at FROM access_users ORDER BY id').map(mapUser)
        : [];
      const resourceTags = hasTable(db, 'access_resource_tags')
        ? db
            .all<ResourceTagRow>('SELECT kind, resource_id, tag, created_at FROM access_resource_tags ORDER BY kind, resource_id, tag')
            .flatMap((r) =>
              isResourceKind(r.kind)
                ? [{ kind: r.kind, resourceId: String(r.resource_id), tag: String(r.tag), createdAt: Number(r.created_at) }]
                : [],
            )
        : [];
      const pendingPairRequests = hasTable(db, 'access_pending_pair_requests')
        ? db
            .all<PairRequestRow>(
              'SELECT id, pubkey, device_name, device_class, remote, created_at, expires_at FROM access_pending_pair_requests WHERE expires_at > ? ORDER BY created_at ASC',
              now,
            )
            .flatMap((r) => {
              const mapped = mapPairRequest(r);
              return mapped ? [mapped] : [];
            })
        : [];
      return { users, grants, resourceTags, pendingPairRequests };
    });
  }

  createUser(input: CreateUserInput, now: number = Date.now()): AccessUser {
    this.requireWritable();
    const id = input.id.trim();
    if (!validUserId(id)) throw new Fail('invalid', 400, 'invalid user id');
    const name = (input.name ?? id).trim() || id;
    if (!validUserName(name)) throw new Fail('invalid', 400, 'invalid user name');
    const defaultLevel = input.defaultLevel ?? null;
    if (defaultLevel !== null && !isLevel(defaultLevel)) throw new Fail('invalid', 400, 'invalid default level');
    const disabled = Boolean(input.disabled);

    return this.withDB((db) =>
      db.durable(() => {
        const exists = db.get<{ id: string }>('SELECT id FROM access_users WHERE id = ?', id);
        if (exists) throw new Fail('already_exists', 409, `user ${id} already exists`);
        const count = Number(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM access_users')?.n ?? 0);
        if (count >= MAX_USERS) throw new Fail('limit_exceeded', 400, `at most ${MAX_USERS} users allowed`);
        db.run(
          'INSERT INTO access_users (id, name, default_level, disabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
          id,
          name,
          defaultLevel,
          disabled ? 1 : 0,
          now,
          now,
        );
        return { id, name, defaultLevel, disabled, createdAt: now, updatedAt: now };
      }),
    );
  }

  updateUser(id: string, input: UpdateUserInput, now: number = Date.now()): AccessUser {
    this.requireWritable();
    return this.withDB((db) =>
      db.durable(() => {
        const existing = db.get<UserRow>(
          'SELECT id, name, default_level, disabled, created_at, updated_at FROM access_users WHERE id = ?',
          id,
        );
        if (!existing) throw new Fail('not_found', 404, `unknown user ${id}`);
        const cur = mapUser(existing);
        let name = cur.name;
        if (input.name !== undefined) {
          name = input.name.trim();
          if (!name || !validUserName(name)) throw new Fail('invalid', 400, 'invalid user name');
        }
        let defaultLevel = cur.defaultLevel;
        if (input.defaultLevel !== undefined) {
          if (input.defaultLevel !== null && !isLevel(input.defaultLevel)) throw new Fail('invalid', 400, 'invalid default level');
          defaultLevel = input.defaultLevel;
        }
        const disabled = input.disabled !== undefined ? Boolean(input.disabled) : cur.disabled;
        db.run(
          'UPDATE access_users SET name = ?, default_level = ?, disabled = ?, updated_at = ? WHERE id = ?',
          name,
          defaultLevel,
          disabled ? 1 : 0,
          now,
          id,
        );
        return { id: cur.id, name, defaultLevel, disabled, createdAt: cur.createdAt, updatedAt: now };
      }),
    );
  }

  deleteUser(id: string, opts: { removeGrants?: boolean } = {}): boolean {
    this.requireWritable();
    const removeGrants = opts.removeGrants ?? true;
    return this.withDB((db) =>
      db.durable(() => {
        const res = db.run('DELETE FROM access_users WHERE id = ?', id);
        if (Number(res.changes) === 0) return false;
        if (removeGrants) db.run('DELETE FROM access_grants WHERE subject = ?', id);
        return true;
      }),
    );
  }

  setGrant(grant: Grant): Grant {
    this.requireWritable();
    const subject = grant.subject.trim();
    if (!validSubject(subject)) throw new Fail('invalid', 400, 'invalid subject');
    const tag = normalizeTagSelector(grant.tag);
    if (!tag) throw new Fail('invalid', 400, 'invalid tag selector');
    if (!isLevel(grant.level)) throw new Fail('invalid', 400, 'invalid level');

    return this.withDB((db) =>
      db.durable(() => {
        const existing = db.get<{ subject: string }>('SELECT subject FROM access_grants WHERE subject = ? AND tag = ?', subject, tag);
        if (!existing) {
          const count = Number(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM access_grants')?.n ?? 0);
          if (count >= MAX_GRANTS) throw new Fail('limit_exceeded', 400, `at most ${MAX_GRANTS} grants allowed`);
        }
        db.run(
          `INSERT INTO access_grants (subject, tag, level) VALUES (?, ?, ?)
           ON CONFLICT (subject, tag) DO UPDATE SET level = excluded.level`,
          subject,
          tag,
          grant.level,
        );
        return { subject, tag, level: grant.level };
      }),
    );
  }

  deleteGrant(subject: string, tag: string): boolean {
    this.requireWritable();
    const normTag = normalizeTagSelector(tag) ?? tag.trim();
    return this.withDB((db) =>
      db.durable(() => {
        const res = db.run('DELETE FROM access_grants WHERE subject = ? AND tag = ?', subject.trim(), normTag);
        return Number(res.changes) > 0;
      }),
    );
  }

  setResourceTags(kind: ResourceKind, resourceId: string, tags: readonly string[], now: number = Date.now()): string[] {
    this.requireWritable();
    if (!isResourceKind(kind)) throw new Fail('invalid', 400, 'invalid resource kind');
    const rid = resourceId.trim();
    if (!validResourceId(rid)) throw new Fail('invalid', 400, 'invalid resource id');
    const unique = new Set<string>();
    for (const raw of tags) {
      const t = raw.trim();
      if (!validTagAtom(t)) throw new Fail('invalid', 400, `invalid tag ${JSON.stringify(raw)}`);
      unique.add(t);
    }
    if (unique.size > MAX_TAGS_PER_RESOURCE) {
      throw new Fail('limit_exceeded', 400, `at most ${MAX_TAGS_PER_RESOURCE} tags per resource`);
    }
    const sorted = [...unique].sort();
    this.withDB((db) =>
      db.durable(() => {
        db.run('DELETE FROM access_resource_tags WHERE kind = ? AND resource_id = ?', kind, rid);
        for (const tag of sorted) {
          db.run('INSERT INTO access_resource_tags (kind, resource_id, tag, created_at) VALUES (?, ?, ?, ?)', kind, rid, tag, now);
        }
      }),
    );
    return sorted;
  }

  deleteResourceTags(kind: ResourceKind, resourceId: string, tag?: string): number {
    this.requireWritable();
    if (!isResourceKind(kind)) throw new Fail('invalid', 400, 'invalid resource kind');
    const rid = resourceId.trim();
    if (!validResourceId(rid)) throw new Fail('invalid', 400, 'invalid resource id');
    return this.withDB((db) =>
      db.durable(() => {
        const res = tag
          ? db.run('DELETE FROM access_resource_tags WHERE kind = ? AND resource_id = ? AND tag = ?', kind, rid, tag.trim())
          : db.run('DELETE FROM access_resource_tags WHERE kind = ? AND resource_id = ?', kind, rid);
        return Number(res.changes);
      }),
    );
  }

  pruneExpiredPairRequests(now: number = Date.now()): number {
    this.requireWritable();
    return this.withDB((db) =>
      db.durable(() => {
        const res = db.run('DELETE FROM access_pending_pair_requests WHERE expires_at <= ?', now);
        return Number(res.changes);
      }),
    );
  }

  listPendingPairRequests(now: number = Date.now()): PendingPairRequest[] {
    return this.withDB((db) => {
      if (!this.readOnly) {
        db.update(() => {
          db.run('DELETE FROM access_pending_pair_requests WHERE expires_at <= ?', now);
        });
      }
      if (!hasTable(db, 'access_pending_pair_requests')) return [];
      return db
        .all<PairRequestRow>(
          'SELECT id, pubkey, device_name, device_class, remote, created_at, expires_at FROM access_pending_pair_requests WHERE expires_at > ? ORDER BY created_at ASC',
          now,
        )
        .flatMap((r) => {
          const m = mapPairRequest(r);
          return m ? [m] : [];
        });
    });
  }

  submitPairRequest(input: SubmitPairRequestInput, now: number = Date.now()): PendingPairRequest {
    this.requireWritable();
    const pubkey = input.pubkey.trim();
    if (!validPubkey(pubkey)) throw new Fail('invalid', 400, 'invalid device public key');
    const deviceName = sanitizeDeviceName(input.deviceName);
    if (!deviceName) throw new Fail('invalid', 400, 'invalid device name');
    if (!isDeviceClass(input.deviceClass)) throw new Fail('invalid', 400, 'invalid device class');
    const remote = sanitizeRemote(input.remote);

    return this.withDB((db) =>
      db.durable(() => {
        db.run('DELETE FROM access_pending_pair_requests WHERE expires_at <= ?', now);
        const existing = db.get<PairRequestRow>(
          'SELECT id, pubkey, device_name, device_class, remote, created_at, expires_at FROM access_pending_pair_requests WHERE pubkey = ?',
          pubkey,
        );
        if (existing) {
          // Keep original id and expires_at so an unauthenticated peer cannot pin a slot forever.
          db.run(
            'UPDATE access_pending_pair_requests SET device_name = ?, device_class = ?, remote = ? WHERE id = ?',
            deviceName,
            input.deviceClass,
            remote,
            existing.id,
          );
          return {
            id: String(existing.id),
            pubkey,
            deviceName,
            deviceClass: input.deviceClass,
            ...(remote ? { remote } : {}),
            createdAt: Number(existing.created_at),
            expiresAt: Number(existing.expires_at),
          };
        }
        const count = Number(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM access_pending_pair_requests')?.n ?? 0);
        if (count >= MAX_PENDING_PAIR_REQUESTS) {
          throw new Fail('pair_requests_full', 429, `at most ${MAX_PENDING_PAIR_REQUESTS} pending pairing requests allowed`);
        }
        const id = randomBytes(8).toString('hex');
        const expiresAt = now + PAIR_REQUEST_TTL_MS;
        db.run(
          'INSERT INTO access_pending_pair_requests (id, pubkey, device_name, device_class, remote, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
          id,
          pubkey,
          deviceName,
          input.deviceClass,
          remote,
          now,
          expiresAt,
        );
        return {
          id,
          pubkey,
          deviceName,
          deviceClass: input.deviceClass,
          ...(remote ? { remote } : {}),
          createdAt: now,
          expiresAt,
        };
      }),
    );
  }

  getPendingPairRequest(id: string, now: number = Date.now()): PendingPairRequest | undefined {
    return this.withDB((db) => {
      const r = db.get<PairRequestRow>(
        'SELECT id, pubkey, device_name, device_class, remote, created_at, expires_at FROM access_pending_pair_requests WHERE id = ? AND expires_at > ?',
        id,
        now,
      );
      return r ? (mapPairRequest(r) ?? undefined) : undefined;
    });
  }

  deletePendingPairRequest(id: string): boolean {
    this.requireWritable();
    return this.withDB((db) =>
      db.durable(() => {
        const res = db.run('DELETE FROM access_pending_pair_requests WHERE id = ?', id);
        return Number(res.changes) > 0;
      }),
    );
  }
}
