// Processes and Unix-socket peer credentials backed by Rust `machine-sys`
// (compile-time structs on Linux `/proc` and macOS `sysctl`/`libproc`).
// Domain-agnostic: zero plugin or agent business logic.
import type { Socket } from 'node:net';
import { darwin, linux, requireNativeAddon, rethrowSysError } from './libc.ts';

export { daemonRunning } from '#shared/host/daemon.ts';

/** The descriptor of a connected unix socket of node:net. */
export function socketFd(s: Socket): number {
  const fd = (s as unknown as { _handle?: { fd?: unknown } })._handle?.fd;
  if (typeof fd !== 'number' || fd < 0) throw new Error('the socket has no descriptor');
  return fd;
}

/** The process and user at the other end of the unix socket fd. */
export function peerCred(fd: number): { pid: number; uid: number } {
  if (!linux && !darwin) throw new Error(`no peer credentials on ${process.platform}`);
  try {
    return requireNativeAddon().sysPeerCred(fd);
  } catch (e) {
    rethrowSysError(e, 'getsockopt');
  }
}

/** A connected pair of unix stream sockets, both close-on-exec (Linux). */
export function socketPair(): [number, number] {
  if (!linux) throw new Error(`no close-on-exec socket pairs on ${process.platform}`);
  try {
    const pair = requireNativeAddon().sysSocketPair();
    return [pair[0]!, pair[1]!];
  } catch (e) {
    rethrowSysError(e, 'socketpair');
  }
}

/** pid's parent and name (`comm`); null when gone. */
export function parentOf(pid: number): { ppid: number; name: string } | null {
  return requireNativeAddon().sysParentOf(pid);
}

/** When pid started, in ms since the epoch; null when gone. */
export function startOf(pid: number, procRoot?: string): number | null {
  return requireNativeAddon().sysStartOf(pid, procRoot ?? null);
}

/** Off-thread version of `startOf`. */
export function startOfAsync(pid: number, procRoot?: string): Promise<number | null> {
  return requireNativeAddon().sysStartOfAsync(pid, procRoot ?? null);
}

/** Opaque process-identity token tied to `pid`'s start time (survives `exec`,
 * changes on PID reuse); null when gone. */
export function startToken(pid: number): string | null {
  if (!(pid > 0)) return null;
  return requireNativeAddon().sysStartToken(pid);
}

/** The processes of process group pgid, at most max; null when unreadable. */
export function processGroup(pgid: number, max: number): Array<{ pid: number; ppid: number; pgid: number }> | null {
  return requireNativeAddon().sysProcessGroup(pgid, max);
}

/** Off-thread version of `processGroup`. */
export function processGroupAsync(pgid: number, max: number): Promise<Array<{ pid: number; ppid: number; pgid: number }> | null> {
  return requireNativeAddon().sysProcessGroupAsync(pgid, max);
}

/** Off-thread OS process list (Linux `/proc` with 65536 cap, or macOS sysctl). */
export function listProcsAsync(procRoot?: string, maxProcs?: number): Promise<Array<{ pid: number; ppid: number; pgid: number }>> {
  return requireNativeAddon().sysListProcsAsync(procRoot ?? null, maxProcs ?? null);
}

/** The absolute paths of open files/directories held by `pid`, at most `max`. */
export function openFiles(pid: number, max: number, procRoot?: string): string[] | null {
  if (!darwin && !procRoot && !linux) throw new Error(`no openFiles on ${process.platform}`);
  return requireNativeAddon().sysOpenFilesOf(pid, max, procRoot ?? null);
}

/** Off-thread version of `openFiles`. */
export function openFilesAsync(pid: number, max: number, procRoot?: string): Promise<string[] | null> {
  return requireNativeAddon().sysOpenFilesOfAsync(pid, max, procRoot ?? null);
}

/** pid's working directory; null when unreadable. */
export function cwdOf(pid: number, procRoot?: string): string | null {
  if (!darwin && !procRoot && !linux) throw new Error(`no cwdOf on ${process.platform}`);
  return requireNativeAddon().sysCwdOf(pid, procRoot ?? null);
}

/** pid's environment variables (optionally filtered to `allowlist`), within
 * `max` bytes; null when unreadable. */
export function environOf(pid: number, max: number, allowlist?: readonly string[], procRoot?: string): Map<string, string> | null {
  if (!darwin && !procRoot && !linux) throw new Error(`no environOf on ${process.platform}`);
  const entries = requireNativeAddon().sysEnvironOf(pid, max, allowlist ? [...allowlist] : null, procRoot ?? null);
  if (!entries) return null;
  const out = new Map<string, string>();
  for (const e of entries) out.set(e.key, e.value);
  return out;
}

/** Off-thread version of `environOf`. */
export async function environOfAsync(
  pid: number,
  max: number,
  allowlist?: readonly string[],
  procRoot?: string,
): Promise<Map<string, string> | null> {
  const entries = await requireNativeAddon().sysEnvironOfAsync(pid, max, allowlist ? [...allowlist] : null, procRoot ?? null);
  if (!entries) return null;
  const out = new Map<string, string>();
  for (const e of entries) out.set(e.key, e.value);
  return out;
}

/** Foreground process group of pid's controlling terminal; null when gone or detached. */
export function tpgidOf(pid: number): number | null {
  if (!darwin && !linux) throw new Error(`no tpgidOf on ${process.platform}`);
  return requireNativeAddon().sysTpgidOf(pid);
}

/** Arguments pid was started with, within `max` bytes; null when unreadable. */
export function argvOf(pid: number, max = 64 << 10, procRoot?: string): string[] | null {
  if (!darwin && !procRoot && !linux) throw new Error(`no argvOf on ${process.platform}`);
  return requireNativeAddon().sysArgvOf(pid, max, procRoot ?? null);
}

/** pid's process group, null when gone. */
export function pgidOf(pid: number): number | null {
  return requireNativeAddon().sysPgidOf(pid);
}
