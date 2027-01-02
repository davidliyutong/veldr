// Pure node:* replacement for #machine/sys/proc.ts used only inside the
// standalone ESM chat-host.mjs bundle (compatible with Node >= 22.13.0 and Bun >= 1.4.0).
//
// On Linux, /proc/<pid>/stat and /proc/sys/kernel/random/boot_id produce the
// exact same start tokens and process group tables as #machine/sys/proc.ts.
// On macOS, /bin/ps (with TZ=UTC) supplies process group queries and `ps:`-
// prefixed start tokens understood by plugins/chat/machine/groups.ts.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { posix } from 'node:path';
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

export function startOf(pid: number, procRoot?: string): number | null {
  if (!(pid > 0)) return null;
  if (darwin && !procRoot) {
    const out = runPs(['-o', 'lstart=', '-p', String(pid)])?.trim();
    if (!out) return null;
    const ms = Date.parse(`${out} UTC`);
    return Number.isFinite(ms) ? ms : null;
  }
  if (!linux && !procRoot) return null;
  const root = procRoot ?? '/proc';
  try {
    const s = readFileSync(posix.join(root, String(pid), 'stat'), 'latin1');
    const ticks = Number(
      s
        .slice(s.lastIndexOf(')') + 1)
        .trim()
        .split(/\s+/)[19],
    );
    if (!Number.isFinite(ticks) || ticks < 0) return null;
    const stat = readFileSync(posix.join(root, 'stat'), 'latin1');
    const m = /^btime (\d+)$/m.exec(stat);
    if (!m) return null;
    return Number(m[1]) * 1000 + Math.round((ticks / 100) * 1000);
  } catch {
    return null;
  }
}

export async function startOfAsync(pid: number, procRoot?: string): Promise<number | null> {
  return startOf(pid, procRoot);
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

export async function processGroupAsync(pgid: number, max: number): Promise<Array<{ pid: number; ppid: number; pgid: number }> | null> {
  return processGroup(pgid, max);
}

export async function listProcsAsync(procRoot?: string, maxProcs = 65536): Promise<Array<{ pid: number; ppid: number; pgid: number }>> {
  if (!linux && !procRoot) return [];
  const root = procRoot ?? '/proc';
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return [];
  }
  const out: Array<{ pid: number; ppid: number; pgid: number }> = [];
  for (const name of names) {
    if (out.length >= maxProcs) break;
    if (!/^[1-9]\d*$/.test(name)) continue;
    try {
      const s = readFileSync(posix.join(root, name, 'stat'), 'latin1');
      const f = s
        .slice(s.lastIndexOf(')') + 1)
        .trim()
        .split(/\s+/);
      const ppid = Number(f[1]);
      const pgid = Number(f[2]);
      if (Number.isInteger(ppid) && Number.isInteger(pgid)) {
        out.push({ pid: Number(name), ppid, pgid });
      }
    } catch {
      // process exited
    }
  }
  return out;
}

export function openFiles(pid: number, max: number, procRoot?: string): string[] | null {
  if (!(pid > 0) || (!linux && !procRoot)) return null;
  const fdDir = posix.join(procRoot ?? '/proc', String(pid), 'fd');
  let names: string[];
  try {
    names = readdirSync(fdDir);
  } catch {
    return null;
  }
  const out: string[] = [];
  for (const name of names) {
    if (out.length >= max) break;
    try {
      const target = readlinkSync(posix.join(fdDir, name));
      if (target.startsWith('/')) out.push(target);
    } catch {
      // closed
    }
  }
  return out;
}

export async function openFilesAsync(pid: number, max: number, procRoot?: string): Promise<string[] | null> {
  return openFiles(pid, max, procRoot);
}

export function cwdOf(_pid: number, _procRoot?: string): string | null {
  return null;
}

export function environOf(pid: number, max: number, allowlist?: readonly string[], procRoot?: string): Map<string, string> | null {
  if (!(pid > 0) || (!linux && !procRoot)) return null;
  let raw: Buffer;
  try {
    raw = readFileSync(posix.join(procRoot ?? '/proc', String(pid), 'environ'));
  } catch {
    return null;
  }
  if (raw.length > max) raw = raw.subarray(0, max);
  const allow = allowlist ? new Set(allowlist) : null;
  const out = new Map<string, string>();
  for (const entry of raw.toString('utf8').split('\0')) {
    const eq = entry.indexOf('=');
    if (eq <= 0) continue;
    const k = entry.slice(0, eq);
    if (allow && !allow.has(k)) continue;
    out.set(k, entry.slice(eq + 1));
  }
  return out;
}

export async function environOfAsync(
  pid: number,
  max: number,
  allowlist?: readonly string[],
  procRoot?: string,
): Promise<Map<string, string> | null> {
  return environOf(pid, max, allowlist, procRoot);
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
