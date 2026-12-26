import { commandWindow } from '@workspace/ui/window';
// One program window. Each socket owns its frames and acknowledgements.
// Keyboard and clipboard authority can change without a new connection.
// The Hub resends the stream description before key frames and on resume.

import { GuiClipboardBridge, isRemotePasteShortcut, type GuiCaps } from './clipboard';
import { GuiImeController, type GuiImeMode } from './ime';
import { xKeycode } from './keycodes';
import type { GuiWindow } from './state';
import { FrameStats, type StatsView } from './stats';
import { sameStream, videoCodecs, VideoStream, type VideoConfig } from './video';
import { SocketCycle, type Attempt } from '@workspace/client-core/retry';
import { isPageVisible, onVisibilityChange } from '@workspace/ui/scheduler';
import { openChannel } from '@host/channel';

interface Layer {
  id: number;
  window: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

export type SessionStatus = 'connecting' | 'open' | 'reconnecting' | 'gone';

export interface SessionEvents {
  status(s: SessionStatus): void;
  window(w: GuiWindow): void;
  /** A dialog of this window appeared. */
  child(w: GuiWindow): void;
  /** Frame statistics, once a second. */
  stats?(s: StatsView): void;
  /** Whether this connection controls the window or only views it. */
  role?(control: boolean): void;
  /** Optional helper capabilities advertised by the machine (clipboard, unicode). */
  caps?(caps: GuiCaps): void;
  /** This browser window is collapsed (collapse; true, just before it
   * closes), or stays after all (false): the program window stays. */
  collapsed?(on: boolean): void;
}

const FRAME_HEADER = 21;
const ENC_JPEG = 1;
const ENC_VIDEO = 3;
const ENC_VIDEO_KEY = 4;
// Wheel distance (pixels) per scroll step sent to the program.
const WHEEL_STEP = 50;
// Browser buttons (0 main, 1 middle, 2 secondary, 3 back, 4 forward) to X.
const BUTTONS = [1, 2, 3, 8, 9];
// The lock key that stays local: each key press carries its state instead
// (bindInput).
const CAPS_LOCK = 'CapsLock';
const BACKOFF_MIN_MS = 500;
// Key frames asked for a stream this window cannot decode yet, at most
// this often.
const KEY_ASK_MS = 500;

/** A visible interval of one connection. Decoding is parallel, drawing
 * and acknowledgements follow the order in which the frames arrived. */
class Playback {
  drawing = Promise.resolve();
  video?: VideoStream;
  keyAsked = -Infinity;
  private readonly queued = new Set<{ close(): void }>();

  // Release decoded frames and superseded decoders even if an earlier
  // bitmap is still waiting on the browser.
  hold(resource: { close(): void }) {
    this.queued.add(resource);
    return () => {
      if (this.queued.delete(resource)) resource.close();
    };
  }

  close() {
    this.video?.close();
    for (const item of this.queued) item.close();
    this.queued.clear();
  }
}

interface Input {
  pressed: Set<string>;
  buttons: Map<number, number>;
  wheel: { x: number; y: number };
  pending?: { x: number; y: number; frame: number };
  suppressedPasteKeyup?: string;
}

export class GuiSession {
  private readonly channel: SocketCycle<WebSocket>;
  private readonly lifetime = new AbortController();
  private codecs: string[] | 'pictures' = [];
  private playback?: Playback;
  private controller?: Input;
  private stage: HTMLDivElement;
  private base: HTMLCanvasElement;
  private layers = new Map<number, HTMLCanvasElement>();
  private size = { w: 0, h: 0 };
  private scale = 1;
  private stageOrigin = { left: 0, top: 0 };
  private hostOrigin = { left: 0, top: 0 };
  private rectDirty = true;
  private stats = new FrameStats(performance.now());
  private statsTimer?: ReturnType<typeof setInterval>;
  private ctx = new WeakMap<HTMLCanvasElement, CanvasRenderingContext2D | null>();
  private caps: GuiCaps = { clipboard: false, unicode: false };
  private clipboard: GuiClipboardBridge;
  private ime: GuiImeController;
  private collapseTimer?: number;
  /** Height this page shows below the window (the virtual keyboard): the
   * browser window is that much taller than the program window. */
  private inset = 0;

  constructor(
    m: string,
    private id: number,
    private host: HTMLElement,
    private on: SessionEvents,
  ) {
    this.stage = commandWindow()?.document.createElement('div');
    this.stage.className = 'gui-stage';
    this.base = commandWindow()?.document.createElement('canvas');
    this.stage.appendChild(this.base);
    host.appendChild(this.stage);
    const path = `/m/${encodeURIComponent(m)}/gui/${id}`;
    this.channel = new SocketCycle(
      () => {
        const query = this.codecs !== 'pictures' && this.codecs.length ? `?video=${this.codecs.join(',')}` : '';
        return openChannel(path + '/ws' + query);
      },
      (attempt) => this.bindSocket(attempt),
      BACKOFF_MIN_MS,
      5000,
    );
    const canControl = () => !!this.control;
    this.clipboard = new GuiClipboardBridge({ machine: m, canControl, caps: () => this.caps, send: (cmd) => this.input(cmd) });
    this.ime = new GuiImeController({ host, canControl, onCommit: (text, mode) => this.clipboard.commitIme(text, mode) });
    const { signal } = this.lifetime;
    commandWindow().addEventListener('resize', () => this.fit(), { signal });
    commandWindow().addEventListener(
      'scroll',
      () => {
        this.rectDirty = true;
      },
      { capture: true, passive: true, signal },
    );
    const vv = commandWindow().visualViewport;
    if (vv) {
      const markDirty = () => {
        this.rectDirty = true;
      };
      vv.addEventListener('resize', markDirty, { passive: true, signal });
      vv.addEventListener('scroll', markDirty, { passive: true, signal });
    }
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => this.fit());
      ro.observe(host);
      signal.addEventListener('abort', () => ro.disconnect(), { once: true });
    }
    signal.addEventListener(
      'abort',
      onVisibilityChange((visible) => this.setPaused(!visible)),
      { once: true },
    );
    // Closing this window requests closure after the reload grace period.
    // A collapsed, disconnected or view-only window cannot make that request.
    commandWindow().addEventListener(
      'pagehide',
      () => {
        if (this.control && this.collapseTimer === undefined)
          void fetch(path + '/close', { method: 'POST', keepalive: true }).catch(() => {});
      },
      { signal },
    );
    this.bindInput();
    this.setPaused(!isPageVisible());
    void videoCodecs().then((codecs) => {
      this.codecs = codecs;
      this.channel.start();
    });
  }

  /** A resume gets the current stream announcement from the Hub. */
  private resetPlayback(visible: boolean) {
    const old = this.playback;
    this.playback = visible ? new Playback() : undefined;
    old?.close();
  }

  setPaused(paused: boolean) {
    if (this.channel.stopped || paused === !this.playback) return;
    this.resetPlayback(!paused);
    clearInterval(this.statsTimer);
    if (!paused && this.on.stats) this.statsTimer = setInterval(() => this.on.stats?.(this.stats.take(performance.now())), 1000);
    this.send({ cmd: paused ? 'pause' : 'resume' });
  }

  dispose() {
    if (this.channel.stopped) return;
    this.channel.close();
    this.lifetime.abort();
    clearInterval(this.statsTimer);
    commandWindow().clearTimeout(this.collapseTimer);
    this.resetInput(false);
    this.ime.dispose();
    this.resetPlayback(false);
    this.stage.remove();
  }

  setImeMode(mode: GuiImeMode) {
    this.ime.setMode(mode);
    this.ime.focus();
  }

  /** Returns the current IME text injection mode. */
  getImeMode(): GuiImeMode {
    return this.ime.getMode();
  }

  private bindSocket(attempt: Attempt<WebSocket>) {
    const ws = attempt.socket;
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => {
      if (!attempt.opened()) return;
      this.stats.reconnected();
      if (!this.playback) this.send({ cmd: 'pause' });
    };
    ws.onmessage = (event) => {
      if (this.channel.active === attempt) this.message(event);
    };
    ws.onclose = () => {
      if (!attempt.dropped()) return;
      this.resetInput(false);
      this.resetPlayback(!!this.playback);
      for (const layer of this.layers.values()) layer.remove();
      this.layers.clear();
      this.stage.style.cursor = '';
      this.setCaps({ clipboard: false, unicode: false });
      this.on.status('reconnecting');
    };
  }

  private get control() {
    return this.channel.active?.socket.readyState === WebSocket.OPEN ? this.controller : undefined;
  }

  private send(cmd: Record<string, unknown>) {
    const ws = this.channel.active?.socket;
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(cmd));
  }

  /** Input for the program, sent only while this connection controls it. */
  private input(cmd: Record<string, unknown>) {
    if (this.control) this.send(cmd);
  }

  /** Takes control of the machine's windows from the connection that has
   * it; a role event follows. */
  takeControl() {
    this.send({ cmd: 'control' });
  }

  /** Gives the keyboard back to the program window (after a menu). */
  focus() {
    this.ime.focus();
  }

  /** Press physical keys in order and release in reverse, preserving Lock. */
  sendCombo(codes: readonly string[]): boolean {
    const keycodes = codes.map((c) => xKeycode(c)).filter((k): k is number => k !== undefined);
    if (!this.control || keycodes.length === 0) return false;
    this.clipboard.recordInput();
    for (const keycode of keycodes) this.input({ cmd: 'key', keycode, down: true });
    for (const keycode of keycodes.reverse()) this.input({ cmd: 'key', keycode, down: false });
    this.ime.focus();
    return true;
  }

  /** Presses or releases one physical key (the virtual keyboard's); a
   * press with capsLock sets the display's Lock to it first. */
  pressKey(code: string, down: boolean, capsLock?: boolean): boolean {
    const keycode = xKeycode(code);
    if (!this.control || keycode === undefined) return false;
    if (down) this.clipboard.recordInput();
    this.input(down && capsLock !== undefined ? { cmd: 'key', keycode, down, capsLock } : { cmd: 'key', keycode, down });
    return true;
  }

  /** Shows px below the program window (the virtual keyboard): the
   * browser window grows by the difference, where the browser lets it. */
  setInset(px: number) {
    const d = Math.round(px) - this.inset;
    if (!d) return;
    this.inset += d;
    try {
      commandWindow().resizeBy(0, d);
    } catch {
      // Not a script-opened window: the window scales into what is left.
    }
  }

  /** Closes this browser window without closing the program window: the
   * program goes on, its window is no longer sent here, and the app shows
   * it again (its pane's header, the status bar). */
  collapse() {
    if (this.channel.stopped || this.collapseTimer !== undefined) return;
    // Announce before close. Only undo if this viewer stayed open.
    this.collapseTimer = commandWindow().setTimeout(() => {
      this.collapseTimer = undefined;
      this.on.collapsed?.(false);
    }, 1000);
    this.on.collapsed?.(true);
    commandWindow().close();
  }

  private message(e: MessageEvent) {
    if (typeof e.data !== 'string') {
      this.frame(e.data as ArrayBuffer);
      return;
    }
    const ev = JSON.parse(e.data);
    switch (ev.ev) {
      case 'window':
        if (ev.window.id !== this.id) break;
        this.resize(ev.window.w, ev.window.h);
        this.on.window(ev.window);
        this.on.status('open');
        break;
      case 'gone':
        if (ev.id !== this.id) break;
        this.dispose();
        this.on.status('gone');
        break;
      case 'layer':
        if (ev.layer.window === this.id) this.layer(ev.layer);
        break;
      case 'layer_gone': {
        this.layers.get(ev.id)?.remove();
        this.layers.delete(ev.id);
        break;
      }
      case 'cursor': {
        const c = ev.cursor;
        this.stage.style.cursor = `url(data:image/png;base64,${c.png}) ${c.xhot} ${c.yhot}, default`;
        break;
      }
      case 'child':
        this.on.child(ev.window);
        break;
      case 'stats':
        if (ev.stats?.window === this.id) this.stats.reported(ev.stats, performance.now());
        break;
      case 'video':
        if (ev.video?.window === this.id) this.startVideo(ev.video);
        break;
      case 'role':
        if (!!this.control !== !!ev.control) this.resetInput(!!ev.control);
        if (
          this.control &&
          commandWindow()?.document.hasFocus() &&
          commandWindow()?.document.activeElement === commandWindow()?.document.body
        )
          this.ime.focus();
        this.on.role?.(!!this.control);
        break;
      case 'caps':
        this.setCaps({ clipboard: !!ev.caps?.clipboard, unicode: !!ev.caps?.unicode });
        break;
      case 'clipboard':
        if (typeof ev.clipboard?.text === 'string') this.clipboard.onRemoteClipboard(ev.clipboard.text);
        break;
    }
  }

  private setCaps(caps: GuiCaps) {
    this.caps = caps;
    this.on.caps?.(caps);
  }

  private resetInput(control: boolean) {
    if (this.controller?.pending) cancelAnimationFrame(this.controller.pending.frame);
    if (this.controller)
      for (const id of this.controller.buttons.keys()) if (this.host.hasPointerCapture(id)) this.host.releasePointerCapture(id);
    this.controller = control ? { pressed: new Set(), buttons: new Map(), wheel: { x: 0, y: 0 } } : undefined;
    this.ime.reset();
  }

  private layer(l: Layer) {
    let el = this.layers.get(l.id);
    if (!el || el.width !== l.w || el.height !== l.h) {
      const next = commandWindow()?.document.createElement('canvas');
      next.dataset.layer = String(l.id);
      next.width = l.w;
      next.height = l.h;
      if (el) el.replaceWith(next);
      else this.stage.appendChild(next);
      this.layers.set(l.id, next);
      el = next;
    }
    el.style.left = `${l.x}px`;
    el.style.top = `${l.y}px`;
  }

  private frame(buf: ArrayBuffer) {
    if (buf.byteLength < FRAME_HEADER) return;
    const dv = new DataView(buf);
    if (dv.getUint32(0) !== this.id) return;
    const seq = dv.getUint32(17);
    this.stats.received(seq, buf.byteLength);
    const playback = this.playback;
    if (!playback) return this.send({ cmd: 'ack', seq });
    const enc = dv.getUint8(16);
    const data = new Uint8Array(buf, FRAME_HEADER);
    const size = this.size;
    if (enc === ENC_VIDEO || enc === ENC_VIDEO_KEY) {
      const stream = playback.video;
      this.queueFrame(
        playback,
        seq,
        () => stream?.decode(data, enc === ENC_VIDEO_KEY, seq),
        (frame) => {
          if (this.size === size) this.drawVideo(frame);
        },
        () => {
          if (this.codecs === 'pictures' || playback.video !== stream || (stream && !stream.needKey)) return;
          const now = performance.now();
          if (now - playback.keyAsked < KEY_ASK_MS) return;
          playback.keyAsked = now;
          this.send({ cmd: 'keyframe' });
        },
      );
    } else {
      const layer = dv.getUint32(4);
      const x = dv.getInt16(8);
      const y = dv.getInt16(10);
      const canvas = layer === this.id ? this.base : this.layers.get(layer);
      const blob = new Blob([data], { type: enc === ENC_JPEG ? 'image/jpeg' : 'image/png' });
      this.queueFrame(
        playback,
        seq,
        () => createImageBitmap(blob),
        (bmp) => {
          // A menu can disappear and another take the same layer id.
          if (canvas?.parentElement === this.stage && (canvas !== this.base || size === this.size))
            this.context(canvas)?.drawImage(bmp, x, y);
        },
      );
    }
  }

  /** Decode immediately. Draw and acknowledge in arrival order, even
   * when a corrupt rectangle is skipped. Late video already has its ack. */
  private queueFrame<T extends ImageBitmap | VideoFrame>(
    owner: Playback,
    seq: number | undefined,
    decode: () => Promise<T | undefined> | undefined,
    draw: (frame: T) => void,
    missing?: () => void,
  ) {
    const start = performance.now();
    const decoded = (async () => {
      try {
        const frame = await decode();
        if (!frame) return;
        if (this.playback !== owner) return frame.close();
        return { frame, at: performance.now(), release: owner.hold(frame) };
      } catch {
        // A rejected decode is a missing frame.
      }
    })();
    owner.drawing = owner.drawing.then(async () => {
      const result = await decoded;
      try {
        if (this.playback !== owner) return;
        if (!result) return missing?.();
        const before = performance.now();
        draw(result.frame);
        if (seq !== undefined) this.stats.drawn(result.at - start, performance.now() - before);
      } catch {
        // A lost canvas must not prevent drawing the next frame.
      } finally {
        result?.release();
        if (seq !== undefined && this.playback === owner) this.send({ cmd: 'ack', seq });
      }
    });
  }

  /** A repeated announcement before a key frame keeps the same decoder.
   * Already queued frames of a replaced stream finish in order. */
  private startVideo(config: VideoConfig) {
    const playback = this.playback;
    if (!playback || this.codecs === 'pictures') return;
    const old = playback.video;
    if (old && !old.broken && sameStream(old.config, config)) return;
    if (old) playback.drawing = playback.drawing.then(playback.hold(old));
    playback.video = config.codec ? this.decoder(playback, config) : undefined;
  }

  private decoder(playback: Playback, config: VideoConfig): VideoStream {
    const current = () => this.playback === playback && playback.video === stream;
    const pictures = () => {
      if (!current()) return;
      // This browser cannot decode the stream, even after reconnecting.
      this.codecs = 'pictures';
      playback.video = undefined;
      stream.close();
      this.send({ cmd: 'pictures' });
    };
    const stream = new VideoStream(config, {
      error: () => {
        if (current()) this.send({ cmd: 'keyframe' });
      },
      late: (f) => {
        if (!current()) return f.close();
        this.queueFrame(
          playback,
          undefined,
          () => Promise.resolve(f),
          (frame) => {
            if (current()) this.drawVideo(frame);
          },
        );
      },
      broken: pictures,
    });
    if (typeof VideoDecoder !== 'undefined' && typeof VideoDecoder.isConfigSupported === 'function') {
      VideoDecoder.isConfigSupported({ codec: config.codec, codedWidth: config.w, codedHeight: config.h, optimizeForLatency: true }).then(
        (r) => {
          if (!r.supported) pictures();
        },
        pictures,
      );
    }
    return stream;
  }

  private drawVideo(f: VideoFrame) {
    const { w, h } = this.size;
    // The coded size is padded; the window is its top left part.
    this.context(this.base)?.drawImage(f, 0, 0, w, h, 0, 0, w, h);
  }

  private context(canvas: HTMLCanvasElement) {
    let c = this.ctx.get(canvas);
    if (c === undefined) {
      c = canvas.getContext('2d');
      this.ctx.set(canvas, c);
    }
    return c;
  }

  private resize(w: number, h: number) {
    if (w === this.size.w && h === this.size.h) return;
    const first = this.size.w === 0;
    this.size = { w, h };
    this.base.width = w;
    this.base.height = h;
    this.stage.style.width = `${w}px`;
    this.stage.style.height = `${h}px`;
    // Follow the program's window size (browsers allow it for windows they
    // opened by script); the content scales when the user resizes.
    if (!first || Math.abs(innerWidth - w) > 2 || Math.abs(innerHeight - this.inset - h) > 2) {
      try {
        commandWindow().resizeTo(w + (outerWidth - innerWidth), h + this.inset + (outerHeight - innerHeight));
      } catch {
        // Not a script-opened window.
      }
    }
    this.fit();
  }

  /** Scales the window to fit this browser window, keeping its aspect. */
  private fit() {
    this.rectDirty = true;
    const { w, h } = this.size;
    if (!w || !h) return;
    const vw = this.host.clientWidth;
    const vh = this.host.clientHeight;
    this.scale = Math.min(vw / w, vh / h);
    const left = Math.max(0, (vw - w * this.scale) / 2);
    const top = Math.max(0, (vh - h * this.scale) / 2);
    this.stage.style.transform = `translate(${left}px, ${top}px) scale(${this.scale})`;
  }

  private ensureRects() {
    if (!this.rectDirty) return;
    const sr = this.stage.getBoundingClientRect();
    this.stageOrigin = { left: sr.left, top: sr.top };
    const hr = this.host.getBoundingClientRect();
    this.hostOrigin = { left: hr.left, top: hr.top };
    this.rectDirty = false;
  }

  /** Window coordinates of a pointer event. */
  private point(e: MouseEvent): { x: number; y: number } {
    this.ensureRects();
    return {
      x: Math.round((e.clientX - this.stageOrigin.left) / this.scale),
      y: Math.round((e.clientY - this.stageOrigin.top) / this.scale),
    };
  }

  private bindInput() {
    const el = this.host;
    const listen = <K extends keyof WindowEventMap>(target: Window | HTMLElement, type: K, fn: (e: WindowEventMap[K]) => void) => {
      target.addEventListener(type, fn as EventListener, { passive: false, signal: this.lifetime.signal });
    };
    el.addEventListener(
      'pointerenter',
      () => {
        this.rectDirty = true;
      },
      { passive: true, signal: this.lifetime.signal },
    );
    listen(el, 'pointermove', (e) => {
      const input = this.control;
      if (!input) return;
      const point = this.point(e);
      if (input.pending) return void Object.assign(input.pending, point);
      const frame = requestAnimationFrame(() => {
        const pending = input.pending;
        input.pending = undefined;
        if (input === this.control && pending) this.input({ cmd: 'pointer', x: pending.x, y: pending.y });
      });
      input.pending = { ...point, frame };
    });
    listen(el, 'pointerdown', (e) => {
      const input = this.control;
      if (!input) return;
      this.rectDirty = true;
      this.clipboard.recordInput();
      el.setPointerCapture(e.pointerId);
      this.ensureRects();
      this.ime.focus(e.clientX - this.hostOrigin.left, e.clientY - this.hostOrigin.top);
      const button = BUTTONS[e.button] ?? 1;
      input.buttons.set(e.pointerId, button);
      this.input({ cmd: 'button', ...this.point(e), button, down: true });
      e.preventDefault();
    });
    const release = (e: PointerEvent) => {
      const input = this.control;
      const button = input?.buttons.get(e.pointerId);
      if (!input || button === undefined) return;
      input.buttons.delete(e.pointerId);
      this.clipboard.recordRelease();
      this.input({ cmd: 'button', ...this.point(e), button, down: false });
    };
    listen(el, 'pointerup', release);
    listen(el, 'pointercancel', release);
    listen(el, 'contextmenu', (e) => e.preventDefault());
    listen(el, 'wheel', (e) => {
      const input = this.control;
      if (!input) return;
      const { wheel } = input;
      e.preventDefault();
      const unit = e.deltaMode === 1 ? WHEEL_STEP : e.deltaMode === 2 ? WHEEL_STEP * 10 : 1;
      wheel.x += e.deltaX * unit;
      wheel.y += e.deltaY * unit;
      const dx = Math.trunc(wheel.x / WHEEL_STEP);
      const dy = Math.trunc(wheel.y / WHEEL_STEP);
      if (!dx && !dy) return;
      wheel.x -= dx * WHEEL_STEP;
      wheel.y -= dy * WHEEL_STEP;
      this.input({ cmd: 'wheel', ...this.point(e), dx, dy });
    });
    const key = (down: boolean) => (e: KeyboardEvent) => {
      const input = this.control;
      if (!input) return;
      // Caps Lock is not sent as a key: on macOS a short press may only
      // switch the input source, leaving the lock as it was, and Chrome there
      // reports the key as a keydown when the lock comes on and a keyup when
      // it goes off, so a lock toggled on the display drifts from this one.
      // Each key press carries the lock's state instead, and the machine sets
      // the display's Lock to it before the key.
      if (e.code === CAPS_LOCK) return;
      // Keep IME composition events isolated from physical X11 keycodes.
      // Release any key the program was already holding when composition started.
      const composing = down ? this.ime.shouldIgnoreKeyDown(e) : this.ime.shouldIgnoreKeyUp(e);
      const held = !down && input.pressed.has(e.code);
      if (composing && !held) return;
      // Command-key shortcuts stay with the browser (close, copy, paste, reload).
      if (e.metaKey && !held) return;
      const keycode = xKeycode(e.code);
      if (keycode === undefined) return;
      if (!down && e.code === input.suppressedPasteKeyup) {
        input.suppressedPasteKeyup = undefined;
        e.preventDefault();
        return;
      }
      if (!down && !held) return;
      e.preventDefault();
      if (down) this.clipboard.recordInput();
      else this.clipboard.recordRelease();
      const capsLock = e.getModifierState(CAPS_LOCK);
      // Before forwarding Ctrl+V / Shift+Insert, sync local clipboard to X11 CLIPBOARD when available.
      if (down && this.clipboard.canSyncClipboard() && isRemotePasteShortcut(e) && typeof navigator.clipboard?.readText === 'function') {
        if (e.repeat) return;
        input.suppressedPasteKeyup = e.code;
        const current = () => this.control === input;
        const modifier = e.ctrlKey ? 'Control' : 'Shift';
        void this.clipboard.syncLocalToRemote(current).then(() => {
          if (!current()) return;
          // Clipboard permissions may take longer than the physical modifier is held.
          const modifierHeld = input.pressed.has(`${modifier}Left`) || input.pressed.has(`${modifier}Right`);
          const modifierCode = xKeycode(`${modifier}Left`);
          if (!modifierHeld) this.input({ cmd: 'key', keycode: modifierCode, down: true, capsLock });
          this.input({ cmd: 'key', keycode, down: true, capsLock });
          this.input({ cmd: 'key', keycode, down: false });
          if (!modifierHeld) this.input({ cmd: 'key', keycode: modifierCode, down: false });
        });
        return;
      }
      if (down) input.pressed.add(e.code);
      else input.pressed.delete(e.code);
      this.input(down ? { cmd: 'key', keycode, down, capsLock } : { cmd: 'key', keycode, down });
    };
    listen(commandWindow(), 'keydown', key(true));
    listen(commandWindow(), 'keyup', key(false));
    listen(commandWindow(), 'copy', (e) => void this.clipboard.handleCopyEvent(e));
    listen(commandWindow(), 'paste', (e) => {
      if (this.clipboard.handlePasteEvent(e, this.getImeMode())) this.ime.input.value = '';
    });
    listen(commandWindow(), 'focus', () => {
      this.rectDirty = true;
      this.ime.focus();
      this.input({ cmd: 'focus' });
    });
    listen(commandWindow(), 'blur', () => {
      if (!this.control) return;
      this.resetInput(true);
      this.input({ cmd: 'release' });
    });
  }
}
