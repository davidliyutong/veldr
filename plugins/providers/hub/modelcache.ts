// @state provider-models | Hub entry and source generation | endpoint, credential, removal or refresh | rediscover available models | replace only that entry | Provider API or local CLI
// @state-input provider-sources | A source change replaces the revision used for discovery and publication
// The models API entries listed when last asked (GET /models), and those an
// agent's CLI listed on the hub's host while chats are off, kept in the
// hub's database (hub-<host>.db, feature "providers") so that the model
// pickers work after a restart and without the network. One row per entry,
// replaced by each refresh and deleted with its entry (docs/deployment.md).
import { hubWorker, StateWorker, type StateWorkerClient, type StateWorkerPool } from '../../../backend/plugin-api/worker.ts';
import type { Logger } from '../../../backend/plugin-api/log.ts';
import { NewerError, openShared, type DB } from '../../../backend/plugin-api/store.ts';
import type { ModelInfo, ModelList } from '../shared/types.ts';
import type { ProvidersWorkerData, operations } from './state-worker.ts';

// Old hubs read newer schemas in read-only mode by provider id alone.
// A colon cannot occur in an actual id, so those readers see a cache miss.
const scoped = (id: string) => 'scoped:' + id;
const FEATURE = 'providers';
const MIGRATIONS = [
  `CREATE TABLE ai_provider_models (
		provider TEXT PRIMARY KEY,
		models TEXT NOT NULL,
		fetched_at INTEGER NOT NULL
	);`,
  // Existing unscoped snapshots have no verifiable owner. They are derived data.
  `ALTER TABLE ai_provider_models ADD COLUMN source TEXT; DELETE FROM ai_provider_models;`,
];

export interface ModelCache {
  get(provider: string, source: string): Promise<ModelList | undefined>;
  put(provider: string, models: ModelInfo[], fetchedAt: number, source: string): Promise<void>;
  delete(provider: string): Promise<void>;
  close?(): Promise<void>;
}

/** The table, as the state worker's thread uses it. */
export class ModelCacheStore {
  readonly #file: string;
  readonly #log: (line: string) => void;
  #newerTold = false;
  #closed = false;

  constructor(file: string, log: (line: string) => void) {
    this.#file = file;
    this.#log = log;
  }

  #use<T>(fn: (db: DB, writable: boolean) => T): T | undefined {
    if (this.#closed) return undefined;
    let db: DB | undefined;
    try {
      db = openShared(this.#file);
      let writable = true;
      try {
        db.migrate(FEATURE, MIGRATIONS);
      } catch (e) {
        if (!(e instanceof NewerError) || e.version < MIGRATIONS.length) throw e;
        writable = false;
        if (!this.#newerTold) {
          this.#newerTold = true;
          this.#log(`providers: database schema version ${e.version} is newer than this build; reading only`);
        }
      }
      return fn(db, writable);
    } catch (e) {
      this.#log(`providers store: ${(e as Error).message}`);
      return undefined;
    } finally {
      db?.close();
    }
  }

  get(provider: string, source: string): ModelList | undefined {
    return this.#use((db) => {
      const row = db.get<{ models: string; fetched_at: number }>(
        'SELECT models, fetched_at FROM ai_provider_models WHERE provider = ? AND source = ?',
        scoped(provider),
        source,
      );
      if (!row) return undefined;
      try {
        return { models: JSON.parse(row.models) as ModelInfo[], fetchedAt: new Date(Number(row.fetched_at)).toISOString() };
      } catch {
        return undefined;
      }
    });
  }

  put(provider: string, models: ModelInfo[], fetchedAt: number, source: string): void {
    this.#use((db, writable) => {
      if (!writable) return;
      db.run(
        `INSERT INTO ai_provider_models (provider, models, fetched_at, source) VALUES (?, ?, ?, ?)
		 ON CONFLICT(provider) DO UPDATE SET models = excluded.models, fetched_at = excluded.fetched_at, source = excluded.source`,
        scoped(provider),
        JSON.stringify(models),
        fetchedAt,
        source,
      );
    });
  }

  delete(provider: string): void {
    this.#use((db, writable) => {
      if (writable) db.run('DELETE FROM ai_provider_models WHERE provider = ?', scoped(provider));
    });
  }

  close(): void {
    this.#closed = true;
  }
}

/** The table in memory (tests, a hub without a settings file). */
export class MemoryModelCache implements ModelCache {
  readonly #rows = new Map<string, { source: string; list: ModelList }>();
  async get(provider: string, source: string) {
    const row = this.#rows.get(provider);
    return row?.source === source ? row.list : undefined;
  }
  async put(provider: string, models: ModelInfo[], fetchedAt: number, source: string) {
    this.#rows.set(provider, { source, list: { models, fetchedAt: new Date(fetchedAt).toISOString() } });
  }
  async delete(provider: string) {
    this.#rows.delete(provider);
  }
}

type Worker = StateWorkerClient<ReturnType<typeof operations>>;

/** The table through the hub's state worker (node:sqlite off the event loop). */
export class WorkerModelCache implements ModelCache {
  readonly #worker: Worker;
  readonly #log: Logger;

  constructor(file: string, log: Logger, pool?: StateWorkerPool) {
    this.#log = log;
    const data: ProvidersWorkerData = { kind: 'providers', path: file };
    this.#worker = pool?.ownsDomain(file)
      ? pool.open<ReturnType<typeof operations>>(data, { name: 'providers', onLog: log })
      : new StateWorker(() => hubWorker<ProvidersWorkerData>(data), log);
  }

  async #use<T>(f: (w: Worker, signal: AbortSignal) => Promise<T>, fallback: T): Promise<T> {
    try {
      return await f(this.#worker, AbortSignal.timeout(15_000));
    } catch (e) {
      this.#log(`providers store: ${(e as Error).message}`);
      return fallback;
    }
  }

  get(provider: string, source: string) {
    return this.#use((w, s) => w.request('get', s, provider, source), undefined);
  }
  put(provider: string, models: ModelInfo[], fetchedAt: number, source: string) {
    return this.#use((w, s) => w.request('put', s, provider, models, fetchedAt, source), undefined);
  }
  delete(provider: string) {
    return this.#use((w, s) => w.request('delete', s, provider), undefined);
  }
  async close() {
    await this.#worker.close();
  }
}
