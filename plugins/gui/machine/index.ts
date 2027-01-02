// Program windows' machine side (docs/features/14-gui-windows.md): the
// agent protocol's op gui, which the hub's agent.ts drives. The display
// (machine/display.ts), its GPU (gpu.ts), the GPU selection library
// (pick.ts), the video encoder (video.ts) and the routing of windows,
// frames and input between the hubs and the display (wm.ts) are here; the
// X client that manages and captures the windows, the GPU display's
// Wayland compositor and the display keeper are the GUI helper, a native
// executable the machine build carries (machine/helper.ts,
// native/gui-helper).
//
// Actions (the header's action; every reply carries the display's status):
//
//   status, install (fetch Xvfb), start [kind [gpu [blocked]]] (gpu:
//   auto or the UUID of the GPU to draw with; blocked: UUIDs never taken,
//   comma-separated), restart-display [kind [gpu [blocked]]] (start, also
//   while programs use the display: their windows go), pick (the GPU
//   selection library), keep (the keeper), shells <pids> (which panes'
//   shells have the display), video <digest> and video-install <digest>
//   (the encoder, its gzip-compressed bytes in chunks after a first reply),
//   attach (the window stream: agentproto's GUI messages both ways until it
//   ends).
import { closeSync, constants, openSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { posix } from 'node:path';
import { NAME } from '../../../backend/shared/lib/brand.ts';
import {
  ChunkReader,
  GUIDisplay,
  GUIMessage,
  MAX_GUI_CLIPBOARD_BYTES,
  Op,
  readGUI,
  writeGUI,
  writeLine,
  type GUICommand,
  type GUIStatus,
  type Header,
  type Reply,
} from '../../../backend/shared/proto/agentproto/index.ts';
import { closeStream } from '../../../backend/shared/proto/yamux.ts';
import { defineMachine, type ActionContext, type MachineEnv } from '../../../backend/machine/feature.ts';
import type { Conn } from '../../../backend/machine/stream.ts';
import { Display, keeperFree, linux } from './display.ts';
import { GPU_PATHS, nvidiaGPUs, wantOf, type GPUPaths, type GPUWant } from './gpu.ts';
import { HelperFile, HelperInput, lastLine, messages, Out, pruneHelpers, startHelper, type Carried, type Proc } from './helper.ts';
import { Pick } from './pick.ts';
import { Video } from './video.ts';
import { Client, WindowManager } from './wm.ts';
import { guiProtocol } from '../protocol.ts';

/** How long the window manager may take to come up. */
const WM_START_MS = 60_000;
/** A keeper that is about to leave is asked again after this. */
const KEEP_RETRY_MS = 6000;

export interface GUIMachineOptions {
  /** The GUI helper this build carries for its platform. */
  helper?: () => Promise<Carried | null>;
  /** The GPU selection library this build carries. */
  pick?: () => Promise<{ bytes: Uint8Array; digest: string } | null>;
  /** The video encoder this build carries (gzip-compressed). */
  encoder?: () => Promise<{ gz: Uint8Array; digest: string } | null>;
  /** Where X servers put their sockets (tests). */
  xTmp?: string;
  /** PATH to look programs up in (tests). */
  path?: string;
  /** Whether the machine is Linux (tests on other systems). */
  linux?: boolean;
  /** Where the kernel describes GPUs (tests). */
  gpu?: GPUPaths;
  /** Starts the window manager's helper with args (tests give a fake). */
  startWM?: (args: string[]) => Proc;
}

interface Running {
  wm: WindowManager;
  proc: Proc;
  ready: Promise<void>;
}

/** Turns a command of a hub into GUICommand: a member of the wrong type
 * fails the command, unknown members are ignored. */
export function parseCommand(b: Buffer): GUICommand | null {
  let v: unknown;
  try {
    v = JSON.parse(b.toString('utf8'));
  } catch {
    return null;
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const c: GUICommand = { cmd: '', id: 0 };
  const int = (x: unknown, min: number, max: number) => typeof x === 'number' && Number.isInteger(x) && x >= min && x <= max;
  if (o.cmd !== undefined) {
    if (typeof o.cmd !== 'string') return null;
    c.cmd = o.cmd;
  }
  for (const k of ['id', 'seq'] as const) {
    if (o[k] === undefined) continue;
    if (!int(o[k], 0, 0xffffffff)) return null;
    c[k] = o[k] as number;
  }
  for (const k of ['x', 'y', 'button', 'keycode', 'dx', 'dy'] as const) {
    if (o[k] === undefined) continue;
    if (!int(o[k], -(2 ** 53), 2 ** 53)) return null;
    c[k] = o[k] as number;
  }
  if (o.down !== undefined) {
    if (typeof o.down !== 'boolean') return null;
    c.down = o.down;
  }
  if (o.capsLock !== undefined) {
    if (typeof o.capsLock !== 'boolean') return null;
    c.capsLock = o.capsLock;
  }
  if (o.codecs !== undefined) {
    if (!Array.isArray(o.codecs) || !o.codecs.every((x) => typeof x === 'string')) return null;
    c.codecs = o.codecs as string[];
  }
  if (o.text !== undefined) {
    if (typeof o.text !== 'string' || Buffer.byteLength(o.text, 'utf8') > MAX_GUI_CLIPBOARD_BYTES) return null;
    c.text = o.text;
  }
  if (o.mode !== undefined) {
    if (o.mode !== 'keysym' && o.mode !== 'paste') return null;
    c.mode = o.mode;
  }
  return c;
}

/** Program windows of one agent. */
export class GUI {
  readonly display: Display;
  readonly video: Video;
  readonly pick: Pick;
  private readonly helper: HelperFile;
  private running: Running | null = null;
  private keepTimer: ReturnType<typeof setTimeout> | null = null;
  private attaching = 0;
  private closing = false;
  /** What H.264 encoders on NVIDIA GPUs may use (CUDA_VISIBLE_DEVICES):
   * the GPU chosen, or the GPUs not blocked; '' for any. */
  private encoderGPUs = '';
  /** The render node VA-API encodes on first: the display's GPU when it
   * is not NVIDIA's (H.264 then follows the GPU the windows are drawn
   * with); 0 for none. */
  private encoderRender = 0;

  private readonly env: MachineEnv;
  private readonly o: GUIMachineOptions;

  constructor(env: MachineEnv, o: GUIMachineOptions = {}) {
    this.env = env;
    this.o = o;
    this.helper = new HelperFile(env.base, o.helper ?? (async () => null));
    this.pick = new Pick(env.home, env.environ, o.pick ?? (async () => null));
    this.video = new Video(env.home, env.environ, env.logger, o.encoder);
    this.display = new Display({
      home: env.home,
      host: env.host,
      run: env.run,
      hcSocket: env.hcSocket,
      environ: env.environ,
      logger: env.logger,
      helper: () => this.helper.path(),
      pickPath: () => this.pick.path(),
      xTmp: o.xTmp,
      path: o.path,
      linux: o.linux,
      gpu: o.gpu,
    });
  }

  /** Ends the window manager and the keeper's retry (the agent ends).
   * The display, its compositor and the keeper stay: they outlive the
   * agent, as programs on the display do. */
  close(): void {
    this.closing = true;
    if (this.keepTimer) clearTimeout(this.keepTimer);
    this.endWM();
  }

  /** A newer node takes the node over: the window manager ends at once,
   * so that the next node's can take the display (one client may manage
   * it); the hubs attach to that one. */
  handOver(): void {
    this.closing = true;
    if (this.keepTimer) clearTimeout(this.keepTimer);
    this.endWM();
  }

  canSuspend() {
    return !this.running && !this.keepTimer;
  }

  private endWM(): void {
    const r = this.running;
    if (!r) return;
    this.running = null;
    r.wm.releaseLock();
    r.wm.end();
    r.proc.end();
  }

  /** Serves one request of op gui. */
  async serve(conn: Conn, h: Header, ctx: ActionContext): Promise<void> {
    const st = conn.stream;
    const ok = async (gui?: GUIStatus) => writeLine(st, { ok: true, ...(gui ? { gui } : {}) } satisfies Reply);
    const fail = (e: unknown) => writeLine(st, { ok: false, error: e instanceof Error ? e.message : String(e) } satisfies Reply);
    if (!(this.o.linux ?? linux) && h.action !== 'status') return fail(`gui: no virtual display on ${process.platform}`);
    try {
      switch (h.action) {
        case 'status':
          break;
        case 'install':
          await this.display.locked(() => this.display.install(ctx.signal));
          break;
        case 'start':
        case 'restart-display': {
          const want = wantOf(h.args?.[1], h.args?.[2]);
          this.encoderGPUs = await this.encoderGPUsFor(want);
          // A display that restarts takes the window manager along: the
          // hubs attach again to the next one.
          if (h.action === 'restart-display') this.endWM();
          await this.display.start(h.args?.[0] ?? GUIDisplay.Auto, want, h.action === 'restart-display');
          this.encoderRender = await this.display.vaapiNode();
          break;
        }
        case 'pick':
          await this.pick.install();
          break;
        case 'shells': {
          const gs = await this.display.status();
          gs.procs = await this.display.shells(h.args ?? [], gs.display ?? '');
          if (!gs.procs.length) delete gs.procs;
          return ok(gs);
        }
        case 'video':
          return ok(await this.videoStatus(h.digest ?? ''));
        case 'video-install': {
          // The stream carries the gzip-compressed encoder (chunked).
          await ok();
          await this.video.install(h.digest ?? '', new ChunkReader(conn.reader));
          return ok(await this.videoStatus(h.digest ?? ''));
        }
        case 'keep':
          await this.keep();
          break;
        case 'attach':
          this.attaching++;
          try {
            return await this.attach(conn, ctx);
          } finally {
            this.attaching--;
            if (this.attaching === 0 && this.running?.wm.idle) this.endWM();
          }
        default:
          return fail(`gui: unknown action ${JSON.stringify(h.action ?? '')}`);
      }
    } catch (e) {
      return fail(e);
    }
    return ok(await this.display.status());
  }

  /** The GPUs encoders may use for want: the chosen one, else those not
   * blocked when some are; '' (any) otherwise. */
  private async encoderGPUsFor(want: GPUWant): Promise<string> {
    const gpus = await nvidiaGPUs(this.o.gpu ?? GPU_PATHS);
    const usable = gpus.filter((g) => !want.blocked.includes(g.uuid));
    if (usable.some((g) => g.uuid === want.choice)) return want.choice;
    return want.blocked.length && usable.length ? usable.map((g) => g.uuid).join(',') : '';
  }

  /** The display's status with whether the encoder of digest is installed
   * and which stream kinds it makes here. A hub without an encoder for
   * this machine sends none: the encoder this build carries serves. */
  private async videoStatus(digest: string): Promise<GUIStatus> {
    const st = await this.display.status();
    let bin = await this.video.ready(digest);
    if (!bin && digest === '') {
      try {
        bin = await this.video.ready(await this.video.installCarried());
      } catch (e) {
        this.env.logger(`gui: video: ${(e as Error).message}`);
      }
    }
    if (bin) {
      st.video = true;
      const kinds = await this.video.kindsOf(bin);
      if (kinds.length) st.video_encoders = kinds;
    }
    return st;
  }

  // The keeper.

  /** Starts a keeper unless one runs or the display does not. A keeper may
   * be about to leave (the terminal core was gone for its grace) as the
   * request comes: then it is tried once more after KEEP_RETRY_MS. */
  async keep(): Promise<void> {
    if (this.closing || (await this.startKeeper()) || this.closing) return;
    if (this.keepTimer) clearTimeout(this.keepTimer);
    this.keepTimer = setTimeout(() => {
      this.keepTimer = null;
      this.startKeeper().catch((e) => this.env.logger(`gui: keeping the display: ${(e as Error).message}`));
    }, KEEP_RETRY_MS);
  }

  /** Starts a keeper unless one runs (false) or the display does not
   * (true: nothing to try again). */
  private async startKeeper(): Promise<boolean> {
    const d = this.display;
    const st = await d.readState();
    if (!st.display || !st.pid || !(await d.running(st.display))) return true;
    const lock = posix.join(this.env.run, 'gui-keep.lock');
    if (!(await keeperFree(lock))) return false; // one runs
    const bin = await this.helper.path();
    // Appended to: the node empties it in place past its bound
    // (#machine/logbound.ts), and the keeper goes on at its start.
    const log = openSync(
      posix.join(this.env.host, 'gui-keep.log'),
      constants.O_CREAT | constants.O_WRONLY | constants.O_TRUNC | constants.O_APPEND,
      0o600,
    );
    try {
      const args = ['gui-keep', '--socket', d.xSocket(st.display), '--pid', String(st.pid), '--xauth', d.serverAuthPath()];
      if (this.closing) return true;
      args.push('--hc-socket', this.env.hcSocket, '--lock', lock, '--display', `:${st.display}`);
      // Its own session: it outlives the agent and the ssh connection.
      const child = spawn(bin, args, { env: this.env.environ(), cwd: this.env.home, detached: true, stdio: ['ignore', log, log] });
      child.once('error', (e) => this.env.logger(`gui: the keeper did not start: ${e.message}`));
      child.unref();
    } finally {
      closeSync(log);
    }
    return true;
  }

  // The window manager.

  /** Gets or starts the window manager under the display's lock. */
  private async startWindowManager(n: number): Promise<WindowManager> {
    if (this.closing) throw new Error('gui: the node is closing');
    const r = this.running;
    if (r && !r.wm.ended) {
      await r.ready;
      if (!r.wm.ended) return r.wm;
    }
    const st = await this.display.readState();
    const args = ['gui-wm', '--socket', this.display.xSocket(n), '--pid', String(st.pid ?? 0), '--xauth', this.display.serverAuthPath()];
    args.push('--hc-socket', this.env.hcSocket, '--name', NAME);
    const bin = this.o.startWM ? '' : await this.helper.path();
    if (this.closing) throw new Error('gui: the node is closing');
    const proc = this.o.startWM
      ? this.o.startWM(args)
      : startHelper(bin, args, { env: this.env.environ(), cwd: this.env.home, logger: this.env.logger });
    const input =
      proc.child.stdin &&
      new HelperInput(proc.child.stdin, () => {
        this.env.logger('gui: the window manager input backlog is full');
        wm.end();
        proc.kill();
      });
    const wm = new WindowManager({
      send: (b) => input?.send(b),
      tools: () => ({ ...this.video.tools(), gpus: this.encoderGPUs, render: this.encoderRender }),
      logger: this.env.logger,
    });
    const { promise: readyP, resolve: ready } = Promise.withResolvers<void>();
    void (async () => {
      try {
        for await (const m of messages(proc.reader)) {
          // The first Ready resolves startup. Later ones refresh the helper's capabilities.
          if (m.t === Out.Ready) ready();
          wm.onHelper(m);
        }
      } catch (e) {
        this.env.logger(`gui: window manager: ${(e as Error).message}`);
        proc.kill();
      }
      wm.end();
    })();
    void proc.exited.then(() => {
      input?.close();
      wm.end();
    });
    const failed = proc.exited.then(() => {
      throw new Error(this.helperError(proc.stderr(), n));
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, rej) => {
      timer = setTimeout(() => rej(new Error('the window manager did not start')), WM_START_MS);
      timer.unref?.();
    });
    const entry: Running = { wm, proc, ready: Promise.race([readyP, failed, timeout]) };
    this.running = entry;
    try {
      await entry.ready;
    } catch (e) {
      proc.kill();
      wm.end();
      if (this.running === entry) this.running = null;
      throw e;
    } finally {
      clearTimeout(timer);
    }
    void wm.pump().catch((e) => this.env.logger(`gui: window manager: ${(e as Error).message}`));
    return wm;
  }

  /** Why the window manager did not start: the helper's last line, naming
   * the display. */
  private helperError(stderr: string, n: number): string {
    const l = lastLine(stderr);
    if (!l) return 'the window manager ended';
    return l.replace(/^display is not/, `display :${n} is not`);
  }

  /** Serves the stream as a client of the display's window manager, which
   * it starts when none runs, until the stream ends: the first hub
   * controls the windows, the others view them. */
  private async attach(conn: Conn, ctx: ActionContext): Promise<void> {
    const st = conn.stream;
    let wm: WindowManager;
    let status: GUIStatus;
    try {
      status = await this.display.status();
      ctx.signal.throwIfAborted();
      wm = await this.display.locked(async () => {
        ctx.signal.throwIfAborted();
        return this.startWindowManager(await this.display.display());
      });
      ctx.signal.throwIfAborted();
      if (wm.ended || this.closing) throw new Error('gui: the window manager ended');
    } catch (e) {
      await writeLine(st, { ok: false, error: (e as Error).message } satisfies Reply);
      return;
    }
    const hello = Promise.withResolvers<boolean>();
    const client = new Client(ctx.session.id, ctx.client, {
      write: async (m) => {
        if (await hello.promise) await writeGUI(st, m.kind, ...m.parts);
      },
      close: () => closeStream(st),
    });
    const served = wm.attach(client);
    try {
      if (client.closed) return;
      await writeLine(st, { ok: true, gui: status } satisfies Reply);
      hello.resolve(true);
      while (!client.closed) {
        const { kind, payload } = await readGUI(conn.reader);
        if (kind !== GUIMessage.JSON) continue;
        const cmd = parseCommand(payload);
        if (cmd) wm.command(client, cmd);
      }
    } catch {
      // the stream ended
    } finally {
      hello.resolve(false);
      client.close();
      await served;
    }
  }

  /** The retention of what the feature put on the machine: the helpers of
   * other builds, and the downloads and installs that did not finish
   * (other Xvfb packages, encoders and libraries go when one is
   * installed). */
  async housekeep(now: Date): Promise<void> {
    const c = await this.o.helper?.().catch(() => null);
    await pruneHelpers(this.env.base, c ? c.digest.slice(0, 16) : '', now.getTime());
    await this.display.prune('', now.getTime(), true);
    await this.video.prune('', now.getTime(), true);
    await this.pick.prune('', now.getTime(), true);
  }
}

export function guiMachine(o: GUIMachineOptions = {}) {
  return defineMachine(guiProtocol, (env) => {
    const gui = new GUI(env, o);
    return {
      actions: {},
      ops: { [Op.GUI]: (conn, h, ctx) => gui.serve(conn, h, ctx) },
      housekeep: (now) => gui.housekeep(now),
      // The display servers' and the keeper's output (display/server.ts,
      // startKeeper).
      logs: ['xvfb.log', 'xwayland.log', 'gui-keep.log'].map((f) => posix.join(env.host, f)),
      canSuspend: () => gui.canSuspend(),
      handOver: () => gui.handOver(),
      close: () => gui.close(),
    };
  });
}
