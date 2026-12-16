// The virtual display that programs in terminals draw their windows on
// (docs/features/14-gui-windows.md). It is an X server of one of two kinds:
// Xwayland drawing with a GPU, with the GUI helper as its compositor, where
// the machine has an Xwayland and a GPU; else Xvfb, found on the machine or
// unpacked from the distribution's package in user space. Neither needs a
// privileged installation.
//
// Ownership and reclamation: the display number is reserved in
// run/gui.json, so panes keep a valid environment across restarts; each
// start writes a new cookie to run/xauth.server (the server's) and
// run/xauth (the panes'). The server runs in its own session and outlives
// the agent (programs would die with their display); it exits by itself
// IDLE_SECONDS after its last client disconnected (-terminate), and
// Xwayland's compositor with it. The display keeper (keep.ts) is a client
// while the instance's terminal core runs.
//
// Other users can bind X sockets in /tmp, abstract ones included, and X
// clients cannot tell which server they reach. So a display number is only
// used while no other user's lock file, socket or listener is on it, and
// the cookie goes only to a server whose peer credentials are the one this
// instance started (the helper checks them on every connection).
import { closeSync, constants, openSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { posix } from 'node:path';
import { DATA_DIR_NAME } from '../../../backend/shared/lib/brand.ts';
import { defaultRedactor } from '../../../backend/shared/lib/redact.ts';
import { HOSTS_DIR } from '../../../backend/shared/host/hostdirs.ts';
import { GUIDisplay, type GUIPending, type GUIProc, type GUIStatus } from '../../../backend/shared/proto/agentproto/index.ts';
import { tryLock, unlock } from '../../../backend/machine/sys/fs.ts';
import { GPU_PATHS, NO_WANT, nvidiaGPUs, type GPUWant } from './gpu.ts';
import { detectGPUDisplay, detectVirtualGL } from './display/gpu-env.ts';
import {
  displayUsers,
  launchDisplayServer,
  probeDisplay,
  stopDisplayServer,
  terminateArgs as serverTerminateArgs,
  type ServerHost,
} from './display/server.ts';
import { FIRST_DISPLAY, X11DirError, linux, type DisplayOptions, type GPUDisplay, type State, type VGL } from './display/types.ts';
import {
  checkX11Dir as validateX11Dir,
  inspectShells,
  isDisplayRunning,
  isDisplayUsable,
  ownerOf,
  writeXauthCookie,
  xListeners,
} from './display/xauth.ts';
import { canInstallXvfb, findXvfb as locateXvfb, installXvfb, pruneXvfb, unpackedXvfb } from './display/xvfb.ts';

export {
  FIRST_DISPLAY,
  HEIGHT,
  IDLE_SECONDS,
  STAGING_RETENTION_MS,
  VERSION_RETENTION_MS,
  WIDTH,
  X11DirError,
  linux,
  type DisplayOptions,
  type GPUDisplay,
  type State,
} from './display/types.ts';
export { rootOnly } from './display/gpu-env.ts';
export { keeperFree, ownClient, peerOf, pidExists, xauthEntry } from './display/xauth.ts';

export class Display {
  private readonly xTmp: string;
  private readonly me: number;
  /** Why the GPU display did not start, since when this agent starts the
   * plain one (the next agent tries again). */
  accelErr = '';
  /** The GPU the hub asked the display to draw with (start's arguments),
   * and a display of another kind or GPU it asked for while programs use
   * the running one. */
  private want: GPUWant = NO_WANT;
  private pending: GUIPending | null = null;
  private vgl: Promise<VGL> | null = null;
  /** Serializes the display's changes within this process; the lock file
   * between agents. */
  private chain: Promise<unknown> = Promise.resolve();

  private readonly o: DisplayOptions;
  private readonly serverHost: ServerHost;

  constructor(o: DisplayOptions) {
    this.o = o;
    this.xTmp = o.xTmp ?? '/tmp';
    this.me = o.uid ?? process.getuid?.() ?? -1;
    this.serverHost = {
      home: o.home,
      host: o.host,
      environ: () => o.environ(),
      logger: o.logger,
      helper: () => o.helper(),
      root: () => this.root(),
      serverAuthPath: () => this.serverAuthPath(),
      xSocket: (n) => this.xSocket(n),
      xLock: (n) => this.xLock(n),
      readState: () => this.readState(),
      writeState: (st) => this.writeState(st),
      running: (n) => this.running(n),
      newCookie: (n) => this.newCookie(n),
      gpuDisplay: () => this.gpuDisplay(),
      findXvfb: () => this.findXvfb(),
    };
  }

  /** Unpacked Xvfb packages, shared by the instances of this host (the
   * default instance's host directory): a package is of the host's
   * distribution and architecture. */
  root(): string {
    return posix.join(this.o.home, DATA_DIR_NAME, HOSTS_DIR, posix.basename(this.o.host), 'xvfb');
  }
  statePath = () => posix.join(this.o.run, 'gui.json');
  /** The Xauthority file panes get (XAUTHORITY), and the server's own copy,
   * so that programs changing theirs cannot leave the server without a
   * cookie (an X server with none accepts any local user). */
  xauthPath = () => posix.join(this.o.run, 'xauth');
  serverAuthPath = () => posix.join(this.o.run, 'xauth.server');
  xSocket = (n: number) => `${this.xTmp}/.X11-unix/X${n}`;
  xLock = (n: number) => `${this.xTmp}/.X${n}-lock`;

  /** The sockets an X client may reach for display n: on Linux libxcb
   * tries the abstract name first, and anyone can bind it. */
  listeners(n: number): string[] {
    return xListeners(this.xSocket(n));
  }

  /** Runs f alone: within this process and, with the lock file, between
   * agents of the same instance (two hubs, or a node taking over). */
  locked<T>(f: () => Promise<T>): Promise<T> {
    const run = async () => {
      const fd = openSync(posix.join(this.o.run, 'gui.lock'), constants.O_CREAT | constants.O_RDWR, 0o600);
      try {
        for (let i = 0; !tryLock(fd); i++) {
          if (i > 1200) throw new Error('gui: the display lock is held by another agent');
          await new Promise((r) => setTimeout(r, 50));
        }
        return await f();
      } finally {
        try {
          unlock(fd);
        } catch {
          // closed below anyway
        }
        closeSync(fd);
      }
    };
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => {});
    return p;
  }

  async readState(): Promise<State> {
    try {
      const v = JSON.parse(await readFile(this.statePath(), 'utf8')) as Partial<State>;
      const num = (x: unknown) => (typeof x === 'number' && Number.isInteger(x) ? x : undefined);
      const str = (x: unknown) => (typeof x === 'string' ? x : undefined);
      return {
        display: num(v.display) ?? 0,
        pid: num(v.pid),
        bin: str(v.bin),
        kind: str(v.kind),
        node: str(v.node),
        minor: num(v.minor),
        gpu: str(v.gpu),
      };
    } catch {
      return { display: 0 };
    }
  }

  async writeState(st: State): Promise<void> {
    await writeFile(this.statePath(), JSON.stringify(st), { mode: 0o600 });
  }

  /** Checks whether the socket directory cannot be used to mislead us: a real
   * directory owned by root or us, sticky if group or others may write it.
   * The X server creates it when it is missing. Returns an X11DirError
   * describing the specific problem, or null when safe. */
  checkX11Dir(): Promise<X11DirError | null> {
    return validateX11Dir(this.xTmp, this.me, this.o.passwd ?? '/etc/passwd');
  }

  /** Whether the socket directory passes the safety checks above. */
  async x11DirSafe(): Promise<boolean> {
    return (await this.checkX11Dir()) === null;
  }

  /** Whether display n can serve this instance: no lock file, socket or
   * listener of another user (who could pose as our X server and receive
   * the cookie and the user's keystrokes), and any live server on it is
   * the one this instance started (st.pid). */
  usable(n: number, st: State, me = this.me): Promise<boolean> {
    return isDisplayUsable(this.xSocket(n), this.xLock(n), st, me);
  }

  /** The reserved display number, reserving another one when the previous
   * one is in someone else's hands. Call while locked. */
  async display(): Promise<number> {
    const err = await this.checkX11Dir();
    if (err) throw err;
    const st = await this.readState();
    if (st.display > 0 && (await this.usable(st.display, st))) return st.display;
    for (let n = FIRST_DISPLAY; n < FIRST_DISPLAY + 500; n++) {
      if ((await ownerOf(this.xSocket(n))) !== null || (await ownerOf(this.xLock(n))) !== null) continue;
      if (await this.usable(n, { display: 0 })) {
        await this.writeState({ display: n });
        return n;
      }
    }
    throw new Error('no free X display number');
  }

  /** Whether the server this instance started serves display n: every
   * socket a client may reach answers with that process and our user. */
  async running(n: number): Promise<boolean> {
    return isDisplayRunning(this.xSocket(n), n, await this.readState(), this.me);
  }

  /** Writes a fresh cookie for display n to the server's and the panes'
   * Xauthority files. Each start gets a new one. */
  private newCookie(n: number): Promise<void> {
    return writeXauthCookie(this.serverAuthPath(), this.xauthPath(), n);
  }

  /** Unpacked Xvfb packages, most recently used first. */
  unpacked(): Promise<string[]> {
    return unpackedXvfb(this.root());
  }

  /** An Xvfb on the machine or one unpacked earlier. */
  findXvfb(): Promise<string> {
    return locateXvfb(this.root(), this.o.path);
  }

  /** Whether the distribution's Xvfb package can be fetched without
   * privileges (Debian and derivatives). */
  installable(): Promise<boolean> {
    return canInstallXvfb(this.o.path);
  }

  /** Fetches the distribution's xvfb package with apt-get download
   * (verified against apt's signed package lists) and unpacks it below
   * root. */
  install(signal?: AbortSignal): Promise<void> {
    return installXvfb({ root: this.root(), path: this.o.path, environ: this.o.environ, signal });
  }

  /** Removes unpacked packages other than keep that were not used for
   * VERSION_RETENTION_MS, and downloads that did not finish. */
  prune(keep = '', now = Date.now(), stagingOnly = false): Promise<void> {
    return pruneXvfb(this.root(), keep, now, stagingOnly);
  }

  /** What the GPU display would run with; null where there can be none, or
   * after an attempt failed (the next agent tries again). */
  gpuDisplay(): Promise<GPUDisplay | null> {
    return detectGPUDisplay({ accelErr: this.accelErr, path: this.o.path, gpu: this.o.gpu, want: this.want, linux: this.o.linux });
  }

  /** The kind of display to start for what the hub asked for. */
  async wanted(asked: string): Promise<string> {
    if (asked !== GUIDisplay.Xvfb && (await this.gpuDisplay())) return GUIDisplay.Xwayland;
    return GUIDisplay.Xvfb;
  }

  /** Runs the helper's probe of display n: whether it has DRI3 and its
   * clients' processes. */
  probe(n: number): Promise<{ dri3: boolean; res: boolean; pids: number[] }> {
    return probeDisplay(this.serverHost, n);
  }

  /** The processes that use display n besides the instance's own, with
   * their executables' names; null when that cannot be told. */
  async users(n: number): Promise<GUIProc[] | null> {
    const pids = await displayUsers(this.serverHost, n);
    if (!pids) return null;
    return Promise.all(pids.map(async (pid) => ({ pid, comm: (await readFile(`/proc/${pid}/comm`, 'utf8').catch(() => '')).trim() })));
  }

  /** Ends the display server of st on display n and waits until it is gone,
   * so that another one can take the number. */
  stop(n: number, st: State): Promise<void> {
    return stopDisplayServer(this.serverHost, n, st);
  }

  /** Makes a display server exit IDLE_SECONDS after its last client left;
   * the delay needs xorg-server 21.1, older servers exit at once. */
  terminateArgs(bin: string): Promise<{ args: string[]; delay: boolean }> {
    return serverTerminateArgs(bin, this.o.environ);
  }

  /** Runs a display server on the reserved display unless one runs: the
   * GPU display, on the GPU of want, when asked is not xvfb and the machine
   * can run it, Xvfb otherwise and when the GPU display does not come up.
   * A display of another kind or GPU is replaced while no program uses it;
   * else it is pending (status) until then, or until restart. */
  start(asked: string, want: GPUWant = this.want, restart = false): Promise<void> {
    return this.locked(async () => {
      this.want = want;
      const n = await this.display();
      const kind = await this.wanted(asked);
      if (await this.running(n)) {
        const st = await this.readState();
        const gpu = kind === GUIDisplay.Xwayland ? await this.gpuDisplay() : null;
        if (st.kind === kind && (!gpu || st.node === gpu.node) && !restart) {
          this.pending = null;
          return;
        }
        if (!restart) {
          const users = await this.users(n);
          if (users === null || users.length > 0) {
            this.pending = { kind, ...(gpu?.uuid ? { gpu: gpu.uuid } : {}), procs: users ?? [] };
            const who = (users ?? []).map((p) => `${p.pid} (${p.comm})`).join(', ') || 'unknown processes';
            this.o.logger(`gui: display :${n} stays ${st.kind} on ${st.node ?? 'the CPU'} while ${who} use it`);
            return;
          }
        }
        this.o.logger(`gui: replacing the ${st.kind} display :${n} by ${kind}${gpu ? ` on ${gpu.node}` : ''}`);
        await this.stop(n, st);
      }
      this.pending = null;
      if (kind === GUIDisplay.Xwayland) {
        try {
          await launchDisplayServer(this.serverHost, n, kind);
          return;
        } catch (e) {
          // Not tried again by this agent: the plain display serves until
          // the machine connects anew.
          const msg = (e as Error).message;
          this.o.logger(`gui: the GPU display did not start, using Xvfb: ${msg}`);
          this.accelErr = msg;
          if (!(await this.findXvfb())) throw new Error(`the GPU display did not start (${msg}) and Xvfb is not installed`);
        }
      }
      await launchDisplayServer(this.serverHost, n, GUIDisplay.Xvfb);
    });
  }

  /** VirtualGL found once per agent, with its EGL back end checked. */
  virtualGL(): Promise<VGL> {
    this.vgl ??= detectVirtualGL({ path: this.o.path, environ: this.o.environ });
    return this.vgl;
  }

  /** The minor of the render node the running GPU display draws with when
   * it is not an NVIDIA GPU (VA-API encodes there first); 0 otherwise. */
  async vaapiNode(): Promise<number> {
    const st = await this.readState();
    if (st.kind !== GUIDisplay.Xwayland || st.gpu || !st.node) return 0;
    const m = /^\/dev\/dri\/renderD(\d+)$/.exec(st.node);
    return m ? Number(m[1]) : 0;
  }

  /** The display's state as the hub sees it. */
  async status(): Promise<GUIStatus> {
    const isLinux = this.o.linux ?? linux;
    const st: GUIStatus = { supported: isLinux, running: false };
    if (!isLinux) return st;
    const out: GUIStatus = { supported: true } as GUIStatus;
    const xvfb = await this.findXvfb();
    if (xvfb) out.xvfb = xvfb;
    if (!xvfb && (await this.installable())) out.installable = true;
    let n: number;
    try {
      n = await this.locked(() => this.display());
    } catch (e) {
      out.running = false;
      await this.gpuFields(out);
      out.error = (e as Error).message;
      if (e instanceof X11DirError) out.error_detail = e.detail;
      return out;
    }
    out.display = `:${n}`;
    out.xauthority = this.xauthPath();
    out.running = await this.running(n);
    if (out.running) {
      const cur = await this.readState();
      out.kind = cur.kind;
    }
    await this.gpuFields(out, n);
    return out;
  }

  /** The GPU members of a status. */
  private async gpuFields(out: GUIStatus, n?: number): Promise<void> {
    const gpuDisplay = (await this.gpuDisplay()) !== null;
    if (gpuDisplay) out.gpu_display = true;
    if (this.accelErr) {
      const clean = defaultRedactor.redactLine(this.accelErr);
      if (clean) out.gpu_fallback_error = clean;
    }
    const gpus = await nvidiaGPUs(this.o.gpu ?? GPU_PATHS);
    if (gpus.length) out.gpus = gpus;
    if (n !== undefined && out.running && out.kind === GUIDisplay.Xwayland) {
      const cur = await this.readState();
      if (cur.minor !== undefined) out.display_minor = cur.minor;
      if (cur.gpu) out.display_gpu = cur.gpu;
    }
    if (n !== undefined && out.running && this.pending) out.pending = this.pending;
    if (n === undefined) return;
    const pick = (await this.o.pickPath?.()) ?? '';
    if (pick) out.pick = pick;
    const v = await this.virtualGL();
    if (v.run) {
      out.vgl = v.run;
      if (v.gpu) out.gpu = true;
      if (v.preload) out.vgl_preload = v.preload;
    }
  }

  /** The processes among pids that are this user's: their executable's name
   * and whether they were started with display in their environment. */
  shells(pids: readonly string[], display: string): Promise<GUIProc[]> {
    return inspectShells(pids, display);
  }
}
