// The window manager's side on the node: the GUI helper is the X client (it
// manages the windows, reports their damage, captures and encodes what this
// asks for and replays input); this decides what is sent, when and to whom.
//
// Several hubs attach, one stream each: one controls the windows, the
// others view them. Every client gets every window's events and the frames
// of the windows it watches. Input, focus and closing come from the
// controller only; a viewer asks for control (command control) and gets it
// at once, the controller then viewing. When the controller leaves, the
// client attached longest takes over. Each client learns its role from a
// role event.
//
// Every TICK the pump collects what changed in watched windows, as far as
// their flow allows (flow.ts), and has the helper capture and encode it;
// the frames go to their clients in order. Frames go through a queue per
// client. A window's flow is paced by one client, its pacer: the
// controller while it watches the window, else the client attached longest
// that does. The pacer's acknowledgements make the window's flow and its
// frames wait for room in the pacer's queue; another client's frames that
// do not fit its queue are dropped, and the window is sent to it again in
// full (a key frame for video) once its queue has room. A client whose
// events do not fit its queue is closed: it attaches again.
//
// Video: while a watched window's viewers all decode video, the machine
// has an encoder, and most recent ticks changed a large part of the
// window, its changes are sent as frames of a video stream of the whole
// window instead of pictures of the changed area. The stream's encoder
// starts beside the capture (pictures go until it runs), and each key
// frame announces the stream again. Once the window stops changing,
// settling sends it again as PNG (video blurs colored text). Layers stay
// pictures. The stream ends after VIDEO_IDLE without changes or when no
// client watches the window, keeping its encoder for VIDEO_WARM; it ends
// for good when viewers change what they decode, the window is resized (a
// new one starts) or the encoder fails (pictures until the retry delay
// has passed).
//
// Batches: the helper captures and encodes one batch while the next waits
// in it, so the pump has up to MAX_BATCHES on their way and collects the
// next while the frames of the last go to their clients.
import type { GUICommand } from '#shared/proto/agentproto/index.ts';
import { Flow, after } from './flow.ts';
import { Enc, HelperCaps, In, Out, encodeJobs, input, message, videoOpen, type HFrame, type HelperMessage } from './helper.ts';
import { UnicodeKeycodePool } from './keymap.ts';
import {
  accountFrameCosts,
  ackedAt as ackWindowFlow,
  buildHelperJobs,
  collectCaptures,
  frameMsgs,
  hasPendingCapture,
  recordEncoded,
  type CollectContext,
} from './wm/capture.ts';
import { announceClient, controllerOf, deliverFrame, frameTargets, watchersChanged as updateWatchers } from './wm/clients.ts';
import { InputRouter } from './wm/input.ts';
import { Client, Layer, TICK, Win, noStats, type Capture, type CursorImage, type FrameCost, type Vid, type WMOptions } from './wm/model.ts';
import { applyDamage, applyLayer, applyLayerGone, applyWindow, applyWindowGone, refreshWindow, type TreeContext } from './wm/tree.ts';
import { closeRetiredVideos, dropStreams, expireWarm, parkVideo, stopVideo as retireVideo, videoReady } from './wm/video.ts';

/** Batches on their way to the helper at most: one it works on, one that
 * waits (native/gui-helper/src/main.zig). */
export const MAX_BATCHES = 2;

/** Commands of the controller that are input to a window. */
const INPUT_CMDS = new Set(['focus', 'pointer', 'button', 'wheel', 'key', 'text']);

interface Batch {
  jobs: Capture[];
  next: number;
  costs: FrameCost[];
  done: Promise<void>;
  finished: boolean;
  finish: () => void;
}

export {
  Client,
  Layer,
  PNG_AREA,
  QUEUE,
  SETTLE,
  STATS_EVERY,
  TICK,
  VIDEO_IDLE,
  VIDEO_MAX_SIDE,
  VIDEO_MIN_SIDE,
  VIDEO_MOTION_SHARE,
  VIDEO_MOTION_TICKS,
  VIDEO_RETRY,
  VIDEO_RETRY_MAX,
  VIDEO_WARM,
  Win,
  type Capture,
  type ClientConn,
  type FrameCost,
  type Msg,
  type Stats,
  type Vid,
  type WMOptions,
} from './wm/model.ts';

export class WindowManager {
  readonly wins = new Map<number, Win>();
  readonly layers = new Map<number, Layer>();
  clients: Client[] = [];
  cursor: CursorImage | null = null;
  /** Streams to end after the current frames. */
  retired: Vid[] = [];
  /** The helper captures through shared memory. */
  shm = false;
  /** Capability bitmask advertised by Out.Ready (0 on older helper binaries). */
  helperCaps = 0;
  /** Transient X11 keycode pool for dynamic Unicode KeySym injection. */
  readonly keymap = new UnicodeKeycodePool();

  private streamSeq = 0;
  /** The encoder the helper was told to start streams with. */
  private encoder = '';
  private ended_ = false;
  private pumpWait?: { idle: boolean; finish: () => void };
  private captureWindows?: MapIterator<Win>;
  private readonly now: () => number;
  /** The batches on their way, oldest first: their jobs and their frames'
   * costs. */
  private batches: Batch[] = [];
  private frames: Promise<void> = Promise.resolve();

  private readonly o: WMOptions;
  private readonly treeCtx: TreeContext;
  private readonly inputRouter: InputRouter;

  constructor(o: WMOptions) {
    this.o = o;
    this.now = o.now ?? (() => performance.now());
    this.treeCtx = {
      wins: this.wins,
      layers: this.layers,
      getClients: () => this.clients,
      getRetired: () => this.retired,
      emit: (ev) => this.emit(ev),
      wakePump: () => this.wakePump(),
    };
    this.inputRouter = new InputRouter({
      wins: this.wins,
      keymap: this.keymap,
      send: (b) => this.send(b),
      now: () => this.now(),
      hasClipboard: () => this.hasClipboard,
      hasUnicode: () => this.hasUnicode,
      controller: () => this.controller(),
    });
  }

  get ended(): boolean {
    return this.ended_;
  }

  /** Ends the window manager: its clients are closed. */
  end(): void {
    if (this.ended_) return;
    this.ended_ = true;
    for (const c of [...this.clients]) c.close();
    for (const b of this.batches) b.finish();
    this.pumpWait?.finish();
  }

  private send(b: Buffer): void {
    if (!this.ended_) this.o.send(b);
  }

  get hasClipboard(): boolean {
    return (this.helperCaps & HelperCaps.Clipboard) !== 0;
  }

  get hasUnicode(): boolean {
    return (this.helperCaps & HelperCaps.UnicodeKeymap) !== 0;
  }

  // What the helper says.

  /** Applies a message of the helper. Frames are applied in order, each
   * after the previous one reached its clients. */
  onHelper(m: HelperMessage): void {
    switch (m.t) {
      case Out.Ready:
        this.shm = m.shm;
        this.helperCaps = m.caps;
        this.keymap.reset(m.freeKeycodes.length ? m.freeKeycodes : undefined);
        if (this.helperCaps !== 0) this.emit(this.capsEvent());
        return;
      case Out.Window:
        applyWindow(this.treeCtx, m);
        return;
      case Out.Gone:
        applyWindowGone(this.treeCtx, m);
        return;
      case Out.Layer:
        applyLayer(this.treeCtx, m);
        return;
      case Out.LayerGone:
        applyLayerGone(this.treeCtx, m);
        return;
      case Out.Damage:
        applyDamage(this.treeCtx, m, this.now());
        return;
      case Out.Cursor:
        this.cursor = { png: m.png.toString('base64'), xhot: m.xhot, yhot: m.yhot };
        this.emit({ ev: 'cursor', cursor: this.cursor });
        return;
      case Out.Frame:
        this.frames = this.frames.then(() => this.onFrame(m));
        return;
      case Out.BatchDone:
        this.frames = this.frames.then(() => this.batches.find((b) => !b.finished)?.finish());
        return;
      case Out.VideoReady:
        videoReady(this.windowOfStream(m.stream), m, this.now(), { retire: (v) => this.retired.push(v), logger: this.o.logger });
        this.wakePump();
        return;
      case Out.Clipboard:
        this.inputRouter.onHelperClipboard(m);
        return;
      case Out.KeymapReset:
        this.keymap.reset(m.freeKeycodes.length ? m.freeKeycodes : undefined);
        return;
    }
  }

  private capsEvent(): object {
    return { ev: 'caps', caps: { clipboard: this.hasClipboard, unicode: this.hasUnicode } };
  }

  /** Sends ev to every client. */
  private emit(ev: object): void {
    for (const c of this.clients) c.event(ev);
  }

  // Clients.

  /** Adds client c, announces what exists and runs until it leaves: a
   * newer client of the same hub replaces an older one (after a
   * reconnect), with its role. */
  attach(c: Client): Promise<void> {
    if (this.ended_) {
      c.close();
      return Promise.resolve();
    }
    for (const o of [...this.clients]) {
      if (o.session === c.session || (c.name !== '' && o.name === c.name)) {
        c.control ||= o.control;
        o.close();
        this.drop(o);
      }
    }
    this.clients.push(c);
    if (!this.controller()) c.control = true;
    announceClient(c, {
      wins: this.wins,
      layers: this.layers,
      cursor: this.cursor,
      helperCaps: this.helperCaps,
      capsEvent: () => this.capsEvent(),
    });
    return c.done().then(() => this.drop(c));
  }

  /** The client in control; null without clients. */
  controller(): Client | null {
    return controllerOf(this.clients);
  }

  /** Gives c control, the others viewing; held keys and buttons are let
   * go. */
  private setControl(c: Client): void {
    if (c.control) return;
    this.inputRouter.clearClipboardRequest();
    this.send(input.release());
    for (const o of this.clients) {
      const was = o.control;
      o.control = o === c;
      if (was !== o.control) o.event({ ev: 'role', control: o.control });
    }
  }

  /** Removes client c: its windows are watched by the others only, and the
   * client attached longest takes control from a controller that left. */
  drop(c: Client): void {
    const i = this.clients.indexOf(c);
    if (i < 0) return;
    this.inputRouter.clearClipboardRequestFor(c);
    this.clients.splice(i, 1);
    for (const id of c.watched.keys()) {
      const m = this.wins.get(id);
      if (m) this.watchersChanged(m);
    }
    if (c.control && this.clients.length > 0) {
      c.control = false;
      this.setControl(this.clients[0]);
    }
  }

  /** Whether the window manager has no client left. */
  get idle(): boolean {
    return this.clients.length === 0;
  }

  private watchersChanged(m: Win): void {
    updateWatchers(
      this.clients,
      m,
      (w) => this.parkVideo(w),
      () => this.wakePump(),
    );
  }

  // Commands of the hubs.

  /** Applies a command of client cl. */
  command(cl: Client, c: GUICommand): void {
    switch (c.cmd) {
      case 'control':
        this.setControl(cl);
        return;
      case 'release':
        if (cl.control) this.send(input.release());
        return;
      case 'clipboard':
        this.inputRouter.handleClipboardSet(cl, c.text);
        return;
      case 'clipboard_request':
        this.inputRouter.handleClipboardRequest(cl);
        return;
    }
    const m = this.wins.get(c.id);
    if (!m) return;
    switch (c.cmd) {
      case 'watch':
        if (!m.watched) {
          // A first viewer: nothing is on its way to anyone.
          m.acked = m.seq;
          m.flow = new Flow();
          m.pacer = null;
          m.stats = noStats();
          m.since = this.now();
        }
        // Another client joins a stream at its next key frame, which
        // announces it.
        cl.watched.set(m.id, c.codecs ?? []);
        cl.paused.delete(m.id);
        cl.stale.delete(m.id);
        cl.from.set(m.id, (m.seq + 1) >>> 0);
        this.watchersChanged(m);
        m.keyWanted = true;
        this.refresh(m);
        return;
      case 'unwatch':
        cl.watched.delete(m.id);
        cl.paused.delete(m.id);
        cl.stale.delete(m.id);
        this.watchersChanged(m);
        return;
      case 'pause':
        if (cl.watched.has(m.id)) {
          cl.paused.add(m.id);
          this.watchersChanged(m);
        }
        return;
      case 'resume':
        if (cl.paused.delete(m.id) && cl.watched.has(m.id)) {
          cl.stale.delete(m.id);
          cl.from.set(m.id, (m.seq + 1) >>> 0);
          this.watchersChanged(m);
          m.keyWanted = true;
          this.refresh(m);
        }
        return;
      case 'codecs':
        if (cl.watched.has(m.id)) {
          cl.watched.set(m.id, c.codecs ?? []);
          this.watchersChanged(m);
        }
        return;
      case 'keyframe':
        m.keyWanted = true;
        return;
      case 'ack': {
        const seq = (c.seq ?? 0) >>> 0;
        if (cl === m.pacer && after(seq, m.acked) && !after(seq, m.seq)) {
          m.acked = seq;
          this.ackedAt(m, seq, this.now());
        }
        return;
      }
      case 'refresh':
        if (cl.watched.has(m.id)) {
          cl.watched.set(m.id, c.codecs ?? []);
          this.watchersChanged(m);
        }
        m.keyWanted = true;
        this.refresh(m);
        return;
    }
    if (cl.control && INPUT_CMDS.has(c.cmd)) m.inputAt = this.now();
    this.inputRouter.handleWindowInput(cl, m, c);
  }

  /** Turns the display's Lock off before an orderly end, so that the next
   * window manager on the display finds it as it assumes. Without a window
   * left to type in it stays. */
  releaseLock(): void {
    this.inputRouter.releaseLock();
  }

  private refresh(m: Win): void {
    refreshWindow(this.treeCtx, m);
  }

  /** Takes the frames up to seq off the inflight list, measuring the round
   * trip of seq and what was delivered meanwhile. */
  ackedAt(m: Win, seq: number, now: number): void {
    ackWindowFlow(m, seq, now);
  }

  // The pump.

  private wakePump(): void {
    if (this.pumpWait?.idle) this.pumpWait.finish();
  }

  private pausePump(ms?: number): Promise<void> {
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        this.pumpWait = undefined;
        resolve();
      };
      const timer = ms === undefined ? undefined : setTimeout(finish, ms);
      this.pumpWait = { idle: ms === undefined, finish };
    });
  }

  /** Sends changed areas of watched windows at most every TICK and sleeps
   * while there is no work to do (until a warm encoder is due to close). */
  async pump(): Promise<void> {
    while (!this.ended_) {
      const start = this.now();
      const due = this.expireWarm(start);
      const jobs = this.collect(start);
      if (jobs.length > 0) this.sendBatch(jobs);
      // The frames of the oldest batch reach their clients before another
      // is collected.
      if (this.batches.length >= MAX_BATCHES) await this.batches[0].done;
      this.closeRetired();
      if (this.ended_) break;
      const wait = TICK - (this.now() - start);
      if (!jobs.length && !hasPendingCapture(this.wins, this.layers, this.clients)) {
        if (this.batches.length) await this.batches[0].done;
        else await this.pausePump(due === Infinity ? undefined : Math.max(due - this.now(), 0) + 1);
      } else if (wait > 0) await this.pausePump(wait);
    }
    for (const m of this.wins.values()) dropStreams(m, this.retired);
    this.closeRetired();
  }

  /** Closes encoders kept warm past their time; returns when the next one
   * is due (Infinity: none). */
  private expireWarm(now: number): number {
    let due = Infinity;
    for (const m of this.wins.values()) {
      expireWarm(m, now, this.retired);
      if (m.warm) due = Math.min(due, m.warmUntil);
    }
    return due;
  }

  /** Has the helper capture and encode jobs; the batch is done once its
   * frames went to their clients. */
  private sendBatch(jobs: Capture[]): void {
    let resolve!: () => void;
    const done = new Promise<void>((r) => (resolve = r));
    const b: Batch = {
      jobs,
      next: 0,
      costs: [],
      done,
      finished: false,
      finish: () => {
        b.finished = true;
        resolve();
      },
    };
    this.batches.push(b);
    void done.then(() => {
      const i = this.batches.indexOf(b);
      if (i >= 0) this.batches.splice(i, 1);
      this.account(b.costs, this.now());
    });
    this.send(message(In.Capture, encodeJobs(buildHelperJobs(jobs))));
  }

  /** The window whose encoder for stream starts. */
  private windowOfStream(stream: number): Win | undefined {
    for (const m of this.wins.values()) if (m.opening?.id === stream) return m;
    return undefined;
  }

  /** Starts an encoder for window m (pictures go until it runs), with the
   * encoder the machine has now. */
  private openVideo(m: Win, kinds: string[]): void {
    const { bin = '', gpus = '', render = 0 } = this.o.tools?.() ?? {};
    if (!bin) return;
    if (bin !== this.encoder) {
      this.encoder = bin;
      this.send(message(In.Encoder, Buffer.from(bin)));
    }
    this.streamSeq = (this.streamSeq + 1) >>> 0 || 1;
    m.opening = { id: this.streamSeq, w: m.w, h: m.h, kinds, name: '', at: this.now() };
    this.send(videoOpen(this.streamSeq, m.w, m.h, kinds, gpus, render));
  }

  private async onFrame(f: HFrame): Promise<void> {
    // The frames of a batch come in order, after those of the batch before.
    const b = this.batches.find((x) => x.next < x.jobs.length);
    if (!b) return;
    const j = b.jobs[b.next++];
    if (!j || j.seq !== f.seq || j.window !== f.window) {
      this.o.logger(`gui: the helper sent frame ${f.seq} of window ${f.window} out of order`);
      return;
    }
    const cost: FrameCost = {
      window: j.window,
      owner: j.owner,
      captureUs: f.captureUs,
      convertUs: 0,
      encodeUs: f.encodeUs,
      pixels: j.r.w * j.r.h,
      bytes: f.enc === Enc.None ? 0 : f.data.length,
      enc: f.enc,
      vid: j.vid,
    };
    if (j.video) {
      if (f.error) cost.vidErr = f.error;
    } else if (f.error) this.o.logger(`gui: window ${f.window}: ${f.error}`);
    if (!j.owner || this.wins.get(j.window) === j.owner) {
      this.encoded(j, f.enc === Enc.None ? null : f.data.length, f.enc);
      if (f.enc !== Enc.None) {
        const ts = frameTargets(this.wins, this.clients, j.window, j.seq);
        if (ts.length > 0) await deliverFrame(this.wins, j.window, ts, frameMsgs(j, f), () => this.ended_);
      }
    }
    if (cost.enc !== Enc.None || cost.vidErr) b.costs.push(cost);
  }

  /** Puts the size of an encoded frame in its window's flow, or takes a
   * frame that will not be sent off it (size null). */
  encoded(j: Capture, size: number | null, enc: number): void {
    recordEncoded(this.wins, j, size, enc);
  }

  /** Adds frame costs to their windows' stats and reports the stats of
   * watched windows every STATS_EVERY. */
  account(costs: readonly FrameCost[], now: number): void {
    accountFrameCosts(this.wins, costs, now, {
      emit: (ev) => this.emit(ev),
      logger: this.o.logger,
      stopVideo: (m) => this.stopVideo(m),
    });
  }

  /** Decides what each watched window sends this tick. */
  collect(now: number): Capture[] {
    const ctx: CollectContext = {
      wins: this.wins,
      layers: this.layers,
      clients: this.clients,
      tools: this.o.tools,
      retired: this.retired,
      captureWindows: this.captureWindows,
      stop: (m) => this.stopVideo(m),
      park: (m) => this.parkVideo(m),
      open: (m, kinds) => this.openVideo(m, kinds),
      retire: (v) => this.retired.push(v),
      refresh: (m) => this.refresh(m),
    };
    try {
      return collectCaptures(ctx, now);
    } finally {
      this.captureWindows = ctx.captureWindows;
    }
  }

  private stopVideo(m: Win): void {
    retireVideo(m, this.retired, (ev) => this.emit(ev));
  }

  private parkVideo(m: Win): void {
    parkVideo(m, this.now(), this.retired, (ev) => this.emit(ev));
  }

  private closeRetired(): void {
    closeRetiredVideos(this.retired, (b) => this.send(b));
  }
}
