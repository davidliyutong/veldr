// Antigravity's model quotas: from its local language server
// (GetUserStatus on loopback 127.0.0.1 or ::1, with the CSRF token of its
// command line), which only reads. The language server is looked for among
// the agent's own user's processes only (ps -axww so long command lines
// are never truncated on Linux), and asked only on the loopback ports that
// process listens on (/proc on Linux, lsof elsewhere), probed concurrently.
//
// `agy -p /usage --output-format json` is not a reader: every run loads
// the one sign-in all agy processes share (the keychain item gemini /
// antigravity on macOS), renews it and writes it back when it is about to
// end (which can put back an account another agy session just signed out
// of), and when it cannot confirm it (a network error) starts Google's
// sign-in in the browser. So agy runs only with antigravityCli (the
// usage.antigravityCli setting, off by default), only while actively
// watching or on a manual refresh (never on unattended startup/background
// polls), never while an Antigravity language server runs, and only when
// local Antigravity state exists under e.home; watched polls reuse its last
// answer within agyEveryMs (or agyBackoffMs on failure) while auth state is
// unchanged. It takes seconds and a few hundred MB, in a process group of
// its own killed after agyMs and once it exited (run.ts).
import { lstat, readdir, readFile, readlink, realpath, stat, type FileHandle } from 'node:fs/promises';
import { posix } from 'node:path';
import {
  MODEL,
  MONTHLY,
  SESSION,
  WEEKLY,
  arr,
  clampPct,
  copyAccount,
  first,
  hashId,
  isObj,
  nowSec,
  num,
  obj,
  skipped,
  skips,
  str,
  timeOf,
  win,
  type Account,
  type LimitsOptions,
  type UsageEnv,
} from './env.ts';
import { HttpError, localPost, type LoopbackHost } from './http.ts';
import { openRegular } from './logs.ts';
import { run } from './run.ts';

/** How long the language server gets to answer. */
const LOCAL_MS = 5000;
/** How long discovered language server endpoints are reused before re-running
 * ps/lsof so newly started Antigravity instances are picked up promptly. */
export const LS_MEMO_MS = 60_000;
/** Max concurrent loopback probes per process or memo batch. */
const LS_PROBE_CONCURRENCY = 6;
/** Max concurrent language server processes probed at once. */
const LS_PROC_CONCURRENCY = 4;

const STATUS_PATH = '/exa.language_server_pb.LanguageServerService/GetUserStatus';

/** A running language server. */
export interface LSProcess {
  pid: number;
  csrf: string;
}

/** A loopback address + port a language server listens on. */
export interface LoopbackAddr {
  host: LoopbackHost;
  port: number;
}

type ProbeFailure = 'auth_failed' | 'http_error' | 'no_answer';
type ProbeResult = { ok: true; data: Record<string, unknown> } | { ok: false; kind: ProbeFailure };

/** Priority among LS probe failure diagnostics (higher wins). */
const FAIL_RANK: Record<ProbeFailure, number> = { no_answer: 1, http_error: 2, auth_failed: 3 };

function pickFailure(a: ProbeFailure | undefined, b: ProbeFailure | undefined): ProbeFailure | undefined {
  if (!a) return b;
  if (!b) return a;
  return FAIL_RANK[b] > FAIL_RANK[a] ? b : a;
}

/** Bounded-concurrency mapper preserving input order. */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const n = Math.min(Math.max(1, limit), items.length);
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!, i);
      }
    }),
  );
  return out;
}

/** The auth and state files that change when Antigravity signs in or switches
 * accounts. cli.log is intentionally excluded: it grows on every CLI message
 * and would otherwise invalidate LS memos and agy caches on every poll. */
const ANTIGRAVITY_STATE_FILES = [
  '.gemini/antigravity/antigravity_state.pbtxt',
  '.gemini/antigravity-cli/antigravity_state.pbtxt',
  '.gemini/antigravity-ide/antigravity_state.pbtxt',
  '.gemini/antigravity/jetski_state.pbtxt',
  '.gemini/antigravity-cli/jetski_state.pbtxt',
  '.gemini/antigravity-ide/jetski_state.pbtxt',
  '.gemini/antigravity-cli/cache/onboarding.json',
];

/** A cheap fingerprint of Antigravity's auth/state files so account
 * switches invalidate memoized LS endpoints and agy answers promptly. */
async function antigravityAuthStamp(e: UsageEnv): Promise<string> {
  const parts: string[] = [];
  for (const rel of ANTIGRAVITY_STATE_FILES) {
    try {
      const st = await stat(posix.join(e.home, rel));
      parts.push(`${rel}:${st.size}:${Math.trunc(st.mtimeMs)}`);
    } catch {
      // absent
    }
  }
  return parts.join('|');
}

/** Normalizes an Antigravity email and derives its cross-machine account id
 * consistently across language server and CLI sources. */
function setAntigravityIdentity(a: Account, rawEmail: string): void {
  const email = rawEmail.trim();
  if (!email) return;
  a.email = email;
  a.id = hashId(email.toLowerCase());
}

/** The quotas of Antigravity's accounts on the machine: every running
 * user-owned language server is probed so multiple accounts on the same
 * machine are all reported; one the hub names in skip (by the email's
 * hash, known once the server answered) or skipLocal is answered skipped. */
export async function antigravityAccounts(e: UsageEnv, o: LimitsOptions): Promise<Account[]> {
  e.signal.throwIfAborted();
  const now = nowSec(e);
  const answered = (m: Record<string, unknown>): Account | null => {
    const a: Account = { provider: 'antigravity', source: 'ls', status: '' };
    if (!parseAntigravity(a, m, now)) return null;
    if (a.id ? skips(o, 'antigravity', a.id) : skips(o, 'antigravity')) return skipped(a);
    return { ...a, status: 'ok', asOf: nowSec(e) };
  };
  const dedupeAccounts = (list: Account[]): Account[] => {
    const seen = new Set<string>();
    const out: Account[] = [];
    for (const a of list) {
      const k = a.id || a.email?.trim().toLowerCase() || '';
      if (k && seen.has(k)) continue;
      if (k) seen.add(k);
      out.push(a);
    }
    return out;
  };
  const stamp = await antigravityAuthStamp(e);
  const memo = e.memo.antigravityLS;
  const lsTtl = Math.min(e.t.agyEveryMs, LS_MEMO_MS);
  if (memo && !o.force && memo.stamp === stamp && e.now() >= memo.at && e.now() - memo.at < lsTtl && memo.endpoints.length > 0) {
    const results = await mapLimit(memo.endpoints, LS_PROBE_CONCURRENCY, async (ep) => {
      const r = await userStatus(ep.host, ep.port, ep.csrf, ep.scheme, e.signal);
      return r.ok ? answered(r.data) : null;
    });
    if (results.every((r): r is Account => r !== null) && results.length > 0) {
      return dedupeAccounts(results);
    }
    e.memo.antigravityLS = null;
  }

  const lsRes = await languageServers(e);
  const procs = lsRes.procs;
  const endpoints: { host: LoopbackHost; port: number; csrf: string; scheme: 'https' | 'http' }[] = [];
  const found: Account[] = [];
  let totalPorts = 0;
  let worstFail: ProbeFailure | undefined;

  if (procs.length > 0) {
    type MatchedEndpoint = {
      endpoint: { host: LoopbackHost; port: number; csrf: string; scheme: 'https' | 'http' };
      account: Account;
    };
    const procResults = await mapLimit(procs, LS_PROC_CONCURRENCY, async (p) => {
      const portRes = await listeningPorts(e, p.pid);
      if (portRes.addrs.length === 0) {
        return { ports: 0, matched: null as MatchedEndpoint | null, fail: undefined as ProbeFailure | undefined };
      }
      const candidates = portRes.addrs.flatMap((addr) => [
        { host: addr.host, port: addr.port, scheme: 'https' as const },
        { host: addr.host, port: addr.port, scheme: 'http' as const },
      ]);
      const procAbort = new AbortController();
      const sig = AbortSignal.any([e.signal, procAbort.signal]);
      const state: { matched: MatchedEndpoint | null; fail: ProbeFailure | undefined } = { matched: null, fail: undefined };
      await mapLimit(candidates, LS_PROBE_CONCURRENCY, async (cand) => {
        if (sig.aborted) return;
        const r = await userStatus(cand.host, cand.port, p.csrf, cand.scheme, sig);
        if (state.matched || procAbort.signal.aborted) return;
        if (r.ok) {
          const acc = answered(r.data);
          if (acc) {
            state.matched = { endpoint: { host: cand.host, port: cand.port, csrf: p.csrf, scheme: cand.scheme }, account: acc };
            procAbort.abort();
            return;
          }
          state.fail = pickFailure(state.fail, 'http_error');
          return;
        }
        state.fail = pickFailure(state.fail, r.kind);
      });
      return { ports: portRes.addrs.length, matched: state.matched, fail: state.fail };
    });

    for (const pr of procResults) {
      totalPorts += pr.ports;
      if (pr.matched) {
        endpoints.push(pr.matched.endpoint);
        found.push(pr.matched.account);
      } else {
        worstFail = pickFailure(worstFail, pr.fail);
      }
    }
  }

  if (found.length > 0) {
    if (!e.signal.aborted) e.memo.antigravityLS = { endpoints, stamp, at: e.now() };
    return dedupeAccounts(found);
  }
  e.memo.antigravityLS = null;
  e.signal.throwIfAborted();
  // skipLocal only suppresses the anonymous CLI fallback so a backed-off
  // anonymous entry never hides named language-server accounts above.
  if (skips(o, 'antigravity')) return [skipped({ provider: 'antigravity', status: 'skipped' })];
  // Antigravity runs but did not answer: agy is never run beside it.
  if (procs.length) {
    const code = totalPorts === 0 ? 'no_ports' : (worstFail ?? 'no_answer');
    return [{ provider: 'antigravity', status: 'error', code }];
  }
  const a = o.antigravityCli ? await agyUsage(e, o, stamp) : null;
  if (a) return [a.id && skips(o, 'antigravity', a.id) ? skipped(a) : a];
  if (lsRes.error) return [{ provider: 'antigravity', status: 'error', code: 'no_answer' }];
  // Whether agy could read it here (its sign-in's state and agy itself),
  // which the UIs offer to do once.
  const cli = !!stamp && !!(await lookPath(e, 'agy'));
  return [{ provider: 'antigravity', status: 'missing', code: 'not_running', ...(cli ? { cli: true } : {}) }];
}

/** The agent's user's language servers, from ps (-axww avoids 80-column
 * command-line truncation on Linux/macOS so --csrf_token is preserved). */
async function languageServers(e: UsageEnv): Promise<{ procs: LSProcess[]; error?: string }> {
  try {
    const r = await (e.run ?? run)(await systemTool(e.programs.ps), ['-axww', '-o', 'uid=,pid=,command='], {
      env: e.env,
      ms: e.t.psMs,
      signal: e.signal,
    });
    const procs = parsePS(r.out, e.uid);
    if (!r.ok && !e.signal.aborted) return { procs, error: 'ps_failed' };
    return { procs };
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return { procs: [] };
    return { procs: [], error: 'ps_failed' };
  }
}

/** The program at abs when it is there, else its name (looked up on the
 * PATH). */
async function systemTool(abs: string): Promise<string> {
  try {
    if (!(await stat(abs)).isDirectory()) return abs;
  } catch {
    // not there
  }
  return posix.basename(abs);
}

/** ps's uid, pid and command lines: the language servers of user uid with
 * their CSRF token (other users' are never asked). */
export function parsePS(out: string, uid: number): LSProcess[] {
  const ps: LSProcess[] = [];
  for (const line of out.split('\n')) {
    const f = line.trim().split(/\s+/);
    if (f.length < 3 || !/^\d+$/.test(f[0]!) || Number(f[0]) !== uid || !/^\d+$/.test(f[1]!)) continue;
    const args = f.slice(2);
    const low = args.join(' ').toLowerCase();
    if (!low.includes('language_server') || !low.includes('antigravity')) continue;
    let csrf = '';
    for (const [i, a] of args.entries()) {
      if (a.startsWith('--csrf_token=')) csrf = a.slice('--csrf_token='.length);
      else if (a === '--csrf_token' && i + 1 < args.length) csrf = args[i + 1]!;
    }
    if (csrf) ps.push({ pid: Number(f[1]), csrf });
  }
  return ps;
}

/** Deduplicates loopback addresses while preserving discovery order. */
function dedupeAddrs(list: LoopbackAddr[]): LoopbackAddr[] {
  const seen = new Set<string>();
  const out: LoopbackAddr[] = [];
  for (const a of list) {
    const k = `${a.host}:${a.port}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(a);
  }
  return out;
}

/** The loopback TCP addresses + ports pid listens on: from /proc on Linux,
 * from lsof elsewhere. */
async function listeningPorts(e: UsageEnv, pid: number): Promise<{ addrs: LoopbackAddr[]; error?: string }> {
  if (e.platform === 'linux') {
    const addrs = await procPorts(e.procRoot, pid);
    return { addrs };
  }
  try {
    const r = await (e.run ?? run)(await systemTool(e.programs.lsof), ['-nP', '-a', '-p', String(pid), '-iTCP', '-sTCP:LISTEN', '-Fn'], {
      env: e.env,
      ms: e.t.psMs,
      signal: e.signal,
    });
    const addrs = parseLsof(r.out);
    if (!r.ok && addrs.length === 0 && r.out.trim() !== '') return { addrs, error: 'lsof_failed' };
    return { addrs };
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return { addrs: [] };
    return { addrs: [], error: 'lsof_failed' };
  }
}

export function parseLsof(out: string): LoopbackAddr[] {
  const addrs: LoopbackAddr[] = [];
  for (const raw of out.split('\n')) {
    const line = raw.trim();
    if (!line.startsWith('n')) continue;
    const addr = line.slice(1);
    const i = addr.lastIndexOf(':');
    if (i < 0) continue;
    const host = addr.slice(0, i);
    const p = /^\d+$/.test(addr.slice(i + 1)) ? Number(addr.slice(i + 1)) : 0;
    if (p <= 0) continue;
    if (host === '127.0.0.1') {
      addrs.push({ host: '127.0.0.1', port: p });
    } else if (host === '[::1]') {
      addrs.push({ host: '::1', port: p });
    } else if (host === 'localhost' || host === '*' || host === '[::]') {
      addrs.push({ host: '127.0.0.1', port: p }, { host: '::1', port: p });
    }
  }
  return dedupeAddrs(addrs);
}

/** Strict loopback / wildcard /proc/net/tcp{,6} hex addresses. */
const PROC_V4_LOOPBACK = new Set(['0100007F', '7F000001', '00000000']);
const PROC_V6_LOOPBACK = new Set(['00000000000000000000000001000000', '00000000000000000000000000000001']);
const PROC_V6_ANY = '00000000000000000000000000000000';
const PROC_V6_MAPPED_LOOPBACK = new Set(['0000000000000000FFFF00000100007F', '00000000000000000000FFFF7F000001']);

/** The sockets of pid (root/<pid>/fd) and the listening loopback ones
 * among them (root/net/tcp, tcp6), returning loopback host + port pairs. */
export async function procPorts(root: string, pid: number): Promise<LoopbackAddr[]> {
  const fdDir = posix.join(root, String(pid), 'fd');
  let fds: string[];
  try {
    fds = await readdir(fdDir);
  } catch {
    return [];
  }
  const inodes = new Set<string>();
  for (const fd of fds) {
    try {
      const l = await readlink(posix.join(fdDir, fd));
      if (l.startsWith('socket:[')) inodes.add(l.slice('socket:['.length, -1));
    } catch {
      // closed meanwhile
    }
  }
  const addrs: LoopbackAddr[] = [];
  for (const f of ['net/tcp', 'net/tcp6'] as const) {
    let b: string;
    try {
      b = await readFile(posix.join(root, f), 'utf8');
    } catch {
      continue;
    }
    for (const line of b.split('\n').slice(1)) {
      const fs = line.trim().split(/\s+/);
      if (fs.length < 10 || fs[3] !== '0A' || !inodes.has(fs[9]!)) continue;
      const [rawHost, port] = fs[1]!.split(':');
      if (rawHost === undefined || port === undefined) continue;
      const p = parseInt(port, 16);
      if (!(p > 0)) continue;
      const host = rawHost.toUpperCase();
      if (f === 'net/tcp') {
        if (PROC_V4_LOOPBACK.has(host)) addrs.push({ host: '127.0.0.1', port: p });
      } else {
        if (PROC_V6_LOOPBACK.has(host)) addrs.push({ host: '::1', port: p });
        else if (host === PROC_V6_ANY) addrs.push({ host: '127.0.0.1', port: p }, { host: '::1', port: p });
        else if (PROC_V6_MAPPED_LOOPBACK.has(host)) addrs.push({ host: '127.0.0.1', port: p });
      }
    }
  }
  return dedupeAddrs(addrs);
}

/** GetUserStatus of the language server on loopback host:port over scheme,
 * returning structured ok/failure diagnostics. */
async function userStatus(
  host: LoopbackHost,
  port: number,
  csrf: string,
  scheme: 'https' | 'http',
  signal: AbortSignal,
): Promise<ProbeResult> {
  const headers = { 'X-Codeium-Csrf-Token': csrf, 'Connect-Protocol-Version': '1', 'Content-Type': 'application/json' };
  let fail: ProbeFailure = 'no_answer';
  for (const body of ['{"metadata":{"ideName":"antigravity","extensionName":"antigravity","locale":"en"}}', '{}']) {
    if (signal.aborted) return { ok: false, kind: 'no_answer' };
    try {
      const data = await localPost(port, scheme, STATUS_PATH, headers, body, LOCAL_MS, signal, host);
      return { ok: true, data };
    } catch (err) {
      if (signal.aborted) return { ok: false, kind: 'no_answer' };
      if (err instanceof HttpError) {
        if (err.code === 'network') {
          fail = pickFailure(fail, 'no_answer')!;
          break;
        }
        if (err.status === 401 || err.status === 403) {
          fail = pickFailure(fail, 'auth_failed')!;
          break;
        }
        fail = pickFailure(fail, 'http_error')!;
      }
    }
  }
  return { ok: false, kind: fail };
}

/** Parses a window token string (e.g. "5h", "weekly", "7d", "daily", "monthly")
 * into its duration in seconds; 0 when unrecognized. */
function parseWindowToken(token: string): number {
  const s = token.trim().toLowerCase();
  if (!s) return 0;
  if (s === '5h' || s === '5_hour' || s === 'five_hour' || s === 'session') return 5 * 3600;
  if (s === 'weekly' || s === '7d' || s === '1w' || s === 'week') return 7 * 86400;
  if (s === 'daily' || s === '24h' || s === '1d' || s === 'day') return 86400;
  if (s === 'monthly' || s === '30d' || s === '1m' || s === 'month') return 30 * 86400;
  const h = /^(\d+)\s*h(?:ours?)?$/.exec(s);
  if (h && Number(h[1]) > 0) return Number(h[1]) * 3600;
  const d = /^(\d+)\s*d(?:ays?)?$/.exec(s);
  if (d && Number(d[1]) > 0) return Number(d[1]) * 86400;
  return 0;
}

/** Infers an Antigravity window's duration in seconds from explicit payload
 * fields, label hints, or its reset horizon relative to now (Unix seconds),
 * so pace() and cross-source normalization work when LS omits windowSec. */
export function inferAntigravityWindowSec(label: string, resetsAt: number, now = 0, raw?: Record<string, unknown>): number {
  if (raw) {
    const sec = num(
      first(
        raw,
        'windowSeconds',
        'window_seconds',
        'windowSec',
        'window_sec',
        'periodSeconds',
        'period_seconds',
        'resetIntervalSeconds',
        'reset_interval_seconds',
      ),
    );
    if (sec !== undefined && sec > 0) return Math.trunc(sec);
    const mins = num(first(raw, 'windowMinutes', 'window_minutes'));
    if (mins !== undefined && mins > 0) return Math.trunc(mins * 60);
    const hrs = num(first(raw, 'windowHours', 'window_hours'));
    if (hrs !== undefined && hrs > 0) return Math.trunc(hrs * 3600);
    const tok = parseWindowToken(str(raw.window));
    if (tok > 0) return tok;
  }
  if (label) {
    if (/\b(5\s*h(?:ours?)?|five[- ]hour)\b/i.test(label)) return 5 * 3600;
    if (/\b(weekly|7\s*d(?:ays?)?|1\s*w(?:eek)?)\b/i.test(label)) return 7 * 86400;
    if (/\b(daily|24\s*h(?:ours?)?|1\s*d(?:ay)?)\b/i.test(label)) return 86400;
    if (/\b(monthly|30\s*d(?:ays?)?)\b/i.test(label)) return 30 * 86400;
  }
  if (now > 0 && resetsAt > now) {
    const delta = resetsAt - now;
    if (delta <= 5 * 3600 + 300) return 5 * 3600;
    if (delta <= 7 * 86400 + 3600) return 7 * 86400;
    if (delta <= 31 * 86400 + 3600) return 30 * 86400;
  }
  return 0;
}

/** Reads userStatus{email, planStatus.planInfo.planName,
 * cascadeModelConfigData.clientModelConfigs[{label, quotaInfo{
 * remainingFraction, resetTime}}]}; false when there is nothing. */
export function parseAntigravity(a: Account, m: Record<string, unknown>, now = 0): boolean {
  const us = isObj(m.userStatus) ? m.userStatus : m;
  setAntigravityIdentity(a, str(first(us, 'email', 'account')));
  a.plan = str(obj(obj(us.planStatus).planInfo).planName);
  const windows = (a.windows ??= []);
  for (const x of arr(obj(us.cascadeModelConfigData).clientModelConfigs)) {
    const xo = obj(x);
    if (!isObj(xo.quotaInfo)) continue;
    const q = xo.quotaInfo;
    let rem = num(q.remainingFraction);
    if (rem === undefined) {
      // A model with quota info but no fraction is exhausted.
      if (!('resetTime' in q)) continue;
      rem = 0;
    }
    const label = str(first(xo, 'label', 'modelName', 'model'));
    const resetsAt = timeOf(q.resetTime);
    const sec = inferAntigravityWindowSec(label, resetsAt, now, q);
    windows.push(win(MODEL, clampPct((1 - rem) * 100), resetsAt, sec, label));
  }
  return windows.length > 0 || !!a.email;
}

/** The PATH of the agent's environment, then where installers put
 * programs a login shell would add. */
async function lookPath(e: UsageEnv, name: string): Promise<string | null> {
  const dirs = (e.env.PATH ?? '').split(':');
  dirs.push(posix.join(e.home, '.local/bin'), posix.join(e.home, 'bin'), posix.join(e.home, '.antigravity/bin'), ...e.programs.extraPath);
  for (const d of dirs) {
    if (!d || !posix.isAbsolute(d)) continue;
    const p = posix.join(d, name);
    try {
      const st = await stat(p);
      if (st.isFile() && st.mode & 0o111) return p;
    } catch {
      // not there
    }
  }
  return null;
}

/** agy's answer: a manual refresh (force) runs agy immediately; an active
 * watched poll (watching) reuses the last answer within agyEveryMs (or
 * agyBackoffMs after a failure) while auth state is unchanged, and runs agy
 * once that interval expires; unattended polls (!force && !watching) never
 * spawn agy (only returning an already-cached fresh answer, else null).
 * Returns null when there is no agy or no Antigravity state under e.home
 * (agy in an uninitialized home starts a browser sign-in). */
async function agyUsage(e: UsageEnv, o: LimitsOptions, stamp: string): Promise<Account | null> {
  if (!stamp) return null;
  const bin = await lookPath(e, 'agy');
  if (!bin) return null;
  const now = e.now();
  const last = e.memo.agy.get(bin);
  if (!o.force) {
    const fresh =
      last && last.stamp === stamp && now >= last.at && now - last.at < (last.a.status === 'ok' ? e.t.agyEveryMs : e.t.agyBackoffMs);
    if (fresh) return copyAccount(last.a);
    if (!o.watching) return null;
  }
  let out = '';
  let ok = false;
  try {
    const r = await (e.run ?? run)(bin, ['-p', '/usage', '--output-format', 'json'], {
      env: { ...e.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true', NO_COLOR: '1' },
      ms: e.t.agyMs,
      signal: e.signal,
    });
    out = r.out;
    ok = r.ok;
  } catch {
    // could not start
  }
  let a: Account = { provider: 'antigravity', source: 'cli', status: 'ok' };
  if (!parseAgy(a, out, nowSec(e))) {
    a = { provider: 'antigravity', status: 'error', code: !ok || out === '' ? 'agy_failed' : 'bad_response', source: 'cli' };
  } else {
    a.asOf = nowSec(e);
    if (!a.id) {
      // agy 1.5 names no account; its log does, as the language server's
      // id is made: the email's hash.
      const email = await agyEmail(e);
      if (email) setAntigravityIdentity(a, email);
    }
  }
  // A run the poll cut short says nothing about agy. Re-read the auth stamp
  // after agy finishes so any state update agy itself wrote does not
  // invalidate its memo on the next poll.
  if (!e.signal.aborted) {
    const afterStamp = await antigravityAuthStamp(e);
    if (!e.signal.aborted) e.memo.agy.set(bin, { a: copyAccount(a), at: e.now(), stamp: afterStamp });
  }
  return a;
}

/** agy's log directory and current log below the home directory, where each
 * run notes the account it signed in as. */
const AGY_LOG_DIR = '.gemini/antigravity-cli';
const AGY_ACCOUNT = /(?:authenticated successfully as|applyAuthResult: email=)\s*([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;

/** Opens agy's cli.log as a regular file owned by e.uid without blocking.
 * agy maintains cli.log as a relative symlink into its own log/ directory
 * (cli.log -> log/cli-YYYYMMDD_HHMMSS.log); a symlink is followed only when
 * owned by e.uid and its resolved target stays strictly inside AGY_LOG_DIR. */
async function openAgyLog(e: UsageEnv): Promise<FileHandle | null> {
  const dir = posix.join(e.home, AGY_LOG_DIR);
  const p = posix.join(dir, 'cli.log');
  try {
    return await openRegular(p, { noFollow: true, uid: e.uid });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ELOOP' && code !== 'EMLINK') return null;
  }
  try {
    const lst = await lstat(p);
    if (!lst.isSymbolicLink() || (e.uid >= 0 && lst.uid !== e.uid)) return null;
    const [base, target] = await Promise.all([realpath(dir), realpath(p)]);
    if (!base || base === '/' || !target.startsWith(`${base}/`)) return null;
    return await openRegular(target, { noFollow: true, uid: e.uid });
  } catch {
    return null;
  }
}

/** The account agy last signed in as, from the end of its log (256 KiB),
 * falling back to the start (64 KiB) for long per-session rotated logs whose
 * startup OAuth line aged past the tail; "" when it does not say. */
async function agyEmail(e: UsageEnv): Promise<string> {
  const TAIL = 256 << 10;
  const HEAD = 64 << 10;
  const fh = await openAgyLog(e);
  if (!fh) return '';
  try {
    const st = await fh.stat();
    if (!st.isFile() || (e.uid >= 0 && st.uid !== e.uid)) return '';
    const scan = async (from: number, len: number): Promise<string> => {
      const b = Buffer.alloc(len);
      const { bytesRead } = await fh.read(b, 0, len, from);
      let last = '';
      for (const m of b.subarray(0, bytesRead).toString('utf8').matchAll(AGY_ACCOUNT)) last = m[1]!;
      return last;
    };
    const from = Math.max(st.size - TAIL, 0);
    const tailMatch = await scan(from, Math.min(st.size, TAIL));
    if (tailMatch || from === 0) return tailMatch;
    return await scan(0, Math.min(st.size, HEAD));
  } catch {
    return '';
  } finally {
    await fh.close();
  }
}

/** Reads agy's JSON output (its first JSON value after any text): agy
 * 1.5's command.data.groups of buckets, the language server's shape, or a
 * list of models with their remaining fraction or used percent. */
export function parseAgy(a: Account, out: string, now = 0): boolean {
  out = out.trim();
  const i = out.search(/[{[]/);
  if (i > 0) out = out.slice(i);
  let v: unknown;
  try {
    v = firstJSON(out);
  } catch {
    return false;
  }
  const windows = (a.windows ??= []);
  // agy 1.5: {status, response (a table), command: {name: "usage", data:
  // {groups: [{name, buckets: [{name, window: weekly|5h,
  // remaining_fraction, reset_time}]}]}}}.
  const cmdData = obj(obj(v).command).data;
  const groups = arr(obj(cmdData).groups);
  for (const g of groups) {
    const go = obj(g);
    const group = str(go.name);
    for (const b of arr(go.buckets)) {
      const bo = obj(b);
      let r = num(bo.remaining_fraction);
      if (r === undefined) {
        if (!bo.reset_time) continue;
        r = 0;
      }
      const winTok = str(bo.window).trim().toLowerCase();
      let kind = MODEL;
      let sec = 0;
      if (winTok === '5h' || winTok === '5_hour' || winTok === 'five_hour') [kind, sec] = [SESSION, 5 * 3600];
      else if (winTok === 'weekly' || winTok === '7d' || winTok === '1w') [kind, sec] = [WEEKLY, 7 * 86400];
      else if (winTok === 'monthly' || winTok === '30d') [kind, sec] = [MONTHLY, 30 * 86400];
      const label = kind === MODEL ? str(first(bo, 'name', 'id')) : group;
      const resetsAt = timeOf(bo.reset_time);
      if (sec === 0) sec = inferAntigravityWindowSec(label, resetsAt, now, bo);
      windows.push(win(kind, clampPct((1 - r) * 100), resetsAt, sec, label));
    }
  }
  if (windows.length) {
    const email = str(first(obj(cmdData), 'email', 'account')) || str(first(obj(v), 'email', 'account'));
    if (email) setAntigravityIdentity(a, email);
    if (!a.plan) a.plan = str(first(obj(cmdData), 'plan', 'planName', 'tier')) || str(first(obj(v), 'plan', 'planName', 'tier'));
    return true;
  }
  if (isObj(v)) {
    let m = v;
    const r = first(m, 'result', 'usage', 'data');
    if (isObj(r)) m = r;
    if (parseAntigravity(a, m, now) && windows.length) return true;
    const email = str(first(m, 'email', 'account'));
    if (email) setAntigravityIdentity(a, email);
    if (!a.plan) a.plan = str(first(m, 'plan', 'planName', 'tier'));
    v = first(m, 'models', 'quotas', 'limits');
  }
  for (const x of arr(v)) {
    const xo = obj(x);
    const label = str(first(xo, 'label', 'model', 'name', 'modelName'));
    let used: number;
    const rem = num(first(xo, 'remainingFraction', 'remaining_fraction'));
    const pct = num(first(xo, 'usedPercent', 'used_percent', 'usage_percent'));
    const remPct = num(first(xo, 'remainingPercent', 'remaining_percent'));
    if (rem !== undefined) used = (1 - rem) * 100;
    else if (pct !== undefined) used = pct;
    else if (remPct !== undefined) used = 100 - remPct;
    else continue;
    const resetsAt = timeOf(first(xo, 'resetTime', 'reset_time', 'resetsAt', 'resets_at'));
    const sec = inferAntigravityWindowSec(label, resetsAt, now, xo);
    windows.push(win(MODEL, clampPct(used), resetsAt, sec, label));
  }
  return windows.length > 0;
}

/** The first JSON value of s, as a decoder of a stream reads it: text may
 * follow an object or an array. */
function firstJSON(s: string): unknown {
  return JSON.parse(s.slice(0, jsonEnd(s)));
}

/** Where the object or array s starts with ends (past its closing
 * bracket); s's length when it does not. */
function jsonEnd(s: string): number {
  if (s[0] !== '{' && s[0] !== '[') return s.length;
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '\\') i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === '{' || c === '[') depth++;
    else if ((c === '}' || c === ']') && --depth === 0) return i + 1;
  }
  return s.length;
}
