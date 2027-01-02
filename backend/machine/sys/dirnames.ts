// Bounded, batched directory reading backed by Rust `machine-sys` lightweight
// 64 KiB-stack OS threads (preserving hung-mount isolation semantics).
//
// - `DirNames` owns one dedicated lightweight OS thread for a walk's sequential
//   directory reads (`getdents64` on Linux, `__getdirentries64` on macOS).
// - `DirPool` shares a bounded pool (default size=4) of lightweight OS threads:
//   a hung NFS/FUSE call returns `ETIMEDOUT` after `waitMs`, keeps the fd open
//   and holds its pool slot until the blocked kernel syscall exits.
import { Pending, waitForResult } from '#shared/lib/wait.ts';
import type { NativeDirEntry, NativeDirPool, NativeDirReader } from '#shared/native/index.ts';
import { E, SysError, darwin, linux, requireNativeAddon, rethrowSysError } from './libc.ts';

/** What an entry is, as the directory says (`d_type`); `unknown` where its
 * file system does not say, which an `lstat` tells. */
export type Kind = 'file' | 'dir' | 'link' | 'other' | 'unknown';

/** The kind of what an lstat says. */
export const kindOf = (st: { isSymbolicLink(): boolean; isDirectory(): boolean; isFile(): boolean }): Kind =>
  st.isSymbolicLink() ? 'link' : st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other';

function toKind(s: string): Kind {
  switch (s) {
    case 'file':
    case 'dir':
    case 'link':
    case 'unknown':
      return s;
    default:
      return 'other';
  }
}

function toDirEntries(entries: readonly NativeDirEntry[]): DirEntry[] {
  return entries.map((e) => ({ name: e.name, kind: toKind(e.kind) }));
}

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
  /** At most max names (max >= 1) of the directory, in no order; null at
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

/** Reads directories' names in batches on a dedicated lightweight 64 KiB-stack
 * OS thread (`machine-sys::DirReader`). */
export class DirNames {
  private native: NativeDirReader | null = null;
  private done = false;
  private ended: Promise<void> = Promise.resolve();

  /** Whether this system supports batched raw directory reads (Linux/macOS). */
  static get supported(): boolean {
    return darwin || linux;
  }

  private ensureNative(path: string): NativeDirReader {
    if (!DirNames.supported) throw new SysError(E('ENOSYS'), 'getdents64', path);
    if (this.done) throw new SysError(E('ECANCELED'), 'open', path);
    return (this.native ??= new (requireNativeAddon().NativeDirReader)());
  }

  /** Opens path, a directory, not following a link at its last name unless
   * follow (as readdir does). */
  async open(path: string, follow = false, resolved = false): Promise<Folder & TypedFolder> {
    const reader = this.ensureNative(path);
    let folderId: number;
    try {
      folderId = await reader.open(path, follow, resolved);
    } catch (e) {
      rethrowSysError(e, 'open', path);
    }
    if (this.done) {
      await reader.closeFolder(folderId).catch(() => {});
      throw new SysError(E('ECANCELED'), 'open', path);
    }

    let end = false;
    let closing: Promise<void> | undefined;
    let reading: Promise<unknown> = Promise.resolve();
    const readBatch = async (max: number): Promise<DirEntry[] | null> => {
      if (end || closing) return null;
      const p = reader.read(folderId, Math.max(1, Math.floor(max)), path);
      reading = p;
      let batch;
      try {
        batch = await p;
      } catch (e) {
        rethrowSysError(e, darwin ? '__getdirentries64' : 'getdents64', path);
      }
      if (!batch) {
        end = true;
        return null;
      }
      end = batch.end;
      return batch.entries.length ? toDirEntries(batch.entries) : null;
    };

    return {
      read: async (max) => {
        const es = await readBatch(max);
        return es ? es.map((e) => e.name) : null;
      },
      entries: readBatch,
      close: () =>
        (closing ??= reading
          .catch(() => {})
          .then(() => (this.done ? this.ended : reader.closeFolder(folderId)))
          .catch(() => {})),
    };
  }

  /** Ends the worker: pending reads fail immediately with `ECANCELED`. Settles
   * once the OS thread has exited and released every held descriptor. */
  end(): Promise<void> {
    this.done = true;
    const reader = this.native;
    if (!reader) return this.ended;
    const p = reader.end().catch(() => {});
    this.ended = Promise.all([this.ended, p]).then(() => {});
    return this.ended;
  }
}

/** The names asked for at once by nextChunk and DirPool's list. */
const BATCH = 256;

const byName = (a: DirEntry, b: DirEntry) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/** A folder's next entries for a walk, in name order: at most need of them. */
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

/** Readers the node shares for reads of one folder each. Backed directly by
 * Rust `machine-sys::DirPool` (64 KiB-stack threads) unless tests inject custom
 * `reader`/`deadline` hooks. */
export class DirPool {
  private readonly size: number;
  private readonly waitMs: number;
  private readonly idleMs: number;
  private readonly customReader?: () => Reader;
  private readonly customDeadline?: (ms: number) => AbortSignal;
  private nativePool: NativeDirPool | null = null;
  private readonly free: Array<{ r: Reader; t: ReturnType<typeof setTimeout> }> = [];
  private readonly waiting: Array<() => void> = [];
  private held = 0;

  constructor(o: DirPoolOptions = {}) {
    this.size = Math.max(1, o.size ?? 4);
    this.waitMs = o.waitMs ?? 10_000;
    this.idleMs = o.idleMs ?? 10_000;
    this.customReader = o.reader;
    this.customDeadline = o.deadline;
  }

  private get useNative(): boolean {
    return !this.customReader && !this.customDeadline && DirNames.supported;
  }

  private ensureNativePool(): NativeDirPool {
    return (this.nativePool ??= new (requireNativeAddon().NativeDirPool)({
      size: this.size,
      waitMs: this.waitMs,
      idleMs: this.idleMs,
    }));
  }

  /** The readers started and not yet ended, retired ones included. */
  get readers(): number {
    if (this.nativePool) return this.nativePool.readers;
    return this.held;
  }

  /** At most max entries of the directory path, in no order, following a
   * link at its last name (as readdir does). Fails as fs does. */
  async list(path: string, max: number): Promise<DirEntry[]> {
    if (max < 1) return [];
    if (this.useNative) {
      try {
        return toDirEntries(await this.ensureNativePool().list(path, Math.floor(max)));
      } catch (e) {
        rethrowSysError(e, 'opendir', path);
      }
    }

    const r = await this.take(path);
    const pending = new Pending();
    const deadline = this.customDeadline ?? ((ms) => AbortSignal.timeout(ms));
    let timer: AbortSignal | undefined;
    const call = <T>(start: () => Promise<T>) => pending.run(start, (timer = deadline(this.waitMs)));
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
      if (closing && !timer?.aborted) await waitForResult(closing, timer).catch(() => {});
      if (timer?.aborted) void this.end(r, pending.idle());
      else this.give(r);
    }
  }

  private async take(path: string): Promise<Reader> {
    const until = performance.now() + this.waitMs;
    const makeReader = this.customReader ?? (() => new DirNames());
    for (;;) {
      const f = this.free.pop();
      if (f) {
        clearTimeout(f.t);
        return f.r;
      }
      if (this.held < this.size) {
        const reader = makeReader();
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
