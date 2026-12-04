// Direct detached helper process runner for `InternalTerminalCore` mode:
// runs background helpers (such as `chat-host`) detached in their own session
// without a fake 80x24 hidden terminal disguise, tracks PID/argv/start-time
// metadata in `<run>/helpers/<name>.json` (0600 in 0700 dir), and verifies
// process identity before re-spawning or signalling to prevent PID-reuse kills.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { Fail } from '#shared/lib/fail.ts';
import type { Logger } from '#shared/lib/log.ts';
import { hiddenEnv } from '../env.ts';
import { parentOf, startOf } from '../sys/proc.ts';
import { attachPtyHolder, discoverHolders, type DiscoveredHolder, type PtyHolderClient } from './holder.ts';

const KILL_TERM_WAIT_MS = 3000;
const KILL_FINAL_WAIT_MS = 1000;
const POLL_MS = 30;
const DARWIN_START_TOLERANCE_MS = 50;

export interface DetachedHelperOptions {
  /** Private instance runtime directory (`dirs.run`). */
  runDir: string;
  /** Working directory for the helper (`dirs.home`). */
  home: string;
  /** Agent environment (filtered through `hiddenEnv`). */
  environ: Record<string, string>;
  logger: Logger;
  signal?: AbortSignal;
}

export interface DetachedHelperRecord {
  name: string;
  pid: number;
  argv: string[];
  started_ms: number;
  proc_start: number | null;
  proc_name: string | null;
}

const notHelper = () => new Fail('not_helper', 409, 'the process of the name is not the helper');

/** Validates a helper name so metadata files stay strictly inside `<run>/helpers/`. */
function validHelperName(name: string): boolean {
  return name.length > 0 && name.length <= 128 && /^[A-Za-z0-9._-]+$/.test(name) && name !== '.' && name !== '..';
}

export function helperMetaPath(runDir: string, name: string): string {
  if (!validHelperName(name)) {
    throw new Fail('bad_params', 400, `invalid helper name ${JSON.stringify(name)}`);
  }
  return join(runDir, 'helpers', `${name}.json`);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM belongs to another user, never our helper.
    return (e as NodeJS.ErrnoException).code === 'EPERM' ? false : false;
  }
}

/** Kernel-level process start stamp: macOS `kinfo_proc` ms, Linux `/proc/<pid>/stat` field 22 ticks. */
function procStartStamp(pid: number): number | null {
  try {
    if (process.platform === 'darwin') {
      return startOf(pid);
    }
    if (process.platform === 'linux') {
      const s = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const close = s.lastIndexOf(')');
      if (close < 0) return null;
      const fields = s
        .slice(close + 1)
        .trim()
        .split(/\s+/);
      const ticks = Number(fields[19]);
      return Number.isFinite(ticks) && ticks >= 0 ? ticks : null;
    }
  } catch {
    return null;
  }
  return null;
}

/** Linux `/proc/<pid>/cmdline` argv array; null on non-Linux or if unreadable. */
function linuxArgvOf(pid: number): string[] | null {
  if (process.platform !== 'linux') return null;
  try {
    const raw = readFileSync(`/proc/${pid}/cmdline`);
    if (raw.length === 0) return null;
    const parts = raw.toString('utf8').split('\0');
    while (parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
    return parts.length > 0 ? parts : null;
  } catch {
    return null;
  }
}

/** Whether `recorded` argv matches `expected` argv (allowing `argv[0]` to be an older build path). */
function sameHelperArgv(recorded: readonly string[], expected: readonly string[]): boolean {
  return recorded.length === expected.length && expected.length > 0 && recorded.slice(1).every((x, i) => x === expected[i + 1]);
}

type VerifyResult = 'match' | 'other_helper' | 'stale';

/** Verifies whether `rec` still refers to the exact live process it recorded
 * (refusing reused PIDs safely!) and whether its argv matches `expectedArgv`. */
function verifyRecord(rec: DetachedHelperRecord, expectedArgv: readonly string[]): VerifyResult {
  if (!isPidAlive(rec.pid)) return 'stale';

  // Verify kernel process identity to guard against PID reuse.
  const curInfo = parentOf(rec.pid);
  if (!curInfo) return 'stale';

  if (rec.proc_start !== null) {
    const curStart = procStartStamp(rec.pid);
    if (curStart === null) return 'stale';
    const tol = process.platform === 'darwin' ? DARWIN_START_TOLERANCE_MS : 0;
    if (Math.abs(curStart - rec.proc_start) > tol) return 'stale';
  } else if (rec.proc_name && curInfo.name && rec.proc_name !== curInfo.name) {
    return 'stale';
  }

  const liveArgv = linuxArgvOf(rec.pid);
  if (liveArgv) {
    if (!sameHelperArgv(liveArgv, rec.argv)) return 'stale';
    return sameHelperArgv(liveArgv, expectedArgv) ? 'match' : 'other_helper';
  }

  // On macOS/other POSIX, `(pid, proc_start, proc_name)` verified the process is
  // the exact one recorded in our private 0600 metadata file.
  if (rec.proc_start === null && rec.proc_name === null) {
    // Fallback when kernel proc inspection is unavailable: check comm basename best-effort.
    const wantBase = basename(rec.argv[0] ?? '').slice(0, 15);
    if (wantBase && curInfo.name && !curInfo.name.startsWith(wantBase.slice(0, 15))) return 'stale';
  }
  return sameHelperArgv(rec.argv, expectedArgv) ? 'match' : 'other_helper';
}

async function readRecord(path: string): Promise<DetachedHelperRecord | null> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
  try {
    const obj = JSON.parse(raw) as Partial<DetachedHelperRecord>;
    if (
      !obj ||
      typeof obj !== 'object' ||
      typeof obj.name !== 'string' ||
      typeof obj.pid !== 'number' ||
      !Array.isArray(obj.argv) ||
      !obj.argv.every((a) => typeof a === 'string')
    ) {
      return null;
    }
    return {
      name: obj.name,
      pid: obj.pid,
      argv: obj.argv,
      started_ms: typeof obj.started_ms === 'number' ? obj.started_ms : 0,
      proc_start: typeof obj.proc_start === 'number' ? obj.proc_start : null,
      proc_name: typeof obj.proc_name === 'string' ? obj.proc_name : null,
    };
  } catch {
    return null;
  }
}

async function writeRecordAtomic(path: string, rec: DetachedHelperRecord): Promise<void> {
  const dir = join(path, '..');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.${rec.name}-${process.pid}-${randomUUID()}.tmp`);
  try {
    await writeFile(tmp, JSON.stringify(rec) + '\n', { mode: 0o600, flag: 'wx' });
    await chmod(tmp, 0o600);
    await rename(tmp, path);
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

function sendSignal(pid: number, sig: NodeJS.Signals): void {
  try {
    // Detached child is a session & process group leader (`setsid`).
    process.kill(-pid, sig);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') {
      try {
        process.kill(pid, sig);
      } catch {
        // already exited
      }
    }
  }
}

async function waitForExit(
  rec: DetachedHelperRecord,
  expectedArgv: readonly string[],
  maxMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const deadline = Date.now() + maxMs;
  for (;;) {
    if (verifyRecord(rec, expectedArgv) === 'stale') return true;
    if (Date.now() >= deadline || signal?.aborted) return false;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

/** Spawns `argv` detached in its own session (`setsid`, `stdio: 'ignore'`,
 * `hiddenEnv`), recording its PID/argv/start-time in `<run>/helpers/<name>.json`
 * (mode `0600`). Idempotent when a verified matching helper is already running. */
export async function runDetachedHelper(name: string, argv: string[], opts: DetachedHelperOptions): Promise<void> {
  if (argv.length === 0 || !argv[0]) {
    throw new Fail('bad_params', 400, 'detached helper requires a non-empty argv');
  }
  opts.signal?.throwIfAborted();

  const metaPath = helperMetaPath(opts.runDir, name);
  const existing = await readRecord(metaPath);
  if (existing) {
    const verdict = verifyRecord(existing, argv);
    if (verdict === 'match') return;
    if (verdict === 'other_helper') throw notHelper();
    await rm(metaPath, { force: true }).catch(() => {});
  }

  const env = hiddenEnv(opts.environ);
  const child = spawn(argv[0], argv.slice(1), {
    cwd: opts.home,
    env,
    detached: true,
    stdio: 'ignore',
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      cleanup();
      reject(new Error(`detached helper ${name}: ${err.message}`));
    };
    const onSpawn = () => {
      cleanup();
      resolve();
    };
    const cleanup = () => {
      child.off('error', onError);
      child.off('spawn', onSpawn);
    };
    child.once('error', onError);
    child.once('spawn', onSpawn);
  });

  const pid = child.pid;
  child.unref();
  if (!pid || pid <= 0) {
    throw new Error(`detached helper ${name}: spawned without a valid pid`);
  }

  const rec: DetachedHelperRecord = {
    name,
    pid,
    argv: [...argv],
    started_ms: Date.now(),
    proc_start: procStartStamp(pid),
    proc_name: parentOf(pid)?.name ?? null,
  };
  await writeRecordAtomic(metaPath, rec);
  opts.logger(`started ${name} as a detached helper (pid ${pid})`);
}

/** Checks or terminates a detached helper recorded at `<run>/helpers/<name>.json`.
 * Safely refuses to kill if the PID was reused by an unrelated process.
 * Returns `true` if a verified matching helper existed (and was killed when `kill`
 * is true), `false` if none is running, or throws `Fail('not_helper')` if the
 * verified process belongs to another argv. */
export async function killDetachedHelper(name: string, argv: string[], kill: boolean, opts: DetachedHelperOptions): Promise<boolean> {
  opts.signal?.throwIfAborted();
  const metaPath = helperMetaPath(opts.runDir, name);
  const rec = await readRecord(metaPath);
  if (!rec) return false;

  const verdict = verifyRecord(rec, argv);
  if (verdict === 'stale') {
    await rm(metaPath, { force: true }).catch(() => {});
    return false;
  }
  if (verdict === 'other_helper') throw notHelper();
  if (!kill) return true;

  sendSignal(rec.pid, 'SIGTERM');
  const exited = await waitForExit(rec, argv, KILL_TERM_WAIT_MS, opts.signal);
  if (!exited && verifyRecord(rec, argv) === 'match') {
    sendSignal(rec.pid, 'SIGKILL');
    await waitForExit(rec, argv, KILL_FINAL_WAIT_MS, opts.signal);
  }
  if (verifyRecord(rec, argv) === 'match') {
    throw new Error(`detached helper ${name} (pid ${rec.pid}) did not end`);
  }
  await rm(metaPath, { force: true }).catch(() => {});
  return true;
}

/** Runs a bounded one-shot command for `machine.exec` (e.g. macOS privacy probes). */
export function execMachineCommand(
  argv: readonly string[],
  cwd: string,
  timeoutSec: number,
): Promise<{ code: number | null; stdout: string; stderr: string; timed_out: boolean }> {
  const ms = Math.max(1, Math.min(60, timeoutSec || 10)) * 1000;
  return new Promise((resolve) => {
    const child = spawn(argv[0]!, argv.slice(1), { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // gone
      }
    }, ms);
    timer.unref?.();
    child.stdout.on('data', (c: Buffer) => out.push(c));
    child.stderr.on('data', (c: Buffer) => err.push(c));
    child.once('error', () => {
      clearTimeout(timer);
      resolve({ code: null, stdout: '', stderr: '', timed_out: false });
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({
        code: timedOut ? null : code,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        timed_out: timedOut,
      });
    });
  });
}

/** Discovers all live `pty-holder` sockets in `ptyDir` and attaches to each. */
export async function discoverAndAttachHolders(
  ptyDir: string,
  logger: Logger,
): Promise<Array<{ discovered: DiscoveredHolder; client: PtyHolderClient }>> {
  const found = await discoverHolders(ptyDir, { pruneStale: true });
  const attached: Array<{ discovered: DiscoveredHolder; client: PtyHolderClient }> = [];
  for (const discovered of found) {
    try {
      const client = await attachPtyHolder(discovered.sockPath, { timeoutMs: 3000 });
      attached.push({ discovered, client });
    } catch (e) {
      logger(`termcore: adopt ${discovered.addr}: ${(e as Error).message}`);
    }
  }
  return attached;
}

/** Stops live `pty-holder` clients plus any orphaned holders remaining under `ptyDir`. */
export async function stopHoldersAndOrphans(holders: readonly PtyHolderClient[], ptyDir: string): Promise<void> {
  await Promise.allSettled(holders.map((h) => h.stop()));
  const leftovers = await discoverHolders(ptyDir, { pruneStale: true }).catch(() => []);
  await Promise.allSettled(
    leftovers.map(async (d) => {
      try {
        await (await attachPtyHolder(d.sockPath, { timeoutMs: 1000 })).stop();
      } catch {
        // already gone
      }
    }),
  );
}
