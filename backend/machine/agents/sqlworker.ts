// Off-main-thread read-only SQLite runner for external agent databases backed
// by Rust `machine-io` (`NativeSqliteReader` / `rusqlite`). Zero inline Blob
// Worker and zero JSC worker thread overhead.
//
// Each request is bounded by a timeout and caller AbortSignal; exceeding either
// interrupts any running query, retires the worker thread immediately (leaving
// any blocked FIFO `open()` detached), and keeps the machine node event loop
// completely unblocked.
import { pathToFileURL } from 'node:url';
import { createSqliteReader, type SqliteReader, type SqlReply, type SqlRow, type SqlValue } from '#machine/io.ts';
import type { Files } from './files.ts';

const SIDE_FILES = ['-wal', '-shm', '-journal'] as const;

/** Validates that a SQLite DB and any side files beside it are regular
 * user-owned files (never symlinks or FIFOs) and returns the read-only
 * worker open spec (immutable URI when no -wal is present). */
export async function safeDbTarget(files: Files, dbPath: string): Promise<{ path?: string; url?: string; real: string } | null> {
  const directSt = await files.lstatOwn(dbPath);
  if (!directSt) return null;
  for (const suffix of SIDE_FILES) {
    const st = await files.lstat(dbPath + suffix);
    if (!st) continue;
    if (!st.isFile() || (files.uid >= 0 && Number(st.uid) !== files.uid)) return null;
  }
  const real = await files.realpath(dbPath);
  if (!real) return null;
  const mainSt = await files.lstatOwn(real);
  if (!mainSt || mainSt.dev !== directSt.dev || mainSt.ino !== directSt.ino) return null;
  let wal = false;
  for (const suffix of SIDE_FILES) {
    const st = await files.lstat(real + suffix);
    if (!st) continue;
    if (!st.isFile() || (files.uid >= 0 && Number(st.uid) !== files.uid)) return null;
    if (suffix === '-wal') wal = true;
  }
  if (!wal) {
    const u = pathToFileURL(real);
    u.searchParams.set('immutable', '1');
    return { url: u.href, real };
  }
  return { path: real, real };
}

/** Returns column names of `table` via PRAGMA table_info; empty set when absent. */
export async function tableColumns(
  all: (sql: string, params?: (string | number)[]) => Promise<SQLRow[] | null>,
  table: string,
): Promise<Set<string>> {
  const rows = await all('SELECT name FROM pragma_table_info(?)', [table]);
  if (!rows) return new Set();
  return new Set(rows.map((r) => String(r.name ?? '')));
}

export type SQLValue = SqlValue;
export type SQLRow = SqlRow;

export type SQLRequest =
  { op: 'open'; path?: string; url?: string } | { op: 'all'; sql: string; params: (string | number)[] } | { op: 'close' };

export type SQLReply = SqlReply;

export const NO_ANSWER = -2;

/** Serialized, bounded, auto-idling read-only SQLite runner backed by a
 * lightweight Rust OS thread (`machine-io::SqliteReader`). */
export class ReadOnlySQLiteWorker {
  private reader: SqliteReader | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private readonly timeoutMs: number;
  private readonly idleCloseMs: number;

  constructor(timeoutMs = 2000, idleCloseMs = 10_000) {
    this.timeoutMs = timeoutMs;
    this.idleCloseMs = idleCloseMs;
  }

  /** Runs an exclusive sequence of operations (open -> queries -> close) on
   * this runner so concurrent callers never interleave open databases. */
  async withDb<T>(
    open: { path?: string; url?: string },
    fn: (all: (sql: string, params?: (string | number)[]) => Promise<SQLRow[] | null>) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T | null> {
    if (this.closed || signal?.aborted) return null;
    const run = this.chain.then(async (): Promise<T | null> => {
      if (this.closed || signal?.aborted) return null;
      this.clearIdle();
      const opened = await this.send({ op: 'open', ...open }, signal);
      if (!opened.ok) {
        this.armIdle();
        return null;
      }
      try {
        return await fn(async (sql, params = []) => {
          if (this.closed) return null;
          const r = await this.send({ op: 'all', sql, params }, signal);
          return r.ok ? (r.rows ?? []) : null;
        });
      } finally {
        if (!this.closed && this.reader?.running) await this.send({ op: 'close' }, undefined).catch(() => {});
        this.armIdle();
      }
    });
    this.chain = run.catch(() => {});
    return run;
  }

  private async send(m: SQLRequest, signal?: AbortSignal): Promise<SQLReply> {
    if (this.closed) return { ok: false, errcode: NO_ANSWER };
    if (m.op === 'close' && !this.reader?.running) return { ok: true };
    if (signal?.aborted) return { ok: false, errcode: NO_ANSWER };

    const reader = (this.reader ??= createSqliteReader());
    const onAbort = () => reader.abortWorker();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      if (m.op === 'open') {
        const isUri = Boolean(m.url);
        const target = m.url ?? m.path ?? '';
        return await reader.open(target, isUri, this.timeoutMs);
      }
      if (m.op === 'all') {
        return await reader.all(m.sql, m.params, this.timeoutMs);
      }
      return await reader.closeDb(this.timeoutMs);
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  private clearIdle(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private armIdle(): void {
    this.clearIdle();
    if (this.closed || !this.reader?.running || this.idleCloseMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      this.reader?.abortWorker();
    }, this.idleCloseMs);
    this.idleTimer.unref?.();
  }

  close(): void {
    this.closed = true;
    this.clearIdle();
    this.reader?.close();
    this.reader = null;
  }

  get running(): boolean {
    return this.reader?.running ?? false;
  }
}
