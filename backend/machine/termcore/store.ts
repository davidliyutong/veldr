// Persistent SQLite WAL state for the in-node InternalTerminalCore:
// documents (`doc.get` / `doc.set` with optimistic version CAS), persistent
// terminal metadata / kept records / pty-holder socket paths across node
// restarts, and core identity / monotonic address allocation.
import { randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import * as hostid from '#shared/host/hostid.ts';
import { open as openDB, type DB } from '#shared/store/index.ts';

const MIGRATIONS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS docs (
    name TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    updated_ms INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS terminals (
    address TEXT PRIMARY KEY,
    name TEXT,
    sock_path TEXT,
    state TEXT NOT NULL,
    argv_json TEXT,
    cwd TEXT,
    cols INTEGER,
    rows INTEGER,
    created_ms INTEGER,
    finished_ms INTEGER,
    pid INTEGER,
    parent TEXT,
    labels_json TEXT,
    title TEXT,
    keep INTEGER,
    reason TEXT,
    exit_code INTEGER,
    signal INTEGER
  );`,
];

/** Persistent metadata for one managed terminal. */
export interface PersistedTerminal {
  address: string;
  name: string | null;
  sock_path: string | null;
  state: string;
  argv: string[] | null;
  cwd: string;
  cols: number;
  rows: number;
  created_ms: number;
  finished_ms: number | null;
  pid: number | null;
  parent: string | null;
  labels: Record<string, string>;
  title: string;
  keep: boolean;
  reason: string | null;
  exit_code: number | null;
  signal: number | null;
}

export interface StoredDoc {
  name: string;
  version: number;
  value: unknown;
}

export type SetDocResult = { ok: true; name: string; version: number } | { ok: false; conflict: true; version: number };

interface TerminalRow {
  address: string;
  name: string | null;
  sock_path: string | null;
  state: string;
  argv_json: string | null;
  cwd: string | null;
  cols: number | null;
  rows: number | null;
  created_ms: number | null;
  finished_ms: number | null;
  pid: number | null;
  parent: string | null;
  labels_json: string | null;
  title: string | null;
  keep: number | null;
  reason: string | null;
  exit_code: number | null;
  signal: number | null;
}

/** Creates a default live `PersistedTerminal` record with optional overrides. */
export function newPersistedTerminal(address: string, overrides: Partial<PersistedTerminal> = {}): PersistedTerminal {
  return {
    address,
    name: null,
    sock_path: null,
    state: 'live',
    argv: null,
    cwd: '',
    cols: 80,
    rows: 24,
    created_ms: Date.now(),
    finished_ms: null,
    pid: null,
    parent: null,
    labels: {},
    title: '',
    keep: false,
    reason: null,
    exit_code: null,
    signal: null,
    ...overrides,
  };
}

/** Per-host database path under `<base>/termcore-<hostid>.db`. */
export function termcoreDbPath(base: string): string {
  return join(base, `termcore-${hostid.id()}.db`);
}

function parseStringArray(raw: string | null): string[] | null {
  if (!raw) return null;
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) && v.every((x) => typeof x === 'string') ? v : null;
  } catch {
    return null;
  }
}

function parseLabels(raw: string | null): Record<string, string> {
  if (!raw) return {};
  try {
    const v: unknown = JSON.parse(raw);
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    const out: Record<string, string> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (typeof val === 'string') out[k] = val;
    }
    return out;
  } catch {
    return {};
  }
}

function rowToTerminal(r: TerminalRow): PersistedTerminal {
  return {
    address: r.address,
    name: r.name ?? null,
    sock_path: r.sock_path ?? null,
    state: r.state,
    argv: parseStringArray(r.argv_json),
    cwd: r.cwd ?? '',
    cols: typeof r.cols === 'number' && r.cols > 0 ? r.cols : 80,
    rows: typeof r.rows === 'number' && r.rows > 0 ? r.rows : 24,
    created_ms: typeof r.created_ms === 'number' ? r.created_ms : 0,
    finished_ms: typeof r.finished_ms === 'number' ? r.finished_ms : null,
    pid: typeof r.pid === 'number' ? r.pid : null,
    parent: r.parent ?? null,
    labels: parseLabels(r.labels_json),
    title: r.title ?? '',
    keep: r.keep === 1,
    reason: r.reason ?? null,
    exit_code: typeof r.exit_code === 'number' ? r.exit_code : null,
    signal: typeof r.signal === 'number' ? r.signal : null,
  };
}

/** SQLite WAL store backing `InternalTerminalCore`. */
export class TermcoreStore {
  readonly path: string;
  private readonly db: DB;

  private constructor(path: string, db: DB) {
    this.path = path;
    this.db = db;
  }

  /** Opens (or creates, 0600 in 0700 dir) the SQLite WAL database at `dbPath`. */
  static open(dbPath: string): TermcoreStore {
    const abs = resolve(dbPath);
    const db = openDB(abs, { migrations: MIGRATIONS });
    return new TermcoreStore(abs, db);
  }

  get closed(): boolean {
    return this.db.closed;
  }

  /** Persistent unique ID for this core instance (stable until DB is wiped). */
  getCoreId(): string {
    return this.db.update((db) => {
      const row = db.get<{ value: string }>('SELECT value FROM meta WHERE key = ?', 'core_id');
      if (row?.value) return row.value;
      const id = randomBytes(8).toString('hex');
      db.run('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', 'core_id', id);
      return id;
    });
  }

  /** Allocates the next monotonic terminal address (`t1`, `t2`, ...). */
  nextAddress(): string {
    const n = this.db.update((db) => {
      const row = db.get<{ value: string }>('SELECT value FROM meta WHERE key = ?', 'next_addr');
      const cur = row ? Number.parseInt(row.value, 10) : 0;
      const next = (Number.isFinite(cur) && cur > 0 ? cur : 0) + 1;
      db.run('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', 'next_addr', String(next));
      return next;
    });
    return `t${n}`;
  }

  /** Ensures future allocated addresses exceed any adopted `t<N>` address. */
  ensureNextAddressAbove(addr: string): void {
    const m = /^t(\d+)$/.exec(addr);
    if (!m) return;
    const seen = Number.parseInt(m[1]!, 10);
    if (!Number.isSafeInteger(seen) || seen <= 0) return;
    this.db.update((db) => {
      const row = db.get<{ value: string }>('SELECT value FROM meta WHERE key = ?', 'next_addr');
      const cur = row ? Number.parseInt(row.value, 10) : 0;
      if (!Number.isFinite(cur) || seen > cur) {
        db.run('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', 'next_addr', String(seen));
      }
    });
  }

  /** Reads a document; returns `{ name, version: 0, value: null }` if absent. */
  getDoc(name: string): StoredDoc {
    const row = this.db.get<{ value: string; version: number }>('SELECT value, version FROM docs WHERE name = ?', name);
    if (!row) return { name, version: 0, value: null };
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(row.value);
    } catch {
      parsed = row.value;
    }
    return { name, version: Number(row.version) || 0, value: parsed };
  }

  /** Persists a document with optional optimistic version CAS check. */
  setDoc(name: string, value: unknown, expectedVersion?: number): SetDocResult {
    const serialized = JSON.stringify(value === undefined ? null : value);
    const now = Date.now();
    return this.db.update<SetDocResult>((db) => {
      const row = db.get<{ version: number }>('SELECT version FROM docs WHERE name = ?', name);
      const cur = row ? Number(row.version) || 0 : 0;
      if (expectedVersion !== undefined && expectedVersion !== cur) {
        return { ok: false, conflict: true, version: cur };
      }
      const next = cur + 1;
      db.run(
        `INSERT INTO docs (name, value, version, updated_ms)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET
           value = excluded.value,
           version = excluded.version,
           updated_ms = excluded.updated_ms`,
        name,
        serialized,
        next,
        now,
      );
      return { ok: true, name, version: next };
    });
  }

  /** Returns all persisted terminal records ordered by creation time. */
  listTerminals(): PersistedTerminal[] {
    const rows = this.db.all<TerminalRow>('SELECT * FROM terminals ORDER BY created_ms ASC, address ASC');
    return rows.map(rowToTerminal);
  }

  /** Returns one persisted terminal record by address, or null. */
  getTerminal(address: string): PersistedTerminal | null {
    const row = this.db.get<TerminalRow>('SELECT * FROM terminals WHERE address = ?', address);
    return row ? rowToTerminal(row) : null;
  }

  /** Inserts or updates a terminal record. */
  upsertTerminal(rec: PersistedTerminal): void {
    this.db.run(
      `INSERT INTO terminals (
         address, name, sock_path, state, argv_json, cwd, cols, rows,
         created_ms, finished_ms, pid, parent, labels_json, title, keep,
         reason, exit_code, signal
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(address) DO UPDATE SET
         name = excluded.name,
         sock_path = excluded.sock_path,
         state = excluded.state,
         argv_json = excluded.argv_json,
         cwd = excluded.cwd,
         cols = excluded.cols,
         rows = excluded.rows,
         created_ms = excluded.created_ms,
         finished_ms = excluded.finished_ms,
         pid = excluded.pid,
         parent = excluded.parent,
         labels_json = excluded.labels_json,
         title = excluded.title,
         keep = excluded.keep,
         reason = excluded.reason,
         exit_code = excluded.exit_code,
         signal = excluded.signal`,
      rec.address,
      rec.name,
      rec.sock_path,
      rec.state,
      rec.argv ? JSON.stringify(rec.argv) : null,
      rec.cwd,
      rec.cols,
      rec.rows,
      rec.created_ms,
      rec.finished_ms,
      rec.pid,
      rec.parent,
      JSON.stringify(rec.labels),
      rec.title,
      rec.keep ? 1 : 0,
      rec.reason,
      rec.exit_code,
      rec.signal,
    );
  }

  /** Removes a terminal record by address; returns whether a row was deleted. */
  deleteTerminal(address: string): boolean {
    const res = this.db.run('DELETE FROM terminals WHERE address = ?', address);
    return Number(res.changes) > 0;
  }

  /** Closes the underlying SQLite connection. */
  close(): void {
    this.db.close();
  }
}

/** Applies a `terminal.label` update (`labels` map where `""` deletes, plus optional `remove` keys). */
export function applyLabelPatch(labels: Record<string, string>, patch?: Record<string, string>, remove?: unknown): void {
  if (patch) {
    for (const [k, v] of Object.entries(patch)) {
      if (v === '') delete labels[k];
      else labels[k] = v;
    }
  }
  if (Array.isArray(remove)) {
    for (const k of remove) if (typeof k === 'string') delete labels[k];
  }
}

/** Filters a list of terminal records by optional `state` and `labels` predicates. */
export function filterTerminalList<T extends { state: string; labels: Record<string, string> | null }>(
  list: T[],
  stateFilter: unknown,
  labelFilter: Record<string, string> | null,
): T[] {
  let out = list;
  if (typeof stateFilter === 'string' && stateFilter !== '') out = out.filter((t) => t.state === stateFilter);
  if (labelFilter) out = out.filter((t) => Object.entries(labelFilter).every(([k, v]) => (t.labels ?? {})[k] === v));
  return out;
}

/** Strips a `<coreId>/` or `<session>/` prefix from a local terminal target, returning null if foreign. */
export function stripLocalPrefix(target: string, coreId: string, session: string): string | null {
  const slash = target.indexOf('/');
  if (slash < 0) return target;
  const prefix = target.slice(0, slash);
  const rest = target.slice(slash + 1);
  return rest && !rest.includes('/') && (prefix === coreId || prefix === session) ? rest : null;
}
