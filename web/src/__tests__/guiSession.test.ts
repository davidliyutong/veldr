// @vitest-environment jsdom
//
// A program window viewed while another connection controls the machine's
// windows (gui/session.ts): its input is not sent until it takes control.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GuiSession } from '../plugins/gui/session';

// The shell's channel, here the stand-in WebSocket of each test.
vi.mock('../lib/transport', () => ({ openChannel: (path: string) => new globalThis.WebSocket(path) }));

class FakeWS {
  static last: FakeWS;
  static readonly OPEN = 1;
  readyState = 1;
  binaryType = '';
  sent: Record<string, unknown>[] = [];
  onopen?: () => void;
  onmessage?: (e: { data: string }) => void;
  onclose?: () => void;
  constructor(readonly url: string) {
    FakeWS.last = this;
  }
  send(s: string) {
    this.sent.push(JSON.parse(s));
  }
  close() {}
  event(ev: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(ev) });
  }
}

const realWS = globalThis.WebSocket;

beforeEach(() => {
  globalThis.WebSocket = FakeWS as unknown as typeof WebSocket;
  window.resizeTo = vi.fn();
});
afterEach(() => {
  globalThis.WebSocket = realWS;
});

describe('a viewed program window', () => {
  it('sends input only while it controls the windows, and asks for control', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const roles: boolean[] = [];
    const s = new GuiSession('m1', 7, host, { status: () => {}, window: () => {}, child: () => {}, role: (c) => roles.push(c) }, true);
    await new Promise((r) => setTimeout(r, 0));
    const ws = FakeWS.last;
    const key = () => window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyA' }));
    const keys = () => ws.sent.filter((c) => c.cmd === 'key').length;

    ws.event({ ev: 'role' }); // another connection controls
    key();
    expect(keys()).toBe(0);
    s.takeControl();
    expect(ws.sent.at(-1)).toEqual({ cmd: 'control' });
    ws.event({ ev: 'role', control: true });
    key();
    expect(keys()).toBe(1);
    expect(roles).toEqual([false, true]);
    s.dispose();
  });

  it('replays the paste chord if the modifier was released during clipboard permission', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const prior = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    let finishRead!: (text: string) => void;
    const read = new Promise<string>((resolve) => (finishRead = resolve));
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { readText: () => read } });
    const s = new GuiSession('m1', 7, host, { status: () => {}, window: () => {}, child: () => {} }, true);
    try {
      await new Promise((r) => setTimeout(r, 0));
      const ws = FakeWS.last;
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
    } finally {
      s.dispose();
      host.remove();
      if (prior) Object.defineProperty(navigator, 'clipboard', prior);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('sends the toolbar’s combinations and keys in order, only while it controls the windows', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const s = new GuiSession('m1', 7, host, { status: () => {}, window: () => {}, child: () => {} }, true);
    await new Promise((r) => setTimeout(r, 0));
    const ws = FakeWS.last;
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
    ws.event({ ev: 'role' }); // another connection controls
    ws.sent.length = 0;
    expect(s.sendCombo(['KeyT'])).toBe(false);
    expect(s.pressKey('KeyT', true)).toBe(false);
    expect(keys()).toEqual([]);
    s.dispose();
  });

  it('closes the program window when its browser window closes, unless collapsed', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response()));
    vi.stubGlobal('fetch', fetchMock);
    const close = vi.spyOn(window, 'close').mockImplementation(() => {});
    const host = document.createElement('div');
    document.body.appendChild(host);
    try {
      let s = new GuiSession('m1', 7, host, { status: () => {}, window: () => {}, child: () => {} }, true);
      window.dispatchEvent(new Event('pagehide'));
      expect(fetchMock).toHaveBeenCalledWith('/m/m1/gui/7/close', expect.objectContaining({ method: 'POST', keepalive: true }));
      s.dispose();
      fetchMock.mockClear();
      s = new GuiSession('m1', 7, host, { status: () => {}, window: () => {}, child: () => {} }, true);
      const collapsed = vi.fn();
      s.dispose();
      s = new GuiSession('m1', 7, host, { status: () => {}, window: () => {}, child: () => {}, collapsed }, true);
      vi.useFakeTimers();
      s.collapse();
      expect(close).toHaveBeenCalledOnce();
      // The app's other windows hear of it before the window goes (a
      // message posted as a page goes away may never come).
      expect(collapsed.mock.calls).toEqual([[true]]);
      window.dispatchEvent(new Event('pagehide'));
      expect(fetchMock).not.toHaveBeenCalled();
      // A window that stayed open says so, and closing it later closes the
      // program window.
      vi.advanceTimersByTime(1000);
      expect(collapsed.mock.calls).toEqual([[true], [false]]);
      window.dispatchEvent(new Event('pagehide'));
      expect(fetchMock).toHaveBeenCalledOnce();
      vi.useRealTimers();
      s.dispose();
    } finally {
      close.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  // macOS may turn a Caps Lock press into an input source switch that leaves
  // the lock as it was, and Chrome there reports the key as a keydown when
  // the lock comes on and a keyup when it goes off: the key is not sent, each
  // key press carries the lock's state.
  it('keeps Caps Lock local and sends its state with each key press', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const s = new GuiSession('m1', 7, host, { status: () => {}, window: () => {}, child: () => {} }, true);
    await new Promise((r) => setTimeout(r, 0));
    const ws = FakeWS.last;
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
    s.dispose();
    host.remove();
  });

  it('pauses on visibilitychange hidden and resumes when visible again, stopping and restarting the 1s stats timer', async () => {
    vi.useFakeTimers();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const statsCalls: number[] = [];
    const s = new GuiSession('m1', 7, host, { status: () => {}, window: () => {}, child: () => {}, stats: () => statsCalls.push(1) }, true);
    try {
      await vi.advanceTimersByTimeAsync(0);
      const ws = FakeWS.last;

      // Active: stats timer fires every 1s.
      await vi.advanceTimersByTimeAsync(2000);
      expect(statsCalls).toHaveLength(2);

      // Hidden -> setPaused(true) stops the 1s stats timer (zero timers while paused).
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      document.dispatchEvent(new Event('visibilitychange'));
      expect(ws.sent.at(-1)).toEqual({ cmd: 'pause' });
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(5000);
      expect(statsCalls).toHaveLength(2);

      // Visible -> setPaused(false) restarts the 1s stats timer.
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
      document.dispatchEvent(new Event('visibilitychange'));
      expect(ws.sent.at(-1)).toEqual({ cmd: 'resume' });
      await vi.advanceTimersByTimeAsync(2000);
      expect(statsCalls).toHaveLength(4);
    } finally {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
      s.dispose();
      host.remove();
      vi.useRealTimers();
    }
  });

  it('pipelines video frame decode ahead of canvas draw while preserving ack order', async () => {
    const decodeStarted: number[] = [];
    const resolvers = new Map<number, (f: { timestamp: number; close(): void }) => void>();
    const drawn: number[] = [];
    const realDecoder = globalThis.VideoDecoder;
    const realChunk = globalThis.EncodedVideoChunk;
    const realGetContext = HTMLCanvasElement.prototype.getContext;
    class FakeDecoder {
      private output: (f: { timestamp: number; close(): void }) => void;
      constructor(init: { output(f: { timestamp: number; close(): void }): void }) {
        this.output = init.output;
      }
      configure() {}
      decode(chunk: { timestamp: number }) {
        decodeStarted.push(chunk.timestamp);
        resolvers.set(chunk.timestamp, (f) => this.output(f));
      }
      close() {}
    }
    class FakeChunk {
      readonly timestamp: number;
      constructor(init: { timestamp: number }) {
        this.timestamp = init.timestamp;
      }
    }
    globalThis.VideoDecoder = FakeDecoder as unknown as typeof VideoDecoder;
    globalThis.EncodedVideoChunk = FakeChunk as unknown as typeof EncodedVideoChunk;
    HTMLCanvasElement.prototype.getContext = (() => ({
      drawImage: (f: { timestamp: number }) => drawn.push(f.timestamp),
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    try {
      const host = document.createElement('div');
      document.body.appendChild(host);
      const s = new GuiSession('m1', 7, host, { status: () => {}, window: () => {}, child: () => {} }, true);
      await new Promise((r) => setTimeout(r, 0));
      const ws = FakeWS.last;
      ws.event({ ev: 'window', window: { id: 7, title: 'app', w: 320, h: 240 } });
      ws.event({ ev: 'video', video: { window: 7, codec: 'vp8', encoder: 'libvpx', w: 320, h: 240 } });

      const makeFrame = (seq: number, key: boolean) => {
        const buf = new ArrayBuffer(25);
        const dv = new DataView(buf);
        dv.setUint32(0, 7);
        dv.setUint32(4, 7);
        dv.setUint8(16, key ? 4 : 3);
        dv.setUint32(17, seq);
        return buf;
      };

      // Deliver frame 1 and frame 2 back-to-back before frame 1 finishes decoding.
      ws.onmessage?.({ data: makeFrame(1, true) as unknown as string });
      ws.onmessage?.({ data: makeFrame(2, false) as unknown as string });
      // Frame 2 must have started decoding immediately (pipelined) before frame 1 drew.
      expect(decodeStarted).toEqual([1, 2]);
      expect(drawn).toEqual([]);

      // Even if frame 2 decodes first, draw & ack strictly preserve arrival order [1, 2].
      resolvers.get(2)!({ timestamp: 2, close() {} });
      await new Promise((r) => setTimeout(r, 0));
      expect(drawn).toEqual([]);
      resolvers.get(1)!({ timestamp: 1, close() {} });
      await new Promise((r) => setTimeout(r, 0));
      expect(drawn).toEqual([1, 2]);
      expect(ws.sent.filter((c) => c.cmd === 'ack').map((c) => c.seq)).toEqual([1, 2]);
      s.dispose();
    } finally {
      globalThis.VideoDecoder = realDecoder;
      globalThis.EncodedVideoChunk = realChunk;
      HTMLCanvasElement.prototype.getContext = realGetContext;
    }
  });
  // A video frame of a stream this window was not told of (its start was
  // lost) asks for the stream and a key frame, at most every half second;
  // a stream announced again with a key frame keeps its decoder; a decoder
  // that cannot decode has the window sent as pictures, also after a
  // reconnect.
  it('recovers a video stream it missed, and falls back to pictures', async () => {
    const made: Array<{ configured?: VideoDecoderConfig }> = [];
    const realDecoder = globalThis.VideoDecoder;
    const realChunk = globalThis.EncodedVideoChunk;
    let supported = true;
    class FakeDecoder {
      static isConfigSupported = async () => ({ supported });
      configured?: VideoDecoderConfig;
      constructor() {
        made.push(this);
      }
      configure(c: VideoDecoderConfig) {
        this.configured = c;
      }
      decode() {}
      close() {}
    }
    globalThis.VideoDecoder = FakeDecoder as unknown as typeof VideoDecoder;
    globalThis.EncodedVideoChunk = class {} as unknown as typeof EncodedVideoChunk;
    Object.defineProperty(globalThis, 'isSecureContext', { configurable: true, value: true });
    try {
      // A module of its own: the browser's codecs are probed again.
      vi.resetModules();
      const { GuiSession: Session } = await import('../plugins/gui/session');
      const host = document.createElement('div');
      document.body.appendChild(host);
      const s = new Session('m1', 7, host, { status: () => {}, window: () => {}, child: () => {} }, true);
      await new Promise((r) => setTimeout(r, 0));
      const ws = FakeWS.last;
      expect(ws.url).toContain('video=avc1,vp8');
      ws.event({ ev: 'window', window: { id: 7, title: 'app', w: 320, h: 240 } });
      const frame = (seq: number, key: boolean) => {
        const buf = new ArrayBuffer(25);
        const dv = new DataView(buf);
        dv.setUint32(0, 7);
        dv.setUint32(4, 7);
        dv.setUint8(16, key ? 4 : 3);
        dv.setUint32(17, seq);
        ws.onmessage?.({ data: buf as unknown as string });
      };
      const asked = () => ws.sent.filter((c) => c.cmd === 'keyframe').length;
      frame(1, false);
      frame(2, false);
      await new Promise((r) => setTimeout(r, 0));
      expect(asked()).toBe(1);
      expect(ws.sent.filter((c) => c.cmd === 'ack').map((c) => c.seq)).toEqual([1, 2]);
      const config = { window: 7, codec: 'vp8', encoder: 'libvpx', w: 320, h: 240 };
      ws.event({ ev: 'video', video: config });
      ws.event({ ev: 'video', video: config });
      expect(made).toHaveLength(1);
      expect(made[0].configured).toMatchObject({ codec: 'vp8', optimizeForLatency: true });
      // Another stream (resized): a decoder of its own; one the browser
      // does not decode: pictures.
      supported = false;
      ws.event({ ev: 'video', video: { ...config, w: 640, h: 480 } });
      expect(made).toHaveLength(2);
      await new Promise((r) => setTimeout(r, 0));
      expect(ws.sent.at(-1)).toEqual({ cmd: 'pictures' });
      vi.useFakeTimers();
      ws.onclose?.();
      await vi.advanceTimersByTimeAsync(1100);
      vi.useRealTimers();
      expect(FakeWS.last).not.toBe(ws);
      expect(FakeWS.last.url).not.toContain('video=');
      s.dispose();
    } finally {
      globalThis.VideoDecoder = realDecoder;
      globalThis.EncodedVideoChunk = realChunk;
    }
  });
});
