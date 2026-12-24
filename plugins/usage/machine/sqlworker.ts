// The SQLite reads of other programs' databases (OpenCode's, Antigravity's)
// run off-thread in Rust `machine-io` (`NativeSqliteReader`, bundled
// `rusqlite`, read-only with `?immutable=1` URI support and zero Blob Worker),
// so nothing SQLite waits for (a FIFO swapped in at one of the names it opens,
// a mount that stopped answering, or a long read) ever holds the node's main
// thread. The node waits for each answer at most requestMs (and no longer than
// its request lasts); past that it interrupts/detaches the reader thread and
// returns NO_ANSWER (-2). A thread blocked inside a kernel syscall retires
// once the call returns; the node's exit ends it with the process.
import { createSqliteReader, type SqlReply, type SqlRow, type SqlValue, type SqliteReader } from '../../../backend/machine/io.ts';

export type SQLValue = SqlValue;
export type SQLRow = SqlRow;

/** What the node asks the worker. */
export type SQLRequest =
  | { op: 'open'; path?: string; url?: string }
  | { op: 'all' | 'query'; sql: string; params: (string | number)[] }
  | { op: 'more' }
  | { op: 'close' };

/** Its answer: rows (and whether the statement is done), or SQLite's
 * error code (-1: none, or not an error of SQLite's; -2: the worker did not
 * answer in time, or the request ended). */
export type SQLReply = SqlReply;

/** No answer in time, or the request ended: the worker was ended. */
export const NO_ANSWER = -2;

/** An off-thread SQLite reader for one owner, started at its first request;
 * close() ends it. */
export class SQLiteWorker {
  private r: SqliteReader | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly ms: number;

  constructor(ms: number) {
    this.ms = ms;
  }

  /** Sends m after the request before it was answered; the worker's
   * answer, or NO_ANSWER (the worker then ended) after ms or once signal
   * ends. */
  request(m: SQLRequest, signal: AbortSignal): Promise<SQLReply> {
    const p = this.chain.then(() => this.send(m, signal));
    this.chain = p.catch(() => {});
    return p;
  }

  private async send(m: SQLRequest, signal: AbortSignal): Promise<SQLReply> {
    // A worker ended has nothing open to close.
    if (m.op === 'close' && !this.r) return { ok: true };
    if (signal.aborted) return { ok: false, errcode: NO_ANSWER };
    const r = (this.r ??= createSqliteReader());
    let aborted = false;
    const onAbort = () => {
      aborted = true;
      if (this.r === r) this.r = null;
      r.abortWorker();
    };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      let reply: SQLReply;
      switch (m.op) {
        case 'open': {
          const isUri = Boolean(m.url);
          const target = m.url ?? m.path ?? '';
          reply = await r.open(target, isUri, this.ms);
          break;
        }
        case 'all':
          reply = await r.all(m.sql, m.params, this.ms);
          break;
        case 'query':
          reply = await r.query(m.sql, m.params, null, null, this.ms);
          break;
        case 'more':
          reply = await r.more(this.ms);
          break;
        case 'close':
          reply = await r.closeDb(this.ms);
          break;
      }
      if (aborted || (!reply.ok && reply.errcode === NO_ANSWER)) {
        if (this.r === r) this.r = null;
        r.abortWorker();
        return { ok: false, errcode: NO_ANSWER };
      }
      return reply;
    } catch {
      if (this.r === r) this.r = null;
      r.abortWorker();
      return { ok: false, errcode: NO_ANSWER };
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  /** Ends the worker, as its owner is done. */
  close(): void {
    const r = this.r;
    this.r = null;
    r?.close();
  }

  /** Whether a worker thread runs (tests). */
  get running(): boolean {
    return this.r !== null && this.r.running;
  }
}
