// @vitest-environment jsdom
//
// Wave 1A terminal smoothness unit tests:
// - rAF-batched markComposite/removeSlot & zero forced sync layout in flushFrame()
// - SharedGLSlotRenderer.setVisible reuse on hide/show (no recreate, no palette re-upload, draw before present)
// - Debounced PTY sendResize() during active drags/bursts with immediate flush on pointerup
// - SlotTracker ignoring unrelated container scrolls & ref-counted .tab-panes observers
// - Hidden kept-alive terminal bounded-budget drain, deferred ack, and flush-on-show
// - hoverMath / pointerController (col, row) deduplication, skipped getBoundingClientRect, and settle-deferred mathAt()

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FrameKind, deltaPayload, snapshotPayload } from '@workspace/hub-contract/terminal';
import { Terminal, newFrame } from '@workspace/terminal/vt/terminal';
import { type Metrics } from '@workspace/terminal/vt/atlas';
import { lookOf, type Overlay } from '@workspace/terminal/vt/renderer';
import { SharedGLSlotRenderer, createSharedRenderer, getSharedWebGLHost, resetSharedWebGLHost } from '@workspace/terminal/vt/sharedCanvas';
import { resetSlotTracker, slotTrackerFor } from '@workspace/terminal/vt/slotTracker';
import { MATH_LEAVE_MS, MATH_SHOW_MS, TermPane } from '@workspace/terminal/vt/pane';
import { PaneHoverMathController } from '@workspace/terminal/vt/pane/hoverMath';
import { HIDDEN_DRAIN_INTERVAL_MS, HIDDEN_DRAIN_MAX_BYTES, RESIZE_DEBOUNCE_MS } from '../src/vt/pane/types';
import * as mathMod from '@workspace/terminal/math';
import { renderMath } from '@workspace/terminal/mathRender';
import { DEFAULT_APPEARANCE, PaneLink, capture, vt } from './paneLink';

vi.mock('@workspace/terminal/vt/module', async (actual) => {
  const real = await actual<typeof import('@workspace/terminal/vt/module')>();
  return { ...real, loadVt: () => Promise.resolve(vt) };
});

vi.mock('@workspace/terminal/mathRender', () => ({
  renderMath: vi.fn(async (tex: string) => `<span class="katex">${tex}</span>`),
}));

const ANSI = [
  0x000000, 0xcd0000, 0x00cd00, 0xcdcd00, 0x0000ee, 0xcd00cd, 0x00cdcd, 0xe5e5e5, 0x7f7f7f, 0xff0000, 0x00ff00, 0xffff00, 0x5c5cff,
  0xff00ff, 0x00ffff, 0xffffff,
];
const METRICS: Metrics = { cw: 8, ch: 16, fontPx: 13, family: 'monospace', weight: 400, baseline: 12, dpr: 1 };
const LOOK = lookOf('#334455', '#0a0a0a', 1, 1);
const OV: Overlay = { focused: true, blinkOn: true, matches: [] };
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
    STATIC_DRAW: 0x88e4,
    DYNAMIC_DRAW: 0x88e8,
    FLOAT: 0x1406,
    UNSIGNED_BYTE: 0x1401,
    RGBA: 0x1908,
    RGBA8: 0x8058,
    FRAMEBUFFER: 0x8d40,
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

function makeTerm(cols = 20, rows = 6) {
  const t = new Terminal(vt, cols, rows);
  t.setColors({ fg: 0xf0f0f0, bg: 0x0a0a0a, cursor: 0xf0f0f0, palette: ANSI });
  return t;
}

describe('Wave 1A terminal smoothness', () => {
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
    resetSharedWebGLHost(document);
    resetSlotTracker(document);
    document.body.className = '';
    document.body.replaceChildren();
    delete document.documentElement.dataset.termLayer;
    (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas = origOffscreen;
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('batches markComposite and removeSlot onto the shared rAF and avoids forced sync layout after DOM writes in flushFrame()', () => {
    const rafQueue: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal('cancelAnimationFrame', () => {});

    const slots = Array.from({ length: 4 }, (_, i) => makeSlotEl(document.body, { left: i * 180, top: 0, width: 160, height: 96 }));
    const renderers = slots.map((s) => createSharedRenderer(s.el)!);
    const host = renderers[0].host;
    for (const r of renderers) r.setMetrics(METRICS);

    // Flush initial registration rAFs so host.raf is idle before our burst.
    while (rafQueue.length > 0) rafQueue.shift()!(0);
    const compositesStart = host.stats.composites;

    // 4-split hide/remove burst: 0 synchronous composites, coalesced into 1 rAF composite.
    renderers[0].setVisible(false);
    renderers[1].setVisible(false);
    renderers[2].dispose();
    renderers[3].dispose();
    expect(host.stats.composites).toBe(compositesStart);

    // Running the single scheduled rAF produces exactly 1 composite.
    while (rafQueue.length > 0) rafQueue.shift()!(16);
    expect(host.stats.composites).toBe(compositesStart + 1);

    // Verify zero forced synchronous layout: canvas.getBoundingClientRect() must NEVER be
    // called after a batched draw callback mutates DOM styles inside flushFrame().
    renderers[0].setVisible(true);
    const term = makeTerm(20, 6);
    term.writeText('hello');
    const frame = newFrame(20, 6);
    term.update(frame);

    const rectSpy = vi.spyOn(host.canvas, 'getBoundingClientRect');
    let domWritten = false;
    let rectCallsAfterDomWrite = 0;
    rectSpy.mockImplementation(() => {
      if (domWritten) rectCallsAfterDomWrite++;
      return { left: 0, top: 0, right: 1000, bottom: 600, width: 1000, height: 600, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    });

    host.scheduleDraw(() => {
      renderers[0].render(frame, LOOK, OV);
      // Simulate TermPane.draw() mutating DOM styles (--term-bg, textarea, scrollbar).
      slots[0].el.style.setProperty('--term-bg', '#0a0a0a');
      domWritten = true;
    });

    const compsBefore = host.stats.composites;
    host.flushFrame();
    expect(host.stats.composites).toBe(compsBefore + 1);
    expect(rectCallsAfterDomWrite).toBe(0);

    term.dispose();
    renderers[0].dispose();
    renderers[1].dispose();
  });

  it('reuses SharedGLSlotRenderer via setVisible on hide/show without palette re-upload and draws before presenting', async () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    const rafQueue: Array<{ id: number; cb: FrameRequestCallback; cancelled: boolean }> = [];
    let nextRafId = 1;
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const entry = { id: nextRafId++, cb, cancelled: false };
      rafQueue.push(entry);
      return entry.id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      const e = rafQueue.find((x) => x.id === id);
      if (e) e.cancelled = true;
    });
    const flushRafs = () => {
      const batch = rafQueue.splice(0);
      for (const item of batch) {
        if (!item.cancelled) item.cb(performance.now());
      }
    };

    const link = new PaneLink();
    const slot = makeSlotEl(document.body, { left: 0, top: 0, width: 320, height: 160 });
    const ta = document.createElement('textarea');
    slot.el.append(ta);
    const pane = new TermPane(slot.el, null, ta, link.options('t1'), DEFAULT_APPEARANCE);

    await vi.advanceTimersByTimeAsync(700);
    link.handler!.output(enc('$ hello\r\n'));
    await vi.advanceTimersByTimeAsync(700);
    flushRafs();

    const host = getSharedWebGLHost(document)!;
    const rendererBefore = (pane as unknown as { renderer: SharedGLSlotRenderer }).renderer;
    expect(rendererBefore).toBeInstanceOf(SharedGLSlotRenderer);
    expect(rendererBefore.fboTex).not.toBeNull();

    const setColorsSpy = vi.spyOn(Terminal.prototype, 'setColors');
    const compositesBeforeHide = host.stats.composites;
    const releasesBefore = host.stats.fboReleases;

    // Hide: reuses renderer (releases FBO only, does not dispose slot or run sync composite).
    pane.setShown(false);
    expect(host.stats.fboReleases).toBe(releasesBefore + 1);
    expect(rendererBefore.fboTex).toBeNull();
    expect(host.stats.composites).toBe(compositesBeforeHide);
    expect(pane.usage.renderer).toBeUndefined();
    flushRafs();
    expect(host.stats.composites).toBe(compositesBeforeHide + 1);

    // Show: reuses exact same SharedGLSlotRenderer, zero palette re-upload (setColors),
    // and schedules draw into the shared rAF so FBO is drawn BEFORE compositing (no blank flash).
    const compositesBeforeShow = host.stats.composites;
    const drawsBeforeShow = rendererBefore.fboDrawCount;
    pane.setShown(true);
    expect((pane as unknown as { renderer: SharedGLSlotRenderer }).renderer).toBe(rendererBefore);
    expect(setColorsSpy).not.toHaveBeenCalled();
    expect(host.stats.composites).toBe(compositesBeforeShow);

    // Even if SlotTracker's rAF fires before SharedWebGLHost's rAF, composite waits until draw fills the FBO!
    host.tracker.syncNow();
    expect(host.stats.composites).toBe(compositesBeforeShow);

    flushRafs();
    expect(rendererBefore.fboDrawCount).toBe(drawsBeforeShow + 1);
    expect(rendererBefore.fboTex).not.toBeNull();
    expect(host.stats.composites).toBe(compositesBeforeShow + 1);

    pane.dispose();
  });

  it('debounces PTY sendResize during body.resizing drags and rapid bursts, flushing immediately on pointerup', async () => {
    const roInstances: Array<{ targets: Set<Element>; cb: ResizeObserverCallback; disconnected: boolean }> = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        private readonly rec: { targets: Set<Element>; cb: ResizeObserverCallback; disconnected: boolean };
        constructor(cb: ResizeObserverCallback) {
          this.rec = { targets: new Set(), cb, disconnected: false };
          roInstances.push(this.rec);
        }
        observe(el: Element) {
          this.rec.targets.add(el);
        }
        unobserve(el: Element) {
          this.rec.targets.delete(el);
        }
        disconnect() {
          this.rec.disconnected = true;
          this.rec.targets.clear();
        }
      },
    );
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 0) as unknown as number);
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));

    const link = new PaneLink();
    const slot = makeSlotEl(document.body, { left: 0, top: 0, width: 800, height: 400 });
    const ta = document.createElement('textarea');
    slot.el.append(ta);
    const pane = new TermPane(slot.el, null, ta, link.options('t-resize'), DEFAULT_APPEARANCE);

    await vi.advanceTimersByTimeAsync(700);
    link.handler!.output(enc('$ '));
    await vi.advanceTimersByTimeAsync(700);
    link.resized.length = 0;

    // Verify duplicate ResizeObserver on host was disconnected once shared WebGL2 renderer attached.
    const activeHostObservers = roInstances.filter((r) => !r.disconnected && r.targets.has(slot.el));
    expect(activeHostObservers).toHaveLength(1);

    const triggerHostResize = (w: number, h = 400) => {
      slot.rect.width = w;
      slot.rect.height = h;
      for (const r of roInstances) {
        if (!r.disconnected && r.targets.has(slot.el)) {
          r.cb([{ target: slot.el } as unknown as ResizeObserverEntry], {} as ResizeObserver);
        }
      }
    };

    const ch = (pane as unknown as { viewport: { metrics: Metrics } }).viewport.metrics.ch;

    // 1. Active sidebar drag (body.resizing): intermediate steps send 0 PTY resizes; pointerup flushes immediately!
    document.body.classList.add('resizing');
    for (const w of [760, 720, 680, 640]) {
      triggerHostResize(w);
      await vi.advanceTimersByTimeAsync(20);
    }
    expect(link.resized).toEqual([]);
    document.body.classList.remove('resizing');
    window.dispatchEvent(new Event('pointerup'));
    expect(link.resized).toEqual([[80, Math.floor(400 / ch)]]);

    // 2. Active dock drag (body.resizing-row): debounces and flushes after RESIZE_DEBOUNCE_MS if held still.
    link.resized.length = 0;
    document.body.classList.add('resizing-row');
    triggerHostResize(640, 352);
    await vi.advanceTimersByTimeAsync(RESIZE_DEBOUNCE_MS - 10);
    expect(link.resized).toEqual([]);
    await vi.advanceTimersByTimeAsync(20);
    expect(link.resized).toEqual([[80, Math.floor(352 / ch)]]);
    document.body.classList.remove('resizing-row');

    // 3. Window border resize burst (no body class): leading resize sends, rapid consecutive steps coalesce to trailing flush.
    await vi.advanceTimersByTimeAsync(200);
    link.resized.length = 0;
    triggerHostResize(600, 352); // 75 cols (leading discrete resize)
    expect(link.resized).toEqual([[75, Math.floor(352 / ch)]]);
    await vi.advanceTimersByTimeAsync(16);
    triggerHostResize(560, 352); // 70 cols (burst -> debounced)
    await vi.advanceTimersByTimeAsync(16);
    triggerHostResize(520, 352); // 65 cols (burst -> debounced)
    expect(link.resized).toEqual([[75, Math.floor(352 / ch)]]);
    await vi.advanceTimersByTimeAsync(RESIZE_DEBOUNCE_MS + 10);
    expect(link.resized).toEqual([
      [75, Math.floor(352 / ch)],
      [65, Math.floor(352 / ch)],
    ]);

    pane.dispose();
  });

  it('SlotTracker ignores scrolls in unrelated containers and shares one ref-counted observer per .tab-panes', () => {
    const rafCallbacks: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    vi.stubGlobal('cancelAnimationFrame', () => {});

    const roCounts = new Map<Element, number>();
    const roDisconnects: Element[] = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        private observed: Element[] = [];
        observe(el: Element) {
          this.observed.push(el);
          roCounts.set(el, (roCounts.get(el) ?? 0) + 1);
        }
        unobserve(el: Element) {
          this.observed = this.observed.filter((x) => x !== el);
        }
        disconnect() {
          for (const el of this.observed) roDisconnects.push(el);
          this.observed = [];
        }
      },
    );

    const moCounts = new Map<Element, number>();
    const moDisconnects: Element[] = [];
    vi.stubGlobal(
      'MutationObserver',
      class {
        private observed: Node[] = [];
        observe(target: Node) {
          this.observed.push(target);
          if (target instanceof Element) moCounts.set(target, (moCounts.get(target) ?? 0) + 1);
        }
        disconnect() {
          for (const el of this.observed) if (el instanceof Element) moDisconnects.push(el);
          this.observed = [];
        }
      },
    );

    const sidebar = document.createElement('aside');
    const chat = document.createElement('section');
    const scrollWrapper = document.createElement('div');
    const tabPanes = document.createElement('div');
    tabPanes.className = 'tab-panes';
    scrollWrapper.append(tabPanes);
    document.body.append(sidebar, chat, scrollWrapper);

    const tracker = slotTrackerFor(document);
    const s1 = makeSlotEl(tabPanes, { left: 0, top: 0, width: 200, height: 100 });
    const s2 = makeSlotEl(tabPanes, { left: 200, top: 0, width: 200, height: 100 });
    const s3 = makeSlotEl(tabPanes, { left: 400, top: 0, width: 200, height: 100 });

    const h1 = tracker.register('s1', s1.el, { onChange() {} });
    const h2 = tracker.register('s2', s2.el, { onChange() {} });
    const h3 = tracker.register('s3', s3.el, { onChange() {} });

    // Ref-counted container observers: 3 slots in .tab-panes create ONLY 1 RO and 1 MO on .tab-panes!
    expect(roCounts.get(tabPanes)).toBe(1);
    expect(moCounts.get(tabPanes)).toBe(1);

    // Flush registration rAF.
    rafCallbacks.shift()?.(0);
    expect(rafCallbacks).toHaveLength(0);

    const rectSpy = vi.spyOn(s1.el, 'getBoundingClientRect');

    // Unrelated scrolls in sidebar or chat schedule ZERO syncs and ZERO getBoundingClientRect calls.
    sidebar.dispatchEvent(new Event('scroll', { bubbles: false }));
    chat.dispatchEvent(new Event('scroll', { bubbles: false }));
    expect(rafCallbacks).toHaveLength(0);
    expect(rectSpy).not.toHaveBeenCalled();

    // Scroll on an ancestor containing registered slots DOES schedule a sync.
    scrollWrapper.dispatchEvent(new Event('scroll', { bubbles: false }));
    expect(rafCallbacks).toHaveLength(1);
    rafCallbacks.shift()?.(16);
    expect(rectSpy).toHaveBeenCalledTimes(1);

    // Window/document scroll also schedules a sync.
    document.dispatchEvent(new Event('scroll', { bubbles: false }));
    expect(rafCallbacks).toHaveLength(1);
    rafCallbacks.shift()?.(32);

    // Ref-count teardown: disposing 2 of 3 slots keeps container observers alive; disposing the 3rd disconnects them.
    h1.dispose();
    h2.dispose();
    expect(roDisconnects).not.toContain(tabPanes);
    expect(moDisconnects).not.toContain(tabPanes);
    h3.dispose();
    expect(roDisconnects).toContain(tabPanes);
    expect(moDisconnects).toContain(tabPanes);
  });

  it('throttles hidden kept-alive pane ingestion with deferred ack and flushes cleanly on setShown(true)', async () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    const rafSpy = vi.fn((cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 0) as unknown as number);
    vi.stubGlobal('requestAnimationFrame', rafSpy);
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));

    const link = new PaneLink();
    const slot = makeSlotEl(document.body, { left: 0, top: 0, width: 800, height: 400 });
    const ta = document.createElement('textarea');
    slot.el.append(ta);
    const pane = new TermPane(slot.el, null, ta, link.options('t-hidden'), DEFAULT_APPEARANCE);

    await vi.advanceTimersByTimeAsync(700);
    link.handler!.output(enc('$ ready\r\n'));
    await vi.advanceTimersByTimeAsync(700);
    expect(pane.attached).toBe(true);

    // Hide pane and flood 4 * 16 KiB (64 KiB) of output.
    pane.setShown(false);
    await vi.advanceTimersByTimeAsync(20);
    link.acked = 0;
    rafSpy.mockClear();

    const writeSpy = vi.spyOn(Terminal.prototype, 'write');
    const chunk = enc('A'.repeat(HIDDEN_DRAIN_MAX_BYTES - 2) + '\r\n');
    const marker = enc('FINAL-MARKER-LINE\r\n');
    for (let i = 0; i < 4; i++) link.handler!.output(chunk);
    link.handler!.output(marker);

    // Zero synchronous vt_write, zero immediate ack, zero rAF while hidden!
    expect(writeSpy).not.toHaveBeenCalled();
    expect(link.acked).toBe(0);
    expect(rafSpy).not.toHaveBeenCalled();

    // One low-frequency drain tick processes at most HIDDEN_DRAIN_MAX_BYTES and returns ONLY that credit.
    await vi.advanceTimersByTimeAsync(HIDDEN_DRAIN_INTERVAL_MS);
    expect(link.acked).toBe(HIDDEN_DRAIN_MAX_BYTES);
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(rafSpy).not.toHaveBeenCalled();

    // Switching back to visible immediately flushes ALL remaining queued chunks and presents fresh text + full credit.
    const totalSent = chunk.length * 4 + marker.length;
    pane.setShown(true);
    await vi.advanceTimersByTimeAsync(20);
    expect(pane.screenText()).toContain('FINAL-MARKER-LINE');
    expect(link.acked).toBe(totalSent);

    pane.dispose();
  });

  it('preserves strict ordering and zero dropped bytes on synchronized (termcore) hidden streams when shown', async () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 0) as unknown as number);
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));

    const link = new PaneLink();
    link.held = true;
    const slot = makeSlotEl(document.body, { left: 0, top: 0, width: 800, height: 400 });
    const ta = document.createElement('textarea');
    slot.el.append(ta);
    const pane = new TermPane(slot.el, null, ta, link.options('t-sync-hidden'), DEFAULT_APPEARANCE);

    await vi.advanceTimersByTimeAsync(100);
    const image = capture('init\r\n');
    const handler = link.handler!;
    handler.synchronized!('ep1');
    handler.output(snapshotPayload(10n, image, 0, image.bytes.length), FrameKind.Snapshot);
    link.release!();
    await vi.advanceTimersByTimeAsync(50);

    pane.setShown(false);
    await vi.advanceTimersByTimeAsync(20);
    link.acked = 0;

    // Send 3 sequenced Output deltas while hidden.
    const d1 = enc('one ');
    const d2 = enc('two ');
    const d3 = enc('three');
    const p1 = deltaPayload(10n + BigInt(d1.length), d1);
    const p2 = deltaPayload(10n + BigInt(d1.length + d2.length), d2);
    const p3 = deltaPayload(10n + BigInt(d1.length + d2.length + d3.length), d3);
    handler.output(p1, FrameKind.Output);
    handler.output(p2, FrameKind.Output);
    handler.output(p3, FrameKind.Output);

    expect(link.acked).toBe(0);

    // Reveal immediately before the 150ms hidden drain tick fires.
    pane.setShown(true);
    await vi.advanceTimersByTimeAsync(20);
    expect(pane.screenText()).toContain('one two three');
    expect(link.acked).toBe(p1.length + p2.length + p3.length);

    pane.dispose();
  });

  it('round-robins hidden drain across multiple hidden panes under one shared per-tick byte budget', async () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 0) as unknown as number);
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));

    const makeHidden = async (address: string) => {
      const link = new PaneLink();
      const slot = makeSlotEl(document.body, { left: 0, top: 0, width: 320, height: 160 });
      const ta = document.createElement('textarea');
      slot.el.append(ta);
      const pane = new TermPane(slot.el, null, ta, link.options(address), DEFAULT_APPEARANCE);
      await vi.advanceTimersByTimeAsync(700);
      link.handler!.output(enc('$ '));
      await vi.advanceTimersByTimeAsync(700);
      pane.setShown(false);
      await vi.advanceTimersByTimeAsync(20);
      link.acked = 0;
      return { pane, link };
    };

    const a = await makeHidden('t-rr-a');
    const b = await makeHidden('t-rr-b');

    const chunk = enc('X'.repeat(4096));
    for (let i = 0; i < 10; i++) {
      a.link.handler!.output(chunk);
      b.link.handler!.output(chunk);
    }

    // One tick shares HIDDEN_DRAIN_MAX_BYTES fairly across both hidden panes (8 KiB each).
    await vi.advanceTimersByTimeAsync(HIDDEN_DRAIN_INTERVAL_MS);
    expect(a.link.acked).toBeGreaterThan(0);
    expect(b.link.acked).toBeGreaterThan(0);
    expect(a.link.acked + b.link.acked).toBeLessThanOrEqual(HIDDEN_DRAIN_MAX_BYTES);

    a.pane.dispose();
    b.pane.dispose();
  });

  it('applies appearance changes made while hidden when shown again', async () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 0) as unknown as number);
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));

    const link = new PaneLink();
    const slot = makeSlotEl(document.body, { left: 0, top: 0, width: 320, height: 160 });
    const ta = document.createElement('textarea');
    slot.el.append(ta);
    const pane = new TermPane(slot.el, null, ta, link.options('t-app-hidden'), DEFAULT_APPEARANCE);

    await vi.advanceTimersByTimeAsync(700);
    link.handler!.output(enc('$ '));
    await vi.advanceTimersByTimeAsync(700);

    const renderer = (pane as unknown as { renderer: SharedGLSlotRenderer }).renderer;
    const setMetricsSpy = vi.spyOn(renderer, 'setMetrics');

    pane.setShown(false);
    await vi.advanceTimersByTimeAsync(20);
    // Change font size while hidden.
    pane.setAppearance({ ...DEFAULT_APPEARANCE, fontSize: DEFAULT_APPEARANCE.fontSize + 4 });
    expect(setMetricsSpy).not.toHaveBeenCalled();

    // Showing again reuses the shared slot renderer AND applies the updated metrics.
    pane.setShown(true);
    await vi.advanceTimersByTimeAsync(50);
    expect((pane as unknown as { renderer: SharedGLSlotRenderer }).renderer).toBe(renderer);
    expect(setMetricsSpy).toHaveBeenCalledTimes(1);
    expect(renderer.fboTex).not.toBeNull();

    pane.dispose();
  });

  it('hoverMath skips getBoundingClientRect without Cmd/Ctrl, deduplicates (col,row), and defers mathAt() until stillness', async () => {
    const host = makeSlotEl(document.body, { left: 100, top: 50, width: 400, height: 200 }).el;
    const term = makeTerm(40, 10);
    term.writeText('visit https://example.com and $x^2+y^2$');
    const frame = newFrame(40, 10);
    term.update(frame);

    const cellAt = vi.fn((clientX: number, clientY: number) => ({
      col: Math.floor((clientX - 100) / 8),
      row: Math.floor((clientY - 50) / 16),
      px: clientX - 100,
      py: clientY - 50,
    }));
    const onMath = vi.fn();
    const setTitle = vi.fn();
    const setHoverOverlay = vi.fn();
    const setMathOverlay = vi.fn();
    const link = new PaneLink();

    const ctrl = new PaneHoverMathController({
      host,
      o: { ...link.options('t-hover'), mathHover: () => true, onMath, setTitle },
      getFrame: () => frame,
      getTerm: () => term,
      isDisposed: () => false,
      cellAt,
      setHoverOverlay,
      setMathOverlay,
    });

    const mathSpy = vi.spyOn(mathMod, 'mathAt');

    // 1. Plain mousemove sweep without Cmd/Ctrl: ZERO cellAt (getBoundingClientRect) and ZERO mathAt()!
    for (let dx = 0; dx < 20; dx++) {
      const ev = { clientX: 100 + 32 * 8 + dx, clientY: 54, metaKey: false, ctrlKey: false };
      ctrl.updateHover(ev);
      ctrl.updateMath(ev);
      await vi.advanceTimersByTimeAsync(20);
    }
    expect(cellAt).not.toHaveBeenCalled();
    expect(mathSpy).not.toHaveBeenCalled();

    // 2. Rest over $x^2+y^2$ (starts at col 30): after MATH_SHOW_MS (100ms), probes ONCE and renders formula!
    const onFormula = { clientX: 100 + 33 * 8, clientY: 54, metaKey: false, ctrlKey: false };
    ctrl.updateHover(onFormula);
    ctrl.updateMath(onFormula);
    expect(mathSpy).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(MATH_SHOW_MS);
    expect(cellAt).toHaveBeenCalledTimes(1);
    expect(mathSpy).toHaveBeenCalledTimes(1);
    expect(onMath).toHaveBeenCalledWith(expect.objectContaining({ tex: 'x^2+y^2' }));

    // 3. Moving within the same cell or across cells of the SAME shown formula runs ZERO extra mathAt() scans!
    mathSpy.mockClear();
    cellAt.mockClear();
    ctrl.updateMath({ clientX: 100 + 33 * 8 + 3, clientY: 55 }); // same (col 33, row 0)
    ctrl.updateMath({ clientX: 100 + 34 * 8 + 1, clientY: 55 }); // col 34, still inside $x^2+y^2$
    expect(mathSpy).not.toHaveBeenCalled();

    // Leaving the formula hides it after MATH_LEAVE_MS.
    ctrl.updateMath({ clientX: 100 + 1 * 8, clientY: 55 });
    await vi.advanceTimersByTimeAsync(MATH_LEAVE_MS + 10);
    expect(onMath).toHaveBeenLastCalledWith(undefined);

    // 4. Cmd+mousemove deduplicates (col,row) and skips linkAt on sub-cell pixel jitter.
    const linkAtSpy = vi.spyOn(ctrl, 'linkAt');
    const urlX = 100 + 10 * 8;
    ctrl.updateHover({ clientX: urlX, clientY: 54, metaKey: true, ctrlKey: false });
    ctrl.updateHover({ clientX: urlX + 2, clientY: 55, metaKey: true, ctrlKey: false });
    ctrl.updateHover({ clientX: urlX + 4, clientY: 56, metaKey: true, ctrlKey: false });
    expect(linkAtSpy).toHaveBeenCalledTimes(1);
    expect(ctrl.currentHover?.link.text).toBe('https://example.com');

    // Releasing Cmd clears active hover WITHOUT calling cellAt / getBoundingClientRect().
    cellAt.mockClear();
    ctrl.updateHover({ clientX: urlX + 4, clientY: 56, metaKey: false, ctrlKey: false });
    expect(cellAt).not.toHaveBeenCalled();
    expect(ctrl.currentHover).toBeUndefined();
    expect(host.style.cursor).toBe('');

    ctrl.dispose();
    term.dispose();
  });

  it('hoverMath preserves in-flight async renderMath across 1px jitter inside the formula and cancels outside', async () => {
    const host = makeSlotEl(document.body, { left: 100, top: 50, width: 400, height: 200 }).el;
    const term = makeTerm(40, 10);
    term.writeText('visit https://example.com and $x^2+y^2$');
    const frame = newFrame(40, 10);
    term.update(frame);

    const onMath = vi.fn();
    const renderMock = vi.mocked(renderMath);
    renderMock.mockClear();
    let resolveRender!: (html: string | null) => void;
    renderMock.mockImplementation(
      () =>
        new Promise<string | null>((resolve) => {
          resolveRender = resolve;
        }),
    );

    const ctrl = new PaneHoverMathController({
      host,
      o: { ...new PaneLink().options('t-math-inflight'), mathHover: () => true, onMath, setTitle: vi.fn() },
      getFrame: () => frame,
      getTerm: () => term,
      isDisposed: () => false,
      cellAt: (clientX, clientY) => ({
        col: Math.floor((clientX - 100) / 8),
        row: Math.floor((clientY - 50) / 16),
        px: clientX - 100,
        py: clientY - 50,
      }),
      setHoverOverlay: vi.fn(),
      setMathOverlay: vi.fn(),
    });

    try {
      // Rest over $x^2+y^2$ (cols 30..38) until probeMathAt kicks off async renderMath().
      ctrl.updateMath({ clientX: 100 + 32 * 8, clientY: 54 });
      await vi.advanceTimersByTimeAsync(MATH_SHOW_MS);
      expect(renderMock).toHaveBeenCalledTimes(1);
      expect(onMath).not.toHaveBeenCalled();

      // 1px jitter inside the same cell and moving to another cell inside $x^2+y^2$ while renderMath is in flight
      // must NOT abort mathWant or restart renderMath().
      ctrl.updateMath({ clientX: 100 + 32 * 8 + 1, clientY: 54 });
      ctrl.updateMath({ clientX: 100 + 34 * 8 + 1, clientY: 54 });
      resolveRender('<span class="katex">ok</span>');
      await Promise.resolve();
      await Promise.resolve();
      expect(renderMock).toHaveBeenCalledTimes(1);
      expect(onMath).toHaveBeenCalledWith(expect.objectContaining({ tex: 'x^2+y^2' }));

      // Hide and verify moving OUTSIDE the formula while in-flight cancels the stale render.
      ctrl.hideMath();
      onMath.mockClear();
      renderMock.mockClear();
      ctrl.updateMath({ clientX: 100 + 32 * 8, clientY: 54 });
      await vi.advanceTimersByTimeAsync(MATH_SHOW_MS);
      expect(renderMock).toHaveBeenCalledTimes(1);
      ctrl.updateMath({ clientX: 100 + 2 * 8, clientY: 54 });
      resolveRender('<span class="katex">stale</span>');
      await Promise.resolve();
      await Promise.resolve();
      expect(onMath).not.toHaveBeenCalled();
    } finally {
      renderMock.mockImplementation(async (tex: string) => `<span class="katex">${tex}</span>`);
      ctrl.dispose();
      term.dispose();
    }
  });

  it('pointerController skips getBoundingClientRect on plain mousemove and deduplicates (col,row) in mode 1003', async () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 0) as unknown as number);
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));

    const link = new PaneLink();
    const slot = makeSlotEl(document.body, { left: 0, top: 0, width: 320, height: 160 });
    const ta = document.createElement('textarea');
    slot.el.append(ta);
    const pane = new TermPane(slot.el, null, ta, link.options('t-pointer'), DEFAULT_APPEARANCE);

    await vi.advanceTimersByTimeAsync(700);
    link.handler!.output(enc('$ ready\r\n'));
    await vi.advanceTimersByTimeAsync(700);

    // 1. Plain mousemove over host (no Cmd/Ctrl, no mode 1003): ZERO getBoundingClientRect() calls!
    const rectSpy = vi.spyOn(slot.el, 'getBoundingClientRect');
    for (let x = 10; x < 40; x += 3) {
      slot.el.dispatchEvent(new MouseEvent('mousemove', { clientX: x, clientY: 8, bubbles: true }));
    }
    expect(rectSpy).not.toHaveBeenCalled();

    // 2. Enable mode 1003 + SGR 1006 any-event mouse tracking: sub-cell motion inside the same
    // (col, row) sends only ONE motion report, and crossing into the next cell sends a second.
    link.handler!.output(enc('\x1b[?1003;1006h'));
    await vi.advanceTimersByTimeAsync(20);
    link.written.length = 0;

    slot.el.dispatchEvent(new MouseEvent('mousemove', { clientX: 16, clientY: 8, bubbles: true }));
    slot.el.dispatchEvent(new MouseEvent('mousemove', { clientX: 18, clientY: 9, bubbles: true }));
    slot.el.dispatchEvent(new MouseEvent('mousemove', { clientX: 20, clientY: 10, bubbles: true }));
    expect(link.written).toHaveLength(1);

    slot.el.dispatchEvent(new MouseEvent('mousemove', { clientX: 25, clientY: 10, bubbles: true }));
    expect(link.written).toHaveLength(2);

    pane.dispose();
  });
});
