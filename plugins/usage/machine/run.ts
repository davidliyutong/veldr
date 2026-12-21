// The programs the limits run (security for Claude's keychain item, ps and
// lsof for Antigravity's language server, agy; Grok's CLI, talked to):
// asynchronously, in a process group of their own that is killed when the
// run times out or its request ends and again once the program exited, so
// nothing it started (agy's helpers) outlives it; at most MAX_OUTPUT of
// their output is kept. Each runs in a private directory of its own where
// open and xdg-open fail, first on its PATH and named by BROWSER: a CLI
// that would start a sign-in in the browser (agy or Grok's, signed out)
// cannot, so no poll opens one. Where the system's temporary directory
// cannot run programs (a noexec mount), the lookup would pass them over for
// the system's own: a CLI that may start a sign-in (signIn) then does not
// run at all. The directory goes once the run ended (one a crash left goes
// with the system's temporary files).
//
// node:child_process rather than execa: the group must be killed after the
// program exited too, and the run must not wait for a helper left in the
// background that holds the output.
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { posix } from 'node:path';
import { Readable, Writable } from 'node:stream';

/** Bounds what a program's output is kept of. */
export const MAX_OUTPUT = 4 << 20;
/** How long a run waits, after the program exited, for its output to
 * close (a helper left in the background may hold it). */
const WAIT_DELAY = 2000;

/** What a program printed, and whether it exited with 0. */
export interface Ran {
  out: string;
  ok: boolean;
}

function killGroup(pid: number | undefined): void {
  if (!pid || pid <= 0) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // gone
  }
}

/** How a run is guarded. */
interface RunOptions {
  env: Record<string, string>;
  ms: number;
  signal?: AbortSignal;
  /** The program may start a sign-in in the browser: it runs only where
   * opening one fails. */
  signIn?: boolean;
}

/** A program that may start a sign-in was not run: its guard could not be. */
export class UnguardedError extends Error {
  constructor() {
    super('usage: the temporary directory cannot run programs');
    this.name = 'UnguardedError';
  }
}

/** The private directory of one run, the environment that puts its
 * failing open and xdg-open first, and its removal; for a program that may
 * start a sign-in, only when they can run. */
async function guard(o: RunOptions): Promise<{ dir: string; env: Record<string, string>; remove: () => Promise<void> }> {
  const dir = await mkdtemp(posix.join(tmpdir(), 'usage-run-'));
  const remove = () => rm(dir, { recursive: true, force: true });
  const fakes = ['open', 'xdg-open'].map((name) => posix.join(dir, name));
  await Promise.all(fakes.map((p) => writeFile(p, '#!/bin/sh\nexit 1\n', { mode: 0o700 })));
  if (
    o.signIn &&
    !(
      await Promise.all(
        fakes.map((p) =>
          access(p, constants.X_OK).then(
            () => true,
            () => false,
          ),
        ),
      )
    ).every(Boolean)
  ) {
    await remove();
    throw new UnguardedError();
  }
  return { dir, env: { ...o.env, PATH: o.env.PATH ? `${dir}:${o.env.PATH}` : dir, BROWSER: fakes[0]! }, remove };
}

/** Runs file with args and env (nothing else of the agent's), its
 * standard input empty and its errors dropped, for at most ms, in a
 * guarded directory. Fails only when the program cannot be started (or
 * guarded, with signIn). */
export async function run(file: string, args: string[], o: RunOptions): Promise<Ran> {
  if (o.signal?.aborted) return { out: '', ok: false };
  const g = await guard(o);
  try {
    return await spawned(file, args, { ...o, env: g.env }, g.dir);
  } finally {
    await g.remove();
  }
}

function spawned(
  file: string,
  args: string[],
  o: { env: Record<string, string>; ms: number; signal?: AbortSignal },
  cwd: string,
): Promise<Ran> {
  return new Promise((resolve, reject) => {
    if (o.signal?.aborted) return resolve({ out: '', ok: false });
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(file, args, { cwd, env: o.env, stdio: ['ignore', 'pipe', 'ignore'], detached: true });
    } catch (e) {
      return reject(e as Error);
    }
    const parts: Buffer[] = [];
    let n = 0;
    let code: number | null = null;
    let exited = false;
    let finished = false;
    let late: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(late);
      o.signal?.removeEventListener('abort', stop);
      killGroup(child.pid);
      child.stdout?.destroy();
      resolve({ out: Buffer.concat(parts).toString('utf8'), ok: exited && code === 0 });
    };
    const stop = () => {
      killGroup(child.pid);
      finish();
    };
    const timer = setTimeout(stop, o.ms);
    o.signal?.addEventListener('abort', stop, { once: true });
    child.stdout?.on('data', (d: Buffer) => {
      if (n < MAX_OUTPUT) parts.push(d.subarray(0, MAX_OUTPUT - n));
      n += d.length;
    });
    child.stdout?.on('close', () => {
      if (exited) finish();
    });
    child.on('error', (e) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      o.signal?.removeEventListener('abort', stop);
      reject(e);
    });
    child.on('exit', (c) => {
      exited = true;
      code = c;
      // Whatever it left in its group goes now.
      killGroup(child.pid);
      if (child.stdout?.closed ?? true) finish();
      else late = setTimeout(finish, WAIT_DELAY);
    });
  });
}

/** A program's standard input and output, as talk gives them. */
export interface Pipes {
  stdin: WritableStream<Uint8Array>;
  stdout: ReadableStream<Uint8Array>;
}

/** Starts file with args and env (nothing else of the agent's) as run
 * does, in a guarded directory, its errors dropped, and hands its standard
 * input and output to f with a signal that ends after ms or with o.signal.
 * Its group is killed once f settled, when the signal ends and once the
 * program exited. Fails when the program cannot be started (or guarded,
 * with signIn), else as f does. */
export async function talk<T>(
  file: string,
  args: string[],
  o: RunOptions,
  f: (pipes: Pipes, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const signal = AbortSignal.any([AbortSignal.timeout(o.ms), ...(o.signal ? [o.signal] : [])]);
  signal.throwIfAborted();
  const g = await guard(o);
  const child = spawn(file, args, { cwd: g.dir, env: g.env, stdio: ['pipe', 'pipe', 'ignore'], detached: true });
  // A write after the program ended is no failure of the caller's.
  child.stdin?.on('error', () => {});
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
  } catch (e) {
    await g.remove();
    throw e;
  }
  const stop = () => killGroup(child.pid);
  signal.addEventListener('abort', stop, { once: true });
  child.once('exit', stop);
  try {
    return await f(
      {
        stdin: Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>,
        stdout: Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>,
      },
      signal,
    );
  } finally {
    signal.removeEventListener('abort', stop);
    stop();
    child.stdin?.destroy();
    child.stdout?.destroy();
    await g.remove();
  }
}
