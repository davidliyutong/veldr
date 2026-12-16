// A directory's names a batch at a time, so what a walk keeps of a folder
// is bounded by what it asks for, not by the folder: Bun's readdir, and its
// opendir, whose first read is a readdir, hold every name of a folder at
// once. The names, each with its type (d_type), come from the system call
// readdir(3) makes, getdents64 on Linux (through syscall(2), integer
// arguments only) and __getdirentries64 on macOS, into a buffer of 32 KiB.
// A walk owns a reader (DirNames); reads of one folder each share the
// node's readers (DirPool, folders).
//
// The node opens a folder (in the runtime's pool, not following a link at
// its last name unless asked) and closes it; the calls that read it run in
// a worker thread of each reader's own, so a call a dead mount does not
// answer holds that thread, not the node's. end() ends the worker and says when its
// thread ended: a thread blocked in a system call ends only once the call
// returns, which an owner that bounds the threads it holds waits for, and
// a folder whose read was cut off stays open until then (the descriptor
// cannot be another file's while a call may still read it). The worker is
// a script of its own, without imports but bun:ffi, started from a Blob (no
// entrypoint of its own in the compiled executable, as
// machine/agents/sqlworker.ts).
import { constants } from 'node:fs';
import { open as openFile } from 'node:fs/promises';
import { openNoLinksAsync } from './fs.ts';
import { Pending, waitForResult } from '#shared/lib/wait.ts';
import { E, SysError, darwin, libcPath, linux } from './libc.ts';

/** The worker's script. A read answers up to max names of the folder open
 * as fd, each with its type (d_type), and whether it reached its end; a
 * folder of another id starts from its beginning (a descriptor's number is
 * used again), so a reader reads one folder at a time. */
const SOURCE = `
const { dlopen, FFIType, read } = require('bun:ffi');
let next = null;
let errnoOf = null;
let o = null;
let broken = null;
let buf = null;
let id = -1;
let at = 0;
let len = 0;
let end = false;
const setup = (m) => {
  o = m;
  buf = Buffer.alloc(32768);
  if (m.linux) {
    const l = dlopen(m.libc, {
      syscall: { args: [FFIType.i64, FFIType.i64, FFIType.ptr, FFIType.i64], returns: FFIType.i64_fast },
      __errno_location: { args: [], returns: FFIType.ptr },
    }).symbols;
    next = (fd) => l.syscall(m.nr, fd, buf, buf.length);
    errnoOf = () => read.i32(l.__errno_location(), 0);
  } else {
    const base = new BigInt64Array(1);
    const l = dlopen(m.libc, {
      __getdirentries64: { args: [FFIType.i32, FFIType.ptr, FFIType.u64, FFIType.ptr], returns: FFIType.i64_fast },
      __error: { args: [], returns: FFIType.ptr },
    }).symbols;
    next = (fd) => l.__getdirentries64(fd, buf, buf.length, base);
    errnoOf = () => read.i32(l.__error(), 0);
  }
};
const names = (m) => {
  if (m.id !== id) {
    id = m.id;
    at = len = 0;
    end = false;
  }
  const out = [];
  const types = [];
  while (out.length < m.max) {
    if (at >= len) {
      if (end) break;
      const n = next(m.fd);
      if (n < 0) {
        const e = errnoOf();
        if (e === o.eintr) continue;
        return { ok: false, errno: e };
      }
      if (n === 0) {
        end = true;
        break;
      }
      at = 0;
      len = n;
    }
    const reclen = buf.readUInt16LE(at + 16);
    // A record that does not fit is the end of what can be read.
    if (reclen === 0 || at + reclen > len) return { ok: false, errno: o.eio };
    let name;
    let type;
    if (o.linux) {
      const z = buf.indexOf(0, at + 19);
      name = buf.toString('utf8', at + 19, z < 0 || z > at + reclen ? at + reclen : z);
      type = buf[at + 18];
    } else {
      name = buf.toString('utf8', at + 21, at + 21 + buf.readUInt16LE(at + 18));
      type = buf[at + 20];
    }
    at += reclen;
    if (name !== '.' && name !== '..') {
      out.push(name);
      types.push(type);
    }
  }
  return { ok: true, names: out, types, end: end && at >= len };
};
self.onmessage = (ev) => {
  const m = ev.data;
  if (m.op === 'setup') {
    // No answer: a read fails with what went wrong.
    try {
      setup(m);
    } catch (e) {
      broken = String(e && e.message ? e.message : e);
    }
    return;
  }
  let out;
  try {
    out = broken ? { ok: false, code: 'EIO', message: broken } : names(m);
  } catch (e) {
    out = { ok: false, code: 'EIO', message: String(e && e.message ? e.message : e) };
  }
  postMessage(out);
};
`;

type Request = { op: 'read'; fd: number; id: number; max: number };
type Answer = { ok: true; names: string[]; types: number[]; end: boolean } | { ok: false; errno?: number; code?: string; message?: string };

/** The number of getdents64 (Linux). */
const GETDENTS64 = process.arch === 'x64' ? 217 : process.arch === 'arm64' ? 61 : -1;
const FLAGS = constants.O_RDONLY | constants.O_DIRECTORY;

let source: string | undefined;
const sourceURL = () => (source ??= URL.createObjectURL(new Blob([SOURCE], { type: 'application/javascript' })));

/** What an entry is, as the directory says (d_type, the same values on
 * Linux and macOS); unknown where its file system does not say, which an
 * lstat tells. */
export type Kind = 'file' | 'dir' | 'link' | 'other' | 'unknown';
const KINDS = new Map<number, Kind>([
  [0, 'unknown'],
  [4, 'dir'],
  [8, 'file'],
  [10, 'link'],
]);

/** The kind of what an lstat says. */
export const kindOf = (st: { isSymbolicLink(): boolean; isDirectory(): boolean; isFile(): boolean }): Kind =>
  st.isSymbolicLink() ? 'link' : st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other';

/** A name of a directory and what it is. */
export interface DirEntry {
  name: string;
  kind: Kind;
}

interface OpenFolder {
  close(): void | Promise<void>;
}

/** A directory a reader opened. */
export interface Folder extends OpenFolder {
  /** At most max names (max ≥ 1) of the directory, in no order; null at
   * its end. One read at a time. */
  read(max: number): Promise<string[] | null>;
}

/** A directory a reader opened, its names with what they are. */
export interface TypedFolder extends OpenFolder {
  /** As Folder's read, each name with its kind. */
  entries(max: number): Promise<DirEntry[] | null>;
}

/** Count an asynchronous close against the same walk as its reads. */
export function closeFolder(folder: OpenFolder, pending: Pending) {
  try {
    const closing = folder.close();
    if (closing) return pending.track(closing);
  } catch {
    // Cleanup cannot replace the walk's outcome or prevent reader shutdown.
  }
}

/** The caller owns a delivered folder. If cancellation wins the handoff,
 * the open call itself owns any late close, keeping its slot until it ends. */
export async function openFolder<T extends OpenFolder>(
  pending: Pending,
  call: (start: () => Promise<T>) => Promise<T>,
  open: () => Promise<T>,
) {
  let acquired: T | undefined;
  let abandoned = false;
  try {
    return await call(async () => {
      const folder = await open();
      if (abandoned) await folder.close();
      else acquired = folder;
      return folder;
    });
  } catch (error) {
    abandoned = true;
    if (acquired) closeFolder(acquired, pending);
    throw error;
  }
}

/** Reads directories' names in batches in a worker thread of its own, the
 * reads one after another. */
export class DirNames {
  private w: Worker | null = null;
  private pending: ((a: Answer) => void) | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  /** Settles once the worker's thread ended. */
  private ended: Promise<void> = Promise.resolve();
  private done = false;
  private folders = 0;

  /** Whether this system has the calls (Linux on x86-64 and arm64, macOS). */
  static get supported(): boolean {
    return darwin || (linux && GETDENTS64 > 0);
  }

  /** Opens path, a directory, not following a link at its last name
   * unless follow (as readdir does). A reader reads one folder at a time:
   * a read of another while one is partly read loses names of that one. */
  async open(path: string, follow = false, resolved = false): Promise<Folder & TypedFolder> {
    if (!DirNames.supported) throw new SysError(E('ENOSYS'), 'getdents64', path);
    if (this.done) throw new SysError(E('ECANCELED'), 'open', path);
    const h = resolved
      ? await openNoLinksAsync(path, FLAGS | constants.O_NOFOLLOW)
      : await openFile(path, follow ? FLAGS : FLAGS | constants.O_NOFOLLOW);
    if (this.done) {
      // Opened after its owner stopped waiting (a slow mount).
      await h.close().catch(() => {});
      throw new SysError(E('ECANCELED'), 'open', path);
    }
    const id = this.folders++;
    let end = false;
    let closing: Promise<void> | undefined;
    let reading: Promise<unknown> = Promise.resolve();
    const read = async (max: number): Promise<{ names: string[]; types: number[] } | null> => {
      if (end || closing) return null;
      const p = this.ask({ op: 'read', fd: h.fd, id, max: Math.max(1, Math.floor(max)) });
      reading = p;
      const a = await p;
      if (!a.ok) throw failure(a, darwin ? '__getdirentries64' : 'getdents64', path);
      end = a.end;
      return a.names.length ? a : null;
    };
    return {
      read: async (max) => (await read(max))?.names ?? null,
      entries: async (max) => {
        const a = await read(max);
        return a ? a.names.map((name, i) => ({ name, kind: KINDS.get(a.types[i]) ?? 'other' })) : null;
      },
      // Even a failed worker start leaves the directory descriptor open.
      // Wait for the last read, and for an interrupted worker to stop.
      close: () =>
        (closing ??= reading
          .catch(() => {})
          .then(() => (this.done ? this.ended : undefined))
          .then(() => h.close())
          .catch(() => {})),
    };
  }

  /** Ends the worker: a read waiting fails. Settles once its thread ended,
   * which a call that does not return delays until it does. */
  end(): Promise<void> {
    this.done = true;
    this.stop();
    return this.ended;
  }

  private ask(m: Request): Promise<Answer> {
    const p = this.chain.then(() => this.send(m));
    this.chain = p.catch(() => {});
    return p;
  }

  private send(m: Request): Promise<Answer> {
    if (this.done) return Promise.resolve({ ok: false, code: 'ECANCELED', message: 'reader ended' });
    const w = (this.w ??= this.start());
    return new Promise((resolve) => {
      this.pending = (a) => {
        this.pending = null;
        resolve(a);
      };
      try {
        w.postMessage(m);
      } catch (error) {
        this.pending = null;
        throw error;
      }
    });
  }

  private start(): Worker {
    const w = new Worker(sourceURL());
    const before = this.ended;
    const closed = new Promise<void>((resolve) =>
      w.addEventListener(
        'close',
        () => {
          // Ended on its own: a read waiting fails, the next starts another.
          if (this.w === w) this.stop();
          resolve();
        },
        { once: true },
      ),
    );
    this.ended = Promise.all([before, closed]).then(() => {});
    w.onmessage = (ev: MessageEvent<Answer>) => {
      if (this.w === w) this.pending?.(ev.data);
    };
    w.onerror = () => {
      if (this.w === w) this.stop();
    };
    // The node's exit is not held by a worker.
    (w as unknown as { unref?: () => void }).unref?.();
    try {
      w.postMessage({ op: 'setup', linux, libc: libcPath(), nr: GETDENTS64, eintr: E('EINTR'), eio: E('EIO') });
    } catch (error) {
      w.terminate();
      throw error;
    }
    return w;
  }

  /** Ends the worker; a read waiting fails. */
  private stop(): void {
    const w = this.w;
    this.w = null;
    this.pending?.({ ok: false, code: 'ECANCELED', message: 'reader ended' });
    w?.terminate();
  }
}

/** An answer's failure as Node's fs has one (code, errno). */
function failure(a: Extract<Answer, { ok: false }>, syscall: string, path: string): Error {
  if (a.errno !== undefined) return new SysError(a.errno, syscall, path);
  return Object.assign(new Error(a.message ?? `${a.code}: ${syscall} '${path}'`), { code: a.code });
}

/** The names asked for at once by nextChunk and DirPool's list. */
const BATCH = 256;

const byName = (a: DirEntry, b: DirEntry) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/** A folder's next entries for a walk, in name order: at most need of them
 * (one more than it may still look at), so a folder within that is read
 * whole and taken in name order, a larger one in such chunks, each in name
 * order; null at its end. read asks for the folder's entries (through the
 * walk's own calls). */
export async function nextChunk(read: (max: number) => Promise<DirEntry[] | null>, need: number): Promise<DirEntry[] | null> {
  const chunk: DirEntry[] = [];
  while (chunk.length < need) {
    const got = await read(Math.min(BATCH, need - chunk.length));
    if (!got) break;
    chunk.push(...got);
  }
  return chunk.length ? chunk.sort(byName) : null;
}

/** A reader a pool holds: a DirNames (tests give others). */
export interface Reader {
  open(path: string, follow?: boolean): Promise<TypedFolder>;
  end(): Promise<void>;
}

export interface DirPoolOptions {
  /** The readers at most, in use, idle or retired. */
  size?: number;
  /** How long one call (an open, a batch of names) and the wait for a
   * reader may take. */
  waitMs?: number;
  /** How long a reader is kept unused. */
  idleMs?: number;
  reader?: () => Reader;
  /** Deadline for one filesystem operation (controllable in tests). */
  deadline?: (ms: number) => AbortSignal;
}

/** Readers the node shares for reads of one folder each (a listing, an
 * agent's folder, a process's descriptors), which read no more of a folder
 * than asked. At most size readers: one is taken for a read and given
 * back after, and ended once unused for idleMs. A call that does not return
 * within waitMs (a dead mount) fails the read with ETIMEDOUT and retires its
 * reader, which keeps its place until its thread ended and the call
 * returned: a dead mount holds at most size threads, and a read that finds
 * every place taken waits up to waitMs for one, then fails with EBUSY. */
export class DirPool {
  private readonly size: number;
  private readonly waitMs: number;
  private readonly idleMs: number;
  private readonly reader: () => Reader;
  private readonly deadline: (ms: number) => AbortSignal;
  private readonly free: Array<{ r: Reader; t: ReturnType<typeof setTimeout> }> = [];
  private readonly waiting: Array<() => void> = [];
  /** Readers started and not yet ended. */
  private held = 0;

  constructor(o: DirPoolOptions = {}) {
    this.size = Math.max(1, o.size ?? 4);
    this.waitMs = o.waitMs ?? 10_000;
    this.idleMs = o.idleMs ?? 10_000;
    this.reader = o.reader ?? (() => new DirNames());
    this.deadline = o.deadline ?? ((ms) => AbortSignal.timeout(ms));
  }

  /** The readers started and not yet ended, retired ones included. */
  get readers(): number {
    return this.held;
  }

  /** At most max entries of the directory path, in no order, following a
   * link at its last name (as readdir does). Fails as fs does. */
  async list(path: string, max: number): Promise<DirEntry[]> {
    if (max < 1) return [];
    const r = await this.take(path);
    const pending = new Pending();
    let timer: AbortSignal | undefined;
    const call = <T>(start: () => Promise<T>) => pending.run(start, (timer = this.deadline(this.waitMs)));
    let f: TypedFolder | undefined;
    try {
      const out: DirEntry[] = [];
      f = await openFolder(pending, call, () => r.open(path, true));
      while (out.length < max) {
        const got = await call(() => f!.entries(Math.min(BATCH, max - out.length)));
        if (!got) break;
        out.push(...got);
      }
      return out;
    } catch (e) {
      if (timer?.aborted) throw new SysError(E('ETIMEDOUT'), 'opendir', path);
      throw e;
    } finally {
      const closing = f && closeFolder(f, pending);
      // Reuse the reader only after close. A timeout retires it immediately
      // but holds the place through both the last call and the worker's exit.
      if (closing && !timer?.aborted) await waitForResult(closing, timer).catch(() => {});
      if (timer?.aborted) void this.end(r, pending.idle());
      else this.give(r);
    }
  }

  /** A free reader, else a new one while there is a place, else the first
   * one given back within waitMs. */
  private async take(path: string): Promise<Reader> {
    const until = performance.now() + this.waitMs;
    for (;;) {
      const f = this.free.pop();
      if (f) {
        clearTimeout(f.t);
        return f.r;
      }
      if (this.held < this.size) {
        const reader = this.reader();
        this.held++;
        return reader;
      }
      const left = until - performance.now();
      if (left <= 0) throw new SysError(E('EBUSY'), 'opendir', path);
      await new Promise<void>((resolve) => {
        const go = () => {
          clearTimeout(t);
          const i = this.waiting.indexOf(go);
          if (i >= 0) this.waiting.splice(i, 1);
          resolve();
        };
        const t = setTimeout(go, left);
        this.waiting.push(go);
      });
    }
  }

  private give(r: Reader): void {
    const t = setTimeout(() => {
      const i = this.free.findIndex((f) => f.r === r);
      if (i >= 0) this.free.splice(i, 1);
      void this.end(r);
    }, this.idleMs);
    t.unref?.();
    this.free.push({ r, t });
    this.waiting.shift()?.();
  }

  /** Ends r; its place is free once its thread ended and its calls
   * returned. */
  private async end(r: Reader, calls?: Promise<void>): Promise<void> {
    try {
      await r.end();
    } catch {
      // A failed shutdown still has to drain outstanding directory calls.
    }
    await calls;
    this.held--;
    this.waiting.shift()?.();
  }
}

/** The node's readers for reads of one folder (DirPool). */
export const folders = new DirPool();
