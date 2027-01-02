// Pure node:* replacement for #machine/agents/sqlworker.ts used only inside
// the standalone ESM chat-host.mjs bundle: uses node:worker_threads instead
// of browser-style Web Worker(Blob URL) so Node >= 22.13.0 and Bun >= 1.4.0 both work.
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { Files } from '#machine/agents/files.ts';

const SIDE_FILES = ['-wal', '-shm', '-journal'] as const;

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

export async function tableColumns(
  all: (sql: string, params?: (string | number)[]) => Promise<SQLRow[] | null>,
  table: string,
): Promise<Set<string>> {
  const rows = await all('SELECT name FROM pragma_table_info(?)', [table]);
  if (!rows) return new Set();
  return new Set(rows.map((r) => String(r.name ?? '')));
}

const SOURCE = `
const { parentPort } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
let db = null;
const close = () => {
  if (db) {
    try { db.close(); } catch {}
    db = null;
  }
};
parentPort.on('message', (m) => {
  let out;
  try {
    if (m.op === 'open') {
      close();
      db = new DatabaseSync(m.url ? new URL(m.url) : m.path, { readOnly: true });
      db.exec('PRAGMA query_only = 1; PRAGMA busy_timeout = 0;');
      out = { ok: true };
    } else if (m.op === 'all') {
      if (!db) out = { ok: false, errcode: -1 };
      else out = { ok: true, rows: db.prepare(m.sql).all(...m.params) };
    } else if (m.op === 'close') {
      close();
      out = { ok: true };
    } else {
      out = { ok: false, errcode: -1 };
    }
  } catch (e) {
    out = { ok: false, errcode: e && typeof e.errcode === 'number' ? e.errcode : -1 };
  }
  parentPort.postMessage(out);
});
`;

export type SQLValue = null | number | bigint | string | Uint8Array;
export type SQLRow = Record<string, SQLValue>;

export type SQLRequest =
  { op: 'open'; path?: string; url?: string } | { op: 'all'; sql: string; params: (string | number)[] } | { op: 'close' };

export type SQLReply = { ok: true; rows?: SQLRow[] } | { ok: false; errcode: number };

export const NO_ANSWER = -2;

export class ReadOnlySQLiteWorker {
  private w: Worker | null = null;
  private pending: ((r: SQLReply) => void) | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private readonly timeoutMs: number;
  private readonly idleCloseMs: number;

  constructor(timeoutMs = 2000, idleCloseMs = 10_000) {
    this.timeoutMs = timeoutMs;
    this.idleCloseMs = idleCloseMs;
  }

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
        if (!this.closed && this.w) await this.send({ op: 'close' }, undefined).catch(() => {});
        this.armIdle();
      }
    });
    this.chain = run.catch(() => {});
    return run;
  }

  private send(m: SQLRequest, signal?: AbortSignal): Promise<SQLReply> {
    if (this.closed) return Promise.resolve({ ok: false, errcode: NO_ANSWER });
    if (m.op === 'close' && !this.w) return Promise.resolve({ ok: true });
    if (signal?.aborted) return Promise.resolve({ ok: false, errcode: NO_ANSWER });
    const w = (this.w ??= this.start());
    return new Promise((resolve) => {
      const stop = () => this.fail();
      const timer = setTimeout(stop, this.timeoutMs);
      signal?.addEventListener('abort', stop, { once: true });
      this.pending = (r) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', stop);
        this.pending = null;
        resolve(r);
      };
      w.postMessage(m);
    });
  }

  private start(): Worker {
    const w = new Worker(SOURCE, { eval: true });
    w.on('message', (data: SQLReply) => this.pending?.(data));
    w.on('error', () => this.fail());
    w.on('exit', () => {
      if (this.w === w) {
        this.w = null;
        this.pending?.({ ok: false, errcode: NO_ANSWER });
      }
    });
    w.unref();
    return w;
  }

  private clearIdle(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private armIdle(): void {
    this.clearIdle();
    if (this.closed || !this.w || this.idleCloseMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (!this.pending) this.fail();
    }, this.idleCloseMs);
    this.idleTimer.unref?.();
  }

  private fail(): void {
    this.clearIdle();
    void this.w?.terminate();
    this.w = null;
    this.pending?.({ ok: false, errcode: NO_ANSWER });
  }

  close(): void {
    this.closed = true;
    this.fail();
  }

  get running(): boolean {
    return this.w !== null;
  }
}
