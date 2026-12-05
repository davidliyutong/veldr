// The windows of one machine's display and the browser windows showing
// them: events and frames from the agent go to the viewers of their
// window, commands from viewers go to the agent, built here (a viewer only
// chooses which, and with which input fields). The fastest viewer paces
// the agent; one that falls behind skips frames and gets the whole window
// again (a key frame for video); a frame no viewer got is acknowledged
// here so that the agent does not wait for it.
import {
  GUIEnc,
  MAX_GUI_CLIPBOARD_BYTES,
  MAX_GUI_IME_TEXT_BYTES,
  parseFrameHeader,
  type GUICommand,
  type GUILayer,
  type GUIWindow,
} from '#shared/proto/agentproto/index.ts';
import type { Limits, Timing } from './timing.ts';
import type { Viewer } from './viewer.ts';
import { parseAgentEvent, roleEvent, sharedCodecs, windowEvent, windowOf } from './wire.ts';

export interface RouterDeps {
  /** Queues a command for the agent; nothing while not attached. */
  send(c: GUICommand): void;
  /** Whether windows of the machine are sent as video (gui.video), and
   * only as streams the CPU encodes (VP8: no GPU for now). */
  video(): boolean;
  cpuOnly?(): boolean;
  now(): number;
  timing: Timing;
  limits: Limits;
}

/** The commands of viewers passed on to the agent as input, only from the
 * hub in control and never from a viewer (a user below operate). */
const INPUT = new Set(['focus', 'close', 'pointer', 'button', 'wheel', 'key', 'release', 'clipboard', 'clipboard_request', 'text']);

/** The streams machines encode on the CPU. */
const CPU_CODECS: readonly string[] = ['vp8'];

export class Router {
  /** The windows, in the order they appeared. */
  readonly windows = new Map<number, GUIWindow>();
  readonly layers = new Map<number, GUILayer>();
  /** The pointer image (the agent's cursor event). */
  cursor: string | null = null;
  /** Helper capabilities advertised by the agent (caps event). */
  caps: string | null = null;
  /** Each window's current video stream (its video event), for viewers
   * that join; codecs: what its viewers were last said to decode. */
  readonly video = new Map<number, string>();
  readonly codecs = new Map<number, string>();
  readonly viewers = new Map<number, Set<Viewer>>();
  /** The highest frame of each window some viewer showed (or none got). */
  readonly acked = new Map<number, number>();
  /** Windows whose browser window was closed, closed after a grace. */
  private readonly closing = new Map<number, ReturnType<typeof setTimeout>>();
  /** Another hub controls the windows (the agent's role event): input is
   * not passed on. */
  viewOnly = false;

  private readonly d: RouterDeps;

  constructor(d: RouterDeps) {
    this.d = d;
  }

  /** A new attachment: its window manager announces the windows anew,
   * numbers frames from the start and has no video streams yet. */
  attached(): void {
    this.viewOnly = false;
    this.caps = null;
    this.windows.clear();
    this.layers.clear();
    this.acked.clear();
    this.video.clear();
    this.codecs.clear();
    for (const vs of this.viewers.values()) for (const v of vs) v.restart();
  }

  /** The attachment ended: no windows are shown until the next. */
  detached(): void {
    this.windows.clear();
  }

  /** Ends what runs (the close timers). */
  dispose(): void {
    for (const t of this.closing.values()) clearTimeout(t);
    this.closing.clear();
  }

  private viewersOf(id: number): Viewer[] {
    return [...(this.viewers.get(id) ?? [])];
  }

  private activeViewersOf(id: number): Viewer[] {
    return this.viewersOf(id).filter((v) => !v.paused);
  }

  private allViewers(): Viewer[] {
    return [...this.viewers.values()].flatMap((vs) => [...vs]);
  }

  /** Handles an event of the agent; true when the state pages see changed. */
  event(payload: Uint8Array): boolean {
    const ev = parseAgentEvent(payload);
    if (!ev) return false;
    let text: string | undefined;
    let changed = false;
    let targets: Viewer[] = [];
    switch (ev.ev) {
      case 'window': {
        if (!ev.window) break;
        const w = windowOf(ev.window);
        const isNew = !this.windows.has(w.id);
        // Viewers from before a reconnect.
        if (isNew && this.activeViewersOf(w.id).length) this.d.send({ cmd: 'watch', id: w.id, codecs: this.updateCodecs(w.id) });
        this.windows.set(w.id, w);
        text = windowEvent('window', w);
        if (isNew && w.transient) {
          // A dialog: the browser window showing its parent opens it, still
          // allowed to by the click that caused it.
          const child = windowEvent('child', w);
          for (const v of this.viewersOf(w.transient)) v.send(child);
        }
        changed = true;
        targets = this.viewersOf(w.id);
        break;
      }
      case 'gone':
        this.windows.delete(ev.id);
        this.acked.delete(ev.id);
        this.video.delete(ev.id);
        this.codecs.delete(ev.id);
        for (const [id, l] of this.layers) if (l.window === ev.id) this.layers.delete(id);
        this.stopClosing(ev.id);
        changed = true;
        targets = this.viewersOf(ev.id);
        for (const v of targets) v.restart();
        break;
      case 'layer':
        if (ev.layer) {
          this.layers.set(ev.layer.id, ev.layer);
          targets = this.viewersOf(ev.layer.window);
        }
        break;
      case 'layer_gone': {
        const l = this.layers.get(ev.id);
        if (l) {
          this.layers.delete(ev.id);
          targets = this.viewersOf(l.window);
        }
        break;
      }
      case 'cursor':
        this.cursor = Buffer.from(payload).toString('utf8');
        targets = this.allViewers();
        break;
      case 'stats':
        if (ev.stats) targets = this.viewersOf(ev.stats.window);
        break;
      case 'role':
        // This hub controls the windows, or views them while another
        // does: every viewer is told.
        this.viewOnly = !ev.control;
        text = roleEvent(ev.control);
        changed = true;
        targets = this.allViewers();
        break;
      case 'video':
        // A stream, announced with each of its key frames, or (no codec)
        // the end of the window's stream.
        if (ev.video && this.windows.has(ev.video.window)) {
          if (!ev.video.codec) this.video.delete(ev.video.window);
          else this.video.set(ev.video.window, Buffer.from(payload).toString('utf8'));
          targets = this.viewersOf(ev.video.window);
        }
        break;
      case 'caps':
        if (ev.caps) {
          this.caps = Buffer.from(payload).toString('utf8');
          targets = this.allViewers();
        }
        break;
      case 'clipboard':
        // Never cached across attaches; forwarded only while this hub controls
        // the display and bounded to MAX_GUI_CLIPBOARD_BYTES.
        if (ev.clipboard && !this.viewOnly && Buffer.byteLength(ev.clipboard.text, 'utf8') <= MAX_GUI_CLIPBOARD_BYTES) {
          targets = this.allViewers();
        }
        break;
    }
    if (targets.length) {
      text ??= Buffer.from(payload).toString('utf8');
      for (const v of targets) v.send(text);
    }
    return changed;
  }

  /** Passes a frame to the viewers of its window; a viewer that is behind
   * skips it and gets the whole window once it caught up. */
  frame(payload: Uint8Array): void {
    let h;
    try {
      h = parseFrameHeader(payload);
    } catch {
      return;
    }
    if (!this.windows.has(h.window)) return;
    const video = h.enc === GUIEnc.Video || h.enc === GUIEnc.VideoKey;
    const now = this.d.now();
    const acked = this.acked.get(h.window) ?? 0;
    let delivered = false;
    for (const v of this.activeViewersOf(h.window)) {
      if (video && v.needKey && h.enc !== GUIEnc.VideoKey) {
        // Undecodable without the frames it missed.
        this.askKey(h.window, v, now);
        continue;
      }
      if (v.behind(acked, now, { ...this.d.timing, ...this.d.limits }) || !v.send(payload)) {
        if (video) v.needKey = true;
        else v.stale = true;
        continue;
      }
      if (h.enc === GUIEnc.VideoKey) v.needKey = false;
      v.sending(h.seq, payload.length, now);
      delivered = true;
    }
    if (!delivered && h.seq > acked) {
      this.acked.set(h.window, h.seq);
      this.d.send({ cmd: 'ack', id: h.window, seq: h.seq });
    }
  }

  /** Asks the agent for a key frame for a viewer that cannot decode the
   * window's video, once it has nothing in flight and at most every
   * refreshEveryMs. */
  private askKey(id: number, v: Viewer, now: number): void {
    if (v.sent.length > 0 || now - v.keyAsked < this.d.timing.refreshEveryMs) return;
    v.keyAsked = now;
    this.d.send({ cmd: 'keyframe', id });
  }

  /** The video streams every active (unpaused) viewer of window id decodes;
   * none while the machine's windows are sent as pictures. */
  private codecsOf(id: number): string[] {
    if (!this.d.video()) return [];
    const c = sharedCodecs(this.activeViewersOf(id).map((v) => v.codecs));
    return this.d.cpuOnly?.() ? c.filter((k) => CPU_CODECS.includes(k)) : c;
  }

  /** Records what the viewers of window id decode, and returns it. */
  private updateCodecs(id: number): string[] {
    const c = this.codecsOf(id);
    this.codecs.set(id, c.join(','));
    return c;
  }

  /** Tells the agent what the viewers of each window decode where that
   * changed (the setting gui.video changed). */
  videoChanged(): void {
    for (const [id] of this.viewers) {
      if (!this.activeViewersOf(id).length) continue;
      const old = this.codecs.get(id) ?? '';
      const c = this.updateCodecs(id);
      if (this.codecs.get(id) !== old) this.d.send({ cmd: 'codecs', id, codecs: c });
    }
  }

  private stopClosing(id: number): void {
    const t = this.closing.get(id);
    if (t === undefined) return;
    clearTimeout(t);
    this.closing.delete(id);
  }

  /** Adds a viewer to window id and sends it what it needs to draw it;
   * false when the window does not exist. */
  attach(id: number, v: Viewer): boolean {
    const w = this.windows.get(id);
    if (!w) return false;
    this.stopClosing(id);
    v.send(windowEvent('window', w));
    if (this.cursor) v.send(this.cursor);
    if (this.caps) v.send(this.caps);
    v.send(roleEvent(!this.viewOnly));
    const stream = this.video.get(id);
    if (stream) {
      v.send(stream);
      v.needKey = true;
    }
    let vs = this.viewers.get(id);
    const hadActive = this.activeViewersOf(id).length > 0;
    if (!vs) this.viewers.set(id, (vs = new Set()));
    vs.add(v);
    // The whole window, and a key frame to start decoding with.
    if (!v.paused) this.d.send({ cmd: hadActive ? 'refresh' : 'watch', id, codecs: this.updateCodecs(id) });
    return true;
  }

  /** Removes a viewer. */
  detach(id: number, v: Viewer): void {
    const vs = this.viewers.get(id);
    if (!vs?.delete(v)) return;
    if (vs.size > 0) {
      const active = this.activeViewersOf(id);
      if (active.length === 0) {
        if (!v.paused) {
          this.codecs.delete(id);
          this.d.send({ cmd: 'unwatch', id });
        }
        return;
      }
      // Those left may decode more.
      const old = this.codecs.get(id) ?? '';
      const c = this.updateCodecs(id);
      if (c.join(',') !== old) this.d.send({ cmd: 'codecs', id, codecs: c });
      return;
    }
    this.viewers.delete(id);
    this.codecs.delete(id);
    this.d.send({ cmd: 'release', id });
    this.d.send({ cmd: 'unwatch', id });
  }

  /** Closes a window whose browser window was closed: after closeGraceMs,
   * unless a viewer is still (or again, after a reload) showing it. */
  close(id: number): void {
    if (!this.windows.has(id) || this.closing.has(id)) return;
    this.closing.set(
      id,
      setTimeout(() => {
        this.closing.delete(id);
        if (!this.viewers.get(id)?.size && this.windows.has(id)) this.d.send({ cmd: 'close', id });
      }, this.d.timing.closeGraceMs),
    );
  }

  /** Handles a command of viewer v of window id. Input is passed on only
   * when allowed (input: the page's user may operate) and while this hub
   * controls the windows. */
  command(id: number, v: Viewer, c: GUICommand, input: boolean): void {
    if (!this.viewers.get(id)?.has(v)) return;
    const now = this.d.now();
    switch (c.cmd) {
      case 'ack': {
        // Only frames this viewer was sent count; anything else would let
        // a viewer stall or speed up the window for everyone.
        const seq = c.seq ?? 0;
        if (!v.acked(seq)) return;
        if (seq > (this.acked.get(id) ?? 0)) {
          this.acked.set(id, seq);
          this.d.send({ cmd: 'ack', id, seq });
        }
        if (v.stale && v.sent.length === 0) {
          v.stale = false;
          this.d.send({ cmd: 'refresh', id, codecs: this.updateCodecs(id) });
        }
        if (v.needKey && this.video.has(id)) this.askKey(id, v, now);
        return;
      }
      case 'keyframe': {
        // The browser could not decode the stream, or got a frame of a
        // stream it was not told of: it is told again, and decodes from
        // the next key frame (which announces the stream too).
        const stream = this.video.get(id);
        if (stream) v.send(stream);
        v.needKey = true;
        this.askKey(id, v, now);
        return;
      }
      case 'pictures': {
        // The browser cannot decode video (its decoder does not configure
        // or keeps failing): the window goes as pictures to its viewers.
        if (!v.codecs.length) return;
        v.codecs = [];
        const old = this.codecs.get(id) ?? '';
        const codecs = this.updateCodecs(id);
        if (codecs.join(',') !== old && !v.paused) this.d.send({ cmd: 'codecs', id, codecs });
        return;
      }
      case 'refresh':
        if (now - v.refreshed >= this.d.timing.refreshEveryMs) {
          v.refreshed = now;
          this.d.send({ cmd: 'refresh', id, codecs: this.updateCodecs(id) });
        }
        return;
      case 'pause': {
        if (v.paused) return;
        v.paused = true;
        v.sent = [];
        v.sentBytes = 0;
        v.stale = true;
        v.needKey = true;
        if (this.activeViewersOf(id).length === 0) {
          this.codecs.delete(id);
          this.d.send({ cmd: 'unwatch', id });
        } else {
          const old = this.codecs.get(id) ?? '';
          const codecs = this.updateCodecs(id);
          if (codecs.join(',') !== old) this.d.send({ cmd: 'codecs', id, codecs });
        }
        return;
      }
      case 'resume': {
        if (!v.paused) return;
        const hadActive = this.activeViewersOf(id).length > 0;
        v.paused = false;
        v.stale = false;
        v.needKey = true;
        const stream = this.video.get(id);
        if (stream) v.send(stream);
        const codecs = this.updateCodecs(id);
        this.d.send({ cmd: hadActive ? 'refresh' : 'watch', id, codecs });
        return;
      }
      case 'control':
        // Taken at once from the hub in control, which then views.
        if (input && this.viewOnly) this.d.send({ cmd: 'control', id: 0 });
        return;
    }
    if (INPUT.has(c.cmd) && input && !this.viewOnly) {
      if (c.cmd === 'clipboard') {
        if (typeof c.text !== 'string' || Buffer.byteLength(c.text, 'utf8') > MAX_GUI_CLIPBOARD_BYTES) return;
        this.d.send({ cmd: 'clipboard', id, text: c.text });
        return;
      }
      if (c.cmd === 'clipboard_request') {
        this.d.send({ cmd: 'clipboard_request', id });
        return;
      }
      if (c.cmd === 'text') {
        if (typeof c.text !== 'string' || c.text.length === 0 || Buffer.byteLength(c.text, 'utf8') > MAX_GUI_IME_TEXT_BYTES) return;
        this.d.send({ cmd: 'text', id, text: c.text, ...(c.mode ? { mode: c.mode } : {}) });
        return;
      }
      const { codecs: _, text: _t, mode: _m, ...rest } = c;
      this.d.send({ ...rest, id });
    }
  }
}
