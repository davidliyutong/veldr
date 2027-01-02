import { priceWithdrawn } from '../../pricing/shared/index.ts';
// @state usage-files | Machine and source log | file content or schema changes | rescan available records | retain historical totals lacking source data | Agent usage logs
// The cost scan's cache in the machine's database (machine-<host>.db in
// the agent's data directory, MACHINE_DB, named after the host): a row per
// log with its entry as JSON and that JSON's SHA-256 (usage_cost_files),
// and the cache's version, when it was last saved and a generation every
// save bumps (usage_cost_state): the entries, which the
// nodes of other releases on the machine read and save too. A save writes
// the entries that changed since the last and removes those gone, in one
// transaction, so another agent of the instance sees either save whole;
// tables of a newer version are read and not written (the cache then stays
// in memory).
//
// These operations run on the machine's state worker. The scanner sends
// only changed entries, unless the worker needs to replace the cache.
import type { ChargeBatch } from './charges.ts';
import type { CostQuote } from '../../pricing/shared/index.ts';
import { createHash } from 'node:crypto';
import { isMainThread } from 'node:worker_threads';
import { parsePrefixProof } from '../../../backend/machine/agents/version.ts';
import { DB, MACHINE_DB, configureSharedPoolRetention, exists, hostFile, openSharedFeature } from '../../../backend/shared/store/index.ts';
import { rec, type Entry, type Rec } from './parsers.ts';

/** The cache's version: a cache of another is not read, and a save
 * replaces it whole. */
export const CACHE_VERSION = 3;
/** A cache whose entries take more than this is not loaded. */
const MAX_CACHE_BYTES = 256 << 20;
const FEATURE = 'usage';

/** The tables' migration (released: never changed, only added to). */
const MIGRATIONS = [
  `CREATE TABLE usage_cost_files (
		path TEXT PRIMARY KEY,
		sum BLOB NOT NULL,
		entry BLOB NOT NULL
	);
	CREATE TABLE usage_cost_state (
		id INTEGER PRIMARY KEY CHECK (id = 1),
		version INTEGER NOT NULL,
		saved INTEGER NOT NULL,
		gen INTEGER NOT NULL
	);`,
  `CREATE TABLE usage_charges(scope TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, quote TEXT NOT NULL, version TEXT NOT NULL, PRIMARY KEY(scope,id));
   CREATE INDEX usage_charges_at ON usage_charges(at);`,
];

/** The machine's database below the data directory base: this host's. */
export const cacheDB = (base: string): string => hostFile(base, MACHINE_DB);

/** Opens the database with the cache's tables; writable false when they
 * are of a newer version. The caller closes it. */
function openDB(base: string): { db: DB; writable: boolean } {
  return openSharedFeature(cacheDB(base), FEATURE, MIGRATIONS);
}

export function chargeBatch(base: string, b: ChargeBatch) {
  const { db, writable } = openDB(base);
  try {
    const cutoff = b.now - 90 * 86400_000;
    const read = () => {
      const found = new Map(
        db
          .all<{ id: string; quote: string }>(
            'SELECT id,quote FROM usage_charges WHERE scope=? AND at>? AND id IN (SELECT value FROM json_each(?))',
            b.scope,
            cutoff,
            JSON.stringify(b.keys),
          )
          .map((row) => [row.id, JSON.parse(row.quote) as CostQuote]),
      );
      return b.keys.map((key) => found.get(key) ?? null);
    };
    if (!b.save || !writable) return read();
    return db.update(() => {
      db.run('DELETE FROM usage_charges WHERE at<=?', cutoff);
      for (const { key, quote, version } of b.save!)
        db.run(
          'INSERT OR IGNORE INTO usage_charges(scope,id,at,quote,version) VALUES(?,?,?,?,?)',
          b.scope,
          key,
          b.now,
          JSON.stringify(quote),
          version,
        );
      const rows = read();
      if (priceWithdrawn(b.cancelled)) throw Error('price selection withdrawn');
      return rows;
    });
  } finally {
    db.close();
  }
}

interface State {
  version: number;
  /** When it was saved, in ms (the table has ns, past what a number
   * holds exactly). */
  savedMs: number;
  gen: number;
}

function stateOf(db: DB): State | undefined {
  const r = db.get<{ version: number | bigint; savedMs: number | bigint; gen: number | bigint }>(
    'SELECT version, saved / 1000000 AS savedMs, gen FROM usage_cost_state WHERE id = 1',
  );
  return r && { version: Number(r.version), savedMs: Number(r.savedMs), gen: Number(r.gen) };
}

/** The cache's generation and when it was last saved (ms); undefined when
 * never (or there is no database). */
export function cacheState(base: string): { gen: number; savedMs: number } | undefined {
  if (!exists(cacheDB(base))) return undefined;
  try {
    const { db } = openDB(base);
    try {
      const s = stateOf(db);
      return s && { gen: s.gen, savedMs: s.savedMs };
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}

/** An entry read back from its JSON: members left out are empty. */
function entryOf(v: unknown): Entry | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const e = v as Record<string, unknown>;
  if (typeof e.kind !== 'string') return undefined;
  const records = Array.isArray(e.records) ? (e.records as Partial<Rec>[]).map(rec) : [];
  const out: Entry = { kind: e.kind, size: Number(e.size) || 0, mtime: Number(e.mtime) || 0, off: Number(e.off) || 0, records };
  if (typeof e.stamp === 'string') out.stamp = e.stamp;
  if (typeof e.identity === 'string') out.identity = e.identity;
  const prefix = parsePrefixProof(e.prefix);
  if (prefix) out.prefix = prefix;
  if (typeof e.companion === 'string') out.companion = e.companion;
  if (e.models && typeof e.models === 'object') out.models = e.models as Record<string, string>;
  if (e.codex && typeof e.codex === 'object') out.codex = e.codex as Entry['codex'];
  return out;
}

const REC_KEYS = ['k', 't', 'm', 's', 'j', 'i', 'c', 'w', 'h', 'o', 'r', 'n', 'x', 'e', 'v', 'p', 'recorded'] as const;

/** An entry's JSON as the cache keeps it: empty members left out (its
 * SHA-256 tells a save whether the entry changed). */
export function entryJSON(e: Entry): string {
  const records = e.records.map((r) => {
    const o: Record<string, unknown> = {};
    for (const k of REC_KEYS) if (r[k]) o[k] = r[k];
    if (!('t' in o)) o.t = 0;
    return o;
  });
  const o: Record<string, unknown> = { kind: e.kind, size: e.size, mtime: e.mtime };
  if (e.stamp) o.stamp = e.stamp;
  if (e.identity) o.identity = e.identity;
  if (e.prefix) o.prefix = e.prefix;
  if (e.companion) o.companion = e.companion;
  if (e.off) o.off = e.off;
  if (records.length) o.records = records;
  if (e.models && Object.keys(e.models).length) o.models = e.models;
  if (e.codex) o.codex = e.codex;
  return JSON.stringify(o);
}

const yieldNow = () => new Promise<void>((r) => setImmediate(r));
const CACHE_BATCH_BYTES = 1 << 20;

interface CacheBatch {
  gen: number;
  files: [string, Entry][];
  reset?: boolean;
}

const emptyBatch = (): CacheBatch => ({ gen: 0, files: [], reset: true });

/** The cache saved below base and its generation: empty when there is
 * none, it is of another version or larger than MAX_CACHE_BYTES. Entries
 * that do not parse are left out. */
export async function loadCache(base: string): Promise<{ files: Map<string, Entry>; gen: number }> {
  const files = new Map<string, Entry>();
  const batches = cacheBatches(base);
  for (;;) {
    const { value, done } = await batches.next();
    if (value.reset) files.clear();
    for (const [path, entry] of value.files) files.set(path, entry);
    if (done) return { files, gen: value.gen };
    await yieldNow();
  }
}

/** Reads entries in batches. The receiver pulls one batch at a time so
 * a large cache does not require one structured clone of the whole map. */
async function* cacheBatches(base: string): AsyncGenerator<CacheBatch, CacheBatch> {
  if (!exists(cacheDB(base))) return emptyBatch();
  let db: DB;
  try {
    ({ db } = openDB(base));
  } catch {
    return emptyBatch();
  }
  try {
    const s = stateOf(db);
    if (!s) return emptyBatch();
    const total = Number(db.get<{ n: number | bigint }>('SELECT coalesce(sum(length(entry)), 0) AS n FROM usage_cost_files')?.n ?? 0);
    if (s.version !== CACHE_VERSION || total > MAX_CACHE_BYTES) return { files: [], gen: s.gen };
    const it = db.prepare('SELECT path, entry FROM usage_cost_files').iterate() as IterableIterator<{
      path: string;
      entry: Uint8Array | string;
    }>;
    let files: CacheBatch['files'] = [];
    let bytes = 0;
    let rows = 0;
    for (const r of it) {
      try {
        const e = entryOf(JSON.parse(typeof r.entry === 'string' ? r.entry : Buffer.from(r.entry).toString('utf8')));
        if (e) files.push([r.path, e]);
      } catch {
        // left out
      }
      bytes += r.path.length + (typeof r.entry === 'string' ? Buffer.byteLength(r.entry) : r.entry.byteLength);
      if (++rows >= 512 || bytes >= CACHE_BATCH_BYTES) {
        yield { files, gen: s.gen };
        files = [];
        rows = bytes = 0;
      }
    }
    return { files, gen: s.gen };
  } catch {
    return emptyBatch();
  } finally {
    db.close();
  }
}

/** Saves the changes of the cache below base: the entries of changed
 * (their JSON compared with the saved one's SHA-256), without those of
 * removed; every entry of files when the saved cache is of another
 * version. Its new generation; false when the tables are newer (not
 * written). savedMs is the save's time. */
export function saveCache(
  base: string,
  files: Map<string, Entry>,
  changed: Iterable<string>,
  removed: Iterable<string>,
  savedMs: number,
): number | false {
  return writeCache(base, files, changed, removed, savedMs, false) as number | false;
}

function writeCache(
  base: string,
  files: Map<string, Entry>,
  changed: Iterable<string>,
  removed: Iterable<string>,
  savedMs: number,
  partial: boolean,
): number | false | 'replace' {
  const { db, writable } = openDB(base);
  try {
    if (!writable) return false;
    const gen = db.update(() => {
      const s = stateOf(db);
      const whole = !s || s.version !== CACHE_VERSION;
      if (whole && partial) return 'replace';
      if (whole) db.run('DELETE FROM usage_cost_files');
      const write = (p: string) => {
        const e = files.get(p);
        if (!e) return;
        const json = entryJSON(e);
        const sum = createHash('sha256').update(json).digest();
        const old = db.get<{ sum: Uint8Array }>('SELECT sum FROM usage_cost_files WHERE path = ?', p);
        if (old && Buffer.from(old.sum).equals(sum)) return;
        db.run(
          'INSERT INTO usage_cost_files (path, sum, entry) VALUES (?, ?, ?) ON CONFLICT (path) DO UPDATE SET sum = excluded.sum, entry = excluded.entry',
          p,
          sum,
          Buffer.from(json),
        );
      };
      if (whole) for (const p of files.keys()) write(p);
      else for (const p of changed) write(p);
      for (const p of removed) if (!files.has(p)) db.run('DELETE FROM usage_cost_files WHERE path = ?', p);
      const gen = (s?.gen ?? 0) + 1;
      db.run(
        'INSERT INTO usage_cost_state (id, version, saved, gen) VALUES (1, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET version = excluded.version, saved = excluded.saved, gen = excluded.gen',
        CACHE_VERSION,
        BigInt(Math.round(savedMs)) * 1_000_000n,
        gen,
      );
      return gen;
    });
    if (gen !== 'replace') db.reclaim();
    return gen;
  } finally {
    db.close();
  }
}

/** What the machine's state worker thread of the cache starts with
 * (hosts/bun/state-worker.ts). */
export interface CacheWorkerData {
  kind: 'usage';
  base: string;
}

export function cacheOperations(base: string) {
  const retention = isMainThread ? undefined : configureSharedPoolRetention({ idleMs: 30_000 });
  let loading: { id: number; batches: ReturnType<typeof cacheBatches> } | undefined;
  const finishLoad = async (id: number) => {
    if (loading?.id !== id) return;
    const { batches } = loading;
    loading = undefined;
    await batches.return(emptyBatch());
  };
  return {
    charges(signal: AbortSignal, batch: ChargeBatch) {
      signal.throwIfAborted();
      return chargeBatch(base, batch);
    },
    state(signal: AbortSignal) {
      signal.throwIfAborted();
      return cacheState(base);
    },
    async load(signal: AbortSignal, id: number, first: boolean) {
      signal.throwIfAborted();
      if (first) {
        if (loading) await finishLoad(loading.id);
        loading = { id, batches: cacheBatches(base) };
      }
      if (loading?.id !== id) throw new Error('usage: the cache read has ended');
      const batch = await loading.batches.next();
      if (batch.done && loading?.id === id) loading = undefined;
      return batch;
    },
    async finishLoad(_signal: AbortSignal, id: number) {
      await finishLoad(id);
    },
    save(signal: AbortSignal, files: Map<string, Entry>, removed: string[], savedMs: number, partial: boolean, changed?: string[]) {
      signal.throwIfAborted();
      return writeCache(base, files, changed ?? files.keys(), removed, savedMs, partial);
    },
    sweep(signal: AbortSignal, cutoffMs: number) {
      signal.throwIfAborted();
      dropStale(base, cutoffMs);
    },
    async dispose(_signal: AbortSignal) {
      try {
        if (loading) await finishLoad(loading.id);
      } finally {
        retention?.release();
      }
    },
  };
}

/** Drops the cache below base when it was last saved before cutoffMs: no
 * scan read the logs since (the feature is off), and its records are past
 * the retention. */
export function dropStale(base: string, cutoffMs: number): void {
  if (!exists(cacheDB(base))) return;
  try {
    const { db, writable } = openDB(base);
    try {
      if (writable) db.run('DELETE FROM usage_charges WHERE at<=?', cutoffMs);
      const s = stateOf(db);
      if (!writable || !s || s.savedMs >= cutoffMs) return;
      db.update(() => {
        db.run('DELETE FROM usage_cost_files');
        db.run('DELETE FROM usage_cost_state');
      });
      db.reclaim();
    } finally {
      db.close();
    }
  } catch {
    // next time
  }
}
