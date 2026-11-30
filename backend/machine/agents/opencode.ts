// OpenCode's sessions (sessions.ts): its command line (--session / -s) and
// its SQLite database (<$OPENCODE_DB> or <$XDG_DATA_HOME|~/.local/share>/
// opencode/opencode*.db), read strictly read-only off the main thread via
// Resolver's ReadOnlySQLiteWorker (never opening DB writable, never blocking
// the event loop).
import { posix } from 'node:path';
import { validSessionIdFor } from '#shared/agents/kinds.ts';
import { SessionFrom } from '#shared/proto/agentproto/index.ts';
import { resolvedRoot } from './claude.ts';
import { LIMITS, Search, TIMING, clean, sameDir, uniq, type Found, type Info, type Proc, type ResolutionResult } from './common.ts';
import { safeDbTarget, tableColumns, type SQLValue } from './sqlworker.ts';
import type { Resolver } from './sessions.ts';

const MAX_RECENT_SESSIONS = 64;
const MAX_MESSAGES = 4096;
const MAX_PARTS = 16_384;
const MAX_ROW_BYTES = 256 << 10;

const intVal = (v: SQLValue | undefined): number =>
  typeof v === 'bigint' ? Number(v) : typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : 0;

const normMs = (v: number): number => (v > 0 && v < 1e12 ? v * 1000 : v);

/** The session id named on OpenCode's command line (--session, -s); "" for none. */
export function openCodeArgv(argv: readonly string[]): string {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--') break;
    const next = argv[i + 1] ?? '';
    let cand = '';
    if (a === '--session' || a === '-s') cand = next;
    else if (a.startsWith('--session=')) cand = a.slice('--session='.length);
    if (validSessionIdFor('opencode', cand)) return cand;
  }
  return '';
}

/** Whether OpenCode's command line continues a previous session without naming its id. */
export function openCodeResumedArgv(argv: readonly string[]): boolean {
  for (const a of argv) {
    if (a === '--') break;
    if (a === '--continue' || a === '-c') return true;
  }
  return false;
}

/** Candidate OpenCode SQLite database paths for a process (process env if trusted,
 * plus the user's own XDG_DATA_HOME / ~/.local/share/opencode databases). */
export async function openCodeDbPaths(r: Resolver, pid = 0, cwd = ''): Promise<string[]> {
  const dirs: string[] = [];
  const dbs: string[] = [];
  const addEnv = async (dbEnv: string, xdgEnv: string, trustedCheck: boolean) => {
    const h = r.home();
    const xdgBase = xdgEnv ? r.expand(xdgEnv, '') : '';
    const xdgDir = xdgEnv ? (xdgBase ? posix.join(xdgBase, 'opencode') : '') : h ? posix.join(h, '.local/share/opencode') : '';
    if (dbEnv && dbEnv !== ':memory:') {
      const p = posix.isAbsolute(dbEnv) || dbEnv.startsWith('~/') ? r.expand(dbEnv, cwd || h) : xdgDir ? posix.join(xdgDir, dbEnv) : '';
      if (p) {
        if (!trustedCheck || (await r.trustedDir(posix.dirname(p), r.openCodeDirs()))) dbs.push(p);
      }
    }
    if (xdgDir) {
      if (!trustedCheck || (await r.trustedDir(xdgDir, r.openCodeDirs()))) dirs.push(xdgDir);
    }
  };

  if (pid > 0) {
    const env = await r.procs.environ(pid);
    if (env) {
      await addEnv(env.get('OPENCODE_DB') ?? '', env.get('XDG_DATA_HOME') ?? '', true);
    }
  }
  await addEnv(r.getenv('OPENCODE_DB'), r.getenv('XDG_DATA_HOME'), false);

  for (const dir of uniq(...dirs)) {
    const primary = posix.join(dir, 'opencode.db');
    dbs.push(primary);
    for (const e of await r.files.readDir(dir, LIMITS.entries)) {
      if (e.isFile() && /^opencode(?:-[A-Za-z0-9._-]+)?\.db$/.test(e.name)) {
        dbs.push(posix.join(dir, e.name));
      }
    }
  }
  return uniq(...dbs);
}

/** Queries root sessions in an OpenCode SQLite database via ReadOnlySQLiteWorker. */
async function queryOpenCodeSessions(
  r: Resolver,
  dbPath: string,
  cwd: string,
  signal?: AbortSignal,
): Promise<Array<{ id: string; updatedMs: number; createdMs: number }>> {
  const target = await safeDbTarget(r.files, dbPath);
  if (!target) return [];
  const rows = await r.sqlWorker().withDb(
    target,
    async (all) => {
      const cols = await tableColumns(all, 'session');
      if (!cols.has('id') || !cols.has('directory')) return [];
      const hasParent = cols.has('parent_id');
      const hasUpdated = cols.has('time_updated');
      const hasCreated = cols.has('time_created');
      const whereParent = hasParent ? `(parent_id IS NULL OR parent_id = '')` : '1 = 1';
      const orderCol = hasUpdated ? 'time_updated' : hasCreated ? 'time_created' : 'rowid';
      const sel = ['id', 'directory', hasUpdated ? 'time_updated AS tu' : '0 AS tu', hasCreated ? 'time_created AS tc' : '0 AS tc'].join(
        ', ',
      );
      const raw = await all(`SELECT ${sel} FROM session WHERE ${whereParent} ORDER BY ${orderCol} DESC LIMIT ?`, [MAX_RECENT_SESSIONS]);
      if (!raw) return [];
      const out: Array<{ id: string; directory: string; updatedMs: number; createdMs: number }> = [];
      for (const row of raw) {
        const id = typeof row.id === 'string' ? row.id : '';
        const directory = typeof row.directory === 'string' ? row.directory : '';
        if (!validSessionIdFor('opencode', id) || !directory) continue;
        out.push({ id, directory, updatedMs: normMs(intVal(row.tu)), createdMs: normMs(intVal(row.tc)) });
      }
      return out;
    },
    signal,
  );
  if (!rows) return [];
  const matched: Array<{ id: string; updatedMs: number; createdMs: number }> = [];
  for (const row of rows) {
    if (signal?.aborted) break;
    if (await sameDir(r.files, row.directory, cwd)) {
      matched.push({ id: row.id, updatedMs: row.updatedMs, createdMs: row.createdMs });
    }
  }
  return matched;
}

/** Resolves OpenCode's session strictly via ReadOnlySQLiteWorker with explicit
 * ambiguity detection. */
export async function resolveOpenCodeStatus(r: Resolver, kind: string, p: Proc, signal: AbortSignal): Promise<ResolutionResult> {
  const argv = openCodeArgv(p.argv);
  if (argv) return { status: 'resolved', found: { id: argv, source: SessionFrom.Argv } };
  if (p.pid <= 0 || p.cwd === '') return { status: 'none', found: null };
  const start = await r.startOf(p.pid);
  if (start === null) return { status: 'none', found: null };
  if (r.peers(kind, p.cwd) > 0) return { status: 'ambiguous', found: null, reason: 'peers' };

  const since = start - TIMING.startSlackMs;
  const dbs = await openCodeDbPaths(r, p.pid, p.cwd);
  const seen = new Set<string>();
  const fresh: Array<{ id: string; mod: number }> = [];
  const allMatches: Array<{ id: string; mod: number }> = [];

  for (const dbPath of dbs) {
    if (signal.aborted) return { status: 'none', found: null };
    const rows = await queryOpenCodeSessions(r, dbPath, p.cwd, signal);
    for (const row of rows) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      const mod = Math.max(row.updatedMs, row.createdMs);
      allMatches.push({ id: row.id, mod });
      if (mod >= since) fresh.push({ id: row.id, mod });
    }
  }

  if (fresh.length === 1) return { status: 'resolved', found: { id: fresh[0]!.id, source: SessionFrom.Start } };
  if (fresh.length > 1) return { status: 'ambiguous', found: null, reason: 'multiple_sessions', candidates: fresh.length };
  if (openCodeResumedArgv(p.argv) && allMatches.length > 0) {
    return { status: 'ambiguous', found: null, reason: 'multiple_sessions', candidates: allMatches.length };
  }
  return { status: 'none', found: null };
}

export async function resolveOpenCode(r: Resolver, kind: string, p: Proc, signal: AbortSignal): Promise<Found | null> {
  const res = await resolveOpenCodeStatus(r, kind, p, signal);
  return res.status === 'resolved' ? res.found : null;
}

/** Cheap fingerprint of OpenCode's DB files (+ WAL). */
export async function openCodeStamp(r: Resolver, p: Proc, last: Found, out: string[]): Promise<void> {
  if (last.source === SessionFrom.Argv) return;
  for (const dbPath of await openCodeDbPaths(r, p.pid, p.cwd)) {
    await r.stampFile(out, dbPath);
    await r.stampFile(out, dbPath + '-wal');
  }
}

/** Locates the OpenCode SQLite DB containing session `id` via ReadOnlySQLiteWorker. */
export async function searchOpenCode(r: Resolver, s: Search, id: string): Promise<void> {
  for (const dbPath of await openCodeDbPaths(r)) {
    const target = await safeDbTarget(r.files, dbPath);
    if (!target) continue;
    const root = await resolvedRoot(r, posix.dirname(target.real));
    if (!root) continue;
    const hit = await r.sqlWorker().withDb(target, async (all) => {
      const sessCols = await tableColumns(all, 'session');
      if (sessCols.has('id')) {
        const rows = await all('SELECT id FROM session WHERE id = ? LIMIT 1', [id]);
        if (rows && rows.length > 0) return true;
      }
      const msgCols = await tableColumns(all, 'message');
      if (msgCols.has('session_id')) {
        const rows = await all('SELECT session_id FROM message WHERE session_id = ? LIMIT 1', [id]);
        if (rows && rows.length > 0) return true;
      }
      return false;
    });
    if (hit) await s.consider(r.files, root, target.real);
  }
}

/** Reads an OpenCode session's directory and creation time via ReadOnlySQLiteWorker. */
export async function openCodeInfo(r: Resolver, id: string, dbPath: string): Promise<Info> {
  const target = await safeDbTarget(r.files, dbPath);
  if (!target) return { cwd: '', started: null };
  const info = await r.sqlWorker().withDb(target, async (all) => {
    const cols = await tableColumns(all, 'session');
    if (cols.has('id')) {
      const sel = [
        cols.has('directory') ? 'directory' : "'' AS directory",
        cols.has('time_created') ? 'time_created AS tc' : '0 AS tc',
        cols.has('time_updated') ? 'time_updated AS tu' : '0 AS tu',
      ].join(', ');
      const rows = await all(`SELECT ${sel} FROM session WHERE id = ? LIMIT 1`, [id]);
      const row = rows?.[0];
      if (row) {
        const dir = typeof row.directory === 'string' && row.directory.startsWith('/') ? clean(row.directory) : '';
        const ts = normMs(intVal(row.tc) || intVal(row.tu));
        return { cwd: dir, started: ts > 0 ? ts : null };
      }
    }
    return { cwd: '', started: null };
  });
  return info ?? { cwd: '', started: null };
}

/** One message row + its ordered part payloads read from OpenCode's DB. */
export interface OpenCodeMessageRow {
  id: string;
  timeCreated: number;
  data: string;
  parts: Array<{ id: string; timeCreated: number; data: string }>;
}

/** Snapshot of an OpenCode session's messages and parts read strictly read-only
 * off the main thread via ReadOnlySQLiteWorker. */
export interface OpenCodeSessionRows {
  title: string;
  messages: OpenCodeMessageRow[];
  truncated: boolean;
}

/** Reads an OpenCode session's messages and parts via ReadOnlySQLiteWorker with
 * row and byte bounds so slow or huge databases never block the event loop. */
export async function readOpenCodeSessionRows(
  r: Resolver,
  dbPath: string,
  sessionId: string,
  signal?: AbortSignal,
): Promise<OpenCodeSessionRows | null> {
  const target = await safeDbTarget(r.files, dbPath);
  if (!target) return null;
  return r.sqlWorker().withDb(
    target,
    async (all) => {
      const msgCols = await tableColumns(all, 'message');
      if (!msgCols.has('session_id') || !msgCols.has('data')) return null;

      let title = '';
      const sessCols = await tableColumns(all, 'session');
      if (sessCols.has('id') && sessCols.has('title')) {
        const sRows = await all('SELECT title FROM session WHERE id = ? LIMIT 1', [sessionId]);
        if (typeof sRows?.[0]?.title === 'string') title = sRows[0].title.trim();
      }

      const vRows = await all('SELECT sqlite_version() AS v');
      const [major = 0, minor = 0] = String(vRows?.[0]?.v ?? '')
        .split('.')
        .map(Number);
      const lenFn = major > 3 || (major === 3 && minor >= 43) ? 'octet_length' : 'length';

      const idCol = msgCols.has('id') ? 'id' : 'CAST(rowid AS TEXT) AS id';
      const tcCol = msgCols.has('time_created') ? 'time_created' : '0 AS time_created';
      const orderCol = msgCols.has('time_created') ? 'time_created ASC, rowid ASC' : 'rowid ASC';

      const rawMsgs = await all(
        `SELECT ${idCol}, ${tcCol}, CASE WHEN ${lenFn}(data) <= ? THEN data END AS data FROM message WHERE session_id = ? ORDER BY ${orderCol} LIMIT ?`,
        [MAX_ROW_BYTES, sessionId, MAX_MESSAGES + 1],
      );
      if (!rawMsgs) return null;
      const truncated = rawMsgs.length > MAX_MESSAGES;
      const slicedMsgs = truncated ? rawMsgs.slice(0, MAX_MESSAGES) : rawMsgs;

      const byMsgId = new Map<string, OpenCodeMessageRow>();
      const messages: OpenCodeMessageRow[] = [];
      for (const row of slicedMsgs) {
        const mid = typeof row.id === 'string' ? row.id : String(row.id ?? '');
        const tc = normMs(intVal(row.time_created));
        const data = typeof row.data === 'string' ? row.data : '';
        const entry: OpenCodeMessageRow = { id: mid, timeCreated: tc, data, parts: [] };
        messages.push(entry);
        if (mid) byMsgId.set(mid, entry);
      }

      const partCols = await tableColumns(all, 'part');
      if (partCols.has('message_id') && partCols.has('data')) {
        const pIdCol = partCols.has('id') ? 'id' : 'CAST(rowid AS TEXT) AS id';
        const pTcCol = partCols.has('time_created') ? 'time_created' : '0 AS time_created';
        const pOrder = partCols.has('time_created') ? 'time_created ASC, rowid ASC' : 'rowid ASC';
        const wherePart = partCols.has('session_id') ? 'session_id = ?' : 'message_id IN (SELECT id FROM message WHERE session_id = ?)';
        const rawParts = await all(
          `SELECT ${pIdCol}, message_id, ${pTcCol}, CASE WHEN ${lenFn}(data) <= ? THEN data END AS data FROM part WHERE ${wherePart} ORDER BY ${pOrder} LIMIT ?`,
          [MAX_ROW_BYTES, sessionId, MAX_PARTS],
        );
        if (rawParts) {
          for (const p of rawParts) {
            const mid = typeof p.message_id === 'string' ? p.message_id : '';
            const msg = byMsgId.get(mid);
            if (!msg) continue;
            const data = typeof p.data === 'string' ? p.data : '';
            if (!data) continue;
            msg.parts.push({
              id: typeof p.id === 'string' ? p.id : String(p.id ?? ''),
              timeCreated: normMs(intVal(p.time_created)),
              data,
            });
          }
        }
      }

      return { title, messages, truncated };
    },
    signal,
  );
}
