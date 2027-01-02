// @vitest-environment jsdom
//
// Wave 5A terminal VT frame-budgeting, snapshot decode protection, and
// time-sliced hidden->visible catch-up tests:
// - Inline fast path (<= 32 KiB, < 4ms) vs visibleQueue frame budget (6ms / 128 KiB) + deferred ack()
// - onHidden() strict FIFO ordering (visibleQueue prepended ahead of hiddenQueue)
// - flushVisibleSync() before copy, search, selection, resize, reattach, and EOF closed
// - Time-sliced snapshot decode withholding FrameKind.Output acks above 64 KiB + onDeferredOutput handoff
// - Time-sliced onShown() draining <= 64 KiB / 8ms sync and deferring excess to visibleQueue
// - Slab-pinning guard (Wave 4B binary view mode safety) on both visibleQueue and hiddenQueue

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FrameKind, deltaPayload, snapshotPayload } from '@workspace/hub-contract/terminal';
import { resetSharedWebGLHost } from '@workspace/terminal/vt/sharedCanvas';
import { resetSlotTracker } from '@workspace/terminal/vt/slotTracker';
import { TermPane } from '@workspace/terminal/vt/pane';
import { closeFind, openFind, useFind } from '@workspace/terminal/vt/find';
import { Terminal, newFrame, type Frame } from '@workspace/terminal/vt/terminal';
import { PENDING_OUTPUT_FLUSH_BYTES, TerminalReplica, type DeferredOutputChunk, type ReplicaOptions } from '../src/vt/pane/replica';
import { PaneStreamController, type PaneStreamHost } from '../src/vt/pane/streamController';
import {
  HIDDEN_DRAIN_INTERVAL_MS,
  INLINE_FAST_MAX_BYTES,
  INLINE_FAST_MAX_MS,
  SHOW_SYNC_BUDGET_MS,
  SHOW_SYNC_MAX_BYTES,
  VISIBLE_PARSE_BUDGET_MS,
  VISIBLE_PARSE_MAX_BYTES,
} from '../src/vt/pane/types';
import { snapshot } from '../src/vt/snapshot';
import { DEFAULT_APPEARANCE, PaneLink, capture, vt } from './paneLink';

vi.mock('@workspace/terminal/vt/module', async (actual) => {
  const real = await actual<typeof import('@workspace/terminal/vt/module')>();
  return { ...real, loadVt: () => Promise.resolve(vt) };
});

const ANSI = [
  0x000000, 0xcd0000, 0x00cd00, 0xcdcd00, 0x0000ee, 0xcd00cd, 0x00cdcd, 0xe5e5e5, 0x7f7f7f, 0xff0000, 0x00ff00, 0xffff00, 0x5c5cff,
  0xff00ff, 0x00ffff, 0xffffff,
];
const enc = (s: string) => new TextEncoder().encode(s);

function makeFake2D() {
  return {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    globalAlpha: 1,
    font: '',
    textBaseline: '',
    clearRect() {},
    fillRect() {},
    drawImage() {},
    save() {},
    restore() {},
    beginPath() {},
    rect() {},
    clip() {},
    moveTo() {},
    lineTo() {},
    arcTo() {},
    stroke() {},
    fillText() {},
    measureText: () => ({ width: 8, fontBoundingBoxAscent: 11, fontBoundingBoxDescent: 3 }),
    getImageData: (_x: number, _y: number, w: number, h: number) => ({ data: new Uint8ClampedArray(Math.max(1, w * h * 4)) }),
  };
}

function makeFakeGL(): WebGL2RenderingContext {
  let objId = 1;
  return {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    TEXTURE_2D: 0x0de1,
    TEXTURE0: 0x84c0,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    NEAREST: 0x2600,
    CLAMP_TO_EDGE: 0x812f,
    ARRAY_BUFFER: 0x8892,
    STREAM_DRAW: 0x88e0,
    STATIC_DRAW: 0x88e4,
    DYNAMIC_DRAW: 0x88e8,
    FLOAT: 0x1406,
    UNSIGNED_BYTE: 0x1401,
    RGBA: 0x1908,
    RGBA8: 0x8058,
    FRAMEBUFFER: 0x8d40,
    READ_FRAMEBUFFER: 0x8ca8,
    DRAW_FRAMEBUFFER: 0x8ca9,
    COLOR_ATTACHMENT0: 0x8ce0,
    UNPACK_ALIGNMENT: 0x0cf5,
    UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
    SCISSOR_TEST: 0x0c11,
    BLEND: 0x0be2,
    SRC_ALPHA: 0x0302,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    ONE: 1,
    TRIANGLE_STRIP: 0x0005,
    COLOR_BUFFER_BIT: 0x4000,
    isContextLost: () => false,
    createProgram: () => ({ id: objId++ }),
    deleteProgram() {},
    createShader: () => ({ id: objId++ }),
    shaderSource() {},
    compileShader() {},
    getShaderParameter: () => true,
    getShaderInfoLog: () => '',
    attachShader() {},
    detachShader() {},
    deleteShader() {},
    linkProgram() {},
    getProgramParameter: () => true,
    getProgramInfoLog: () => '',
    getUniformLocation: (_p: unknown, name: string) => ({ name }),
    getAttribLocation: () => 0,
    createTexture: () => ({ id: objId++ }),
    deleteTexture() {},
    bindTexture() {},
    activeTexture() {},
    texParameteri() {},
    pixelStorei() {},
    texImage2D() {},
    texSubImage2D() {},
    createFramebuffer: () => ({ id: objId++ }),
    deleteFramebuffer() {},
    bindFramebuffer() {},
    framebufferTexture2D() {},
    blitFramebuffer() {},
    createVertexArray: () => ({ id: objId++ }),
    deleteVertexArray() {},
    bindVertexArray() {},
    createBuffer: () => ({ id: objId++ }),
    deleteBuffer() {},
    bindBuffer() {},
    bufferData() {},
    bufferSubData() {},
    enableVertexAttribArray() {},
    vertexAttribPointer() {},
    vertexAttribDivisor() {},
    useProgram() {},
    uniform1i() {},
    uniform1f() {},
    uniform2f() {},
    uniform4f() {},
    enable() {},
    disable() {},
    blendFuncSeparate() {},
    viewport() {},
    scissor() {},
    clearColor() {},
    clear() {},
    drawArrays() {},
    drawArraysInstanced() {},
    getExtension: () => ({ loseContext() {} }),
  } as unknown as WebGL2RenderingContext;
}

function makeSlotEl(parent: Element, initial: { left: number; top: number; width: number; height: number }) {
  const rect = { ...initial };
  const el = parent.ownerDocument.createElement('div');
  el.className = 'term-host';
  Object.defineProperty(el, 'clientWidth', { get: () => rect.width, configurable: true });
  Object.defineProperty(el, 'clientHeight', { get: () => rect.height, configurable: true });
  el.getBoundingClientRect = () =>
    ({
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
      right: rect.left + rect.width,
      bottom: rect.top + rect.height,
      x: rect.left,
      y: rect.top,
      toJSON: () => rect,
    }) as DOMRect;
  parent.append(el);
  return { el, rect };
}

function makeTerm(cols = 80, rows = 24) {
  const t = new Terminal(vt, cols, rows);
  t.setColors({ fg: 0xf0f0f0, bg: 0x0a0a0a, cursor: 0xf0f0f0, palette: ANSI });
  t.setScrollback(5000);
  return t;
}

function makeMultiPageSnapshot() {
  const src = makeTerm(80, 24);
  try {
    const block = ('0123456789abcdef'.repeat(4) + '\r\n').repeat(400);
    for (let i = 0; i < 6; i++) src.writeText(block);
    return snapshot(vt, (src as unknown as { t: number }).t);
  } finally {
    src.dispose();
  }
}

function makeManualRaf() {
  const queue: Array<{ id: number; cb: FrameRequestCallback; cancelled: boolean }> = [];
  let nextId = 1;
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    const entry = { id: nextId++, cb, cancelled: false };
    queue.push(entry);
    return entry.id;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    const entry = queue.find((x) => x.id === id);
    if (entry) entry.cancelled = true;
  });
  return {
    queue,
    pendingCount: () => queue.filter((x) => !x.cancelled).length,
    stepOne: (ts = performance.now()) => {
      while (queue.length > 0) {
        const entry = queue.shift()!;
        if (!entry.cancelled) {
          entry.cb(ts);
          return true;
        }
      }
      return false;
    },
    flushBatch: (ts = performance.now()) => {
      const batch = queue.splice(0);
      let ran = 0;
      for (const entry of batch) {
        if (!entry.cancelled) {
          entry.cb(ts);
          ran++;
        }
      }
      return ran;
    },
    flushAll: (maxFrames = 32) => {
      let frames = 0;
      while (frames < maxFrames && queue.some((x) => !x.cancelled)) {
        const batch = queue.splice(0);
        for (const entry of batch) {
          if (!entry.cancelled) entry.cb(performance.now());
        }
        frames++;
      }
      return frames;
    },
  };
}

function makeDirectController(link: PaneLink, address: string, replicaOpts?: ReplicaOptions) {
  let term: Terminal | undefined;
  let frame: Frame = newFrame(80, 24);
  let sentGrid = { cols: 0, rows: 0 };
  let hidden = false;
  let disposed = false;
  let scheduleCount = 0;
  let historyProgress = 0;

  const host: PaneStreamHost = {
    o: link.options(address),
    getVt: () => vt,
    getTerm: () => term,
    setTerm: (t) => {
      term = t;
    },
    getFrame: () => frame,
    setFrame: (f) => {
      frame = f;
    },
    getRenderer: () => undefined,
    getMetrics: () => undefined,
    getAppearance: () => DEFAULT_APPEARANCE,
    getGrid: () => ({ cols: 80, rows: 24 }),
    getSentGrid: () => sentGrid,
    setSentGrid: (g) => {
      sentGrid = g;
    },
    sendResize: () => {},
    scheduleResizeVerify: () => {},
    clearResizeVerify: () => {},
    isDisposed: () => disposed,
    isHidden: () => hidden,
    isFocused: () => false,
    getFocused: () => false,
    onFocusChange: () => {},
    getScrollOffsetPx: () => 0,
    resetScrollOffset: () => {},
    onHistoryProgress: () => {
      historyProgress++;
    },
    resetCursorAndBlink: () => {},
    resetHold: () => {},
    onHold: () => {},
    schedule: () => {
      scheduleCount++;
    },
  };

  const ctrl = new PaneStreamController(host, replicaOpts);
  ctrl.start();
  return {
    ctrl,
    get term() {
      return term;
    },
    get hidden() {
      return hidden;
    },
    set hidden(v: boolean) {
      hidden = v;
    },
    get scheduleCount() {
      return scheduleCount;
    },
    resetScheduleCount() {
      scheduleCount = 0;
    },
    get historyProgress() {
      return historyProgress;
    },
    dispose() {
      disposed = true;
      ctrl.dispose();
      term?.dispose();
      term = undefined;
    },
  };
}

describe('Wave 5A: frame-budgeted visible VT parsing, snapshot decode protection, and time-sliced show', () => {
  let origOffscreen: unknown;

  beforeEach(() => {
    vi.useFakeTimers();
    Object.defineProperty(window, 'innerWidth', { value: 1000, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 600, configurable: true });
    Object.defineProperty(window, 'devicePixelRatio', { value: 1, configurable: true });

    const g = globalThis as { OffscreenCanvas?: unknown };
    origOffscreen = g.OffscreenCanvas;
    g.OffscreenCanvas = class {
      constructor(
        public width: number,
        public height: number,
      ) {}
      getContext() {
        return makeFake2D();
      }
    };

    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((kind: string) => {
      if (kind === 'webgl2') return makeFakeGL() as never;
      if (kind === '2d') return makeFake2D() as never;
      return null;
    });
  });

  afterEach(() => {
    closeFind();
    resetSharedWebGLHost(document);
    resetSlotTracker(document);
    document.body.replaceChildren();
    delete document.documentElement.dataset.termLayer;
    (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas = origOffscreen;
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function makeAttachedPane(address: string, opts?: { synchronized?: boolean }) {
    const roCbs: ResizeObserverCallback[] = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(cb: ResizeObserverCallback) {
          roCbs.push(cb);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    const raf = makeManualRaf();
    const link = new PaneLink();
    if (opts?.synchronized) link.held = true;
    const slot = makeSlotEl(document.body, { left: 0, top: 0, width: 800, height: 400 });
    const ta = document.createElement('textarea');
    slot.el.append(ta);
    const pane = new TermPane(slot.el, null, ta, link.options(address), DEFAULT_APPEARANCE);

    await vi.advanceTimersByTimeAsync(100);
    if (opts?.synchronized) {
      const image = capture('$ init\r\n');
      link.handler!.synchronized!('ep1');
      link.handler!.output(snapshotPayload(10n, image, 0, image.bytes.length), FrameKind.Snapshot);
      link.release!();
      await vi.advanceTimersByTimeAsync(50);
      raf.flushAll();
    } else {
      await vi.advanceTimersByTimeAsync(700);
      link.handler!.output(enc('$ ready\r\n'));
      await vi.advanceTimersByTimeAsync(700);
      raf.flushAll();
    }
    link.acked = 0;
    return { pane, link, slot, ta, raf, roCbs };
  }

  it('uses 0-frame inline fast path up to 32 KiB / 4ms, queues burst overflow with withheld ack(), and drains 128 KiB / 6ms per frame', async () => {
    const { pane, link, raf } = await makeAttachedPane('t-visible-budget');
    const origWrite = Terminal.prototype.write;
    const writeSpy = vi.spyOn(Terminal.prototype, 'write');

    // 1. Small typing echo (<= INLINE_FAST_MAX_BYTES) parses inline synchronously and acks immediately!
    const echo = enc('echo-ok\r\n');
    link.handler!.output(echo);
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(link.acked).toBe(echo.byteLength);
    raf.flushAll();
    expect(pane.screenText()).toContain('echo-ok');

    // 2. Burst exceeding 32 KiB: first 2 x 16 KiB parse inline & ack immediately;
    //    300 KiB raw tail + final marker queue in visibleQueue with ZERO immediate write and ZERO ack!
    link.acked = 0;
    writeSpy.mockClear();
    const c16 = enc('A'.repeat(16 * 1024));
    const huge = enc('B'.repeat(300 * 1024));
    const tail = enc('\r\nVISIBLE-DRAIN-DONE');

    link.handler!.output(c16);
    link.handler!.output(c16);
    expect(writeSpy).toHaveBeenCalledTimes(2);
    expect(link.acked).toBe(INLINE_FAST_MAX_BYTES);

    link.handler!.output(huge);
    link.handler!.output(tail);
    // Overflow chunks are queued: zero additional inline write and zero additional ack!
    expect(writeSpy).toHaveBeenCalledTimes(2);
    expect(link.acked).toBe(INLINE_FAST_MAX_BYTES);
    expect(raf.pendingCount()).toBeGreaterThan(0);

    // Frame 1: draw() -> drainVisible() slices exactly 128 KiB from `huge`, acks 128 KiB, re-schedules next frame!
    raf.flushBatch();
    expect(link.acked).toBe(INLINE_FAST_MAX_BYTES + VISIBLE_PARSE_MAX_BYTES);
    expect(raf.pendingCount()).toBeGreaterThan(0);

    // Frame 2: slices next 128 KiB, acks 128 KiB, re-schedules!
    raf.flushBatch();
    expect(link.acked).toBe(INLINE_FAST_MAX_BYTES + 2 * VISIBLE_PARSE_MAX_BYTES);
    expect(raf.pendingCount()).toBeGreaterThan(0);

    // Frame 3: drains remaining 44 KiB + tail marker, acks remainder, stops re-scheduling!
    raf.flushBatch();
    const totalSent = c16.byteLength * 2 + huge.byteLength + tail.byteLength;
    expect(link.acked).toBe(totalSent);
    expect(pane.screenText()).toContain('VISIBLE-DRAIN-DONE');

    // 3. Time budget check on inline fast path (> INLINE_FAST_MAX_MS = 4ms triggers queuing even under 32 KiB).
    let now = 1000;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => now);
    writeSpy.mockClear();
    link.acked = 0;
    // First small write takes 5ms (> 4ms): completes inline & acks, next small chunk must queue!
    writeSpy.mockImplementationOnce(function (this: Terminal, data: Uint8Array) {
      now += INLINE_FAST_MAX_MS + 1;
      origWrite.call(this, data);
    });
    const small1 = enc('s1');
    const small2 = enc('s2');
    link.handler!.output(small1);
    expect(link.acked).toBe(small1.byteLength);
    link.handler!.output(small2);
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(link.acked).toBe(small1.byteLength);

    // Next draw() resets frameParseMs/frameParseBytes, drains small2, and restores 0-frame inline fast path!
    raf.flushBatch();
    expect(link.acked).toBe(small1.byteLength + small2.byteLength);
    const small3 = enc('s3');
    link.handler!.output(small3);
    expect(link.acked).toBe(small1.byteLength + small2.byteLength + small3.byteLength);

    nowSpy.mockRestore();
    pane.dispose();
  });

  it('delivers sequenced FrameKind.Output chunks whole without slicing while respecting frame byte and time budgets', async () => {
    const { pane, link, raf } = await makeAttachedPane('t-sync-budget', { synchronized: true });
    let seq = 10n;
    const sendDelta = (bytes: Uint8Array) => {
      seq += BigInt(bytes.byteLength);
      const payload = deltaPayload(seq, bytes);
      link.handler!.output(payload, FrameKind.Output);
      return payload.byteLength;
    };

    // 4 x 50 KiB sequenced chunks: none fits in 32 KiB fast path -> all 4 queued with 0 ack!
    const chunks = [
      new Uint8Array(50 * 1024).fill(0x41),
      new Uint8Array(50 * 1024).fill(0x42),
      new Uint8Array(50 * 1024).fill(0x43),
      enc('X'.repeat(50 * 1024 - 12) + '\r\nSEQ-ALL-OK'),
    ];
    const sizes = chunks.map(sendDelta);
    expect(link.acked).toBe(0);

    // Frame 1: drains chunks 0 and 1 (~100 KiB <= 128 KiB; adding chunk 2 would exceed 128 KiB so it stops cleanly).
    raf.flushBatch();
    expect(link.acked).toBe(sizes[0]! + sizes[1]!);
    expect(raf.pendingCount()).toBeGreaterThan(0);

    // Frame 2: drains chunks 2 and 3 (~100 KiB) and reaches exact final text with zero seq gap!
    raf.flushBatch();
    expect(link.acked).toBe(sizes.reduce((a, b) => a + b, 0));
    expect(pane.screenText()).toContain('SEQ-ALL-OK');

    // Time-budget check inside drainVisible(): if chunk 0 takes >= VISIBLE_PARSE_BUDGET_MS, chunk 1 defers to next frame.
    let now = 5000;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => now);
    link.acked = 0;
    const s1 = sendDelta(new Uint8Array(40 * 1024).fill(0x44));
    const s2 = sendDelta(new Uint8Array(40 * 1024).fill(0x45));
    expect(link.acked).toBe(0);
    const origWrite = Terminal.prototype.write;
    const writeSpy = vi.spyOn(Terminal.prototype, 'write').mockImplementationOnce(function (this: Terminal, data: Uint8Array) {
      now += VISIBLE_PARSE_BUDGET_MS + 1;
      origWrite.call(this, data);
    });
    raf.flushBatch();
    expect(link.acked).toBe(s1);
    expect(raf.pendingCount()).toBeGreaterThan(0);
    raf.flushBatch();
    expect(link.acked).toBe(s1 + s2);

    writeSpy.mockRestore();
    nowSpy.mockRestore();
    pane.dispose();
  });

  it('preserves strict FIFO ordering on onHidden() by prepending visibleQueue ahead of hiddenQueue (raw and sequenced)', async () => {
    // 1. Sequenced stream: any out-of-order delivery throws `terminal: output gap` and detaches!
    const { pane, link, raf } = await makeAttachedPane('t-fifo-sync', { synchronized: true });
    let seq = 10n;
    const makePayload = (text: string) => {
      const b = enc(text);
      seq += BigInt(b.byteLength);
      return deltaPayload(seq, b);
    };

    // Overflow fast path so A and B sit queued in visibleQueue (unacked).
    const pad = 'P'.repeat(INLINE_FAST_MAX_BYTES + 100);
    const pA = makePayload(`${pad}\r\nORDER-A-`);
    const pB = makePayload('ORDER-B-');
    link.handler!.output(pA, FrameKind.Output);
    link.handler!.output(pB, FrameKind.Output);
    expect(link.acked).toBe(0);

    // Hide pane BEFORE rAF runs: A and B move to hiddenQueue without premature ack!
    pane.setShown(false);
    expect(link.acked).toBe(0);

    // While hidden, C arrives -> appended AFTER A and B!
    const pC = makePayload('ORDER-C');
    link.handler!.output(pC, FrameKind.Output);
    expect(link.acked).toBe(0);

    // Reveal pane and flush frames: A -> B -> C apply in strict seq order with zero detach!
    pane.setShown(true);
    raf.flushAll();
    expect(link.detached).toEqual([]);
    expect(pane.screenText()).toContain('ORDER-A-ORDER-B-ORDER-C');
    expect(link.acked).toBe(pA.byteLength + pB.byteLength + pC.byteLength);

    pane.dispose();
  });

  it('calls flushVisibleSync() before copy/selection, search, resize, reattach, and EOF closed', async () => {
    // A. Selection / copy & search observe queued visible output immediately without waiting for rAF.
    const a = await makeAttachedPane('t-flush-copy');
    const pad = 'Z'.repeat(INLINE_FAST_MAX_BYTES + 64);
    const payloadA = enc(`${pad}\r\nCOMMITTED-COPY-SEARCH`);
    a.link.handler!.output(payloadA);
    // Not consumed yet!
    expect(a.link.acked).toBe(0);

    a.pane.selectAll();
    expect(a.pane.selectionText()).toContain('COMMITTED-COPY-SEARCH');
    expect(a.link.acked).toBe(payloadA.byteLength);

    // Queue another overflow burst and trigger search via useFind -> flushes synchronously!
    a.link.acked = 0;
    const payloadSearch = enc(`${pad}\r\nFIND-ME-NOW`);
    a.link.handler!.output(payloadSearch);
    expect(a.link.acked).toBe(0);
    openFind('a', 't-flush-copy', 'FIND-ME-NOW');
    expect(useFind.getState().total).toBeGreaterThanOrEqual(1);
    expect(a.link.acked).toBe(payloadSearch.byteLength);
    closeFind();

    // B. Resize (remeasure AND ResizeObserver grid change) flushes visibleQueue synchronously before resizing.
    a.link.acked = 0;
    const payloadResize = enc(`${pad}\r\nBEFORE-RESIZE`);
    a.link.handler!.output(payloadResize);
    expect(a.link.acked).toBe(0);
    a.slot.rect.width = 640;
    a.pane.remeasure();
    expect(a.link.acked).toBe(payloadResize.byteLength);
    a.pane.selectAll();
    expect(a.pane.selectionText()).toContain('BEFORE-RESIZE');

    a.link.acked = 0;
    const payloadRoResize = enc(`${pad}\r\nBEFORE-RO-RESIZE`);
    a.link.handler!.output(payloadRoResize);
    expect(a.link.acked).toBe(0);
    a.slot.rect.width = 720;
    for (const cb of a.roCbs) cb([{ target: a.slot.el } as unknown as ResizeObserverEntry], {} as ResizeObserver);
    expect(a.link.acked).toBe(payloadRoResize.byteLength);
    a.pane.selectAll();
    expect(a.pane.selectionText()).toContain('BEFORE-RO-RESIZE');

    // C. Reattach flushes visibleQueue synchronously before detaching.
    a.link.acked = 0;
    const payloadReattach = enc(`${pad}\r\nBEFORE-REATTACH`);
    a.link.handler!.output(payloadReattach);
    expect(a.link.acked).toBe(0);
    expect(a.pane.reattach()).toBe(true);
    expect(a.link.acked).toBe(payloadReattach.byteLength);
    expect(a.link.detached).toEqual([1]);
    a.pane.dispose();

    // D. EOF closed synchronously drains remaining visibleQueue before finalizing exit.
    const b = await makeAttachedPane('t-flush-eof');
    const payloadEof = enc(`${pad}\r\nFINAL-EXIT-TEXT`);
    b.link.handler!.output(payloadEof);
    expect(b.link.acked).toBe(0);
    b.link.handler!.closed('exited', 0);
    b.pane.selectAll();
    expect(b.pane.selectionText()).toContain('FINAL-EXIT-TEXT');
    b.pane.dispose();
  });

  it('protects time-sliced snapshot decode: keeps acking Snapshots, withholds Output acks above 64 KiB, and defers pendingOutput to visibleQueue', async () => {
    const raf = makeManualRaf();
    const image = makeMultiPageSnapshot();

    // 1. Direct TerminalReplica verification: onDeferredOutput vs synchronous flushHistory().
    let repTerm: Terminal | undefined;
    let deferredChunks: DeferredOutputChunk[] = [];
    let completed = false;
    const rep = new TerminalReplica(
      vt,
      'ep-direct',
      {
        current: () => repTerm!,
        begin: () => {},
        install: (decoder, prefix) => {
          repTerm = new Terminal(vt, 1, 1, {}, { decoder, prefix });
        },
        complete: (restored) => {
          if (restored) completed = true;
        },
        onDeferredOutput: (chunks) => {
          deferredChunks = chunks;
        },
      },
      undefined,
      { historyBudgetMs: 0, historyMaxSteps: 1 },
    );

    expect(PENDING_OUTPUT_FLUSH_BYTES).toBe(1024 * 1024);
    rep.accept(FrameKind.Snapshot, snapshotPayload(100n, image, 0, image.bytes.length));
    expect(rep.loadingHistory).toBe(true);

    // Feed 160 KiB (> old 64 KiB cap) of live Output while decoding -> must NOT prematurely flush!
    const d1 = new Uint8Array(80 * 1024).fill(0x41);
    const d2 = enc('B'.repeat(80 * 1024 - 12) + '\r\nDEFERRED-OK');
    const p1 = deltaPayload(100n + BigInt(d1.length), d1);
    const p2 = deltaPayload(100n + BigInt(d1.length + d2.length), d2);
    rep.accept(FrameKind.Output, p1);
    rep.accept(FrameKind.Output, p2);
    expect(rep.loadingHistory).toBe(true);
    expect(completed).toBe(false);

    // Advance rAF slices until history finishes -> hands chunks to onDeferredOutput instead of sync write!
    const writeSpy = vi.spyOn(repTerm!, 'write');
    while (!completed) expect(raf.stepOne()).toBe(true);
    expect(rep.loadingHistory).toBe(false);
    expect(writeSpy).not.toHaveBeenCalled();
    expect(rep.cursor).toEqual({ epoch: 'ep-direct', seq: '100' });
    expect(deferredChunks).toHaveLength(2);
    expect(deferredChunks[0]!.ackBytes).toBe(p1.byteLength);
    expect(deferredChunks[1]!.ackBytes).toBe(p2.byteLength);

    // Consuming deferred chunks via acceptDeferred() advances cursor in strict seq order.
    for (const c of deferredChunks) rep.acceptDeferred(c.seq, c.bytes);
    expect(rep.cursor).toEqual({ epoch: 'ep-direct', seq: String(100n + BigInt(d1.length + d2.length)) });
    repTerm!.selectAll();
    expect(repTerm!.selectionText()).toContain('DEFERRED-OK');
    rep.dispose();
    repTerm!.dispose();

    // 2. Full PaneStreamController integration with time-sliced replicaOpts:
    const link = new PaneLink();
    const harness = makeDirectController(link, 't-snap-protect', { historyBudgetMs: 0, historyMaxSteps: 1 });
    harness.ctrl.attach();
    await vi.advanceTimersByTimeAsync(10);

    const handler = link.handler!;
    handler.synchronized!('ep-ctrl');

    // Deliver Snapshot in 2 chunks: BOTH Snapshot chunks are acked immediately even while loadingHistory is true!
    const snap1 = snapshotPayload(100n, image, 0, image.ready);
    const snap2 = snapshotPayload(100n, image, image.ready, image.bytes.length - image.ready);
    handler.output(snap1, FrameKind.Snapshot);
    expect(harness.ctrl.loadingHistory).toBe(true);
    expect(link.acked).toBe(snap1.byteLength);

    handler.output(snap2, FrameKind.Snapshot);
    expect(harness.ctrl.loadingHistory).toBe(true);
    const snapAcked = snap1.byteLength + snap2.byteLength;
    expect(link.acked).toBe(snapAcked);

    // Deliver 3 x 60 KiB (180 KiB > 64 KiB) of FrameKind.Output while decoding:
    // Output acks are WITHHELD and history is NOT prematurely flushed!
    const outA = new Uint8Array(60 * 1024).fill(0x41);
    const outB = new Uint8Array(60 * 1024).fill(0x42);
    const outC = enc('C'.repeat(60 * 1024 - 16) + '\r\nSNAP-DEFER-DONE');
    const seqA = 100n + BigInt(outA.byteLength);
    const seqB = seqA + BigInt(outB.byteLength);
    const seqC = seqB + BigInt(outC.byteLength);
    const payA = deltaPayload(seqA, outA);
    const payB = deltaPayload(seqB, outB);
    const payC = deltaPayload(seqC, outC);

    handler.output(payA, FrameKind.Output);
    handler.output(payB, FrameKind.Output);
    handler.output(payC, FrameKind.Output);
    expect(link.acked).toBe(snapAcked);
    expect(harness.ctrl.loadingHistory).toBe(true);

    // Frame 1 drainVisible() moves payA & payB into replica.pendingOutput (<= 128 KiB), leaving payC in visibleQueue.
    // Still ZERO Output acks and still loadingHistory === true!
    expect(harness.ctrl.drainVisible()).toBe(true);
    expect(link.acked).toBe(snapAcked);
    expect(harness.ctrl.loadingHistory).toBe(true);

    // Complete all remaining history rAF slices -> onDeferredOutput prepends [payA, payB] AHEAD of [payC] in visibleQueue!
    while (harness.ctrl.loadingHistory) expect(raf.stepOne()).toBe(true);
    expect(link.acked).toBe(snapAcked);
    expect(harness.ctrl.hasVisiblePending()).toBe(true);
    expect(harness.ctrl.visibleQueuedCount).toBe(3);

    // Now drainVisible() consumes [payA, payB] on frame 1 (120 KiB <= 128 KiB) and [payC] on frame 2,
    // returning exact wire credit ONLY after each frame's chunks are written!
    expect(harness.ctrl.drainVisible()).toBe(true);
    expect(link.acked).toBe(snapAcked + payA.byteLength + payB.byteLength);
    expect(harness.ctrl.drainVisible()).toBe(false);
    expect(link.acked).toBe(snapAcked + payA.byteLength + payB.byteLength + payC.byteLength);

    harness.term!.selectAll();
    expect(harness.term!.selectionText()).toContain('SNAP-DEFER-DONE');

    // 3. Synchronous flushVisibleSync() mid-decode drains history + pendingOutput + visibleQueue and acks ALL withheld bytes!
    const link2 = new PaneLink();
    const h2 = makeDirectController(link2, 't-snap-sync-flush', { historyBudgetMs: 0, historyMaxSteps: 1 });
    h2.ctrl.attach();
    await vi.advanceTimersByTimeAsync(10);
    link2.handler!.synchronized!('ep-sync');
    const fullSnap = snapshotPayload(200n, image, 0, image.bytes.length);
    link2.handler!.output(fullSnap, FrameKind.Snapshot);
    expect(h2.ctrl.loadingHistory).toBe(true);
    const f1 = enc('FIRST-PENDING ');
    const f2 = enc('SECOND-QUEUED');
    const pf1 = deltaPayload(200n + BigInt(f1.byteLength), f1);
    const pf2 = deltaPayload(200n + BigInt(f1.byteLength + f2.byteLength), f2);
    link2.handler!.output(pf1, FrameKind.Output);
    h2.ctrl.drainVisible(); // moves pf1 into replica.pendingOutput (withheld ack)
    link2.handler!.output(pf2, FrameKind.Output); // sits in visibleQueue (withheld ack)
    expect(link2.acked).toBe(fullSnap.byteLength);

    h2.ctrl.flushVisibleSync();
    expect(h2.ctrl.loadingHistory).toBe(false);
    expect(h2.ctrl.hasVisiblePending()).toBe(false);
    expect(link2.acked).toBe(fullSnap.byteLength + pf1.byteLength + pf2.byteLength);
    h2.term!.selectAll();
    expect(h2.term!.selectionText()).toContain('FIRST-PENDING SECOND-QUEUED');

    harness.dispose();
    h2.dispose();
  });

  it('time-slices onShown() to <= 64 KiB / 8ms sync and defers excess backlog to visibleQueue while keeping full sync drain on closed', async () => {
    const { pane, link, raf } = await makeAttachedPane('t-show-slice');
    pane.setShown(false);
    raf.flushAll();
    link.acked = 0;

    // Flood 200 KiB while hidden (before any 150ms hidden drain tick).
    const chunk = enc('H'.repeat(50 * 1024));
    const endMarker = enc('\r\nSHOW-CATCHUP-DONE');
    for (let i = 0; i < 4; i++) link.handler!.output(chunk);
    link.handler!.output(endMarker);
    const totalSent = chunk.byteLength * 4 + endMarker.byteLength;
    expect(link.acked).toBe(0);

    // Reveal pane: onShown() synchronously drains AT MOST SHOW_SYNC_MAX_BYTES (64 KiB) and acks ONLY 64 KiB!
    // viewport.restoreOnShow() must NOT synchronously flush the deferred excess in visibleQueue!
    pane.setShown(true);
    expect(link.acked).toBe(SHOW_SYNC_MAX_BYTES);
    expect(raf.pendingCount()).toBeGreaterThan(0);

    // Frame 1 drains 128 KiB from visibleQueue -> 64 KiB + 128 KiB = 192 KiB acked!
    raf.flushBatch();
    expect(link.acked).toBe(SHOW_SYNC_MAX_BYTES + VISIBLE_PARSE_MAX_BYTES);
    expect(raf.pendingCount()).toBeGreaterThan(0);

    // Frame 2 drains remaining 8 KiB + endMarker -> full ack and final text visible!
    raf.flushBatch();
    expect(link.acked).toBe(totalSent);
    expect(pane.screenText()).toContain('SHOW-CATCHUP-DONE');

    // Time-budget check in onShown() (> SHOW_SYNC_BUDGET_MS = 8ms defers remainder even below 64 KiB).
    pane.setShown(false);
    raf.flushAll();
    link.acked = 0;
    const c10 = enc('T'.repeat(10 * 1024));
    link.handler!.output(c10);
    link.handler!.output(c10);
    let now = 2000;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const origWrite = Terminal.prototype.write;
    const writeSpy = vi.spyOn(Terminal.prototype, 'write').mockImplementationOnce(function (this: Terminal, data: Uint8Array) {
      now += SHOW_SYNC_BUDGET_MS + 1;
      origWrite.call(this, data);
    });
    pane.setShown(true);
    // Only the first 10 KiB drained synchronously; second 10 KiB deferred to visibleQueue!
    expect(link.acked).toBe(c10.byteLength);
    raf.flushBatch();
    expect(link.acked).toBe(c10.byteLength * 2);
    writeSpy.mockRestore();
    nowSpy.mockRestore();

    // Full synchronous drain on closed while hidden (even when backlog > 64 KiB!).
    pane.setShown(false);
    raf.flushAll();
    const bigHidden = enc('E'.repeat(100 * 1024) + '\r\nHIDDEN-EOF-MARKER');
    link.handler!.output(bigHidden);
    link.handler!.closed('exited', 0);
    pane.selectAll();
    expect(pane.selectionText()).toContain('HIDDEN-EOF-MARKER');

    pane.dispose();
  });

  it('time-slices sequenced onShown() to whole FrameKind.Output chunks within 64 KiB and defers excess to visibleQueue', async () => {
    const s = await makeAttachedPane('t-show-slice-sync', { synchronized: true });
    s.pane.setShown(false);
    s.raf.flushAll();
    s.link.acked = 0;
    let seq = 10n;
    const mk = (b: Uint8Array) => {
      seq += BigInt(b.byteLength);
      return deltaPayload(seq, b);
    };
    const sq1 = mk(new Uint8Array(25 * 1024).fill(0x41));
    const sq2 = mk(new Uint8Array(25 * 1024).fill(0x42));
    const sq3 = mk(new Uint8Array(25 * 1024).fill(0x43));
    const sq4 = mk(enc('D'.repeat(25 * 1024 - 16) + '\r\nSYNC-SHOW-DONE'));
    for (const p of [sq1, sq2, sq3, sq4]) s.link.handler!.output(p, FrameKind.Output);
    expect(s.link.acked).toBe(0);

    // 25 + 25 = 50 KiB <= 64 KiB sync; adding sq3 (75 KiB) exceeds 64 KiB so sq3 & sq4 move to visibleQueue!
    s.pane.setShown(true);
    expect(s.link.acked).toBe(sq1.byteLength + sq2.byteLength);
    s.raf.flushBatch();
    expect(s.link.acked).toBe(sq1.byteLength + sq2.byteLength + sq3.byteLength + sq4.byteLength);
    expect(s.pane.screenText()).toContain('SYNC-SHOW-DONE');
    s.pane.dispose();
  });

  it('guards against Wave 4B PortSocket slab-pinning in both visibleQueue and hiddenQueue', async () => {
    const link = new PaneLink();
    const harness = makeDirectController(link, 't-slab-guard');
    harness.ctrl.attach();
    await vi.advanceTimersByTimeAsync(10);

    const slab = new Uint8Array(128 * 1024);
    const fillSlabView = (offset: number, text: string) => {
      const encoded = enc(text);
      slab.set(encoded, offset);
      return slab.subarray(offset, offset + encoded.byteLength);
    };

    // Fill the 32 KiB inline fast path first so subsequent small subviews enter visibleQueue.
    link.handler!.output(new Uint8Array(INLINE_FAST_MAX_BYTES).fill(0x20));
    const visSub = fillSlabView(1024, 'visible-slab-chunk');
    expect(visSub.buffer).toBe(slab.buffer);
    link.handler!.output(visSub);

    const visibleQueue = (harness.ctrl as unknown as { visibleQueue: Array<{ kind: string; bytes?: Uint8Array }> }).visibleQueue;
    expect(visibleQueue).toHaveLength(1);
    expect(visibleQueue[0]!.bytes!.buffer).not.toBe(slab.buffer);
    expect(visibleQueue[0]!.bytes!.buffer.byteLength).toBe(visSub.byteLength);

    // Exact-sized standalone buffer is kept without needless copy.
    const exactBuf = enc('exact-standalone');
    link.handler!.output(exactBuf);
    expect(visibleQueue[1]!.bytes!.buffer).toBe(exactBuf.buffer);

    // Transition to hidden and enqueue another slab subview -> BOTH queues are slab-free!
    harness.hidden = true;
    harness.ctrl.onHidden();
    const hidSub = fillSlabView(4096, 'hidden-slab-chunk');
    link.handler!.output(hidSub);

    const hiddenQueue = (harness.ctrl as unknown as { hiddenQueue: Array<{ kind: string; bytes?: Uint8Array }> }).hiddenQueue;
    expect(hiddenQueue).toHaveLength(3);
    for (const item of hiddenQueue) {
      expect(item.bytes!.buffer).not.toBe(slab.buffer);
      expect(item.bytes!.buffer.byteLength).toBe(item.bytes!.byteLength);
    }

    // Sequenced FrameKind.Output subview from a 128 KiB slab is also copied cleanly.
    const link2 = new PaneLink();
    const h2 = makeDirectController(link2, 't-slab-sync');
    h2.ctrl.attach();
    await vi.advanceTimersByTimeAsync(10);
    const image = capture('init');
    link2.handler!.synchronized!('ep-slab');
    link2.handler!.output(snapshotPayload(10n, image, 0, image.bytes.length), FrameKind.Snapshot);
    const bigPay = deltaPayload(10n + BigInt(INLINE_FAST_MAX_BYTES), new Uint8Array(INLINE_FAST_MAX_BYTES).fill(0x41));
    link2.handler!.output(bigPay, FrameKind.Output); // queues directly (> 32 KiB including 8B header)
    const smallPay = deltaPayload(10n + BigInt(INLINE_FAST_MAX_BYTES + 4), enc('abcd'));
    slab.set(smallPay, 8192);
    const syncSub = slab.subarray(8192, 8192 + smallPay.byteLength);
    link2.handler!.output(syncSub, FrameKind.Output);

    const visQ2 = (h2.ctrl as unknown as { visibleQueue: Array<{ kind: string; payload?: Uint8Array }> }).visibleQueue;
    expect(visQ2).toHaveLength(2);
    expect(visQ2[1]!.payload!.buffer).not.toBe(slab.buffer);
    expect(visQ2[1]!.payload!.buffer.byteLength).toBe(smallPay.byteLength);

    // Ensure hidden drain timer cleanup works cleanly without leaking timers.
    await vi.advanceTimersByTimeAsync(HIDDEN_DRAIN_INTERVAL_MS);
    harness.dispose();
    h2.dispose();
  });

  it('drains queued DEC 2026 unhold frames on the next rAF without stalling for HOLD_MS', async () => {
    const { pane, link, raf } = await makeAttachedPane('t-hold-unhold');
    link.handler!.output(enc('\x1b[?2026h'));
    const body = enc('U'.repeat(INLINE_FAST_MAX_BYTES + 2048) + '\r\nUNHELD-OK\x1b[?2026l');
    link.handler!.output(body);
    expect(link.acked).toBe('\x1b[?2026h'.length);
    // Next rAF drains visibleQueue, consumes \x1b[?2026l, releases hold, and paints immediately!
    raf.flushBatch();
    expect(pane.screenText()).toContain('UNHELD-OK');
    expect(link.acked).toBe('\x1b[?2026h'.length + body.byteLength);
    pane.dispose();
  });

  it('does not call flushVisibleSync on ordered (termcore) resize drags while visibleQueue has deferred output', async () => {
    const { pane, link, slot, roCbs, raf } = await makeAttachedPane('t-ordered-resize-no-flush', { synchronized: true });
    let seq = 10n;
    const body = enc('R'.repeat(INLINE_FAST_MAX_BYTES + 128) + '\r\nORDERED-QUEUED');
    seq += BigInt(body.byteLength);
    const pay = deltaPayload(seq, body);
    link.handler!.output(pay, FrameKind.Output);
    // Deferred in visibleQueue (unacked).
    expect(link.acked).toBe(0);

    // Resize drags on an ordered stream send remote resize requests without flushing visibleQueue synchronously!
    slot.rect.width = 640;
    pane.remeasure();
    expect(link.acked).toBe(0);

    slot.rect.width = 720;
    for (const cb of roCbs) cb([{ target: slot.el } as unknown as ResizeObserverEntry], {} as ResizeObserver);
    expect(link.acked).toBe(0);
    expect(link.resized.length).toBeGreaterThanOrEqual(1);

    // Normal rAF budget drains the queued output cleanly.
    raf.flushAll();
    expect(link.acked).toBe(pay.byteLength);
    expect(pane.screenText()).toContain('ORDERED-QUEUED');
    pane.dispose();
  });
});
