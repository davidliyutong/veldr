// The models API entries listed when last asked (GET /models), and those an
// agent's CLI listed on the hub's host while chats are off, kept in the
// hub's database (hub-<host>.db, feature "providers") so that the model
// pickers work after a restart and without the network. One row per entry,
// replaced by each refresh and deleted with its entry (docs/deployment.md).
import { hubWorker } from '#shared/lib/hub-worker.ts';
import type { Logger } from '#shared/lib/log.ts';
import { StateWorker, stateLog } from '#shared/lib/state-worker.ts';
import { NewerError, openShared, type DB } from '#shared/store/index.ts';
import type { ModelInfo, ModelList } from './types.ts';

const FEATURE = 'providers';
const MIGRATIONS = [
  `CREATE TABLE ai_provider_models (
		provider TEXT PRIMARY KEY,
		models TEXT NOT NULL,
		fetched_at INTEGER NOT NULL
	);`,
];

export interface ModelCache {
  get(provider: string): Promise<ModelList | undefined>;
  put(provider: string, models: ModelInfo[], fetchedAt: number): Promise<void>;
  delete(provider: string): Promise<void>;
  close?(): Promise<void>;
}

/** The table, as the state worker's thread uses it. */
export class ModelCacheStore {
  readonly #file: string;
  readonly #log: (line: string) => void;
  #newerTold = false;

  constructor(file: string, log: (line: string) => void) {
    this.#file = file;
    this.#log = log;
  }

  #use<T>(fn: (db: DB, writable: boolean) => T): T | undefined {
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

  get(provider: string): ModelList | undefined {
    return this.#use((db) => {
      const row = db.get<{ models: string; fetched_at: number }>(
        'SELECT models, fetched_at FROM ai_provider_models WHERE provider = ?',
        provider,
      );
      if (!row) return undefined;
      try {
        return { models: JSON.parse(row.models) as ModelInfo[], fetchedAt: new Date(Number(row.fetched_at)).toISOString() };
      } catch {
        return undefined;
      }
    });
  }

  put(provider: string, models: ModelInfo[], fetchedAt: number): void {
    this.#use((db, writable) => {
      if (!writable) return;
      db.run(
        `INSERT INTO ai_provider_models (provider, models, fetched_at) VALUES (?, ?, ?)
		 ON CONFLICT(provider) DO UPDATE SET models = excluded.models, fetched_at = excluded.fetched_at`,
        provider,
        JSON.stringify(models),
        fetchedAt,
      );
    });
  }

  delete(provider: string): void {
    this.#use((db, writable) => {
      if (writable) db.run('DELETE FROM ai_provider_models WHERE provider = ?', provider);
    });
  }
}

/** The table in memory (tests, a hub without a settings file). */
export class MemoryModelCache implements ModelCache {
  readonly #rows = new Map<string, ModelList>();
  async get(provider: string) {
    return this.#rows.get(provider);
  }
  async put(provider: string, models: ModelInfo[], fetchedAt: number) {
    this.#rows.set(provider, { models, fetchedAt: new Date(fetchedAt).toISOString() });
  }
  async delete(provider: string) {
    this.#rows.delete(provider);
  }
}

/** What the worker thread of the table starts with. */
export interface ProvidersWorkerData {
  kind: 'providers';
  path: string;
}

/** The table's operations on the hub's state worker thread
 * (hosts/common/hub-state-worker.ts runs them for the kind 'providers'). */
export function providersOperations(path: string) {
  const store = new ModelCacheStore(path, stateLog);
  return {
    get: (_signal: AbortSignal, provider: string) => store.get(provider),
    put: (_signal: AbortSignal, provider: string, models: ModelInfo[], fetchedAt: number) => store.put(provider, models, fetchedAt),
    delete: (_signal: AbortSignal, provider: string) => store.delete(provider),
  };
}

type Worker = StateWorker<ReturnType<typeof providersOperations>>;

/** The table through the hub's state worker (node:sqlite off the event loop). */
export class WorkerModelCache implements ModelCache {
  readonly #worker: Worker;
  readonly #log: Logger;

  constructor(file: string, log: Logger) {
    this.#log = log;
    this.#worker = new StateWorker(() => hubWorker<ProvidersWorkerData>({ kind: 'providers', path: file }), log);
  }

  async #use<T>(f: (w: Worker, signal: AbortSignal) => Promise<T>, fallback: T): Promise<T> {
    try {
      return await f(this.#worker, AbortSignal.timeout(15_000));
    } catch (e) {
      this.#log(`providers store: ${(e as Error).message}`);
      return fallback;
    }
  }

  get(provider: string) {
    return this.#use((w, s) => w.request('get', s, provider), undefined);
  }
  put(provider: string, models: ModelInfo[], fetchedAt: number) {
    return this.#use((w, s) => w.request('put', s, provider, models, fetchedAt), undefined);
  }
  delete(provider: string) {
    return this.#use((w, s) => w.request('delete', s, provider), undefined);
  }
  async close() {
    await this.#worker.close();
  }
}
