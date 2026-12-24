// Pure node:* replacement for #machine/sys/proc.ts used only inside the
// standalone ESM chat-host.mjs bundle (compatible with Node >= 22 and Bun >= 1.2).
//
// On Linux, /proc/<pid>/stat and /proc/sys/kernel/random/boot_id produce the
// exact same start tokens and process group tables as #machine/sys/proc.ts.
// On macOS, /bin/ps (with TZ=UTC) supplies process group queries and `ps:`-
// prefixed start tokens understood by plugins/chat/machine/groups.ts.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import type { Socket } from 'node:net';
import { darwin, linux } from './sys-libc.ts';

const PS_ENV: NodeJS.ProcessEnv = { LC_ALL: 'C', TZ: 'UTC', PATH: '/bin:/usr/bin' };
const PS_TIMEOUT_MS = 2000;

function runPs(args: string[]): string | null {
  try {
    return execFileSync('/bin/ps', args, { encoding: 'utf8', env: PS_ENV, timeout: PS_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
}

export function socketFd(s: Socket): number {
  const fd = (s as unknown as { _handle?: { fd?: unknown } })._handle?.fd;
  if (typeof fd !== 'number' || fd < 0) throw new Error('the socket has no descriptor');
  return fd;
}

export function peerCred(_fd: number): { pid: number; uid: number } {
  throw new Error('peerCred is not supported in standalone chat-host');
}

export function socketPair(): [number, number] {
  throw new Error('socketPair is not supported in standalone chat-host');
}

export function parentOf(pid: number): { ppid: number; name: string } | null {
  if (!(pid > 0)) return null;
  if (darwin) {
    const out = runPs(['-o', 'ppid=,comm=', '-p', String(pid)]);
    if (!out) return null;
    const m = /^\s*(\d+)\s+(.+?)\s*$/.exec(out.trim());
    return m ? { ppid: Number(m[1]), name: m[2]! } : null;
  }
  let s: string;
  try {
    s = readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch {
    return null;
  }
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

export function startOf(pid: number): number | null {
  if (!(pid > 0) || !darwin) return null;
  const out = runPs(['-o', 'lstart=', '-p', String(pid)])?.trim();
  if (!out) return null;
  const ms = Date.parse(`${out} UTC`);
  return Number.isFinite(ms) ? ms : null;
}

let bootId: string | undefined;

export function startToken(pid: number): string | null {
  if (!(pid > 0)) return null;
  if (darwin) {
    const out = runPs(['-o', 'lstart=', '-p', String(pid)])?.trim();
    return out ? `ps:${out.replace(/\s+/g, ' ')}` : null;
  }
  if (!linux) return null;
  let s: string;
  try {
    s = readFileSync(`/proc/${pid}/stat`, 'latin1');
    bootId ??= readFileSync('/proc/sys/kernel/random/boot_id', 'latin1').trim();
  } catch {
    return null;
  }
  const start = s
    .slice(s.lastIndexOf(')') + 1)
    .trim()
    .split(/\s+/)[19];
  return start && /^\d+$/.test(start) ? `${bootId}:${start}` : null;
}

export function processGroup(pgid: number, max: number): Array<{ pid: number; ppid: number; pgid: number }> | null {
  if (!(pgid > 0) || !darwin) return null;
  const out = runPs(['-o', 'pid=,ppid=,pgid=', '-g', String(pgid)]);
  if (out === null) return [];
  const procs: Array<{ pid: number; ppid: number; pgid: number }> = [];
  for (const line of out.split(/\r?\n/)) {
    if (procs.length >= max) break;
    const parts = line.trim().split(/\s+/);
    if (parts.length < 3) continue;
    const pid = Number(parts[0]);
    const ppid = Number(parts[1]);
    const g = Number(parts[2]);
    if (Number.isInteger(pid) && pid > 0 && Number.isInteger(ppid) && Number.isInteger(g)) {
      procs.push({ pid, ppid, pgid: g });
    }
  }
  return procs;
}

export function openFiles(_pid: number, _max: number): string[] | null {
  return null;
}

export function cwdOf(_pid: number): string | null {
  return null;
}

export function environOf(_pid: number, _max: number): Map<string, string> | null {
  return null;
}

export function tpgidOf(_pid: number): number | null {
  return null;
}

export function argvOf(_pid: number, _max = 64 << 10): string[] | null {
  return null;
}

export function pgidOf(pid: number): number | null {
  if (!(pid > 0)) return null;
  if (darwin) {
    const out = runPs(['-o', 'pgid=', '-p', String(pid)])?.trim();
    if (!out || !/^\d+$/.test(out)) return null;
    return Number(out);
  }
  try {
    const s = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const n = Number(
      s
        .slice(s.lastIndexOf(')') + 1)
        .trim()
        .split(/\s+/)[2],
    );
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}
