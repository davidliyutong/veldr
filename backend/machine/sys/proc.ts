// Processes as the kernel tells them: the process and user at the other
// end of a unix socket, and a process's parent and name.
import { readFileSync } from 'node:fs';
import type { Socket } from 'node:net';
import { SysError, darwin, errno, libc, linux } from './libc.ts';

/** The descriptor of a connected unix socket of node:net (Bun's). */
export function socketFd(s: Socket): number {
  const fd = (s as unknown as { _handle?: { fd?: unknown } })._handle?.fd;
  if (typeof fd !== 'number' || fd < 0) throw new Error('the socket has no descriptor');
  return fd;
}

/** The process and user at the other end of the unix socket fd (for an
 * accepted connection: the client; for a connected one: who listens). */
export function peerCred(fd: number): { pid: number; uid: number } {
  const l = libc();
  const len = Buffer.alloc(4);
  if (linux) {
    // SOL_SOCKET, SO_PEERCRED: struct ucred { pid_t pid; uid_t uid; gid_t gid; }
    const cred = Buffer.alloc(12);
    len.writeUInt32LE(12);
    if (l.getsockopt(fd, 1, 17, cred, len) !== 0) throw new SysError(errno(), 'getsockopt');
    return { pid: cred.readInt32LE(0), uid: cred.readUInt32LE(4) };
  }
  if (!darwin) throw new Error(`no peer credentials on ${process.platform}`);
  // SOL_LOCAL, LOCAL_PEERCRED: struct xucred { u_int cr_version; uid_t
  // cr_uid; short cr_ngroups; gid_t cr_groups[16]; }
  const cred = Buffer.alloc(76);
  len.writeUInt32LE(76);
  if (l.getsockopt(fd, 0, 1, cred, len) !== 0) throw new SysError(errno(), 'getsockopt');
  // LOCAL_PEERPID
  const pid = Buffer.alloc(4);
  len.writeUInt32LE(4);
  if (l.getsockopt(fd, 0, 2, pid, len) !== 0) throw new SysError(errno(), 'getsockopt');
  return { pid: pid.readInt32LE(0), uid: cred.readUInt32LE(4) };
}

/** A connected pair of unix stream sockets, both close-on-exec (Linux):
 * a child gets one end only where it is passed to it. */
export function socketPair(): [number, number] {
  if (!linux) throw new Error(`no close-on-exec socket pairs on ${process.platform}`);
  const sv = new Int32Array(2);
  // AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC
  if (libc().socketpair(1, 1 | 0o2000000, 0, sv) !== 0) throw new SysError(errno(), 'socketpair');
  return [sv[0], sv[1]];
}

/** The offsets of struct kinfo_proc (macOS, 64-bit) that parentOf reads. */
const KINFO = { size: 648, pid: 40, comm: 243, commLen: 17, ppid: 560, pgid: 564, tpgid: 576 };

/** pid's kinfo_proc (sysctl kern.proc.pid), null when the process is gone. */
function kinfo(pid: number): Buffer | null {
  // CTL_KERN, KERN_PROC, KERN_PROC_PID, pid
  const mib = Buffer.alloc(16);
  mib.writeInt32LE(1, 0);
  mib.writeInt32LE(14, 4);
  mib.writeInt32LE(1, 8);
  mib.writeInt32LE(pid, 12);
  const out = Buffer.alloc(KINFO.size);
  const size = Buffer.alloc(8);
  size.writeBigUInt64LE(BigInt(out.length));
  if (libc().sysctl(mib, 4, out, size, null, 0n) !== 0) return null;
  if (Number(size.readBigUInt64LE(0)) < KINFO.size || out.readInt32LE(KINFO.pid) !== pid) return null;
  return out;
}

/** pid's parent and name (Linux: its comm from /proc/<pid>/stat; macOS:
 * its p_comm, at most 16 bytes, from sysctl); null when it is gone. */
export function parentOf(pid: number): { ppid: number; name: string } | null {
  if (darwin) {
    const k = kinfo(pid);
    if (!k) return null;
    const comm = k.subarray(KINFO.comm, KINFO.comm + KINFO.commLen);
    const end = comm.indexOf(0);
    return { ppid: k.readInt32LE(KINFO.ppid), name: comm.subarray(0, end < 0 ? comm.length : end).toString('utf8') };
  }
  let s: string;
  try {
    s = readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch {
    return null;
  }
  // "pid (comm) state ppid …": the name may hold spaces and parentheses.
  const open = s.indexOf('(');
  const end = s.lastIndexOf(')');
  if (open < 0 || end < open) return null;
  const f = s
    .slice(end + 1)
    .trim()
    .split(/\s+/);
  if (f.length < 2) return null;
  return { ppid: Number(f[1]) || 0, name: s.slice(open + 1, end) };
}

/** When pid started, in ms since the epoch (macOS: kinfo_proc's
 * p_starttime, a timeval at its start); null when it is gone. */
export function startOf(pid: number): number | null {
  const k = kinfo(pid);
  if (!k) return null;
  return Number(k.readBigInt64LE(0)) * 1000 + k.readInt32LE(8) / 1000;
}

let bootId: string | undefined;

/** What tells process pid from a later one given the same number: when it
 * started, as text (Linux: this boot's id and the clock ticks after boot,
 * field 22 of /proc/<pid>/stat; macOS: kinfo_proc's p_starttime). It stays
 * across exec. null when pid is gone or cannot be read. A process that
 * signals a pid it recorded earlier (a pid file) compares it first: the
 * number alone may name another program by then. */
export function startToken(pid: number): string | null {
  if (!(pid > 0)) return null;
  if (darwin) {
    const k = kinfo(pid);
    return k ? `${k.readBigInt64LE(0)}.${k.readInt32LE(8)}` : null;
  }
  if (!linux) return null;
  let s: string;
  try {
    s = readFileSync(`/proc/${pid}/stat`, 'latin1');
    bootId ??= readFileSync('/proc/sys/kernel/random/boot_id', 'latin1').trim();
  } catch {
    return null;
  }
  // The fields after the command name (field 2, in parentheses) start
  // with field 3.
  const start = s
    .slice(s.lastIndexOf(')') + 1)
    .trim()
    .split(/\s+/)[19];
  return start && /^\d+$/.test(start) ? `${bootId}:${start}` : null;
}

/** The processes of process group pgid, at most max (macOS: sysctl
 * kern.proc.pgrp, no program run); null when the table cannot be read. */
export function processGroup(pgid: number, max: number): Array<{ pid: number; ppid: number; pgid: number }> | null {
  // CTL_KERN, KERN_PROC, KERN_PROC_PGRP, pgid
  const mib = Buffer.alloc(16);
  mib.writeInt32LE(1, 0);
  mib.writeInt32LE(14, 4);
  mib.writeInt32LE(2, 8);
  mib.writeInt32LE(pgid, 12);
  const size = Buffer.alloc(8);
  // The group may grow between the two calls: room for a few more.
  if (libc().sysctl(mib, 4, null, size, null, 0n) !== 0) return null;
  const n = Math.min(Number(size.readBigUInt64LE(0)) / KINFO.size + 8, max);
  const out = Buffer.alloc(n * KINFO.size);
  size.writeBigUInt64LE(BigInt(out.length));
  if (libc().sysctl(mib, 4, out, size, null, 0n) !== 0) return null;
  const got = Math.floor(Number(size.readBigUInt64LE(0)) / KINFO.size);
  const procs: Array<{ pid: number; ppid: number; pgid: number }> = [];
  for (let i = 0; i < got && procs.length < max; i++) {
    const k = out.subarray(i * KINFO.size, (i + 1) * KINFO.size);
    procs.push({ pid: k.readInt32LE(KINFO.pid), ppid: k.readInt32LE(KINFO.ppid), pgid: k.readInt32LE(KINFO.pgid) });
  }
  return procs;
}

/** libproc's flavors and sizes (sys/proc_info.h) that openFiles reads:
 * PROC_PIDLISTFDS lists struct proc_fdinfo { int32 proc_fd; uint32
 * proc_fdtype; }, PROC_PIDFDVNODEPATHINFO fills struct
 * vnode_fdinfowithpath { proc_fileinfo (24 bytes); vnode_info (152 bytes);
 * char vip_path[MAXPATHLEN] }. */
const LIBPROC = { listFds: 1, fdInfoSize: 8, vnodeType: 1, vnodePathInfo: 2, vnodePathSize: 1200, pathOffset: 176, maxPath: 1024 };

/** The absolute paths of the files and directories pid holds open (macOS:
 * libproc, which lsof uses; the user's own processes only), at most max of
 * them; null when they cannot be read (another user's process, or gone). */
export function openFiles(pid: number, max: number): string[] | null {
  if (!darwin) throw new Error(`no libproc on ${process.platform}`);
  const l = libc();
  // With no buffer: the size the list needs now; a few more may open
  // before the second call, which reads what fits.
  const need = l.proc_pidinfo(pid, LIBPROC.listFds, 0n, null, 0);
  if (need <= 0) return null;
  const n = Math.min(Math.floor(need / LIBPROC.fdInfoSize) + 16, max);
  const list = Buffer.alloc(n * LIBPROC.fdInfoSize);
  const got = l.proc_pidinfo(pid, LIBPROC.listFds, 0n, list, list.length);
  if (got <= 0) return null;
  const info = Buffer.alloc(LIBPROC.vnodePathSize);
  const out: string[] = [];
  for (let i = 0; i < Math.floor(got / LIBPROC.fdInfoSize) && out.length < max; i++) {
    const fd = list.readInt32LE(i * LIBPROC.fdInfoSize);
    if (list.readUInt32LE(i * LIBPROC.fdInfoSize + 4) !== LIBPROC.vnodeType) continue;
    // Closed meanwhile, or not a vnode with a path: passed over.
    if (l.proc_pidfdinfo(pid, fd, LIBPROC.vnodePathInfo, info, info.length) !== LIBPROC.vnodePathSize) continue;
    const p = info.subarray(LIBPROC.pathOffset, LIBPROC.pathOffset + LIBPROC.maxPath);
    const end = p.indexOf(0);
    const path = p.subarray(0, end < 0 ? p.length : end).toString('utf8');
    if (path.startsWith('/')) out.push(path);
  }
  return out;
}

/** libproc's PROC_PIDVNODEPATHINFO (sys/proc_info.h): struct
 * proc_vnodepathinfo { vnode_info_path pvi_cdir, pvi_rdir }, each a
 * vnode_info (152 bytes) and its path (MAXPATHLEN). */
const CWDINFO = { flavor: 9, size: 2 * (152 + 1024), pathOffset: 152, maxPath: 1024 };

/** pid's working directory (macOS: libproc, the user's own processes only;
 * Linux reads /proc/<pid>/cwd itself); null when it cannot be read. */
export function cwdOf(pid: number): string | null {
  if (!darwin) throw new Error(`no libproc on ${process.platform}`);
  const info = Buffer.alloc(CWDINFO.size);
  if (libc().proc_pidinfo(pid, CWDINFO.flavor, 0n, info, info.length) !== CWDINFO.size) return null;
  const p = info.subarray(CWDINFO.pathOffset, CWDINFO.pathOffset + CWDINFO.maxPath);
  const end = p.indexOf(0);
  const path = p.subarray(0, end < 0 ? p.length : end).toString('utf8');
  return path.startsWith('/') ? path : null;
}

/** What pid was started with (sysctl kern.procargs2, the user's own
 * processes only), within max bytes: its arguments and its environment;
 * null when they cannot be read. The buffer holds argc, the executable's
 * path, argv and then the environment, each NUL-terminated. */
function procargs(pid: number, max: number): { argv: string[]; env: Map<string, string> } | null {
  // CTL_KERN, KERN_PROCARGS2, pid
  const mib = Buffer.alloc(12);
  mib.writeInt32LE(1, 0);
  mib.writeInt32LE(49, 4);
  mib.writeInt32LE(pid, 8);
  const size = Buffer.alloc(8);
  if (libc().sysctl(mib, 3, null, size, null, 0n) !== 0) return null;
  const n = Math.min(Number(size.readBigUInt64LE(0)), max);
  if (n < 4) return null;
  const out = Buffer.alloc(n);
  size.writeBigUInt64LE(BigInt(n));
  if (libc().sysctl(mib, 3, out, size, null, 0n) !== 0) return null;
  const b = out.subarray(0, Math.min(Number(size.readBigUInt64LE(0)), n));
  if (b.length < 4) return null;
  const argc = b.readInt32LE(0);
  let i = 4;
  const next = (): string | null => {
    const end = b.indexOf(0, i);
    if (end < 0) return null;
    const s = b.subarray(i, end).toString('utf8');
    i = end + 1;
    return s;
  };
  // The executable's path, then the NULs that pad it.
  if (next() === null) return null;
  while (i < b.length && b[i] === 0) i++;
  const argv: string[] = [];
  for (let a = 0; a < argc; a++) {
    const v = next();
    if (v === null) return null;
    argv.push(v);
  }
  const env = new Map<string, string>();
  for (let s = next(); s !== null && s !== ''; s = next()) {
    const eq = s.indexOf('=');
    if (eq > 0) env.set(s.slice(0, eq), s.slice(eq + 1));
  }
  return { argv, env };
}

/** The environment pid was started with (macOS), within max bytes; null
 * when it cannot be read. */
export function environOf(pid: number, max: number): Map<string, string> | null {
  if (!darwin) throw new Error(`no kern.procargs2 on ${process.platform}`);
  return procargs(pid, max)?.env ?? null;
}

/** The foreground process group of pid's controlling terminal (macOS:
 * kinfo_proc's e_tpgid; Linux reads /proc/<pid>/stat itself); null when pid
 * is gone or has no terminal. */
export function tpgidOf(pid: number): number | null {
  if (!darwin) throw new Error(`no kinfo_proc on ${process.platform}`);
  const k = kinfo(pid);
  if (!k) return null;
  const v = k.readInt32LE(KINFO.tpgid);
  return v > 0 ? v : null;
}

/** The arguments pid was started with (macOS; Linux reads
 * /proc/<pid>/cmdline itself), within max bytes; null when they cannot be
 * read. */
export function argvOf(pid: number, max = 64 << 10): string[] | null {
  if (!darwin) throw new Error(`no kern.procargs2 on ${process.platform}`);
  return procargs(pid, max)?.argv ?? null;
}

/** pid's process group on macOS (kinfo_proc's e_pgid), null when gone. */
export function pgidOf(pid: number): number | null {
  if (!darwin) {
    try {
      const s = readFileSync(`/proc/${pid}/stat`, 'utf8');
      return Number(
        s
          .slice(s.lastIndexOf(')') + 1)
          .trim()
          .split(/\s+/)[2],
      );
    } catch {
      return null;
    }
  }
  const k = kinfo(pid);
  return k ? k.readInt32LE(KINFO.pgid) : null;
}
