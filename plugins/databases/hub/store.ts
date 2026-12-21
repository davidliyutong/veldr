// @state database-connections | Hub namespace and saved connection ID | metadata, sealed credentials or key replacement | keep the last complete registry for display until both files agree | remove only from a complete, current registry | Database connection files
// @state-input host-file-versions | Verify metadata, sealed credentials and key versions together before writing
// Metadata and sealed credentials are separate private files. Treat them as
// one read: losing even one malformed record on the next save can lose a key.
import { randomBytes } from 'node:crypto';
import { dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { BundleRollbackError, commitBundle, recoverBundle, type BundleEntry } from '../../../backend/plugin-api/filesystem.ts';
import { missing, readPrivateJson, sameSig, stat, write, type Sig } from '../../../backend/plugin-api/userfile.ts';
import { z } from '../../../backend/shared/vendor/zod.ts';
import type { Logger } from '../../../backend/plugin-api/log.ts';
import { Fail } from '../../../backend/plugin-api/errors.ts';
import { loadOrCreateHubKey, openCredentials, sealCredentials, type CredentialAad, type SealedCredential } from './crypto.ts';
import {
  CONN_ID_RE,
  DEFAULT_PORTS,
  MAX_CONNECTIONS,
  createConnectionSchema,
  type CreateConnectionInput,
  type DbConnectionSummary,
  type DbCredentials,
  type UpdateConnectionInput,
} from '../shared/types.ts';

const connectionId = z.string().regex(CONN_ID_RE);
const metadata = createConnectionSchema
  .omit({ password: true, authSource: true, tlsCa: true })
  .extend({
    id: connectionId,
    port: createConnectionSchema.shape.port.unwrap(),
    createdAt: z.string().default(''),
    updatedAt: z.string().default(''),
  })
  .strict();
type StoredMeta = z.output<typeof metadata>;
const version = z.literal(1).optional();
const metadataFile = z.strictObject({ version, connections: z.array(metadata).max(MAX_CONNECTIONS) });
const sealedEntry = z.strictObject({ v: z.literal(1), salt: z.string(), nonce: z.string(), ciphertext: z.string() });
const secretsFile = z.strictObject({ version, entries: z.record(connectionId, sealedEntry) });

interface Catalog {
  connections: Map<string, DbConnectionSummary>;
  sealed: Map<string, SealedCredential>;
}
type Source = { kind: 'ready'; catalog: Catalog } | { kind: 'blocked'; catalog?: Catalog; error: Fail };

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

type Versions = Record<'meta' | 'credentials' | 'key', Sig>;
const signature = (path: string): Sig => (path ? stat(path, { private: true }) : missing);

function encodeMetadata(catalog: Catalog) {
  const connections = [...catalog.connections.values()].map(({ hasPassword: _, ...meta }) => meta);
  connections.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  return JSON.stringify({ version: 1, connections }, null, 2) + '\n';
}

function encodeCredentials(catalog: Catalog) {
  const entries = Object.fromEntries([...catalog.sealed].sort(([a], [b]) => a.localeCompare(b)));
  return JSON.stringify({ version: 1, entries }, null, 2) + '\n';
}

export class ConnectionStore {
  readonly metaFile: string;
  readonly credentialsFile: string;
  readonly keyFile: string;
  readonly #log: Logger;
  readonly #now: () => Date;
  #key?: Buffer;
  #source?: Source;
  #files?: Versions;

  constructor(o: ConnectionStoreOptions) {
    this.metaFile = o.metaFile;
    this.credentialsFile = o.credentialsFile;
    this.keyFile = o.keyFile;
    if (o.key) this.#key = Buffer.from(o.key);
    this.#log = o.logger;
    this.#now = o.now ?? (() => new Date());
    this.#files = this.#signatures();
  }

  #signatures(): Versions | undefined {
    try {
      return { meta: signature(this.metaFile), credentials: signature(this.credentialsFile), key: signature(this.keyFile) };
    } catch {
      return undefined;
    }
  }

  #verify(files = this.#files): void {
    if (!files || !isDeepStrictEqual(files, this.#signatures())) throw new Fail('stale', 409, 'database configuration changed');
  }

  #ensureKey(mode: 'existing' | 'create', files = this.#files!): Buffer {
    if (!this.#key) {
      const create = mode === 'create' && !files.key.exists && !this.#source?.catalog?.sealed.size;
      this.#key = loadOrCreateHubKey(this.keyFile, create ? 'create' : 'existing', (sig) => (files.key = sig));
    }
    return this.#key;
  }

  #load(files: Versions): Catalog {
    // Tightening permissions changes ctime. Verify the versions actually read.
    const document = (path: string, kind: 'meta' | 'credentials') => {
      if (!path) return;
      return readPrivateJson(path, (sig) => {
        if (!sig.exists && (files[kind].exists || this.#files?.[kind].exists))
          throw new Fail('corrupt', 500, 'database configuration was removed');
        files[kind] = sig;
      });
    };
    const raw = document(this.metaFile, 'meta');
    const secrets = document(this.credentialsFile, 'credentials');
    const rows = raw === undefined ? [] : metadataFile.parse(raw).connections;
    const sealed = new Map<string, SealedCredential>(secrets === undefined ? [] : Object.entries(secretsFile.parse(secrets).entries));
    const previous = this.#source?.catalog;
    if (raw === undefined && this.metaFile && (sealed.size || previous?.connections.size)) throw new Error('missing connection metadata');
    if (secrets === undefined && this.credentialsFile && previous?.sealed.size) throw new Error('missing sealed credentials');
    if (sealed.size) this.#ensureKey('existing', files);

    const connections = new Map<string, DbConnectionSummary>();
    for (const meta of rows) {
      if (connections.has(meta.id)) throw new Error('duplicate database connection');
      const encrypted = sealed.get(meta.id);
      const creds = encrypted && openCredentials(this.#ensureKey('existing'), encrypted, aadOf(meta));
      connections.set(meta.id, { ...meta, hasPassword: Boolean(creds?.password) });
    }
    return { connections, sealed };
  }

  #bundleDir(): string | undefined {
    if (!this.metaFile || !this.credentialsFile) return undefined;
    const dir = dirname(this.metaFile);
    return dir === dirname(this.credentialsFile) ? dir : undefined;
  }

  /** Invalidate a pool before it can serve new settings. A failed reload
   * leaves summaries available, but cannot authorize connections or edits. */
  reload(invalidate?: (id: string) => void): boolean {
    const bundleDir = this.#bundleDir();
    let recoveryConflict: string | undefined;
    let recovered = false;
    if (bundleDir) {
      const rec = recoverBundle(bundleDir, 'databases');
      if (rec.status === 'committed') {
        recovered = true;
        this.#log('databases: recovered interrupted commit journal');
      } else if (rec.status === 'aborted') {
        this.#log(`databases: ${rec.reason}`);
      } else if (rec.status === 'conflict') {
        recoveryConflict = rec.reason;
      }
    }
    const files = this.#signatures();
    const changed = recovered || Boolean(recoveryConflict) || !isDeepStrictEqual(files, this.#files);
    if (!changed && this.#source) return false;
    const previous = this.#source?.catalog;
    const keyChanged = !files || !this.#files || !sameSig(files.key, this.#files.key);
    if (keyChanged) this.close();
    try {
      if (recoveryConflict) throw new Fail('corrupt', 500, recoveryConflict);
      if (!files) throw new Fail('corrupt', 500, 'unreadable database configuration');
      const next = this.#load(files);
      this.#verify(files);
      this.#source = { kind: 'ready', catalog: next };
    } catch (err) {
      // Parse errors may contain parts of a credential or an entire row.
      const error = err instanceof Fail ? err : new Fail('corrupt', 500, 'incomplete database configuration');
      this.#source = { kind: 'blocked', catalog: previous, error };
      this.#log(`databases: cannot reload connection files (${error.code})`);
    }
    this.#files = files;
    if (previous && invalidate) {
      const next = this.#source.kind === 'ready' && !keyChanged ? this.#source.catalog : undefined;
      for (const [id, meta] of previous.connections) {
        if (!isDeepStrictEqual(meta, next?.connections.get(id)) || !isDeepStrictEqual(previous.sealed.get(id), next?.sealed.get(id))) {
          invalidate(id);
        }
      }
    }
    return changed;
  }

  #current(displayOnly = false): Catalog {
    if (!this.#source) this.reload();
    const source = this.#source!;
    if (source.kind === 'blocked') {
      if (displayOnly && source.catalog) return source.catalog;
      throw source.error;
    }
    if (!displayOnly) this.#verify();
    return source.catalog;
  }

  /** Publish only after both writes. If the second fails, restore metadata
   * only while the first file is still ours. Never overwrite another edit. */
  #save(current: Catalog, id: string, summary?: DbConnectionSummary, creds?: DbCredentials): void {
    const next = { connections: new Map(current.connections), sealed: new Map(current.sealed) };
    if (summary) next.connections.set(id, summary);
    else next.connections.delete(id);
    if (summary && creds && hasAnySecret(creds)) {
      next.sealed.set(id, sealCredentials(this.#ensureKey('create'), creds, aadOf(summary)));
    } else {
      next.sealed.delete(id);
    }

    const files = { ...this.#files! };
    const stale = () => new Fail('stale', 409, 'database configuration changed');
    const beforeCommit = () => this.#verify(files);
    const bundleDir = this.#bundleDir();
    if (bundleDir) {
      try {
        const bundleEntry = (path: string, data: string, expected: Sig, rollbackData: string): BundleEntry =>
          expected.exists ? { path, data, expected, private: true, rollbackData } : { path, data, expected, private: true };
        const [metaSig, credsSig] = commitBundle({
          dir: bundleDir,
          bundleId: 'databases',
          entries: [
            bundleEntry(this.metaFile, encodeMetadata(next), files.meta, encodeMetadata(current)),
            bundleEntry(this.credentialsFile, encodeCredentials(next), files.credentials, encodeCredentials(current)),
          ],
          beforeCommit,
          changed: stale,
          onRollback: (index, sig) => {
            if (index === 0) this.#files!.meta = sig;
            else if (index === 1) this.#files!.credentials = sig;
          },
        });
        files.meta = metaSig!;
        files.credentials = credsSig!;
      } catch (err) {
        if (err instanceof BundleRollbackError) {
          this.#log(`databases: ${err.message}`);
          this.#source = { kind: 'blocked', catalog: current, error: new Fail('corrupt', 500, 'incomplete database configuration') };
          this.#files = undefined;
        }
        throw err;
      }
    } else {
      if (this.metaFile) {
        files.meta = write(this.metaFile, encodeMetadata(next), { expected: files.meta, private: true, beforeCommit, changed: stale });
      }
      if (this.credentialsFile) {
        files.credentials = write(this.credentialsFile, encodeCredentials(next), {
          expected: files.credentials,
          private: true,
          beforeCommit,
          changed: stale,
        });
      }
    }
    this.#source = { kind: 'ready', catalog: next };
    this.#files = files;
  }

  list(mode: 'display' | 'current' = 'display'): DbConnectionSummary[] {
    return [...this.#current(mode === 'display').connections.values()]
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      .map((entry) => ({ ...entry }));
  }

  getSummary(id: string): DbConnectionSummary | undefined {
    const entry = this.#current(true).connections.get(id);
    return entry && { ...entry };
  }

  resolve(id: string): ResolvedConnection {
    const { connections, sealed } = this.#current();
    const summary = connections.get(id);
    if (!summary) throw new Fail('not_found', 404, 'unknown database connection');
    const encrypted = sealed.get(id);
    const credentials = encrypted ? openCredentials(this.#ensureKey('existing'), encrypted, aadOf(summary)) : {};
    return { summary: { ...summary }, credentials };
  }

  create(input: CreateConnectionInput): DbConnectionSummary {
    const current = this.#current();
    if (current.connections.size >= MAX_CONNECTIONS) {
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
    const summary = { ...meta, hasPassword: Boolean(creds.password) };
    this.#save(current, id, summary, creds);
    return { ...summary };
  }

  /** Updates a connection. Changing engine, host or port without providing a
   * replacement password clears the previously stored password so secrets are
   * never redirected to a different endpoint. */
  update(id: string, patch: UpdateConnectionInput): DbConnectionSummary {
    const current = this.#current();
    const { summary: cur, credentials: creds } = this.resolve(id);

    const endpointChanged =
      (patch.engine !== undefined && patch.engine !== cur.engine) ||
      (patch.host !== undefined && patch.host !== cur.host) ||
      (patch.port !== undefined && patch.port !== cur.port);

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
    const summary = { ...next, hasPassword: Boolean(creds.password) };
    this.#save(current, id, summary, creds);
    return { ...summary };
  }

  delete(id: string): boolean {
    const current = this.#current();
    if (!current.connections.has(id)) return false;
    this.#save(current, id);
    return true;
  }

  /** Zeroizes the in-memory copy of the Hub key on shutdown. */
  close(): void {
    this.#key?.fill(0);
    this.#key = undefined;
  }
}
