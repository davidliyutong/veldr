// @vitest-environment jsdom
//
// A program window viewed while another connection controls the machine's
// windows (gui/session.ts): its input is not sent until it takes control.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GuiSession, type SessionEvents } from '../session';
import { FakeDecoder, installVideo } from './fakeDecoder';

// The shell's channel, here the stand-in WebSocket of each test.
vi.mock('@host/channel', () => ({ openChannel: (path: string) => new globalThis.WebSocket(path) }));

class FakeWS {
  static last: FakeWS;
  static readonly OPEN = 1;
  readyState = 0;
  binaryType = '';
  sent: Record<string, unknown>[] = [];
  onopen?: () => void;
  onmessage?: (e: { data: string | ArrayBuffer }) => void;
  onclose?: () => void;
  constructor(readonly url: string) {
    FakeWS.last = this;
  }
  send(s: string) {
    this.sent.push(JSON.parse(s));
  }
  open(control = true) {
    this.readyState = FakeWS.OPEN;
    this.onopen?.();
    this.event({ ev: 'window', window: { id: 7, title: 'app', w: 320, h: 240 } });
    this.role(control);
  }
  close() {
    this.readyState = 3;
    this.onclose?.();
  }
  event(ev: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(ev) });
  }
  role(control: boolean) {
    this.event({ ev: 'role', control });
  }
  frame(seq: number, enc: number, layer = 7) {
    const dv = new DataView(new ArrayBuffer(25));
    dv.setUint32(0, 7);
    dv.setUint32(4, layer);
    dv.setUint8(16, enc);
    dv.setUint32(17, seq);
    dv.setUint8(21, 0xee); // FakeDecoder holds the chunk for explicit delivery.
    this.onmessage?.({ data: dv.buffer });
  }
  get acks() {
    return this.sent.filter((c) => c.cmd === 'ack').map((c) => c.seq);
  }
}

const config = { window: 7, codec: 'vp8', encoder: 'libvpx', w: 320, h: 240 };
const settle = () => vi.advanceTimersByTimeAsync(0);
let host: HTMLDivElement;
let current: GuiSession | undefined;
async function open(events: Partial<SessionEvents> = {}, control = true, Session = GuiSession) {
  current?.dispose();
  current = new Session('m1', 7, host, { status: () => {}, window: () => {}, child: () => {}, ...events });
  await settle();
  const ws = FakeWS.last;
  ws.open(control);
  return { s: current, ws };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', FakeWS);
  vi.stubGlobal('resizeTo', vi.fn());
  host = document.body.appendChild(document.createElement('div'));
  Object.defineProperties(host, { clientWidth: { value: 320 }, clientHeight: { value: 240 } });
});
afterEach(() => {
  current?.dispose();
  current = undefined;
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('a viewed program window', () => {
  it('sends input only while it controls the windows, and asks for control', async () => {
    const roles: boolean[] = [];
    const { s, ws } = await open({ role: (role) => roles.push(role) }, false);
    const key = () => window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyA' }));
    const keys = () => ws.sent.filter((c) => c.cmd === 'key').length;

    key();
    expect(keys()).toBe(0);
    s.takeControl();
    expect(ws.sent.at(-1)).toEqual({ cmd: 'control' });
    ws.role(true);
    key();
    expect(keys()).toBe(1);
    expect(roles).toEqual([false, true]);
    host.dispatchEvent(new MouseEvent('pointermove', { clientX: 3, clientY: 4 }));
    host.dispatchEvent(new WheelEvent('wheel', { deltaY: 30 }));
    ws.role(false);
    ws.role(true);
    host.dispatchEvent(new WheelEvent('wheel', { deltaY: 30 }));
    window.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyA' }));
    vi.advanceTimersToNextFrame();
    expect(ws.sent.map((c) => c.cmd)).toEqual(['control', 'key']);
  });

  it('replays the paste chord if the modifier was released during clipboard permission', async () => {
    const prior = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    let finishRead!: (text: string) => void;
    const read = new Promise<string>((resolve) => (finishRead = resolve));
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { readText: () => read } });
    try {
      const { ws } = await open();
      ws.event({ ev: 'caps', caps: { clipboard: true, unicode: true } });
      const key = (type: 'keydown' | 'keyup', code: string, ctrlKey = false) =>
        window.dispatchEvent(new KeyboardEvent(type, { code, ctrlKey }));
      key('keydown', 'ControlLeft', true);
      key('keydown', 'KeyV', true);
      key('keyup', 'KeyV', true);
      key('keyup', 'ControlLeft');
      finishRead('中文');
      await read;
      await Promise.resolve();
      expect(ws.sent).toEqual([
        { cmd: 'key', keycode: 37, down: true, capsLock: false },
        { cmd: 'key', keycode: 37, down: false },
        { cmd: 'clipboard', text: '中文' },
        { cmd: 'key', keycode: 37, down: true, capsLock: false },
        { cmd: 'key', keycode: 55, down: true, capsLock: false },
        { cmd: 'key', keycode: 55, down: false },
        { cmd: 'key', keycode: 37, down: false },
      ]);
      // A control handover retires an outstanding paste, even if we regain control.
      ws.sent.length = 0;
      key('keydown', 'KeyV', true);
      ws.role(false);
      ws.role(true);
      await settle();
      expect(ws.sent).toEqual([]);
    } finally {
      if (prior) Object.defineProperty(navigator, 'clipboard', prior);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('sends the toolbar’s combinations and keys in order, only while it controls the windows', async () => {
    const { s, ws } = await open();
    const keys = () =>
      ws.sent.filter((c) => c.cmd === 'key').map((c) => `${c.keycode}${c.down ? 'v' : '^'}${'capsLock' in c ? c.capsLock : ''}`);
    // Ctrl (37) Alt (64) T (28): pressed in order, released in reverse;
    // the display's Lock is left alone. A key the display lacks is dropped.
    expect(s.sendCombo(['ControlLeft', 'AltLeft', 'KeyT', 'Fn'])).toBe(true);
    expect(keys()).toEqual(['37v', '64v', '28v', '28^', '64^', '37^']);
    ws.sent.length = 0;
    expect(s.pressKey('KeyA', true, true)).toBe(true);
    expect(s.pressKey('KeyA', false, true)).toBe(true);
    expect(keys()).toEqual(['38vtrue', '38^']);
    expect(s.sendCombo(['Fn'])).toBe(false);
    ws.role(false);
    ws.sent.length = 0;
    expect(s.sendCombo(['KeyT'])).toBe(false);
    expect(s.pressKey('KeyT', true)).toBe(false);
    expect(keys()).toEqual([]);
  });

  it('closes the program window when its browser window closes, unless collapsed', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response()));
    vi.stubGlobal('fetch', fetchMock);
    const close = vi.spyOn(window, 'close').mockImplementation(() => {});
    const { ws } = await open();
    const leave = () => window.dispatchEvent(new Event('pagehide'));
    ws.role(false);
    leave();
    expect(fetchMock).not.toHaveBeenCalled();
    ws.role(true);
    leave();
    expect(fetchMock).toHaveBeenCalledWith('/m/m1/gui/7/close', expect.objectContaining({ method: 'POST', keepalive: true }));
    fetchMock.mockClear();
    const collapsed = vi.fn();
    const { s } = await open({ collapsed });
    s.collapse();
    expect(close).toHaveBeenCalledOnce();
    expect(collapsed.mock.calls).toEqual([[true]]);
    leave();
    expect(fetchMock).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(collapsed.mock.calls).toEqual([[true], [false]]);
    leave();
    expect(fetchMock).toHaveBeenCalledOnce();
    s.collapse();
    s.dispose();
    vi.advanceTimersByTime(1000);
    expect(collapsed.mock.calls.at(-1)).toEqual([true]);
  });

  // macOS may turn a Caps Lock press into an input source switch that leaves
  // the lock as it was, and Chrome there reports the key as a keydown when
  // the lock comes on and a keyup when it goes off: the key is not sent, each
  // key press carries the lock's state.
  it('keeps Caps Lock local and sends its state with each key press', async () => {
    const { ws } = await open();
    const key = (type: 'keydown' | 'keyup', code: string, modifierCapsLock: boolean) => {
      const e = new KeyboardEvent(type, { code, modifierCapsLock, cancelable: true });
      window.dispatchEvent(e);
      return e.defaultPrevented;
    };
    // An input source switch: the key goes down and up, the lock stays off.
    expect(key('keydown', 'CapsLock', true)).toBe(false);
    expect(key('keyup', 'CapsLock', false)).toBe(false);
    key('keydown', 'KeyA', false);
    key('keyup', 'KeyA', false);
    // The lock turned on.
    key('keydown', 'CapsLock', true);
    key('keydown', 'KeyA', true);
    key('keyup', 'KeyA', true);
    expect(ws.sent).toEqual([
      { cmd: 'key', keycode: 38, down: true, capsLock: false },
      { cmd: 'key', keycode: 38, down: false },
      { cmd: 'key', keycode: 38, down: true, capsLock: true },
      { cmd: 'key', keycode: 38, down: false },
    ]);
  });

  it('pauses on visibilitychange hidden and resumes when visible again, stopping and restarting the 1s stats timer', async () => {
    const previous = Object.getOwnPropertyDescriptor(document, 'hidden');
    const statsCalls = vi.fn();
    const { ws } = await open({ stats: statsCalls });
    const hide = (hidden: boolean) => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
      document.dispatchEvent(new Event('visibilitychange'));
    };
    try {
      // Active: stats timer fires every 1s.
      await vi.advanceTimersByTimeAsync(2000);
      expect(statsCalls).toHaveBeenCalledTimes(2);

      // Hidden -> setPaused(true) stops the 1s stats timer (zero timers while paused).
      hide(true);
      expect(ws.sent.at(-1)).toEqual({ cmd: 'pause' });
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(5000);
      expect(statsCalls).toHaveBeenCalledTimes(2);

      // Visible -> setPaused(false) restarts the 1s stats timer.
      hide(false);
      expect(ws.sent.at(-1)).toEqual({ cmd: 'resume' });
      await vi.advanceTimersByTimeAsync(2000);
      expect(statsCalls).toHaveBeenCalledTimes(4);
    } finally {
      if (previous) Object.defineProperty(document, 'hidden', previous);
      else Reflect.deleteProperty(document, 'hidden');
    }
  });

  function canvas() {
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
    return drawImage;
  }

  it('retires pending pictures and old socket callbacks before reconnecting', async () => {
    const status = vi.fn();
    const draw = canvas();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    let release!: (image: unknown) => void;
    const pending = new Promise((resolve) => {
      release = resolve;
    });
    const queued = { close: vi.fn() },
      stale = { close: vi.fn() },
      fresh = { close: vi.fn() };
    vi.stubGlobal('createImageBitmap', vi.fn().mockReturnValueOnce(pending).mockResolvedValueOnce(queued).mockResolvedValue(fresh));
    const { s, ws } = await open({ status });
    ws.frame(1, 1);
    ws.frame(2, 2);
    await settle();
    ws.close();
    expect(queued.close).toHaveBeenCalledOnce();
    window.dispatchEvent(new Event('pagehide'));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(s.pressKey('KeyA', true)).toBe(false);
    await vi.advanceTimersByTimeAsync(600);
    const current = FakeWS.last;
    expect(current).not.toBe(ws);
    current.open();
    ws.event({ ev: 'gone', id: 7 });
    ws.close();
    current.frame(1, 1);
    await settle();
    expect(current.acks).toEqual([1]);
    release(stale);
    await settle();
    expect(draw).toHaveBeenCalledOnce();
    expect(draw).toHaveBeenCalledWith(fresh, 0, 0);
    expect(stale.close).toHaveBeenCalledOnce();
    expect(current.acks).toEqual([1]);
    current.event({ ev: 'gone', id: 7 });
    current.event({ ev: 'window', window: { id: 7, w: 12, h: 12 } });
    window.dispatchEvent(new Event('pagehide'));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(status.mock.calls.flat()).toEqual(['open', 'reconnecting', 'open', 'gone']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('pipelines decoding, preserves draw and ack order and releases even an undrawable frame', async () => {
    installVideo();
    const draw = canvas();
    const { ws } = await open();
    ws.event({ ev: 'video', video: config });
    const decoder = FakeDecoder.made[0];
    ws.frame(1, 4);
    ws.frame(2, 3);
    expect(decoder.held).toEqual([1, 2]);
    const second = decoder.frame(2);
    await settle();
    expect(draw).not.toHaveBeenCalled();
    draw.mockImplementationOnce(() => {
      throw new Error('lost canvas');
    });
    const first = decoder.frame(1);
    await settle();
    expect(draw.mock.calls.map(([frame]) => frame.timestamp)).toEqual([1, 2]);
    expect(ws.acks).toEqual([1, 2]);
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledOnce();
  });

  it('recovers a video stream it missed, and falls back to pictures', async () => {
    installVideo();
    vi.stubGlobal('isSecureContext', true);
    // Probe WebCodecs afresh, then reconnect with the same viewer.
    vi.resetModules();
    const { GuiSession: Session } = await import('../session');
    const { ws } = await open({}, true, Session);
    expect(ws.url).toContain('video=avc1,vp8');
    ws.frame(1, 3);
    ws.frame(2, 3);
    await settle();
    expect(ws.sent.filter((c) => c.cmd === 'keyframe')).toHaveLength(1);
    expect(ws.acks).toEqual([1, 2]);
    ws.event({ ev: 'video', video: config });
    ws.event({ ev: 'video', video: config });
    expect(FakeDecoder.made).toHaveLength(1);
    expect(FakeDecoder.made[0].config).toMatchObject({ codec: 'vp8', optimizeForLatency: true });
    FakeDecoder.supported = false;
    ws.event({ ev: 'video', video: { ...config, w: 640, h: 480 } });
    expect(FakeDecoder.made).toHaveLength(2);
    await settle();
    expect(ws.sent.at(-1)).toEqual({ cmd: 'pictures' });
    ws.close();
    await vi.advanceTimersByTimeAsync(600);
    expect(FakeWS.last).not.toBe(ws);
    expect(FakeWS.last.url).not.toContain('video=');
  });

  it('caches stageOrigin and hostOrigin across 240Hz pointermove bursts and invalidates on resize, ResizeObserver, capture scroll, and pointerenter', async () => {
    const roCallbacks: Array<() => void> = [];
    const OrigRO = globalThis.ResizeObserver;
    class StubRO {
      constructor(private cb: ResizeObserverCallback) {
        roCallbacks.push(() => this.cb([], this as unknown as ResizeObserver));
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', StubRO);

    try {
      const { ws } = await open();
      const stage = host.querySelector<HTMLElement>('.gui-stage')!;
      let stageLeft = 10;
      let stageTop = 20;
      let hostLeft = 5;
      let hostTop = 15;
      const stageRectSpy = vi.spyOn(stage, 'getBoundingClientRect').mockImplementation(() => ({
        left: stageLeft,
        top: stageTop,
        right: stageLeft + 320,
        bottom: stageTop + 240,
        width: 320,
        height: 240,
        x: stageLeft,
        y: stageTop,
        toJSON: () => ({}),
      }));
      const hostRectSpy = vi.spyOn(host, 'getBoundingClientRect').mockImplementation(() => ({
        left: hostLeft,
        top: hostTop,
        right: hostLeft + 320,
        bottom: hostTop + 240,
        width: 320,
        height: 240,
        x: hostLeft,
        y: hostTop,
        toJSON: () => ({}),
      }));

      // 100 consecutive pointermove events read getBoundingClientRect() ONLY ONCE.
      for (let i = 0; i < 100; i++) {
        host.dispatchEvent(new MouseEvent('pointermove', { clientX: 50 + i, clientY: 60 + i }));
      }
      vi.advanceTimersToNextFrame();
      expect(stageRectSpy).toHaveBeenCalledTimes(1);
      expect(hostRectSpy).toHaveBeenCalledTimes(1);
      expect(ws.sent.at(-1)).toEqual({ cmd: 'pointer', x: 50 + 99 - 10, y: 60 + 99 - 20 });

      // Capture-phase window scroll (even on a nested non-bubbling scrollable ancestor) invalidates cache.
      stageLeft = 40;
      stageTop = 50;
      const scroller = document.createElement('div');
      document.body.appendChild(scroller);
      try {
        scroller.dispatchEvent(new Event('scroll', { bubbles: false }));
      } finally {
        scroller.remove();
      }
      host.dispatchEvent(new MouseEvent('pointermove', { clientX: 100, clientY: 120 }));
      vi.advanceTimersToNextFrame();
      expect(stageRectSpy).toHaveBeenCalledTimes(2);
      expect(ws.sent.at(-1)).toEqual({ cmd: 'pointer', x: 60, y: 70 });

      // window.resize invalidates cache via fit().
      stageLeft = 0;
      stageTop = 0;
      window.dispatchEvent(new Event('resize'));
      host.dispatchEvent(new MouseEvent('pointermove', { clientX: 80, clientY: 90 }));
      vi.advanceTimersToNextFrame();
      expect(stageRectSpy).toHaveBeenCalledTimes(3);
      expect(ws.sent.at(-1)).toEqual({ cmd: 'pointer', x: 80, y: 90 });

      // ResizeObserver invalidates cache via fit().
      stageLeft = 15;
      stageTop = 25;
      for (const cb of roCallbacks) cb();
      host.dispatchEvent(new MouseEvent('pointermove', { clientX: 80, clientY: 90 }));
      vi.advanceTimersToNextFrame();
      expect(stageRectSpy).toHaveBeenCalledTimes(4);
      expect(ws.sent.at(-1)).toEqual({ cmd: 'pointer', x: 65, y: 65 });

      // pointerenter on host invalidates cache (e.g. after sidebar resize shifts host without resizing host).
      stageLeft = 30;
      stageTop = 10;
      hostLeft = 30;
      hostTop = 10;
      host.dispatchEvent(new Event('pointerenter'));
      host.dispatchEvent(new MouseEvent('pointermove', { clientX: 80, clientY: 90 }));
      vi.advanceTimersToNextFrame();
      expect(stageRectSpy).toHaveBeenCalledTimes(5);
      expect(ws.sent.at(-1)).toEqual({ cmd: 'pointer', x: 50, y: 80 });

      // pointerdown invalidates cached rects so clicking after a layout shift without resize/pointerenter
      // uses fresh coordinates, while subsequent pointermoves reuse the refreshed cache with 0 extra reads.
      stageLeft = 45;
      stageTop = 25;
      hostLeft = 45;
      hostTop = 25;
      host.setPointerCapture = vi.fn();
      host.hasPointerCapture = vi.fn(() => false);
      host.dispatchEvent(new MouseEvent('pointerdown', { clientX: 70, clientY: 50, button: 0 }));
      expect(stageRectSpy).toHaveBeenCalledTimes(6);
      expect(hostRectSpy).toHaveBeenCalledTimes(6);
      expect(ws.sent.at(-1)).toEqual({ cmd: 'button', x: 25, y: 25, button: 1, down: true });

      for (let i = 0; i < 10; i++) {
        host.dispatchEvent(new MouseEvent('pointermove', { clientX: 75 + i, clientY: 55 + i }));
      }
      vi.advanceTimersToNextFrame();
      expect(stageRectSpy).toHaveBeenCalledTimes(6);
      expect(hostRectSpy).toHaveBeenCalledTimes(6);

      // window focus invalidates cached rects (e.g. layout shifted while window was unfocused).
      stageLeft = 20;
      stageTop = 30;
      window.dispatchEvent(new Event('focus'));
      host.dispatchEvent(new MouseEvent('pointermove', { clientX: 80, clientY: 90 }));
      vi.advanceTimersToNextFrame();
      expect(stageRectSpy).toHaveBeenCalledTimes(7);
      expect(ws.sent.at(-1)).toEqual({ cmd: 'pointer', x: 60, y: 60 });
    } finally {
      vi.stubGlobal('ResizeObserver', OrigRO);
    }
  });

  it('invalidates cached rects on visualViewport resize and scroll', async () => {
    const vv = new EventTarget();
    const prevVV = Object.getOwnPropertyDescriptor(window, 'visualViewport');
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: vv });
    try {
      const { ws } = await open();
      const stage = host.querySelector<HTMLElement>('.gui-stage')!;
      let stageLeft = 10;
      const stageRectSpy = vi.spyOn(stage, 'getBoundingClientRect').mockImplementation(() => ({
        left: stageLeft,
        top: 0,
        right: stageLeft + 320,
        bottom: 240,
        width: 320,
        height: 240,
        x: stageLeft,
        y: 0,
        toJSON: () => ({}),
      }));

      host.dispatchEvent(new MouseEvent('pointermove', { clientX: 50, clientY: 50 }));
      vi.advanceTimersToNextFrame();
      expect(stageRectSpy).toHaveBeenCalledTimes(1);
      expect(ws.sent.at(-1)).toEqual({ cmd: 'pointer', x: 40, y: 50 });

      stageLeft = 22;
      vv.dispatchEvent(new Event('resize'));
      host.dispatchEvent(new MouseEvent('pointermove', { clientX: 50, clientY: 50 }));
      vi.advanceTimersToNextFrame();
      expect(stageRectSpy).toHaveBeenCalledTimes(2);
      expect(ws.sent.at(-1)).toEqual({ cmd: 'pointer', x: 28, y: 50 });

      stageLeft = 30;
      vv.dispatchEvent(new Event('scroll'));
      host.dispatchEvent(new MouseEvent('pointermove', { clientX: 50, clientY: 50 }));
      vi.advanceTimersToNextFrame();
      expect(stageRectSpy).toHaveBeenCalledTimes(3);
      expect(ws.sent.at(-1)).toEqual({ cmd: 'pointer', x: 20, y: 50 });
    } finally {
      if (prevVV) Object.defineProperty(window, 'visualViewport', prevVV);
      else Reflect.deleteProperty(window, 'visualViewport');
    }
  });
});
