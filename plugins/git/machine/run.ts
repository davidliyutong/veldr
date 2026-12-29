// Runs of git for the Git feature's machine side: the git executable with
// an argument vector built by the machine side (no shell, no option from
// the request), in a session of its own (no controlling terminal, nothing
// can prompt, a process group to kill), with an environment that never
// points git at another repository, configuration or program and never
// asks for credentials or an editor. Each run has a timeout after which its
// process group is killed, and its output is bounded (kept, or passed on as
// git prints it to a sink that holds git back while it is full); at most
// MAX_RUNS run at once on a machine. Reads run no file system monitor and start no
// maintenance.
//
// The process is spawned with node:child_process rather than execa: a run
// must outlive neither its timeout nor a program a hook left in the
// background holding its output, and execa's result waits for the output
// to close; here git's exit ends the run once the output closed or, at the
// latest, WAIT_DELAY after it.
import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import type { Writable } from 'node:stream';
import { lookPathSync } from '../../../backend/shared/host/path.ts';
import { Fail } from '../../../backend/shared/lib/fail.ts';

/** How long a run may take, and how long it waits for a free slot. */
export interface GitTiming {
  /** A read. */
  readMs: number;
  /** A fetch, pull, push, a commit (hooks run) and the other changes. */
  changeMs: number;
  /** A run that finds no free slot within this long fails with busy. */
  slotWaitMs: number;
  /** How long a run waits, after git exited, for its output to close: a
   * program a hook left in the background may hold it. */
  waitDelayMs: number;
  /** How long a summaries read may take for all its repositories: those
   * not counted by then fail with timeout (within the hub's READ_MS). */
  summariesMs: number;
  /** A file's bytes sent on as git prints them (raw): as fast as the hub
   * takes them, a large file over a slow link. */
  rawMs: number;
}

export const GIT_TIMING: GitTiming = {
  readMs: 15_000,
  changeMs: 120_000,
  slotWaitMs: 3000,
  waitDelayMs: 2000,
  summariesMs: 20_000,
  rawMs: 120_000,
};

/** Bounds what a run of git may print. */
export const MAX_OUTPUT = 32 << 20;
/** Bounds what of git's errors a run keeps. */
const MAX_ERRORS = 64 << 10;
/** The runs of git at once on a machine. */
export const MAX_RUNS = 8;

/** Allows an interactive caller (SSH askpass prompt wait) to pause and resume
 * git's execution timeout without disabling external abort cancellation. */
export class TimeoutGate {
  private depth = 0;
  private readonly listeners = new Set<(paused: boolean) => void>();

  get isPaused(): boolean {
    return this.depth > 0;
  }

  pause(): void {
    if (++this.depth === 1) for (const fn of this.listeners) fn(true);
  }

  resume(): void {
    if (this.depth === 0) return;
    if (--this.depth === 0) for (const fn of this.listeners) fn(false);
  }

  subscribe(fn: (paused: boolean) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}

/** One run of git. */
export interface Run {
  args: string[];
  stdin?: string;
  /** The run's timeout; the read or change timeout by default. */
  timeoutMs?: number;
  /** Bounds the output; over it the run fails with too_large, or with
   * keep git is killed and what it printed so far is the result (cut). */
  limit?: number;
  keep?: boolean;
  /** Exit codes that are not failures (diff's 1). */
  ok?: number[];
  /** Internal override for GIT_INDEX_FILE (used only by machine-side index CAS, never from requests). */
  indexFile?: string;
  /** Internal environment overrides (used only by machine-side SSH askpass, never from requests). */
  extraEnv?: Record<string, string>;
  /** Pauses git's execution timeout while waiting on an interactive SSH prompt. */
  pauseTimeout?: TimeoutGate;
  /** Takes the output as git prints it instead of keeping it (a file's
   * bytes sent on to the hub, raw): git waits while the sink is full (its
   * write said false) until it drains. limit bounds what it is given. */
  sink?: Writable;
}

/** What a run printed; cut: the output stopped at the run's limit. */
export interface Result {
  out: Buffer;
  err: Buffer;
  code: number;
  cut: boolean;
}

/** The options of every run: no colors, pager or signatures; no
 * maintenance detached into the background (an automatic gc a change
 * starts runs in the run's process group, under its timeout). */
const BASE_CONFIG = [
  '-c',
  'core.quotePath=false',
  '-c',
  'color.ui=false',
  '-c',
  'log.showSignature=false',
  '-c',
  'gc.autoDetach=false',
  '-c',
  'maintenance.autoDetach=false',
];

/** The options of reads: no file system monitor (a hook or daemon of the
 * repository's configuration), no untracked cache, no maintenance. */
const READ_CONFIG = ['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-c', 'maintenance.auto=false', '-c', 'gc.auto=0'];

/** The variables of git's own (GIT_*) a run keeps: how ssh is run and who
 * authors and commits. Every other GIT_* variable is dropped (GIT_DIR,
 * GIT_CONFIG_*, GIT_ATTR_SOURCE, GIT_EXEC_PATH, GIT_TRACE*, the pathspec
 * modes…: they would point git at another repository, configuration or
 * program, write files elsewhere, or change how hooks read pathspecs), and
 * so are the askpass programs and the locale; the run sets its own. */
const KEPT = new Set(['GIT_SSH', 'GIT_SSH_COMMAND', 'GIT_SSH_VARIANT']);
const KEPT_PREFIXES = ['GIT_AUTHOR_', 'GIT_COMMITTER_'];
const DROPPED = new Set(['SSH_ASKPASS', 'SSH_ASKPASS_PROMPT', 'DISPLAY', 'LC_ALL', 'LANG', 'LANGUAGE']);

/** Whether the variable k of the agent's environment is passed to git. */
export function keepVar(k: string): boolean {
  if (DROPPED.has(k)) return false;
  if (!k.startsWith('GIT_') || KEPT.has(k)) return true;
  return KEPT_PREFIXES.some((p) => k.startsWith(p));
}

/** The environment of a run of git, from the agent's. GIT_ASKPASS is set to
 * the empty string unconditionally so Git never falls back to SSH_ASKPASS for
 * HTTP/HTTPS credential prompts (hitting GIT_TERMINAL_PROMPT=0 instead), while
 * OpenSSH still uses SSH_ASKPASS when extraEnv enables interactive SSH auth. */
export function gitEnv(base: Record<string, string>, read: boolean, extraEnv?: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (keepVar(k)) env[k] = v;
  Object.assign(env, {
    LC_ALL: 'C',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '',
    GIT_PAGER: 'cat',
    GIT_EDITOR: 'true',
    GIT_SEQUENCE_EDITOR: 'true',
    GIT_MERGE_AUTOEDIT: 'no',
    // ssh has no terminal to ask on (a session of its own) and no askpass.
    SSH_ASKPASS_REQUIRE: 'never',
  });
  if (read) env.GIT_OPTIONAL_LOCKS = '0';
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) env[k] = v;
    env.GIT_ASKPASS = '';
  }
  return env;
}

/** The git executable in PATH; null when there is none. */
export function findGit(path = process.env.PATH ?? ''): string | null {
  return lookPathSync('git', path);
}

/** A semaphore of slots, each taken for one run. */
export class Slots {
  private free: number;
  private readonly waiters: Array<() => void> = [];
  readonly size: number;

  constructor(n: number) {
    this.size = n;
    this.free = n;
  }

  /** The slots taken. */
  get taken(): number {
    return this.size - this.free;
  }

  /** Takes a slot within waitMs (busy otherwise), until signal ends
   * (cancelled); the slot's release. */
  take(waitMs: number, signal: AbortSignal, what: string): Promise<() => void> {
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const next = this.waiters.shift();
      if (next) next();
      else this.free++;
    };
    if (signal.aborted) return Promise.reject(cancelled(what, signal));
    if (this.free > 0) {
      this.free--;
      return Promise.resolve(release);
    }
    return new Promise((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
      };
      const grant = () => {
        done();
        resolve(release);
      };
      const drop = () => {
        const i = this.waiters.indexOf(grant);
        if (i >= 0) this.waiters.splice(i, 1);
        done();
      };
      const timer = setTimeout(() => {
        drop();
        reject(new Fail('busy', 503, `${this.size} runs of git are in progress`));
      }, waitMs);
      const onAbort = () => {
        drop();
        reject(cancelled(what, signal));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.waiters.push(grant);
    });
  }
}

/** Why a run stopped early: its own timeout, or the request's end. */
const TIMED_OUT = Symbol('timeout');

function cancelled(what: string, signal: AbortSignal): Fail {
  return signal.reason === TIMED_OUT ? new Fail('timeout', 504, `${what} took too long`) : new Fail('cancelled', 400, `${what}: cancelled`);
}

/** git's refusal to pull into a branch that diverged from its upstream when
 * no pull.rebase or pull.ff says how. */
const DIVERGED = /reconcile divergent branches/i;
const AUTH_FAILURE =
  /terminal prompts disabled|could not read (username|password)|authentication failed|permission denied \([^)]*(?:publickey|password|keyboard-interactive|gssapi)|too many authentication failures|enter passphrase for |bad passphrase|load key [^:\n]+: (?:error in libcrypto|invalid format|permission denied|bad permissions)|sign_and_send_pubkey: signing failed|remote host identification has changed|host key verification failed|no mutual signature algorithm|askpass|invalid username or password|access denied|HTTP Basic: Access denied/i;

const PRIORITY_ERROR_LINE =
  /permission denied|fatal:|error:|host key|load key|sign_and_send_pubkey|remote host identification|too many authentication failures|no mutual signature algorithm|bad passphrase|enter passphrase|! \[rejected\]/i;

/** Bounds the display detail passed to Fail (matches MAX_EXTERNAL_TEXT = 500)
 * while keeping meaningful tail/error lines when git printed verbose progress
 * or SSH banners before the failure. */
export function extractErrorDetail(raw: string, maxChars = 500): string {
  const singleLine = raw.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= maxChars) return raw;
  const lines = raw
    .split('\n')
    .map((line) => {
      const cr = line.lastIndexOf('\r');
      return (cr >= 0 ? line.slice(cr + 1) : line).replace(/\s+/g, ' ').trim();
    })
    .filter(Boolean);
  if (!lines.length) return raw;
  const prioritized = lines.filter((l) => PRIORITY_ERROR_LINE.test(l));
  const pool = prioritized.length > 0 ? prioritized : lines;
  const picked: string[] = [];
  let len = 0;
  for (let i = pool.length - 1; i >= 0; i--) {
    const line = pool[i]!;
    const added = picked.length > 0 ? line.length + 1 : line.length;
    if (picked.length > 0 && len + added > maxChars) break;
    picked.push(line);
    len += added;
    if (len >= maxChars) break;
  }
  picked.reverse();
  const joined = picked.join(' ');
  if (joined.length <= maxChars) return joined;
  return '…' + joined.slice(-(maxChars - 1));
}

/** The failure of a run of git that exited otherwise than its run allows:
 * not_a_repo, auth_required, conflicts, diverged, or git_failed, with what
 * git said as the detail where the UI's text cannot say it (a refused
 * sign-in, the conflicts, any other refusal). */
export function classify(sub: string, res: Pick<Result, 'out' | 'err'>): Fail {
  let raw = res.err.toString('utf8').trim();
  if (raw === '') raw = res.out.toString('utf8').trim();
  const msg = raw.length > 4000 ? raw.slice(0, 4000) + '…' : raw;
  const out = res.out.toString('utf8');
  if (raw.includes('not a git repository')) return new Fail('not_a_repo', 400, msg);
  if (AUTH_FAILURE.test(raw)) return new Fail('auth_required', 400, msg, { detail: extractErrorDetail(raw) });
  if (out.includes('CONFLICT') || raw.includes('CONFLICT') || raw.includes('could not apply')) {
    const said = conflictLines(`${out}\n${raw}`);
    return new Fail('conflicts', 409, `${out}\n${msg}`.trim(), { detail: said || extractErrorDetail(raw) });
  }
  if (DIVERGED.test(raw)) return new Fail('diverged', 409, msg);
  return new Fail('git_failed', 400, `git ${sub}: ${msg}`, { detail: extractErrorDetail(raw) });
}

/** git's lines that name a conflict ("CONFLICT (content): Merge conflict
 * in a.txt", "could not apply 1a2b3c… subject"), which say more in the
 * detail's bound than the output around them. */
function conflictLines(text: string): string {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('CONFLICT') || l.startsWith('error: could not apply') || l.startsWith('could not apply'))
    .join('; ');
}

export interface RunnerOptions {
  timing: GitTiming;
  /** The git executable; null when there is none. */
  git: () => string | null;
  slots: Slots;
}

/** Runs git in dir (read: a read's options and environment) with the
 * agent's environment env, until the run's timeout or signal. */
export async function execGit(
  o: RunnerOptions,
  env: Record<string, string>,
  dir: string,
  read: boolean,
  rn: Run,
  signal: AbortSignal,
): Promise<Result> {
  const sub = rn.args[0] ?? '';
  const what = `git ${sub}`;
  const bin = o.git();
  if (!bin) throw new Fail('git_missing', 503, 'git is not installed');
  const timeoutMs = rn.timeoutMs ?? o.timing.readMs;
  const limit = rn.limit ?? MAX_OUTPUT;
  const ac = new AbortController();
  let remainingMs = timeoutMs;
  let startedAt = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const armTimer = () => {
    if (ac.signal.aborted || timer !== undefined) return;
    startedAt = Date.now();
    timer = setTimeout(() => ac.abort(TIMED_OUT), remainingMs);
  };
  const pauseTimer = () => {
    if (timer === undefined) return;
    clearTimeout(timer);
    timer = undefined;
    remainingMs = Math.max(1, remainingMs - (Date.now() - startedAt));
  };
  if (!rn.pauseTimeout?.isPaused) armTimer();
  const unsubPause = rn.pauseTimeout?.subscribe((paused) => {
    if (paused) pauseTimer();
    else armTimer();
  });
  const onAbort = () => ac.abort(signal.reason);
  if (signal.aborted) onAbort();
  signal.addEventListener('abort', onAbort, { once: true });
  let release: (() => void) | undefined;
  try {
    release = await o.slots.take(o.timing.slotWaitMs, ac.signal, what);
    const childEnv = gitEnv(env, read, rn.extraEnv);
    if (rn.indexFile) childEnv.GIT_INDEX_FILE = rn.indexFile;
    return await spawnGit(bin, dir, read, rn, limit, childEnv, ac.signal, o.timing.waitDelayMs, what);
  } finally {
    release?.();
    unsubPause?.();
    if (timer !== undefined) clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
}

/** The failure of a run that did not start: git_missing when the
 * executable is gone, not_found when the directory is, failed otherwise
 * (an argument list over the system's limit, no memory). */
function startError(bin: string, dir: string, e: unknown): Fail {
  if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') {
    try {
      statSync(bin);
    } catch {
      return new Fail('git_missing', 503, (e as Error).message);
    }
    try {
      statSync(dir);
    } catch (se) {
      return new Fail('not_found', 404, `${dir}: ${(se as Error).message}`);
    }
  }
  return new Fail('failed', 500, 'git did not start', { detail: String((e as Error)?.message ?? e) });
}

function spawnGit(
  bin: string,
  dir: string,
  read: boolean,
  rn: Run,
  limit: number,
  env: Record<string, string>,
  signal: AbortSignal,
  waitDelayMs: number,
  what: string,
): Promise<Result> {
  const args = ['-C', dir, ...BASE_CONFIG, ...(read ? READ_CONFIG : []), '--no-pager', ...rn.args];
  return new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(bin, args, { cwd: dir, env, detached: true, stdio: [rn.stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    } catch (e) {
      return reject(startError(bin, dir, e));
    }
    const out: Buffer[] = [];
    let outLen = 0;
    const err: Buffer[] = [];
    let errLen = 0;
    let over = false;
    let exit: { code: number } | null = null;
    let closed = false;
    let settled = false;
    let delay: ReturnType<typeof setTimeout> | undefined;
    const killGroup = () => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // gone
      }
    };
    const onAbort = () => {
      killGroup();
      // Held back by a sink no one reads any more: what git printed is
      // dropped, so the run ends now.
      if (rn.sink) child.stdout?.destroy();
    };
    signal.addEventListener('abort', onAbort, { once: true });
    const settle = () => {
      if (settled || !exit) return;
      settled = true;
      clearTimeout(delay);
      signal.removeEventListener('abort', onAbort);
      // What still holds the pipes (a hook's background job) is the
      // user's and keeps running; the run no longer reads them.
      child.stdout?.destroy();
      child.stderr?.destroy();
      const res: Result = { out: Buffer.concat(out), err: Buffer.concat(err), code: exit.code, cut: false };
      if (over) {
        if (rn.keep) resolve({ out: res.out, err: Buffer.alloc(0), code: 0, cut: true });
        else reject(new Fail('too_large', 400, `${what} printed more than ${limit} bytes`));
        return;
      }
      if (signal.aborted) return reject(cancelled(what, signal));
      if (res.code === 0 || rn.ok?.includes(res.code)) return resolve(res);
      reject(classify(rn.args[0] ?? '', res));
    };
    const take = (b: Buffer) => {
      if (!rn.sink) return void out.push(b);
      if (rn.sink.write(b)) return;
      // Full: git waits (its pipe fills) until the sink drains.
      child.stdout!.pause();
      rn.sink.once('drain', () => child.stdout?.resume());
    };
    child.stdout!.on('data', (b: Buffer) => {
      if (over) return;
      if (outLen + b.length > limit) {
        // What fits is kept: a run with keep returns the first limit bytes.
        take(b.subarray(0, limit - outLen));
        outLen = limit;
        over = true;
        killGroup();
        return;
      }
      take(b);
      outLen += b.length;
    });
    child.stderr!.on('data', (b: Buffer) => {
      if (errLen >= MAX_ERRORS) return;
      const part = b.subarray(0, MAX_ERRORS - errLen);
      err.push(part);
      errLen += part.length;
    });
    child.stdout!.on('error', () => {});
    child.stderr!.on('error', () => {});
    child.once('error', (e) => {
      if (exit) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      reject(startError(bin, dir, e));
    });
    child.once('exit', (code) => {
      exit = { code: code ?? -1 };
      if (closed) settle();
      else delay = setTimeout(settle, waitDelayMs);
    });
    child.once('close', () => {
      closed = true;
      settle();
    });
    if (rn.stdin !== undefined) {
      child.stdin!.on('error', () => {}); // git may exit without reading it
      child.stdin!.end(rn.stdin);
    }
    if (signal.aborted) killGroup();
  });
}
