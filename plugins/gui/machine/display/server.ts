// Virtual display server lifecycle: probing, client ownership check,
// graceful stop, Xwayland+compositor/Xvfb launch and DRI3 verification.
import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, constants, openSync } from 'node:fs';
import { readFile, rm, utimes } from 'node:fs/promises';
import { posix } from 'node:path';
import type { Logger } from '../../../../backend/shared/lib/log.ts';
import { GUIDisplay } from '../../../../backend/shared/proto/agentproto/index.ts';
import { socketPair } from '../../../../backend/machine/sys/proc.ts';
import { lastLine, runHelper } from '../helper.ts';
import { lastN, run } from '../run.ts';
import { HEIGHT, IDLE_SECONDS, WIDTH, type GPUDisplay, type State } from './types.ts';
import { lockPid, ownClient, pidExists } from './xauth.ts';

export interface ServerHost {
  readonly home: string;
  readonly host: string;
  environ(): Record<string, string>;
  logger: Logger;
  helper(): Promise<string>;
  root(): string;
  serverAuthPath(): string;
  xSocket(n: number): string;
  xLock(n: number): string;
  readState(): Promise<State>;
  writeState(st: State): Promise<void>;
  running(n: number): Promise<boolean>;
  newCookie(n: number): Promise<void>;
  gpuDisplay(): Promise<GPUDisplay | null>;
  findXvfb(): Promise<string>;
}

/** Runs the helper's probe of display n: whether it has DRI3 and its
 * clients' processes. */
export async function probeDisplay(host: ServerHost, n: number): Promise<{ dri3: boolean; res: boolean; pids: number[] }> {
  const st = await host.readState();
  return runHelper(
    await host.helper(),
    ['gui-probe', '--socket', host.xSocket(n), '--pid', String(st.pid ?? 0), '--xauth', host.serverAuthPath()],
    {
      env: host.environ(),
      cwd: host.home,
      logger: host.logger,
      timeoutMs: 15_000,
    },
  );
}

/** The processes that use display n besides the instance's own; null
 * when that cannot be told. Only an unused display may be replaced by one
 * of another kind or GPU, which ends its clients' connections. */
export async function displayUsers(host: ServerHost, n: number): Promise<number[] | null> {
  let r;
  try {
    r = await probeDisplay(host, n);
  } catch {
    return null;
  }
  if (!r.res) return null;
  const own = (await host.readState()).pid;
  const out: number[] = [];
  for (const pid of r.pids) {
    if (pid === 0) return null;
    // The server counts itself among its clients.
    if (pid !== own && !(await ownClient(pid)) && !out.includes(pid)) out.push(pid);
  }
  return out;
}

/** Ends the display server of st on display n and waits until it is gone,
 * so that another one can take the number. */
export async function stopDisplayServer(host: ServerHost, n: number, st: State): Promise<void> {
  if (!st.pid || st.pid <= 1 || !(await host.running(n))) return;
  const pid = st.pid;
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // gone
  }
  const deadline = Date.now() + 5000;
  while (pidExists(pid)) {
    if (Date.now() > deadline) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // gone
      }
      await new Promise((r) => setTimeout(r, 200));
      break;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  // A server that was killed leaves its files; they are this user's.
  if (!pidExists(pid)) {
    await rm(host.xSocket(n), { force: true }).catch(() => {});
    await rm(host.xLock(n), { force: true }).catch(() => {});
  }
}

/** Makes a display server exit IDLE_SECONDS after its last client left;
 * the delay needs xorg-server 21.1, older servers exit at once. */
export async function terminateArgs(bin: string, environ: () => Record<string, string>): Promise<{ args: string[]; delay: boolean }> {
  const r = await run([bin, '-help'], { env: environ(), timeoutMs: 5000 });
  if (r.out.includes('-terminate [delay]')) return { args: ['-terminate', String(IDLE_SECONDS)], delay: true };
  return { args: ['-terminate'], delay: false };
}

/** How long a display server that was started has to serve its display,
 * and how long one that did not has after SIGTERM before SIGKILL. */
export interface LaunchTiming {
  startMs: number;
  termMs: number;
}

export const LAUNCH_TIMING: LaunchTiming = { startMs: 15_000, termMs: 5000 };

/** Ends the display server child (its exit: exited) that did not come to
 * serve display n, and removes the lock file and socket it left while the
 * lock names it: a server killed leaves them, and the number would look
 * taken to the next start. */
async function abandon(host: ServerHost, n: number, child: ChildProcess, exited: Promise<unknown>, termMs: number): Promise<void> {
  const pid = child.pid ?? 0;
  child.kill('SIGTERM');
  const t = setTimeout(() => child.kill('SIGKILL'), termMs);
  await exited;
  clearTimeout(t);
  if (pid > 0 && (await lockPid(host.xLock(n))) === pid) {
    await rm(host.xSocket(n), { force: true }).catch(() => {});
    await rm(host.xLock(n), { force: true }).catch(() => {});
  }
}

/** Starts a display server of kind on display n and waits until it serves
 * it. One that does not (it exits, does not take the display in time,
 * draws without the GPU, or its state cannot be recorded, so that nothing
 * else would end it) is ended before the error comes back. */
export async function launchDisplayServer(host: ServerHost, n: number, kind: string, timing: Partial<LaunchTiming> = {}): Promise<void> {
  const tm = { ...LAUNCH_TIMING, ...timing };
  const st: State = { display: n, kind };
  let gpu: GPUDisplay | null = null;
  if (kind === GUIDisplay.Xwayland) {
    gpu = await host.gpuDisplay();
    if (!gpu) throw new Error('no Xwayland or no GPU that can be opened');
    st.bin = gpu.bin;
    st.node = gpu.node;
    if (gpu.minor !== undefined) st.minor = gpu.minor;
    if (gpu.uuid) st.gpu = gpu.uuid;
  } else {
    st.bin = await host.findXvfb();
    if (!st.bin) throw new Error('Xvfb is not installed');
  }
  const bin = st.bin;
  const name = posix.basename(bin);
  await host.newCookie(n);
  const rel = posix.relative(host.root(), bin);
  if (!rel.startsWith('..') && !posix.isAbsolute(rel)) {
    const now = new Date();
    await utimes(posix.join(host.root(), rel.split('/')[0]), now, now).catch(() => {}); // in use
  }
  const term = await terminateArgs(bin, () => host.environ());
  // The check that it draws with the GPU is a client that leaves.
  if (gpu && !term.delay) throw new Error('this Xwayland exits with its first client (no -terminate delay)');
  const args = [`:${n}`, '-nolisten', 'tcp', '-auth', host.serverAuthPath()];
  if (gpu) args.push('-geometry', `${WIDTH}x${HEIGHT}`);
  else args.push('-screen', '0', `${WIDTH}x${HEIGHT}x24`);
  args.push(...term.args);
  const logPath = posix.join(host.host, gpu ? 'xwayland.log' : 'xvfb.log');
  const log = openSync(logPath, constants.O_CREAT | constants.O_WRONLY | constants.O_TRUNC | constants.O_APPEND, 0o600);
  let env = host.environ();
  const stdio: Array<'ignore' | number> = ['ignore', log, log];
  let pair: [number, number] | null = null;
  try {
    if (gpu) {
      // The compositor and Xwayland talk over a socket pair: no Wayland
      // socket exists that another program could connect to. Each has
      // its end as file descriptor 3; both ends are close-on-exec here,
      // so no other program the node starts meanwhile inherits one.
      pair = socketPair();
      const compArgs = ['gui-wl', '--device', gpu.node, ...(gpu.nvidia ? ['--nvidia'] : [])];
      const comp = spawn(await host.helper(), compArgs, {
        env,
        cwd: host.home,
        detached: true,
        stdio: ['ignore', 'ignore', log, pair[0]],
      });
      comp.once('error', (e) => host.logger(`gui: the compositor did not start: ${e.message}`));
      // It ends when Xwayland does, also one that never starts: the other
      // end of the pair is then closed everywhere.
      comp.unref();
      env = { WAYLAND_SOCKET: '3', ...Object.fromEntries(Object.entries(env).filter(([k]) => !k.startsWith('WAYLAND_'))) };
      stdio.push(pair[1]);
    }
    // Its own session: it survives the agent and the ssh connection.
    const child = spawn(bin, args, { env, cwd: host.home, detached: true, stdio });
    const exited = new Promise<string>((res) => {
      child.once('error', (e) => res(e.message));
      child.once('exit', () => res(''));
    });
    child.unref();
    if (!child.pid) throw new Error(`${name}: ${await exited}`);
    st.pid = child.pid;
    let gone = false;
    void exited.then(() => (gone = true));
    let serving = false;
    try {
      await host.writeState(st);
      const deadline = Date.now() + tm.startMs;
      while (!(await host.running(n))) {
        if (gone) {
          const out = await readFile(logPath, 'utf8').catch(() => '');
          throw new Error(`${name} exited: ${lastN(out, 600)}`);
        }
        // Not answering, or someone else answers on one of its sockets.
        if (Date.now() > deadline) throw new Error(`${name} did not take display :${n} within ${Math.round(tm.startMs / 1000)} s`);
        await new Promise((r) => setTimeout(r, 100));
      }
      if (!gpu) {
        serving = true;
        // -terminate counts from the last client leaving: one connection
        // arms it, so a display nobody attaches to still exits.
        if (term.delay) await probeDisplay(host, n).catch(() => {});
        return;
      }
      // Without DRI3 Xwayland draws on the CPU (its GPU did not work): Xvfb
      // does the same with less.
      let dri3 = false;
      try {
        dri3 = (await probeDisplay(host, n)).dri3;
      } catch (e) {
        throw new Error(lastLine((e as Error).message));
      }
      if (!dri3) {
        const out = await readFile(logPath, 'utf8').catch(() => '');
        throw new Error(`Xwayland does not draw with the GPU of ${gpu.node}: ${lastN(out, 600)}`);
      }
      serving = true;
    } finally {
      if (!serving) await abandon(host, n, child, exited, tm.termMs);
    }
  } finally {
    closeSync(log);
    if (pair) {
      closeSync(pair[0]);
      closeSync(pair[1]);
    }
  }
}
