// @state terminal-records | Instance and host | holder exit or adoption | reconcile holder sockets and exit records | retain allocation watermark and recoverable records | Terminal database and live holders
// Persistent SQLite WAL state for the in-node InternalTerminalCore:
// documents (`doc.get` / `doc.set` with optimistic version CAS), persistent
// terminal metadata / kept records / veldr-holder socket paths across node
// restarts, and core identity / monotonic address allocation.
import { randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import { layoutPlacements, LAYOUT_DOCUMENT } from '#shared/lib/layout.ts';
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
  restored_shell?: true;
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

// Keep the optional provenance beside the existing records so earlier
// builds can still adopt live holders without a schema upgrade.
const terminalQuery = `SELECT t.*, EXISTS(
  SELECT 1 FROM meta WHERE key='restored_shell:'||t.address
  AND value=t.pid||':'||t.created_ms
) AS restored_shell FROM terminals t`;

interface TerminalRow {
  restored_shell: number;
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
    ...(r.restored_shell && r.state === 'live' ? { restored_shell: true as const } : {}),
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

  // Never guess a lower address from a damaged counter. A stale layout
  // could otherwise attach to a different program under the same id.
  private watermark(): number {
    const row = this.db.get<{ value: string }>("SELECT value FROM meta WHERE key='next_addr'");
    if (!row) return 0;
    const n = Number(row.value);
    if (!Number.isSafeInteger(n) || n < 0 || String(n) !== row.value) throw new Error('invalid address watermark');
    return n;
  }

  /** Allocates the next monotonic terminal address (`t1`, `t2`, ...). */
  nextAddress(): string {
    const n = this.db.update((db) => {
      const next = this.watermark() + 1;
      if (!Number.isSafeInteger(next)) throw new Error('terminal address space exhausted');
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
      if (seen > this.watermark()) {
        db.run('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', 'next_addr', String(seen));
      }
    });
  }

  /** Preserve a legacy layout and allocation floor together. Closed
   * terminals can still be named in a saved layout after disappearing
   * from terminal.list. Importing the same bytes twice is a no-op. */
  importLegacyLayout(layout: unknown, addresses: readonly string[], signal?: AbortSignal, transition?: string): number {
    const placements = layoutPlacements(layout, 'migration');
    if (!placements) throw new Error('invalid legacy layout');
    let floor = 0;
    const include = (addr: string) => {
      const match = /^t(\d+)$/.exec(addr);
      if (!match) return;
      const n = Number(match[1]);
      if (!Number.isSafeInteger(n) || n >= Number.MAX_SAFE_INTEGER) throw new Error('invalid terminal address');
      floor = Math.max(floor, n);
    };
    for (const a of addresses) include(a);
    for (const a of placements.terminals.keys()) include(a);
    signal?.throwIfAborted();
    return this.db.durable((db) => {
      if (transition) {
        if (db.get("SELECT 1 FROM terminals WHERE state='live' OR (keep=1 AND reason IN ('server_stop','holder_lost')) LIMIT 1"))
          throw new Error('internal terminal recovery pending');
        if (layout === null && this.getDoc(LAYOUT_DOCUMENT).version !== 0) throw new Error('legacy layout missing');
      }
      const expected = Math.max(this.watermark(), floor);
      if (expected >= Number.MAX_SAFE_INTEGER) throw new Error('terminal address space exhausted');
      this.ensureNextAddressAbove(`t${floor}`);
      if (layout !== null) {
        const current = this.getDoc(LAYOUT_DOCUMENT);
        const bytes = JSON.stringify(layout);
        if (JSON.stringify(current.value) !== bytes) {
          const saved = this.setDoc(LAYOUT_DOCUMENT, layout, current.version);
          const checked = this.getDoc(LAYOUT_DOCUMENT);
          if (!saved.ok || checked.version !== saved.version || JSON.stringify(checked.value) !== bytes)
            throw new Error('terminal layout verification failed');
        }
      }
      if (transition) db.run("INSERT OR REPLACE INTO meta(key,value) VALUES ('legacy_import_v1',?)", transition);
      if (this.watermark() !== expected) throw new Error('terminal address verification failed');
      signal?.throwIfAborted();
      return expected;
    });
  }

  /** Recheck the committed snapshot after reopening, before stopping the old core. */
  verifyLegacyImport(transition: string, layout: unknown, floor: number): void {
    const doc = this.getDoc(LAYOUT_DOCUMENT);
    if (
      !transition ||
      !Number.isSafeInteger(floor) ||
      floor < 0 ||
      floor >= Number.MAX_SAFE_INTEGER ||
      this.legacyImport() !== transition ||
      this.watermark() !== floor ||
      (layout === null ? doc.version !== 0 : !Number.isSafeInteger(doc.version) || doc.version < 1) ||
      JSON.stringify(doc.value) !== JSON.stringify(layout)
    )
      throw new Error('legacy import verification failed');
  }

  /** Fingerprint of the last verified import. It does not assert which
   * server runs or authorize a later stop. */
  legacyImport(): string | undefined {
    return this.db.get<{ value: string }>("SELECT value FROM meta WHERE key='legacy_import_v1'")?.value;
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

  /** An earlier build can remove a terminal without knowing its marker. */
  pruneReplacementMarkers(): void {
    this.db.run(`DELETE FROM meta WHERE key GLOB 'restored_shell:*' AND NOT EXISTS(
      SELECT 1 FROM terminals t WHERE t.address=substr(meta.key,length('restored_shell:')+1)
      AND t.state='live' AND meta.value=t.pid||':'||t.created_ms
    )`);
  }

  /** Returns all persisted terminal records ordered by creation time. */
  listTerminals(): PersistedTerminal[] {
    const rows = this.db.all<TerminalRow>(`${terminalQuery} ORDER BY created_ms ASC, address ASC`);
    return rows.map(rowToTerminal);
  }

  /** Returns one persisted terminal record by address, or null. */
  getTerminal(address: string): PersistedTerminal | null {
    const row = this.db.get<TerminalRow>(`${terminalQuery} WHERE address = ?`, address);
    return row ? rowToTerminal(row) : null;
  }

  /** Record the operator's intent before contacting the holder. An old
   * decision must never become the next program's exit reason. */
  recordTermination(rec: PersistedTerminal, signal: number | null): void {
    this.db.durable((db) => {
      const result = db.run(
        "UPDATE terminals SET reason=?,signal=? WHERE address=? AND state='live' AND pid=? AND created_ms=?",
        signal === null ? 'stop_requested' : 'signal_requested',
        signal,
        rec.address,
        rec.pid,
        rec.created_ms,
      );
      if (Number(result.changes) !== 1) throw new Error('terminal identity changed');
    });
  }

  /** Replace the provenance and program identity in the same transaction. */
  saveReplacement(rec: PersistedTerminal): void {
    this.db.update((db) => {
      this.upsertTerminal(rec);
      db.run('INSERT OR REPLACE INTO meta(key,value) VALUES (?,?)', 'restored_shell:' + rec.address, `${rec.pid}:${rec.created_ms}`);
    });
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
    return this.db.update((db) => {
      const res = db.run('DELETE FROM terminals WHERE address = ?', address);
      db.run('DELETE FROM meta WHERE key=?', 'restored_shell:' + address);
      return Number(res.changes) > 0;
    });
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
