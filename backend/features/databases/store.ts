// Persistent connection registry for the Database Viewer:
//
//   databases.json              connection metadata (0600, no secrets)
//   databases-credentials.json  AES-256-GCM sealed credentials per connId (0600)
//   databases.key               32-byte Hub private key sealing credentials (0600)
//
// All three live beside settings.json in the hub's namespace data directory.
// Both databases-credentials.json and databases.key are blocked from generic
// local-machine file routes at all authorization levels
// (kernel/access/hubstate.ts).
import { randomBytes } from 'node:crypto';
import { read as readUserFile, sameSig, stat, write as writeUserFile, type Sig } from '#shared/host/userfile.ts';
import type { Logger } from '#shared/lib/log.ts';
import { Fail } from '#kernel/fail.ts';
import { loadOrCreateHubKey, openCredentials, sealCredentials, type CredentialAad, type SealedCredential } from './crypto.ts';
import {
  CONN_ID_RE,
  DEFAULT_PORTS,
  MAX_CONNECTIONS,
  REMOTE_ENGINES,
  type CreateConnectionInput,
  type DbConnectionSummary,
  type DbCredentials,
  type RemoteEngine,
  type UpdateConnectionInput,
} from './types.ts';

interface StoredMeta {
  id: string;
  name: string;
  engine: RemoteEngine;
  host: string;
  port: number;
  database: string;
  username: string;
  ssl: boolean;
  readOnly: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ResolvedConnection {
  summary: DbConnectionSummary;
  credentials: DbCredentials;
}

export interface ConnectionStoreOptions {
  /** Path to databases.json (empty for in-memory store). */
  metaFile: string;
  /** Path to databases-credentials.json (empty for in-memory store). */
  credentialsFile: string;
  /** Path to databases-key (empty for ephemeral key). */
  keyFile: string;
  /** Optional explicit 32-byte key (tests). */
  key?: Uint8Array;
  logger: Logger;
  now?: () => Date;
}

function aadOf(m: StoredMeta): CredentialAad {
  return {
    id: m.id,
    engine: m.engine,
    host: m.host,
    port: m.port,
    database: m.database,
    username: m.username,
  };
}

function hasAnySecret(c: DbCredentials): boolean {
  return Boolean(c.password || c.authSource || c.tlsCa);
}

function isRemoteEngine(v: unknown): v is RemoteEngine {
  return typeof v === 'string' && (REMOTE_ENGINES as readonly string[]).includes(v);
}

export class ConnectionStore {
  readonly metaFile: string;
  readonly credentialsFile: string;
  readonly keyFile: string;
  readonly #log: Logger;
  readonly #now: () => Date;
  #key?: Buffer;
  #loaded = false;
  #metaSig: Sig;
  #credsSig: Sig;
  #meta = new Map<string, StoredMeta>();
  #sealed = new Map<string, SealedCredential>();

  constructor(o: ConnectionStoreOptions) {
    this.metaFile = o.metaFile;
    this.credentialsFile = o.credentialsFile;
    this.keyFile = o.keyFile;
    if (o.key) this.#key = Buffer.from(o.key);
    this.#log = o.logger;
    this.#now = o.now ?? (() => new Date());
    this.#metaSig = this.metaFile ? stat(this.metaFile) : { exists: false, mtimeNs: 0n, size: 0 };
    this.#credsSig = this.credentialsFile ? stat(this.credentialsFile) : { exists: false, mtimeNs: 0n, size: 0 };
  }

  #ensureKey(): Buffer {
    this.#key ??= loadOrCreateHubKey(this.keyFile);
    return this.#key;
  }

  #ensureLoaded(): void {
    if (this.#loaded) return;
    this.#loaded = true;
    this.#loadMeta();
    this.#loadSealed();
  }

  #loadMeta(): boolean {
    if (!this.metaFile) return false;
    try {
      const r = readUserFile(this.metaFile);
      this.#metaSig = r.sig;
      if (r.data === null) {
        const changed = this.#meta.size > 0;
        this.#meta = new Map();
        return changed;
      }
      const parsed = JSON.parse(r.data.toString('utf8')) as { connections?: unknown[] };
      if (!parsed || !Array.isArray(parsed.connections)) return false;
      const next = new Map<string, StoredMeta>();
      for (const raw of parsed.connections) {
        const m = raw as Partial<StoredMeta>;
        if (
          typeof m?.id !== 'string' ||
          !CONN_ID_RE.test(m.id) ||
          typeof m.name !== 'string' ||
          !m.name ||
          !isRemoteEngine(m.engine) ||
          typeof m.host !== 'string' ||
          !m.host ||
          typeof m.port !== 'number' ||
          !Number.isInteger(m.port) ||
          m.port < 1 ||
          m.port > 65535
        ) {
          continue;
        }
        next.set(m.id, {
          id: m.id,
          name: m.name,
          engine: m.engine,
          host: m.host,
          port: m.port,
          database: typeof m.database === 'string' ? m.database : '',
          username: typeof m.username === 'string' ? m.username : '',
          ssl: Boolean(m.ssl),
          readOnly: Boolean(m.readOnly),
          createdAt: typeof m.createdAt === 'string' ? m.createdAt : '',
          updatedAt: typeof m.updatedAt === 'string' ? m.updatedAt : '',
        });
      }
      this.#meta = next;
      return true;
    } catch (e) {
      this.#log(`databases: could not read ${this.metaFile}: ${(e as Error).message}`);
      return false;
    }
  }

  #loadSealed(): boolean {
    if (!this.credentialsFile) return false;
    try {
      const r = readUserFile(this.credentialsFile);
      this.#credsSig = r.sig;
      if (r.data === null) {
        const changed = this.#sealed.size > 0;
        this.#sealed = new Map();
        return changed;
      }
      const parsed = JSON.parse(r.data.toString('utf8')) as { entries?: Record<string, unknown> };
      if (!parsed || !parsed.entries || typeof parsed.entries !== 'object') return false;
      const next = new Map<string, SealedCredential>();
      for (const [id, raw] of Object.entries(parsed.entries)) {
        const s = raw as Partial<SealedCredential>;
        if (
          !CONN_ID_RE.test(id) ||
          s?.v !== 1 ||
          typeof s.salt !== 'string' ||
          typeof s.nonce !== 'string' ||
          typeof s.ciphertext !== 'string'
        ) {
          continue;
        }
        next.set(id, { v: 1, salt: s.salt, nonce: s.nonce, ciphertext: s.ciphertext });
      }
      this.#sealed = next;
      return true;
    } catch (e) {
      this.#log(`databases: could not read ${this.credentialsFile}: ${(e as Error).message}`);
      return false;
    }
  }

  #persist(): void {
    if (this.metaFile) {
      const connections = [...this.#meta.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
      this.#metaSig = writeUserFile(this.metaFile, JSON.stringify({ version: 1, connections }, null, 2) + '\n');
    }
    if (this.credentialsFile) {
      const entries = Object.fromEntries([...this.#sealed.entries()].sort(([a], [b]) => a.localeCompare(b)));
      this.#credsSig = writeUserFile(this.credentialsFile, JSON.stringify({ version: 1, entries }, null, 2) + '\n');
    }
  }

  /** Reloads databases.json and/or databases-credentials.json when modified externally on disk. */
  reload(): boolean {
    const metaDrifted = Boolean(this.metaFile) && !sameSig(stat(this.metaFile), this.#metaSig);
    const credsDrifted = Boolean(this.credentialsFile) && !sameSig(stat(this.credentialsFile), this.#credsSig);
    if (!metaDrifted && !credsDrifted) return false;
    if (!this.#loaded) {
      const hadMeta = this.#metaSig.exists;
      const hadCreds = this.#credsSig.exists;
      this.#loaded = true;
      const m = this.#loadMeta();
      const c = this.#loadSealed();
      return (metaDrifted && (m || hadMeta)) || (credsDrifted && (c || hadCreds));
    }
    let changed = false;
    if (metaDrifted && this.#loadMeta()) changed = true;
    if (credsDrifted && this.#loadSealed()) changed = true;
    return changed;
  }

  #summaryOf(m: StoredMeta): DbConnectionSummary {
    let hasPassword = false;
    const sealed = this.#sealed.get(m.id);
    if (sealed) {
      try {
        const creds = openCredentials(this.#ensureKey(), sealed, aadOf(m));
        hasPassword = Boolean(creds.password);
      } catch {
        hasPassword = false;
      }
    }
    return {
      id: m.id,
      name: m.name,
      engine: m.engine,
      host: m.host,
      port: m.port,
      database: m.database,
      username: m.username,
      ssl: m.ssl,
      hasPassword,
      readOnly: m.readOnly,
      createdAt: m.createdAt,
      updatedAt: m.updatedAt,
    };
  }

  /** Lists all saved connection summaries without exposing credentials. */
  list(): DbConnectionSummary[] {
    this.#ensureLoaded();
    return [...this.#meta.values()]
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      .map((m) => this.#summaryOf(m));
  }

  /** Returns one connection summary, or undefined if not found. */
  getSummary(id: string): DbConnectionSummary | undefined {
    this.#ensureLoaded();
    const m = this.#meta.get(id);
    return m ? this.#summaryOf(m) : undefined;
  }

  /** Decrypts credentials for a connection strictly for driver use. */
  resolve(id: string): ResolvedConnection {
    this.#ensureLoaded();
    const m = this.#meta.get(id);
    if (!m) throw new Fail('not_found', 404, 'unknown database connection');
    const sealed = this.#sealed.get(id);
    const credentials = sealed ? openCredentials(this.#ensureKey(), sealed, aadOf(m)) : {};
    return {
      summary: {
        ...m,
        hasPassword: Boolean(credentials.password),
      },
      credentials,
    };
  }

  /** Creates a new connection and encrypts its credentials at rest. */
  create(input: CreateConnectionInput): DbConnectionSummary {
    this.#ensureLoaded();
    if (this.#meta.size >= MAX_CONNECTIONS) {
      throw new Fail('too_many', 400, `at most ${MAX_CONNECTIONS} database connections are allowed`);
    }
    const id = `db_${randomBytes(8).toString('hex')}`;
    const now = this.#now().toISOString();
    const meta: StoredMeta = {
      id,
      name: input.name,
      engine: input.engine,
      host: input.host,
      port: input.port ?? DEFAULT_PORTS[input.engine],
      database: input.database ?? '',
      username: input.username ?? '',
      ssl: input.ssl ?? false,
      readOnly: input.readOnly ?? false,
      createdAt: now,
      updatedAt: now,
    };
    const creds: DbCredentials = {
      ...(input.password ? { password: input.password } : {}),
      ...(input.authSource ? { authSource: input.authSource } : {}),
      ...(input.tlsCa ? { tlsCa: input.tlsCa } : {}),
    };
    this.#meta.set(id, meta);
    if (hasAnySecret(creds)) {
      this.#sealed.set(id, sealCredentials(this.#ensureKey(), creds, aadOf(meta)));
    }
    this.#persist();
    return { ...meta, hasPassword: Boolean(creds.password) };
  }

  /** Updates a connection. Changing engine, host or port without providing a
   * replacement password clears the previously stored password so secrets are
   * never redirected to a different endpoint. */
  update(id: string, patch: UpdateConnectionInput): DbConnectionSummary {
    this.#ensureLoaded();
    const cur = this.#meta.get(id);
    if (!cur) throw new Fail('not_found', 404, 'unknown database connection');

    const endpointChanged =
      (patch.engine !== undefined && patch.engine !== cur.engine) ||
      (patch.host !== undefined && patch.host !== cur.host) ||
      (patch.port !== undefined && patch.port !== cur.port);

    let creds: DbCredentials = {};
    const existingSealed = this.#sealed.get(id);
    if (existingSealed) {
      try {
        creds = openCredentials(this.#ensureKey(), existingSealed, aadOf(cur));
      } catch {
        creds = {};
      }
    }

    if (endpointChanged && patch.password === undefined) {
      delete creds.password;
    }
    if (patch.password !== undefined) {
      if (patch.password === null || patch.password === '') delete creds.password;
      else creds.password = patch.password;
    }
    if (patch.authSource !== undefined) {
      if (patch.authSource === null || patch.authSource === '') delete creds.authSource;
      else creds.authSource = patch.authSource;
    }
    if (patch.tlsCa !== undefined) {
      if (patch.tlsCa === null || patch.tlsCa === '') delete creds.tlsCa;
      else creds.tlsCa = patch.tlsCa;
    }

    const nextEngine = patch.engine ?? cur.engine;
    const next: StoredMeta = {
      ...cur,
      name: patch.name ?? cur.name,
      engine: nextEngine,
      host: patch.host ?? cur.host,
      port: patch.port ?? (patch.engine && patch.engine !== cur.engine ? DEFAULT_PORTS[nextEngine] : cur.port),
      database: patch.database ?? cur.database,
      username: patch.username ?? cur.username,
      ssl: patch.ssl ?? cur.ssl,
      readOnly: patch.readOnly ?? cur.readOnly,
      updatedAt: this.#now().toISOString(),
    };

    this.#meta.set(id, next);
    if (hasAnySecret(creds)) {
      this.#sealed.set(id, sealCredentials(this.#ensureKey(), creds, aadOf(next)));
    } else {
      this.#sealed.delete(id);
    }
    this.#persist();
    return { ...next, hasPassword: Boolean(creds.password) };
  }

  /** Deletes a connection and its encrypted credential record. */
  delete(id: string): boolean {
    this.#ensureLoaded();
    const existed = this.#meta.delete(id);
    const credExisted = this.#sealed.delete(id);
    if (!existed && !credExisted) return false;
    this.#persist();
    return true;
  }

  /** Zeroizes the in-memory copy of the Hub key on shutdown. */
  close(): void {
    this.#key?.fill(0);
    this.#key = undefined;
  }
}
