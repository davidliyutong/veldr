// Domain-agnostic high-throughput machine I/O primitives backed by Rust
// `machine-io` in the core native addon (`native-*.node`), exposed identically
// to built-in and third-party plugins via `workbench-sdk.ts`.
import type {
  NativeCancelToken,
  NativeDirWatchOptions,
  NativeDiskUsageOptions,
  NativeDiskUsageResult,
  NativeFileLineReader,
  NativeFileLineReaderOptions,
  NativeGzLineReader,
  NativePrefixHasher,
  NativePrefixProof,
  NativeSqlParam,
  NativeSqlReply,
  NativeSqliteFingerprint,
  NativeSqliteReader,
  NativeWalkOptions,
  NativeWalkResult,
} from '#shared/native/index.ts';
import type { Pending } from '#shared/lib/wait.ts';
import { E, SysError, decodeSysError, requireNativeAddon, rethrowSysError } from './sys/libc.ts';

export type {
  NativeDirWatchOptions as DirWatchNativeOptions,
  NativeDiskUsageItem as DiskUsageItem,
  NativeDiskUsageResult as DiskUsageResult,
  NativeFileBytesBatch as FileBytesBatch,
  NativeFileChunkBatch as FileChunkBatch,
  NativeFileLineBatch as FileLineBatch,
  NativeFileLineReader as FileLineReader,
  NativeFileLineReaderOptions as FileLineReaderOptions,
  NativeGzLineReader as GzLineReader,
  NativePrefixHasher as PrefixHasher,
  NativePrefixProof as NativePrefixProofSpec,
  NativeSqlParam as SqlParam,
  NativeSqlReply as SqlReply,
  NativeSqlRow as SqlRow,
  NativeSqlValue as SqlValue,
  NativeSqliteFingerprint as SqliteFingerprint,
  NativeSqliteReader as SqliteReader,
  NativeWalkEntry as WalkEntry,
  NativeWalkResult as WalkResult,
} from '#shared/native/index.ts';

/** Bridges an optional `AbortSignal` to a Rust `NativeCancelToken` for the
 * duration of `fn`. */
export async function withCancelToken<T>(signal: AbortSignal | undefined, fn: (token: NativeCancelToken | null) => Promise<T>): Promise<T> {
  if (!signal) return fn(null);
  return withToken(new (requireNativeAddon().NativeCancelToken)(), signal, fn);
}

async function withToken<T>(
  token: NativeCancelToken,
  signal: AbortSignal | undefined,
  fn: (token: NativeCancelToken) => Promise<T>,
): Promise<T> {
  if (!signal) return fn(token);
  if (signal.aborted) token.cancel();
  const onAbort = () => token.cancel();
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await fn(token);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/** A walk answers at its time or its signal, also while a call of it on a dead
 * mount does not return. */
interface WalkLifetime {
  readonly signal?: AbortSignal;
  /** Counts the walk until its last thread ended. */
  readonly pending?: Pending;
}

function walkWork<T>({ signal, pending }: WalkLifetime, walk: (token: NativeCancelToken) => Promise<T>): Promise<T> {
  const token = new (requireNativeAddon().NativeCancelToken)();
  const answer = withToken(token, signal, walk);
  const ended = () => token.idle();
  void pending?.track(answer.then(ended, ended));
  return answer;
}

export interface WalkDirOptions extends NativeWalkOptions, WalkLifetime {}

/** Bounded parallel / BFS directory walker with symlink-safe `.gitignore`,
 * linear-time exclude globs, depth/entry caps, and hung-mount isolation. */
export async function walkDir(opts: WalkDirOptions): Promise<NativeWalkResult> {
  const { signal, pending, ...nativeOpts } = opts;
  return walkWork({ signal, pending }, async (token) => {
    try {
      return await requireNativeAddon().ioWalkDir(nativeOpts, token);
    } catch (e) {
      rethrowSysError(e, 'walkDir', opts.dir);
    }
  });
}

export interface MeasureDiskUsageOptions extends NativeDiskUsageOptions, WalkLifetime {}

/** Cross-mount-safe (`du -x`), hardlink-deduplicating, bounded disk usage. */
export async function measureDiskUsage(opts: MeasureDiskUsageOptions): Promise<NativeDiskUsageResult> {
  const { signal, pending, ...nativeOpts } = opts;
  return walkWork({ signal, pending }, (token) => requireNativeAddon().ioMeasureDiskUsage(nativeOpts, token));
}

/** Dirfd-safe async directory tree removal (never follows symlinks below parent). */
export async function removeTree(path: string, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw signal.reason ?? new SysError(E('ECANCELED'), 'removeTree', path);
  await withCancelToken(signal, async (token) => {
    try {
      await requireNativeAddon().ioRemoveTree(path, token);
    } catch (e) {
      if (signal?.aborted) throw signal.reason ?? decodeSysError(e, 'removeTree', path);
      rethrowSysError(e, 'removeTree', path);
    }
  });
}

/** Async regular-file copy (non-blocking open, refuses FIFOs/special files). */
export async function copyFile(src: string, dst: string, mode: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw signal.reason ?? new SysError(E('ECANCELED'), 'copyFile', src);
  await withCancelToken(signal, async (token) => {
    try {
      await requireNativeAddon().ioCopyFile(src, dst, mode, token);
    } catch (e) {
      if (signal?.aborted) throw signal.reason ?? decodeSysError(e, 'copyFile', src);
      rethrowSysError(e, 'copyFile', src);
    }
  });
}

/** Async directory tree copy (symlinks copied as symlinks, special files skipped). */
export async function copyTree(src: string, dst: string, signal?: AbortSignal): Promise<{ made: boolean; error?: unknown }> {
  if (signal?.aborted) return { made: false, error: signal.reason ?? new SysError(E('ECANCELED'), 'copyTree', src) };
  return withCancelToken(signal, async (token) => {
    const out = await requireNativeAddon().ioCopyTree(src, dst, token);
    if (!out.errorCode) return { made: out.made };
    if (signal?.aborted && out.errorCode === 'ECANCELED') {
      return { made: out.made, error: signal.reason ?? new SysError(E('ECANCELED'), 'copyTree', src) };
    }
    const code = out.errorCode;
    const errno = out.errorErrno ?? E('EIO');
    const syscall = out.errorSyscall ?? 'copyTree';
    const err =
      out.errorCode === 'ECANCELED'
        ? new SysError(E('ECANCELED'), syscall, src)
        : decodeSysError(new Error(`[sys:${errno}:${code}:${syscall}] ${out.errorMessage ?? ''}`), syscall, src);
    return { made: out.made, error: err };
  });
}

/** Non-replacing move with cross-device (`EXDEV`) `copyTree` + `removeTree` fallback. */
export async function moveNoReplace(src: string, dst: string, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw signal.reason ?? new SysError(E('ECANCELED'), 'moveNoReplace', src);
  await withCancelToken(signal, async (token) => {
    try {
      await requireNativeAddon().ioMoveNoReplace(src, dst, token);
    } catch (e) {
      if (signal?.aborted) throw signal.reason ?? decodeSysError(e, 'moveNoReplace', src);
      rethrowSysError(e, 'moveNoReplace', dst);
    }
  });
}

/** Attaches a native OS directory watcher (`notify` / dynamic macOS FSEvents)
 * with network-FS refusal and macOS 80 ms settle window. */
export function dirWatch(
  dir: string,
  onEvent: (name: string | null) => void,
  onError: (err: Error) => void,
  opts?: NativeDirWatchOptions,
): { close(): void } {
  let watch;
  try {
    watch = requireNativeAddon().NativeDirWatch.start(dir, opts ?? null);
  } catch (e) {
    rethrowSysError(e, 'watch', dir);
  }
  let closed = false;
  void (async () => {
    try {
      for (;;) {
        const ev = await watch.nextEvent();
        if (!ev || closed) break;
        if (ev.kind === 'error') {
          onError(new Error(ev.message ?? 'watch error'));
        } else {
          onEvent(ev.name ?? null);
        }
      }
    } catch (e) {
      if (!closed) onError(e instanceof Error ? e : new Error(String(e)));
    }
  })();
  return {
    close() {
      if (closed) return;
      closed = true;
      watch.close();
    },
  };
}

/** Path-based streaming prefix verification (`<= 16 MiB` full SHA-256 or
 * `> 16 MiB` 16x4 KiB sampled anchors). */
export async function verifyFilePrefix(
  path: string,
  off: number,
  proof: NativePrefixProof,
  opts?: { requireNewline?: boolean; signal?: AbortSignal },
): Promise<boolean> {
  return withCancelToken(opts?.signal, async (token) => {
    try {
      return await requireNativeAddon().ioVerifyFilePrefixPath(path, off, proof, opts?.requireNewline ?? false, token);
    } catch (e) {
      rethrowSysError(e, 'verifyPrefix', path);
    }
  });
}

/** Opens a streaming plain-file line reader over an existing fd (duped with
 * `O_CLOEXEC`, read via `pread`), with optional inline SHA-256 prefix hashing. */
export function openFileLineReader(
  fd: number,
  opts?: NativeFileLineReaderOptions,
  prior?: NativePrefixHasher | null,
): NativeFileLineReader {
  try {
    return requireNativeAddon().NativeFileLineReader.fromFd(fd, opts ?? null, prior ?? null);
  } catch (e) {
    rethrowSysError(e, 'readLines');
  }
}

/** Opens a streaming `.gz` line reader from an existing fd or regular file path. */
export function openGzLineReader(fdOrPath: number | string, maxLineBytes?: number): NativeGzLineReader {
  try {
    const ctor = requireNativeAddon().NativeGzLineReader;
    return typeof fdOrPath === 'number' ? ctor.fromFd(fdOrPath, maxLineBytes ?? null) : ctor.fromPath(fdOrPath, maxLineBytes ?? null);
  } catch (e) {
    rethrowSysError(e, 'readGzLines', typeof fdOrPath === 'string' ? fdOrPath : undefined);
  }
}

/** Lockless read-only SQLite `.db`/`-wal`/`-shm`/`-journal` fingerprint. */
export async function sqliteFingerprint(path: string, uid = -1): Promise<NativeSqliteFingerprint> {
  try {
    return await requireNativeAddon().ioSqliteFingerprint(path, uid);
  } catch (e) {
    rethrowSysError(e, 'sqliteFingerprint', path);
  }
}

/** Creates an off-thread read-only SQLite session (supports `?immutable=1`
 * URIs, batched streaming, and hung-FIFO timeout retirement). */
export function createSqliteReader(): NativeSqliteReader {
  return new (requireNativeAddon().NativeSqliteReader)();
}

/** One-shot off-thread read-only SQLite query (schema-agnostic). */
export function sqliteReadOnlyQuery(opts: {
  readonly path?: string;
  readonly url?: string;
  readonly sql: string;
  readonly params?: readonly NativeSqlParam[];
  readonly timeoutMs?: number;
}): Promise<NativeSqlReply> {
  const isUri = Boolean(opts.url);
  const target = opts.url ?? opts.path ?? '';
  return requireNativeAddon().ioSqliteReadOnlyQuery(target, isUri, opts.sql, opts.params ? [...opts.params] : [], opts.timeoutMs ?? 30_000);
}
