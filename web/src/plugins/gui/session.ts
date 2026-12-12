// Shows one program window in this browser window: frames from the hub are
// drawn on canvases (the window and its menus/tooltips as layers), scaled to
// fit; pointer and keyboard input goes back with window coordinates.
//
// Messages from the hub: JSON events {ev: window | gone | layer |
// layer_gone | cursor | child | stats | video | role} and binary frames
// [window u32][layer u32][x i16][y i16][w u16][h u16][enc u8][seq u32][data]
// (enc 1 JPEG, 2 PNG, 3 video, 4 video key frame). Each frame is
// acknowledged once drawn. The WebSocket's ?video= says which video streams
// this browser decodes (./video.ts); each key frame comes after its
// stream's video event. A video frame of a stream this window was not told
// of asks for the stream and a key frame; a decoder that cannot decode the
// stream has the window sent as pictures (command pictures), also after a
// reconnect. While another connection controls the machine's windows (role
// {control: false}) the window is only viewed: no input is sent until this
// one takes control (takeControl). The toolbar sends keys the keyboard
// lacks or the computer takes for itself (sendCombo, pressKey), and
// collapse closes this browser window leaving the program window open:
// nothing is sent for it until it is shown again.

import { GuiClipboardBridge, isRemotePasteShortcut, type GuiCaps } from './clipboard';
import { GuiImeController, loadGuiImeMode, type GuiImeMode } from './ime';
import { xKeycode } from './keycodes';
import type { GuiWindow } from './state';
import { FrameStats, type StatsView } from './stats';
import { sameStream, videoCodecs, VideoStream, type VideoConfig } from './video';
import { RETRY_RESET_MS, retryDelay } from '../../lib/retry';
import { isPageVisible } from '../../lib/scheduler';
import { openChannel } from '../../lib/transport';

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

export class GuiSession {
  private ws?: WebSocket;
  private disposed = false;
  private gone = false;
  private backoff = BACKOFF_MIN_MS;
  private retry?: number;
  private stage: HTMLDivElement;
  private base: HTMLCanvasElement;
  private layers = new Map<number, { layer: Layer; el: HTMLCanvasElement }>();
  private drawing: Promise<void> = Promise.resolve();
  private size = { w: 0, h: 0 };
  private scale = 1;
  private wheel = { x: 0, y: 0 };
  private pending?: { x: number; y: number };
  private cleanup: (() => void)[] = [];
  private stats = new FrameStats(performance.now());
  private statsTimer?: ReturnType<typeof setInterval>;
  private video?: VideoStream;
  private lastVideoConfig?: VideoConfig;
  /** This browser could not decode the machine's video: pictures only. */
  private pictures = false;
  private keyAsked = -Infinity;
  private paused = false;
  private ctx = new WeakMap<HTMLCanvasElement, CanvasRenderingContext2D | null>();
  private control = true;
  private caps: GuiCaps = { clipboard: false, unicode: false };
  private clipboard: GuiClipboardBridge;
  private ime?: GuiImeController;
  private pressed = new Set<string>();
  private suppressedPasteKeyup?: string;
  private inputEpoch = 0;
  /** Collapsed: this browser window closes without closing the program
   * window. */
  private collapsed = false;
  /** Height this page shows below the window (the virtual keyboard): the
   * browser window is that much taller than the program window. */
  private inset = 0;

  constructor(
    private m: string,
    private id: number,
    private host: HTMLElement,
    private on: SessionEvents,
    input: boolean,
  ) {
    this.stage = document.createElement('div');
    this.stage.className = 'gui-stage';
    this.base = document.createElement('canvas');
    this.stage.appendChild(this.base);
    host.appendChild(this.stage);
    this.clipboard = new GuiClipboardBridge({
      machine: m,
      canControl: () => input && this.control,
      caps: () => this.caps,
      send: (cmd) => this.input(cmd),
    });
    this.listen(window, 'resize', () => this.fit());
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => this.fit());
      ro.observe(host);
      this.cleanup.push(() => ro.disconnect());
    }
    if (typeof document !== 'undefined') {
      const onVisibility = () => this.setPaused(!isPageVisible());
      document.addEventListener('visibilitychange', onVisibility);
      this.cleanup.push(() => document.removeEventListener('visibilitychange', onVisibility));
      if (!isPageVisible()) this.paused = true;
    }
    // Closing this browser window closes the program window (the hub waits
    // briefly, so a reload keeps it). A keepalive request survives the page
    // going away and, unlike a body-less beacon, carries the page's Origin.
    this.listen(window, 'pagehide', () => {
      if (!this.collapsed && input)
        void fetch(`/m/${encodeURIComponent(m)}/gui/${id}/close`, { method: 'POST', keepalive: true }).catch(() => {});
    });
    if (input) this.bindInput();
    if (on.stats && !this.paused) this.startStats();
    this.cleanup.push(() => this.stopStats());
    void this.connect();
  }

  private startStats() {
    if (!this.on.stats || this.statsTimer !== undefined || this.disposed || this.paused) return;
    this.statsTimer = setInterval(() => this.on.stats!(this.stats.take(performance.now())), 1000);
  }

  private stopStats() {
    if (this.statsTimer !== undefined) {
      clearInterval(this.statsTimer);
      this.statsTimer = undefined;
    }
  }

  /** Pauses or resumes decoding and notifies the hub so machine-side video
   * encoding stops while the browser tab or pane is hidden. */
  setPaused(paused: boolean) {
    if (this.disposed || this.paused === paused) return;
    this.paused = paused;
    if (paused) {
      this.stopStats();
      const old = this.video;
      this.video = undefined;
      this.drawing = this.drawing.then(() => old?.close());
      this.send({ cmd: 'pause' });
    } else {
      this.startStats();
      if (this.lastVideoConfig && !this.video) this.video = this.decoder(this.lastVideoConfig);
      this.send({ cmd: 'resume' });
    }
  }

  dispose() {
    this.disposed = true;
    window.clearTimeout(this.retry);
    for (const f of this.cleanup) f();
    this.ime?.dispose();
    this.ws?.close();
    this.video?.close();
    this.stage.remove();
  }

  /** Switches IME text injection between remote Unicode KeySyms ('keysym') and
   * clipboard-paste fallback ('paste'). */
  setImeMode(mode: GuiImeMode) {
    this.ime?.setMode(mode);
    this.ime?.focus();
  }

  /** Returns the current IME text injection mode. */
  getImeMode(): GuiImeMode {
    return this.ime?.getMode() ?? loadGuiImeMode();
  }

  private listen<K extends keyof WindowEventMap>(
    target: Window | HTMLElement,
    type: K,
    fn: (e: WindowEventMap[K]) => void,
    opts?: AddEventListenerOptions,
  ) {
    target.addEventListener(type, fn as EventListener, opts);
    this.cleanup.push(() => target.removeEventListener(type, fn as EventListener, opts));
  }

  private async connect() {
    const codecs = this.pictures ? [] : await videoCodecs();
    if (this.disposed) return;
    const query = codecs.length ? `?video=${codecs.join(',')}` : '';
    const ws = openChannel(`/m/${encodeURIComponent(this.m)}/gui/${this.id}/ws${query}`);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    let openedAt: number | undefined;
    ws.onopen = () => {
      openedAt = performance.now();
      this.stats.reconnected();
      if (this.paused) this.send({ cmd: 'pause' });
    };
    ws.onmessage = (e) => this.message(e);
    ws.onclose = () => {
      if (this.disposed || this.gone) return;
      this.resetInput();
      this.setCaps({ clipboard: false, unicode: false });
      if (openedAt !== undefined && performance.now() - openedAt >= RETRY_RESET_MS) this.backoff = BACKOFF_MIN_MS;
      this.on.status('reconnecting');
      this.retry = window.setTimeout(() => !this.disposed && void this.connect(), retryDelay(this.backoff));
      this.backoff = Math.min(this.backoff * 2, 5000);
    };
  }

  send(cmd: Record<string, unknown>) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(cmd));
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
    this.ime?.focus();
  }

  /** Presses physical keys (KeyboardEvent.code) in order and releases them
   * in reverse: a key combination from the toolbar. The display's Lock is
   * left as it is. False when nothing was sent (another connection
   * controls the windows, or no key the display has). */
  sendCombo(codes: readonly string[]): boolean {
    const keycodes = codes.map((c) => xKeycode(c)).filter((k): k is number => k !== undefined);
    if (!this.control || this.disposed || keycodes.length === 0) return false;
    this.clipboard.recordInput();
    for (const keycode of keycodes) this.input({ cmd: 'key', keycode, down: true });
    for (const keycode of keycodes.reverse()) this.input({ cmd: 'key', keycode, down: false });
    this.ime?.focus();
    return true;
  }

  /** Presses or releases one physical key (the virtual keyboard's); a
   * press with capsLock sets the display's Lock to it first. */
  pressKey(code: string, down: boolean, capsLock?: boolean): boolean {
    const keycode = xKeycode(code);
    if (!this.control || this.disposed || keycode === undefined) return false;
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
      window.resizeBy(0, d);
    } catch {
      // Not a script-opened window: the window scales into what is left.
    }
  }

  /** Closes this browser window without closing the program window: the
   * program goes on, its window is no longer sent here, and the app shows
   * it again (its pane's header, the status bar). */
  collapse() {
    this.collapsed = true;
    this.on.collapsed?.(true);
    window.close();
    // A window the page may not close stays as it was, and says so.
    window.setTimeout(() => {
      this.collapsed = false;
      this.on.collapsed?.(false);
    }, 1000);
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
        if (document.hasFocus() && document.activeElement === document.body) this.ime?.focus();
        break;
      case 'gone':
        if (ev.id !== this.id) break;
        this.gone = true;
        this.on.status('gone');
        break;
      case 'layer':
        this.layer(ev.layer);
        break;
      case 'layer_gone': {
        const l = this.layers.get(ev.id);
        l?.el.remove();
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
        this.control = !!ev.control;
        if (!this.control) this.resetInput();
        this.on.role?.(this.control);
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

  private resetInput() {
    this.inputEpoch++;
    this.pressed.clear();
    this.suppressedPasteKeyup = undefined;
    this.ime?.reset();
  }

  private layer(l: Layer) {
    let entry = this.layers.get(l.id);
    if (!entry) {
      const el = document.createElement('canvas');
      el.dataset.layer = String(l.id);
      this.stage.appendChild(el);
      entry = { layer: l, el };
      this.layers.set(l.id, entry);
    }
    if (entry.el.width !== l.w || entry.el.height !== l.h) {
      entry.el.width = l.w;
      entry.el.height = l.h;
    }
    entry.el.style.left = `${l.x}px`;
    entry.el.style.top = `${l.y}px`;
    entry.layer = l;
  }

  private frame(buf: ArrayBuffer) {
    if (buf.byteLength < FRAME_HEADER) return;
    const dv = new DataView(buf);
    const layer = dv.getUint32(4);
    const x = dv.getInt16(8);
    const y = dv.getInt16(10);
    const enc = dv.getUint8(16);
    const seq = dv.getUint32(17);
    this.stats.received(seq, buf.byteLength);
    if (this.paused) {
      this.send({ cmd: 'ack', seq });
      return;
    }
    if (enc === ENC_VIDEO || enc === ENC_VIDEO_KEY) {
      this.videoFrame(new Uint8Array(buf, FRAME_HEADER), enc === ENC_VIDEO_KEY, seq);
      return;
    }
    const blob = new Blob([new Uint8Array(buf, FRAME_HEADER)], { type: enc === ENC_JPEG ? 'image/jpeg' : 'image/png' });
    // Pictures decode at the same time, as they arrive; they are drawn in
    // order.
    const t0 = performance.now();
    const decoded = createImageBitmap(blob).then((bmp) => ({ bmp, at: performance.now() }));
    decoded.catch(() => undefined); // handled below, in order
    this.drawing = this.drawing.then(async () => {
      try {
        const { bmp, at } = await decoded;
        const t1 = performance.now();
        const canvas = layer === this.id ? this.base : this.layers.get(layer)?.el;
        if (canvas) this.context(canvas)?.drawImage(bmp, x, y);
        bmp.close();
        this.stats.drawn(at - t0, performance.now() - t1);
      } catch {
        // A corrupt image only costs that rectangle.
      }
      this.send({ cmd: 'ack', seq });
    });
  }

  /** A video stream of this window (announced again with each of its key
   * frames: the decoder of the same stream stays): frames after it belong
   * to it. */
  private startVideo(c: VideoConfig) {
    if (c.codec && this.video && !this.video.broken && sameStream(this.video.config, c)) {
      this.lastVideoConfig = c;
      return;
    }
    const old = this.video;
    // Frames of the old stream still queued are decoded with it.
    this.drawing = this.drawing.then(() => old?.close());
    if (!c.codec || this.pictures) {
      this.lastVideoConfig = undefined;
      this.video = undefined;
      return;
    }
    this.lastVideoConfig = c;
    if (this.paused) {
      this.video = undefined;
      return;
    }
    this.video = this.decoder(c);
  }

  /** A decoder of stream c: it asks for a key frame after an error, draws
   * frames that came out late, and has the window sent as pictures when
   * it cannot decode the stream (also when the browser says so before). */
  private decoder(c: VideoConfig): VideoStream {
    const v = new VideoStream(c, {
      error: () => this.send({ cmd: 'keyframe' }),
      late: (f) => {
        this.drawing = this.drawing.then(() => {
          if (!this.paused && !this.disposed && this.video === v) this.drawVideo(f);
          f.close();
        });
      },
      broken: () => this.toPictures(),
    });
    if (typeof VideoDecoder !== 'undefined' && typeof VideoDecoder.isConfigSupported === 'function') {
      VideoDecoder.isConfigSupported({ codec: c.codec, codedWidth: c.w, codedHeight: c.h, optimizeForLatency: true }).then(
        (r) => !r.supported && this.video === v && this.toPictures(),
        () => this.video === v && this.toPictures(),
      );
    }
    return v;
  }

  /** This browser cannot decode the machine's video: the hub sends the
   * window as pictures, now and after reconnecting. */
  private toPictures() {
    if (this.pictures) return;
    this.pictures = true;
    const old = this.video;
    this.video = undefined;
    this.lastVideoConfig = undefined;
    this.drawing = this.drawing.then(() => old?.close());
    this.send({ cmd: 'pictures' });
  }

  /** Asks for a key frame (and the stream's announcement) for a stream
   * this window cannot decode yet, at most every KEY_ASK_MS. */
  private askKey() {
    const now = performance.now();
    if (now - this.keyAsked < KEY_ASK_MS) return;
    this.keyAsked = now;
    this.send({ cmd: 'keyframe' });
  }

  private drawVideo(f: VideoFrame) {
    const { w, h } = this.size;
    // The coded size is padded; the window is its top left part.
    this.context(this.base)?.drawImage(f, 0, 0, w, h, 0, 0, w, h);
  }

  private videoFrame(data: Uint8Array, key: boolean, seq: number) {
    const v = this.video;
    // Pipeline WebCodecs decoding with canvas drawing: start decoding as soon
    // as the frame arrives (like createImageBitmap for pictures) and serialize
    // only canvas drawImage + ack in arrival order.
    const t0 = performance.now();
    const decoded = v ? v.decode(data, key, seq).then((f) => ({ f, at: performance.now() })) : Promise.resolve({ f: undefined, at: t0 });
    decoded.catch(() => ({ f: undefined, at: performance.now() }));
    this.drawing = this.drawing.then(async () => {
      const { f, at } = await decoded;
      if (f) {
        if (this.paused || this.disposed) {
          f.close();
        } else {
          const t1 = performance.now();
          this.drawVideo(f);
          f.close();
          this.stats.drawn(at - t0, performance.now() - t1);
        }
      } else if (!this.paused && !this.pictures && (!v || v.needKey)) {
        // Joined or fell behind mid-stream, or a stream this window was not
        // told of: the hub sends the stream again and a key frame.
        this.askKey();
      }
      this.send({ cmd: 'ack', seq });
    });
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
        window.resizeTo(w + (outerWidth - innerWidth), h + this.inset + (outerHeight - innerHeight));
      } catch {
        // Not a script-opened window.
      }
    }
    this.fit();
  }

  /** Scales the window to fit this browser window, keeping its aspect. */
  private fit() {
    const { w, h } = this.size;
    if (!w || !h) return;
    const vw = this.host.clientWidth;
    const vh = this.host.clientHeight;
    this.scale = Math.min(vw / w, vh / h);
    const left = Math.max(0, (vw - w * this.scale) / 2);
    const top = Math.max(0, (vh - h * this.scale) / 2);
    this.stage.style.transform = `translate(${left}px, ${top}px) scale(${this.scale})`;
  }

  /** Window coordinates of a pointer event. */
  private point(e: MouseEvent): { x: number; y: number } {
    const r = this.stage.getBoundingClientRect();
    return { x: Math.round((e.clientX - r.left) / this.scale), y: Math.round((e.clientY - r.top) / this.scale) };
  }

  private bindInput() {
    const el = this.host;
    this.ime = new GuiImeController({
      host: el,
      canControl: () => this.control,
      onCommit: (text, mode) => this.clipboard.commitIme(text, mode),
    });
    this.listen(el, 'pointermove', (e) => {
      // At most one motion per animation frame.
      const first = !this.pending;
      this.pending = this.point(e);
      if (first)
        requestAnimationFrame(() => {
          if (this.pending) this.input({ cmd: 'pointer', ...this.pending });
          this.pending = undefined;
        });
    });
    this.listen(el, 'pointerdown', (e) => {
      if (!this.control) return;
      this.clipboard.recordInput();
      el.setPointerCapture(e.pointerId);
      const rect = el.getBoundingClientRect();
      this.ime?.focus(e.clientX - rect.left, e.clientY - rect.top);
      this.input({ cmd: 'button', ...this.point(e), button: BUTTONS[e.button] ?? 1, down: true });
      e.preventDefault();
    });
    this.listen(el, 'pointerup', (e) => {
      this.clipboard.recordRelease();
      this.input({ cmd: 'button', ...this.point(e), button: BUTTONS[e.button] ?? 1, down: false });
    });
    this.listen(el, 'contextmenu', (e) => e.preventDefault());
    this.listen(
      el,
      'wheel',
      (e) => {
        if (!this.control) return;
        e.preventDefault();
        const unit = e.deltaMode === 1 ? WHEEL_STEP : e.deltaMode === 2 ? WHEEL_STEP * 10 : 1;
        this.wheel.x += e.deltaX * unit;
        this.wheel.y += e.deltaY * unit;
        const dx = Math.trunc(this.wheel.x / WHEEL_STEP);
        const dy = Math.trunc(this.wheel.y / WHEEL_STEP);
        if (!dx && !dy) return;
        this.wheel.x -= dx * WHEEL_STEP;
        this.wheel.y -= dy * WHEEL_STEP;
        this.input({ cmd: 'wheel', ...this.point(e), dx, dy });
      },
      { passive: false },
    );
    const key = (down: boolean) => (e: KeyboardEvent) => {
      if (!this.control) return;
      // Caps Lock is not sent as a key: on macOS a short press may only
      // switch the input source, leaving the lock as it was, and Chrome there
      // reports the key as a keydown when the lock comes on and a keyup when
      // it goes off, so a lock toggled on the display drifts from this one.
      // Each key press carries the lock's state instead, and the machine sets
      // the display's Lock to it before the key.
      if (e.code === CAPS_LOCK) return;
      // Keep IME composition events isolated from physical X11 keycodes.
      // Release any key the program was already holding when composition started.
      const composing = down ? this.ime?.shouldIgnoreKeyDown(e) : this.ime?.shouldIgnoreKeyUp(e);
      const held = !down && this.pressed.has(e.code);
      if (composing && !held) return;
      // Command-key shortcuts stay with the browser (close, copy, paste, reload).
      if (e.metaKey && !held) return;
      const keycode = xKeycode(e.code);
      if (keycode === undefined) return;
      if (!down && this.suppressedPasteKeyup && e.code === this.suppressedPasteKeyup) {
        this.suppressedPasteKeyup = undefined;
        e.preventDefault();
        return;
      }
      e.preventDefault();
      if (down) this.clipboard.recordInput();
      else this.clipboard.recordRelease();
      const capsLock = e.getModifierState(CAPS_LOCK);
      // Before forwarding Ctrl+V / Shift+Insert, sync local clipboard to X11 CLIPBOARD when available.
      if (down && this.clipboard.canSyncClipboard() && isRemotePasteShortcut(e) && typeof navigator.clipboard?.readText === 'function') {
        if (e.repeat) return;
        this.suppressedPasteKeyup = e.code;
        const epoch = this.inputEpoch;
        const current = () => !this.disposed && this.control && this.inputEpoch === epoch;
        const modifier = e.ctrlKey ? 'Control' : 'Shift';
        void this.clipboard.syncLocalToRemote(current).then(() => {
          if (!current()) return;
          // Clipboard permissions may take longer than the physical modifier is held.
          const modifierHeld = this.pressed.has(`${modifier}Left`) || this.pressed.has(`${modifier}Right`);
          const modifierCode = xKeycode(`${modifier}Left`);
          if (!modifierHeld) this.input({ cmd: 'key', keycode: modifierCode, down: true, capsLock });
          this.input({ cmd: 'key', keycode, down: true, capsLock });
          this.input({ cmd: 'key', keycode, down: false });
          if (!modifierHeld) this.input({ cmd: 'key', keycode: modifierCode, down: false });
        });
        return;
      }
      if (down) this.pressed.add(e.code);
      else this.pressed.delete(e.code);
      this.input(down ? { cmd: 'key', keycode, down, capsLock } : { cmd: 'key', keycode, down });
    };
    this.listen(window, 'keydown', key(true));
    this.listen(window, 'keyup', key(false));
    this.listen(window, 'copy', (e) => void this.clipboard.handleCopyEvent(e));
    this.listen(window, 'paste', (e) => {
      if (this.clipboard.handlePasteEvent(e, this.getImeMode()) && this.ime) this.ime.input.value = '';
    });
    this.listen(window, 'focus', () => {
      this.ime?.focus();
      this.input({ cmd: 'focus' });
    });
    // Keys held when focus leaves would stay pressed in the program.
    this.listen(window, 'blur', () => {
      this.resetInput();
      this.input({ cmd: 'release' });
    });
  }
}
