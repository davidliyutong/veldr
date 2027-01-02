// Prepares each remote machine's display through its agent (status,
// install, start, attach), once per connection, retrying failures with a
// backoff; keeps one attach stream per machine and routes its windows;
// tells pages each machine's state; gives new terminals the display's
// environment. A change of the settings or a reconnect starts over; a
// machine disabled, reconnecting, failing or removed is shown as
// disconnected without windows. What overrides a machine's settings for
// now (pausing, no GPU, GPUs blocked) is kept here in memory: it ends when
// restored or when the hub restarts.
import type { GUICommand, GUIErrorDetail, GUIStatus } from '../../../backend/plugin-api/agentproto.ts';
import { GUIMessage } from '../../../backend/plugin-api/agentproto.ts';
import type { Logger } from '../../../backend/plugin-api/log.ts';
import type { Audit } from '../../../backend/plugin-api/log.ts';
import { Fail } from '../../../backend/plugin-api/errors.ts';
import type { Change } from '../../../backend/plugin-api/settings.ts';
import type { Machine } from '../../../backend/plugin-api/machines.ts';
import type { PluginMachines, PluginSettings } from '../../../backend/plugin-api/plugin.ts';
import type { Session } from '../../../backend/plugin-api/machines.ts';
import { machineAgent, type DisplayAgent } from './agent.ts';
import { Display, sessionOf } from './display.ts';
import { enableShells, type EnableResult, type Shells } from './enable.ts';
import { Pending, retryDelay } from '../../../backend/plugin-api/async.ts';
import { plan, retryDelay as prepareBackoff } from './plan.ts';
import { AUTO_GPU, Key } from './settings.ts';
import { displayEnv, NO_OVERRIDES, Phase, startArgs, stateOf, type Overrides, type PhaseName, type State } from './state.ts';
import { AttachStream } from './stream.ts';
import { DEFAULT_LIMITS, DEFAULT_TIMING, type Limits, type Timing } from './timing.ts';
import type { Viewer } from './viewer.ts';

export interface ManagerOptions {
  offline?: boolean;
  machines: Pick<PluginMachines, 'get' | 'list' | 'subscribe'>;
  settings: Pick<PluginSettings, 'string' | 'bool' | 'onChange'>;
  audit: Audit;
  logger: Logger;
  /** Tells the pages a machine's state. */
  publish: (st: State) => void;
  /** The machines' side; their agents by default. */
  agent?: DisplayAgent;
  /** The video encoder this build carries for a platform (Payloads.encoder;
   * musl's for a node on musl, Info.libc); without it windows are sent as
   * pictures. */
  encoder?: (os: string, arch: string, libc?: string) => Promise<{ gz: Uint8Array; digest: string }>;
  timing?: Partial<Timing>;
  limits?: Partial<Limits>;
  /** The clock, in milliseconds. */
  now?: () => number;
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The settings whose change for a machine the manager follows. */
const FOLLOWED = new Set<string>([Key.GUI, Key.Video, Key.Display, Key.GPUPick, Key.GPUChoice]);

/** What a page may change of a machine's overrides; absent: as it is. */
export interface OverridePatch {
  paused?: boolean;
  noGPU?: boolean;
  blockedGPUs?: string[];
}

export class Manager {
  readonly timing: Timing;
  readonly limits: Limits;
  private readonly o: ManagerOptions;
  private readonly agent: DisplayAgent;
  private readonly now: () => number;
  private readonly displays = new Map<string, Display>();
  private readonly overrides = new Map<string, Overrides>();
  /** Ends with the service: every request, stream and timer the manager
   * started ends with it. */
  private readonly work = new Pending();
  private readonly life = new AbortController();

  constructor(o: ManagerOptions) {
    this.o = o;
    this.agent = o.agent ?? machineAgent;
    this.timing = { ...DEFAULT_TIMING, ...o.timing };
    this.limits = { ...DEFAULT_LIMITS, ...o.limits };
    this.now = o.now ?? Date.now;
  }

  private get closed(): boolean {
    return this.life.signal.aborted;
  }

  /** The service's signal, bounded by ms. */
  private bounded(ms: number): AbortSignal {
    return AbortSignal.any([this.life.signal, AbortSignal.timeout(ms)]);
  }

  // The settings, for a machine.
  enabled(machine: string): boolean {
    return this.o.settings.bool(Key.GUI, machine);
  }
  private video(machine: string): boolean {
    return this.o.settings.bool(Key.Video, machine);
  }
  private displayKind(machine: string): string {
    return this.o.settings.string(Key.Display, machine);
  }
  private pick(machine: string): boolean {
    return this.o.settings.bool(Key.GPUPick, machine);
  }
  private choice(machine: string): string {
    return this.o.settings.string(Key.GPUChoice, machine) || AUTO_GPU;
  }
  /** The machine's overrides for now. */
  override(machine: string): Overrides {
    return this.overrides.get(machine) ?? NO_OVERRIDES;
  }
  /** The arguments of start for m: kind, GPU and blocked GPUs. */
  private startArgs(machine: string): string[] {
    return startArgs(this.displayKind(machine), this.choice(machine), this.override(machine));
  }

  /** The record of m's display, made on first use. */
  display(m: Machine): Display {
    let d = this.displays.get(m.id);
    if (!d) {
      d = new Display(m, {
        video: () => this.video(m.id),
        cpuOnly: () => this.override(m.id).noGPU,
        now: this.now,
        timing: this.timing,
        limits: this.limits,
      });
      this.displays.set(m.id, d);
    }
    d.machine = m;
    return d;
  }

  private stateOf(d: Display): State {
    return stateOf(d, { pick: this.pick(d.id), choice: this.choice(d.id), overrides: this.override(d.id) });
  }

  private publish(d: Display): void {
    this.o.publish(this.stateOf(d));
  }

  private setPhase(d: Display, phase: PhaseName, err?: unknown, detail?: GUIErrorDetail): void {
    if (d.gone || this.closed) return;
    d.phase = phase;
    d.err = err === undefined ? '' : errorText(err);
    d.errorDetail = phase === Phase.Error ? detail : undefined;
    this.publish(d);
  }

  /** The state of every machine seen so far, by id. */
  states(): State[] {
    return [...this.displays.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map((d) => this.stateOf(d));
  }

  /** The environment new panes on m get; undefined when they get none
   * (also while forwarding is paused). Only a display the agent verified
   * as its own: a number without a server could be taken by someone else.
   * gpu: the GPU (UUID) asked for this pane. */
  paneEnv(m: Machine, o: { gpu?: string } = {}): Record<string, string> | undefined {
    if (!this.enabled(m.id) || m.local) return undefined;
    const ov = this.override(m.id);
    if (ov.paused) return undefined;
    const d = this.displays.get(m.id);
    if (!d?.status?.display || d.phase !== Phase.Ready) return undefined;
    return displayEnv(d.status, {
      gpu: this.o.settings.string(Key.GPU, m.id),
      pick: this.pick(m.id),
      choice: this.choice(m.id),
      paneGPU: o.gpu,
      noGPU: ov.noGPU,
      blocked: ov.blocked,
    });
  }

  /** Prepares m's display and attaches to it, unless that is done, under
   * way, or was tried for the machine's current connection (it is called
   * on every state change of the machine); force also retries after a
   * preparation that did not end attached. It returns at once. */
  ensure(m: Machine, force = false): void {
    if (this.closed) return;
    const d = this.display(m);
    let sess = sessionOf(m);
    if (!sess || !d.claim(sess, force)) return;
    void this.work.track(
      (async () => {
        for (;;) {
          try {
            await this.prepare(d, sess);
          } catch (e) {
            this.o.logger(`gui ${d.machine.label}: ${errorText(e)}`);
          }
          const next = d.finish(sess, sessionOf(d.machine));
          if (!next || this.closed) return;
          sess = next;
        }
      })(),
    );
  }

  /** Whether m is still connected through sess. */
  private onSession(m: Machine, sess: Session): boolean {
    return sessionOf(m) === sess && m.ready;
  }

  /** Shows that preparing or attaching the display over sess failed and
   * retries later. A machine that lost that connection meanwhile shows no
   * error: the failure is most likely the connection's, and the next one
   * prepares the display again. */
  private fail(d: Display, sess: Session, err: unknown, detail?: GUIErrorDetail): void {
    if (this.closed) return;
    if (!this.onSession(d.machine, sess)) return this.setPhase(d, Phase.Disconnected);
    this.setPhase(d, Phase.Error, err, detail);
    this.retryLater(d, sess);
  }

  /** Prepares the display again after a backoff, if the machine is still
   * on the same connection. */
  private retryLater(d: Display, sess: Session): void {
    if (d.gone) return;
    const delay = retryDelay(prepareBackoff(d.failures, this.timing));
    d.failures++;
    clearTimeout(d.retry);
    d.retry = setTimeout(() => {
      d.retry = undefined;
      if (!d.gone && sessionOf(d.machine) === sess) this.ensure(d.machine, true);
    }, delay);
  }

  private async prepare(d: Display, sess: Session): Promise<void> {
    const m = d.machine;
    if (!this.enabled(m.id)) return this.setPhase(d, Phase.Off);
    if (m.local) return this.setPhase(d, Phase.Local);
    if (this.override(m.id).paused) return this.setPhase(d, Phase.Paused);
    const timeoutMs = this.timing.prepareMs;
    const signal = this.bounded(timeoutMs);
    let st: GUIStatus;
    try {
      st = await this.agent.request(m, 'status', { signal, timeoutMs });
    } catch (e) {
      return this.fail(d, sess, e);
    }
    d.status = st;
    const args = this.startArgs(m.id);
    const { actions, stop } = plan(this.o.offline ? { ...st, installable: false } : st, args);
    if (stop) return this.setPhase(d, stop as PhaseName);
    if (st.error) return this.fail(d, sess, st.error, st.error_detail);
    for (const a of actions) {
      this.setPhase(d, a === 'install' ? Phase.Installing : Phase.Starting);
      this.o.audit.log(null, `gui.${a}`, { machine: m.id });
      try {
        st = await this.agent.request(m, a, { args: a === 'start' ? args : [], signal, timeoutMs });
      } catch (e) {
        return this.fail(d, sess, e);
      }
    }
    // The video encoder (its upload, and the probe of what it makes) is
    // put on the machine while the hub attaches: windows go as pictures
    // until it is there.
    if (this.video(m.id)) void this.work.track(this.prepareVideo(d));
    let attached: Awaited<ReturnType<DisplayAgent['attach']>>;
    try {
      attached = await this.agent.attach(m, this.life.signal);
    } catch (e) {
      return this.fail(d, sess, e);
    }
    const stream = new AttachStream(attached.conn, { maxCommands: this.limits.agentCommands, detachMs: this.timing.detachMs });
    if (this.closed || d.gone) return stream.close();
    // The setting may have been turned off while the display was prepared.
    if (!this.enabled(m.id)) {
      stream.close();
      return this.setPhase(d, Phase.Off);
    }
    d.stream?.close(); // from before a reconnect
    // The attach's status, with what start said is pending.
    d.status = attached.status ? { ...attached.status, ...(st.pending ? { pending: st.pending } : {}) } : st;
    if (d.status?.gpu_fallback_error) {
      this.o.logger(`gui ${m.id}: GPU display fell back to Xvfb: ${d.status.gpu_fallback_error}`);
    }
    d.sess = sess;
    d.stream = stream;
    // The keeper is asked for below; the next change with the terminal
    // hub reachable asks again, in case it was down meanwhile.
    d.up = false;
    d.router.attached();
    this.setPhase(d, Phase.Ready);
    void this.work.track(this.read(d, sess, stream));
    // Once the display is ready: its keeper, and the GPU selection library
    // on a machine with several NVIDIA GPUs; a display of another kind or
    // GPU that waits for programs is looked at again.
    void this.work.track(this.keep(d));
    void this.work.track(this.preparePick(d));
    this.watchPending(d);
  }

  /** Handles the attach stream until it ends. */
  private async read(d: Display, sess: Session, stream: AttachStream): Promise<void> {
    const attachedAt = this.now();
    const err = await stream.read((kind, payload) => {
      if (d.stream !== stream) return; // replaced or detached
      try {
        if (kind === GUIMessage.JSON) {
          if (d.router.event(payload)) this.publish(d);
        } else if (kind === GUIMessage.Frame) d.router.frame(payload);
      } catch (e) {
        this.o.logger(`gui ${d.machine.label}: ${errorText(e)}`);
      }
    });
    if (d.stream !== stream) return;
    d.stream = null;
    d.router.detached();
    // A display being switched ends its window manager: attached again
    // once switched.
    if (d.switching) return;
    if (this.now() - attachedAt >= this.timing.stableAttachMs) d.failures = 0;
    // A machine that reconnects ensures again.
    if (sessionOf(d.machine) !== sess) return;
    this.fail(d, sess, err);
  }

  /** Follows a change of gui.enabled for m: detaches from the machine's
   * display when it is off there, and prepares it otherwise. A detached
   * display keeps running until idle; its programs keep their windows. */
  apply(m: Machine): void {
    if (this.enabled(m.id)) return this.ensure(m, true);
    const d = this.display(m);
    d.detach();
    this.setPhase(d, Phase.Off);
  }

  /** Follows a change of gui.display, gui.gpuChoice or the overrides for
   * m: a display of another kind or GPU than now asked for is started,
   * which replaces it unless a program uses it (then it is pending until
   * the programs end, or until Switch now). */
  applyDisplay(m: Machine): void {
    if (!this.enabled(m.id) || m.local) return;
    const d = this.displays.get(m.id);
    if (!d?.stream || !d.status) return this.ensure(m, true);
    if (!plan(d.status, this.startArgs(m.id)).actions.includes('start') && !d.status.pending) return this.publish(d);
    void this.work.track(
      this.switchDisplay(d, false).catch((e) => this.o.logger(`gui ${m.label}: switching the display: ${errorText(e)}`)),
    );
  }

  /** Has the agent start the display asked for now (restart: also while
   * programs use the one running, whose windows go). A display that was
   * replaced is attached again; one that waits for programs is pending. */
  private async switchDisplay(d: Display, restart: boolean): Promise<void> {
    const m = d.machine;
    const before = d.status;
    const timeoutMs = this.timing.prepareMs;
    const action = restart ? 'restart-display' : 'start';
    this.o.audit.log(null, `gui.${action}`, { machine: m.id });
    let st: GUIStatus;
    d.switching = true;
    try {
      st = await this.agent.request(m, action, { args: this.startArgs(m.id), signal: this.bounded(timeoutMs), timeoutMs });
    } finally {
      d.switching = false;
    }
    if (d.gone || this.closed) return;
    const replaced = restart || st.kind !== before?.kind || (st.display_gpu ?? '') !== (before?.display_gpu ?? '') || !st.running;
    if (replaced) {
      d.detach();
      d.status = st;
      this.setPhase(d, Phase.Starting);
      this.ensure(m, true);
      return;
    }
    d.status = { ...(before ?? st), pending: st.pending };
    if (!st.pending) delete d.status.pending;
    this.publish(d);
    this.watchPending(d);
  }

  /** Looks again, every pendingMs, whether the display that waits for
   * programs can take over. */
  private watchPending(d: Display): void {
    clearTimeout(d.pendingTimer);
    d.pendingTimer = undefined;
    if (!d.status?.pending) return;
    d.pendingTimer = setTimeout(() => {
      d.pendingTimer = undefined;
      if (d.stream && d.status?.pending && !d.gone && !this.closed) this.applyDisplay(d.machine);
    }, this.timing.pendingMs);
  }

  /** Switch now: restarts m's display with the kind and GPU asked for,
   * though programs use it (their windows go). Fails not_ready (409)
   * while the display is not attached. */
  async restartDisplay(m: Machine): Promise<State> {
    const d = this.displays.get(m.id);
    if (!this.enabled(m.id) || !d?.stream) throw new Fail('not_ready', 409, 'the display is not ready');
    await this.switchDisplay(d, true);
    return this.stateOf(d);
  }

  /** Changes m's overrides for now: pausing detaches and resuming attaches
   * again; no GPU and blocked GPUs restart the display when free, change
   * what viewers decode and what new panes get. */
  setOverrides(m: Machine, patch: OverridePatch): State {
    const was = this.override(m.id);
    const next: Overrides = {
      paused: patch.paused ?? was.paused,
      noGPU: patch.noGPU ?? was.noGPU,
      blocked: patch.blockedGPUs ? [...new Set(patch.blockedGPUs)] : was.blocked,
    };
    if (!next.paused && !next.noGPU && !next.blocked.length) this.overrides.delete(m.id);
    else this.overrides.set(m.id, next);
    const d = this.display(m);
    if (next.paused !== was.paused) {
      if (next.paused) {
        d.detach();
        this.setPhase(d, Phase.Paused);
      } else if (sessionOf(m) && m.ready) {
        this.setPhase(d, Phase.Starting);
        this.ensure(m, true);
      } else this.setPhase(d, Phase.Disconnected);
      return this.stateOf(d);
    }
    if (next.noGPU !== was.noGPU) d.router.videoChanged();
    if (next.noGPU !== was.noGPU || next.blocked.join(',') !== was.blocked.join(',')) {
      if (d.stream) this.applyDisplay(m);
      else this.publish(d);
    }
    return this.stateOf(d);
  }

  /** Follows a change of gui.gpuPick for m: new panes get the library, or
   * no longer. */
  applyPick(m: Machine): void {
    const d = this.displays.get(m.id);
    if (!d?.stream) return;
    this.publish(d);
    void this.work.track(this.preparePick(d));
  }

  /** Follows a change of gui.video for m: viewed windows get the streams
   * their viewers share (none when off), and turning it on puts the
   * encoder on the machine. */
  applyVideo(m: Machine): void {
    const d = this.displays.get(m.id);
    if (!d?.stream) return;
    d.router.videoChanged();
    if (this.video(m.id)) void this.work.track(this.prepareVideo(d));
  }

  /** Follows m leaving the connected states (disabled, reconnecting,
   * failing): it detaches and shows the display as disconnected, so an
   * earlier error or program windows do not stay on screen. The next
   * connection prepares the display again. */
  disconnected(m: Machine): void {
    const d = this.displays.get(m.id);
    if (!d || (d.phase === Phase.Disconnected && !d.stream)) return;
    d.detach();
    this.setPhase(d, Phase.Disconnected);
  }

  /** Drops the display of a removed machine: it detaches, and pages are
   * told it is disconnected. A preparation still running for it publishes
   * nothing more. */
  forget(id: string): void {
    this.overrides.delete(id);
    const d = this.displays.get(id);
    if (!d) return;
    this.displays.delete(id);
    d.dispose();
    d.gone = true;
    d.phase = Phase.Disconnected;
    d.err = '';
    d.errorDetail = undefined;
    if (!this.closed) this.publish(d);
  }

  /** Follows the machine's terminal core, whose programs get the display:
   * each time it is reachable again (or for the first time) while the
   * display is attached, the machine is asked to keep the display while
   * the terminal core runs, since a keeper started while it was down has
   * left. */
  terminalReady(m: Machine, ready: boolean): void {
    const d = this.displays.get(m.id);
    if (!d) return;
    const start = ready && !d.up && d.stream !== null && d.phase === Phase.Ready;
    d.up = ready && (d.up || start);
    if (start) void this.work.track(this.keep(d));
  }

  /** Has the machine keep its display while its terminal core runs, also
   * after this connection ends. */
  private async keep(d: Display): Promise<void> {
    const timeoutMs = this.timing.keepMs;
    this.o.audit.log(null, 'gui.keep', { machine: d.id });
    try {
      await this.agent.request(d.machine, 'keep', { signal: this.bounded(timeoutMs), timeoutMs });
    } catch (e) {
      if (!this.closed) this.o.logger(`gui ${d.machine.label}: keeping the display: ${errorText(e)}`);
    }
  }

  /** Has a machine with several NVIDIA GPUs install the library that shows
   * a program only the GPUs of its CUDA_VISIBLE_DEVICES (or the GPU chosen
   * for it), which the agent carries. Without it panes get the display as
   * before. */
  private async preparePick(d: Display): Promise<void> {
    if (!d.status || (d.status.gpus?.length ?? 0) < 2 || d.status.pick) return;
    const timeoutMs = this.timing.keepMs;
    this.o.audit.log(null, 'gui.pick', { machine: d.id });
    let st: GUIStatus;
    try {
      st = await this.agent.request(d.machine, 'pick', { signal: this.bounded(timeoutMs), timeoutMs });
    } catch (e) {
      if (!this.closed) this.o.logger(`gui ${d.machine.label}: GPU selection: ${errorText(e)}`);
      return;
    }
    if (!d.status || d.gone || this.closed) return;
    d.status = { ...d.status, pick: st.pick };
    this.publish(d);
  }

  /** Puts the video encoder this build brings on the machine, so that its
   * windows can be sent as video. A build without one for the machine asks
   * for the machine build's own (a Linux machine build carries
   * its platform's): a video request without a digest. Without either, or when
   * it fails, windows are sent as pictures. */
  private async prepareVideo(d: Display): Promise<void> {
    const m = d.machine;
    const info = m.state().info;
    if (!info) return;
    const log = (e: unknown) => !this.closed && this.o.logger(`gui ${m.label}: video: ${errorText(e)}`);
    const timeoutMs = this.timing.videoMs;
    let enc: { gz: Uint8Array; digest: string };
    try {
      if (!this.o.encoder) throw new Error(`no video encoder for ${info.os}-${info.arch} in this build`);
      enc = await this.o.encoder(info.os, info.arch, info.libc);
    } catch (e) {
      try {
        const st = await this.agent.video(m, '', { signal: this.bounded(timeoutMs), timeoutMs });
        if (st?.video)
          return void this.o.logger(`gui ${m.label}: video encoders [${(st.video_encoders ?? []).join(' ')}] (the machine's own)`);
      } catch {
        // as without
      }
      return void log(e);
    }
    const signal = this.bounded(timeoutMs);
    try {
      let st = await this.agent.video(m, enc.digest, { signal, timeoutMs });
      if (!st?.video) {
        this.o.audit.log(null, 'gui.video', { machine: m.id, sha256: enc.digest });
        st = await this.agent.installVideo(m, enc.digest, enc.gz, { signal, timeoutMs });
      }
      if (st) this.o.logger(`gui ${m.label}: video encoders [${(st.video_encoders ?? []).join(' ')}]`);
    } catch (e) {
      log(e);
    }
  }

  // Browser windows (routes.ts).

  /** Adds a viewer to window id of a machine and sends it what it needs to
   * draw it; false when the window does not exist. */
  attach(machine: string, id: number, v: Viewer): boolean {
    return this.displays.get(machine)?.router.attach(id, v) ?? false;
  }

  /** Removes a viewer. */
  detach(machine: string, id: number, v: Viewer): void {
    this.displays.get(machine)?.router.detach(id, v);
  }

  /** Closes a window whose browser window was closed, after a grace. */
  closeWindow(machine: string, id: number): void {
    this.displays.get(machine)?.router.close(id);
  }

  /** Handles a message of a viewer of window id. */
  command(machine: string, id: number, v: Viewer, c: GUICommand): void {
    this.displays.get(machine)?.router.command(id, v, c);
  }

  /** Gives the shells of terminals that were opened without the display the
   * display's environment (enable.ts); ids defaults to all of them. Fails
   * off or not_ready (409) before it starts; an EnableError carries what
   * it did when the agent could not be asked. */
  async enable(m: Machine, shells: Shells, ids: readonly string[], signal: AbortSignal): Promise<EnableResult> {
    if (!this.enabled(m.id)) throw new Fail('off', 409, 'program windows are off for this machine');
    const env = this.paneEnv(m);
    const d = this.displays.get(m.id);
    if (!env || !d) throw new Fail('not_ready', 409, 'the display is not ready');
    return enableShells(ids, {
      env,
      shells,
      procs: (pids) => this.agent.shells(m, pids, { signal, timeoutMs: this.timing.enableMs }),
      typed: d.typed,
      pauseMs: this.timing.interruptPauseMs,
      signal,
    });
  }

  /** Follows a change of settings for each connected machine it applies
   * to (a global change: every machine without its own value). */
  private settingsChanged(changes: readonly Change[]): void {
    for (const c of changes) {
      if (!FOLLOWED.has(c.key)) continue;
      for (const m of this.o.machines.list()) {
        if ((c.machine && m.id !== c.machine) || !m.ready) continue;
        if (c.key === Key.Video) this.applyVideo(m);
        else if (c.key === Key.Display || c.key === Key.GPUChoice) this.applyDisplay(m);
        else if (c.key === Key.GPUPick) this.applyPick(m);
        else this.apply(m);
      }
    }
  }

  /** Follows the machines and the settings until signal ends, then ends
   * every attachment, request and timer. */
  async run(signal: AbortSignal): Promise<void> {
    const unsubscribe = this.o.machines.subscribe({
      state: (st) => {
        const m = this.o.machines.get(st.id);
        if (!m) return;
        if (st.status === 'ready') this.ensure(m);
        // Disabled, reconnecting or failing: no display error or windows
        // stay on screen for a machine that is not connected.
        else this.disconnected(m);
      },
    });
    const unwatch = this.o.settings.onChange((changes) => this.settingsChanged(changes));
    for (const m of this.o.machines.list()) if (m.ready) this.ensure(m);
    await new Promise<void>((r) => (signal.aborted ? r() : signal.addEventListener('abort', () => r(), { once: true })));
    unsubscribe();
    unwatch();
    this.close();
    await this.work.idle();
  }

  /** Ends everything the manager started. */
  close(): void {
    this.life.abort();
    for (const d of this.displays.values()) d.dispose();
  }
}
