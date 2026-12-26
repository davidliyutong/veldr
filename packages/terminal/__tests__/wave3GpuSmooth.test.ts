// @vitest-environment jsdom
//
// Wave 3A tests:
// - Ghostty native overscan = { above: 0, below: 1 } real WASM capture & active cursor on overscan row
// - GhosttyPointTag.SCREEN hit-testing, OSC 8 hyperlinks, and selection on the overscan row
// - frameText() / pane.screenText() never leaking the overscan row
// - SharedGLSlotRenderer.setScrollOffset zero-FBO-redraw path + u_scrollOffset/u_viewHeight uniforms
// - TermPane smooth sub-pixel wheel scrolling, TUI/altScreen/reduced-motion bypass, and reset invariants
// - renderState WASM acceleration: palette skip, page-serial rowStyles cache, zero-BigInt wrap & scrollbar
// - Spec-compliant ping-pong FBO scroll blit (non-overlapping READ != DRAW) & edit-and-scroll hash check
// - Multi-pane VBO orphaning (STREAM_DRAW bufferData before bufferSubData)
// - CJK/non-emoji Atlas hasColor() skip & unused MetricPartition pruning
// - Time-sliced SnapshotDecoder / TerminalReplica history decode + synchronous flushHistory()
// - Lightweight restorePaneScroll() with zero term.update() calls

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FrameKind, deltaPayload, snapshotPayload } from '@workspace/hub-contract/terminal';
import { SharedAtlas, mayBeColorEmojiCode, mayBeColorEmojiText, type Metrics } from '@workspace/terminal/vt/atlas';
import { lookOf, type Overlay } from '@workspace/terminal/vt/renderer';
import { SharedGLSlotRenderer, createSharedRenderer, getSharedWebGLHost, resetSharedWebGLHost } from '@workspace/terminal/vt/sharedCanvas';
import { resetSlotTracker } from '@workspace/terminal/vt/slotTracker';
import { Terminal, newFrame, rowText } from '@workspace/terminal/vt/terminal';
import { TermPane } from '@workspace/terminal/vt/pane';
import { linkAtCell } from '../src/vt/pane/hoverMath';
import { frameText, restorePaneScroll } from '../src/vt/pane/prelude';
import { TerminalReplica } from '../src/vt/pane/replica';
import { cellAtClient } from '../src/vt/pane/types';
import { noteScroll, resetScrollMemory } from '@workspace/terminal/vt/scrollMemory';
import { snapshot } from '../src/vt/snapshot';
import { DEFAULT_APPEARANCE, PaneLink, vt } from './paneLink';

vi.mock('@workspace/terminal/vt/module', async (actual) => {
  const real = await actual<typeof import('@workspace/terminal/vt/module')>();
  return { ...real, loadVt: () => Promise.resolve(vt) };
});

const ANSI = [
  0x000000, 0xcd0000, 0x00cd00, 0xcdcd00, 0x0000ee, 0xcd00cd, 0x00cdcd, 0xe5e5e5, 0x7f7f7f, 0xff0000, 0x00ff00, 0xffff00, 0x5c5cff,
  0xff00ff, 0x00ffff, 0xffffff,
];
const METRICS_A: Metrics = { cw: 8, ch: 16, fontPx: 13, family: 'monospace', weight: 400, baseline: 12, dpr: 1 };
const METRICS_B: Metrics = { cw: 10, ch: 20, fontPx: 16, family: 'monospace', weight: 400, baseline: 15, dpr: 1 };
const LOOK = lookOf('#334455', '#0a0a0a', 1, 1);
const OV: Overlay = { focused: true, blinkOn: true, matches: [] };
const enc = (s: string) => new TextEncoder().encode(s);

interface RecordingGL {
  boundFbo: unknown;
  readFbo: unknown;
  drawFbo: unknown;
  boundTex: unknown;
  scissorEnabled: boolean;
  uniforms: Record<string, number | number[]>;
  blits: Array<{
    readFbo: unknown;
    drawFbo: unknown;
    src: [number, number, number, number];
    dst: [number, number, number, number];
    scissorEnabled: boolean;
  }>;
  bufferDataCalls: Array<{ target: number; sizeOrData: unknown; usage: number }>;
  bufferSubDataCalls: Array<{ target: number; offset: number; byteLength: number }>;
  compositeCalls: Array<{ scrollOffset: number; viewHeight: number; fboSize: number[]; tex: unknown }>;
  gl: WebGL2RenderingContext;
}

function makeRecordingGL(): RecordingGL {
  let objId = 1;
  const rec: RecordingGL = {
    boundFbo: null,
    readFbo: null,
    drawFbo: null,
    boundTex: null,
    scissorEnabled: false,
    uniforms: {},
    blits: [],
    bufferDataCalls: [],
    bufferSubDataCalls: [],
    compositeCalls: [],
    gl: null as unknown as WebGL2RenderingContext,
  };

  const FRAMEBUFFER = 0x8d40;
  const READ_FRAMEBUFFER = 0x8ca8;
  const DRAW_FRAMEBUFFER = 0x8ca9;
  const SCISSOR_TEST = 0x0c11;

  const gl: Record<string, unknown> = {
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
    FRAMEBUFFER,
    READ_FRAMEBUFFER,
    DRAW_FRAMEBUFFER,
    COLOR_ATTACHMENT0: 0x8ce0,
    UNPACK_ALIGNMENT: 0x0cf5,
    UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
    SCISSOR_TEST,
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
    bindTexture: (_t: number, tex: unknown) => {
      rec.boundTex = tex;
    },
    activeTexture() {},
    texParameteri() {},
    pixelStorei() {},
    texImage2D() {},
    texSubImage2D() {},
    createFramebuffer: () => ({ id: objId++ }),
    deleteFramebuffer() {},
    bindFramebuffer: (target: number, fbo: unknown) => {
      if (target === FRAMEBUFFER) {
        rec.boundFbo = fbo;
        rec.readFbo = fbo;
        rec.drawFbo = fbo;
      } else if (target === READ_FRAMEBUFFER) {
        rec.readFbo = fbo;
      } else if (target === DRAW_FRAMEBUFFER) {
        rec.drawFbo = fbo;
      }
    },
    framebufferTexture2D() {},
    blitFramebuffer: (sx0: number, sy0: number, sx1: number, sy1: number, dx0: number, dy0: number, dx1: number, dy1: number) => {
      rec.blits.push({
        readFbo: rec.readFbo,
        drawFbo: rec.drawFbo,
        src: [sx0, sy0, sx1, sy1],
        dst: [dx0, dy0, dx1, dy1],
        scissorEnabled: rec.scissorEnabled,
      });
    },
    createVertexArray: () => ({ id: objId++ }),
    deleteVertexArray() {},
    bindVertexArray() {},
    createBuffer: () => ({ id: objId++ }),
    deleteBuffer() {},
    bindBuffer() {},
    bufferData: (target: number, sizeOrData: unknown, usage: number) => {
      rec.bufferDataCalls.push({ target, sizeOrData, usage });
    },
    bufferSubData: (target: number, offset: number, data: ArrayBufferView) => {
      rec.bufferSubDataCalls.push({ target, offset, byteLength: data.byteLength });
    },
    enableVertexAttribArray() {},
    vertexAttribPointer() {},
    vertexAttribDivisor() {},
    useProgram() {},
    uniform1i: (loc: { name: string } | null, v: number) => {
      if (loc) rec.uniforms[loc.name] = v;
    },
    uniform1f: (loc: { name: string } | null, v: number) => {
      if (loc) rec.uniforms[loc.name] = v;
    },
    uniform2f: (loc: { name: string } | null, a: number, b: number) => {
      if (loc) rec.uniforms[loc.name] = [a, b];
    },
    uniform4f: (loc: { name: string } | null, a: number, b: number, c: number, d: number) => {
      if (loc) rec.uniforms[loc.name] = [a, b, c, d];
    },
    enable: (cap: number) => {
      if (cap === SCISSOR_TEST) rec.scissorEnabled = true;
    },
    disable: (cap: number) => {
      if (cap === SCISSOR_TEST) rec.scissorEnabled = false;
    },
    blendFuncSeparate() {},
    viewport() {},
    scissor() {},
    clearColor() {},
    clear() {},
    drawArrays: () => {
      if (rec.boundFbo === null) {
        rec.compositeCalls.push({
          scrollOffset: (rec.uniforms.u_scrollOffset as number) ?? 0,
          viewHeight: (rec.uniforms.u_viewHeight as number) ?? 0,
          fboSize: (rec.uniforms.u_fboSize as number[]) ?? [0, 0],
          tex: rec.boundTex,
        });
      }
    },
    drawArraysInstanced() {},
    getExtension: () => ({ loseContext() {} }),
  };

  rec.gl = gl as unknown as WebGL2RenderingContext;
  return rec;
}

function makeFake2D(opts?: { colored?: boolean }) {
  let getImageDataCalls = 0;
  const ctx = {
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
    getImageData: (_x: number, _y: number, w: number, h: number) => {
      getImageDataCalls++;
      const data = new Uint8ClampedArray(Math.max(4, w * h * 4));
      if (opts?.colored) {
        data[0] = 255;
        data[1] = 180;
        data[2] = 0;
        data[3] = 255;
      }
      return { data };
    },
  };
  return {
    ctx,
    get calls() {
      return getImageDataCalls;
    },
    resetCalls() {
      getImageDataCalls = 0;
    },
  };
}

function makeSlotEl(doc: Document, initial: { left: number; top: number; width: number; height: number }) {
  const rect = { ...initial };
  const el = doc.createElement('div');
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
  doc.body.append(el);
  return { el, rect };
}

function makeTerm(cols = 30, rows = 5) {
  const t = new Terminal(vt, cols, rows);
  t.setColors({ fg: 0xf0f0f0, bg: 0x0a0a0a, cursor: 0xf0f0f0, palette: ANSI });
  t.setScrollback(5000);
  return t;
}

describe('Wave 3A: Ghostty overscan, sub-pixel smooth scroll, GPU acceleration, and time-sliced history', () => {
  let glRec: RecordingGL;
  let origOffscreen: unknown;

  beforeEach(() => {
    resetScrollMemory();
    Object.defineProperty(window, 'innerWidth', { value: 1000, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 600, configurable: true });
    Object.defineProperty(window, 'devicePixelRatio', { value: 1, configurable: true });
    delete document.documentElement.dataset.motion;

    const g = globalThis as { OffscreenCanvas?: unknown };
    origOffscreen = g.OffscreenCanvas;
    g.OffscreenCanvas = class {
      constructor(
        public width: number,
        public height: number,
      ) {}
      getContext() {
        return makeFake2D().ctx;
      }
    };

    glRec = makeRecordingGL();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((kind: string) => {
      if (kind === 'webgl2') return glRec.gl as never;
      if (kind === '2d') return makeFake2D().ctx as never;
      return null;
    });
  });

  afterEach(() => {
    resetSharedWebGLHost(document);
    resetSlotTracker(document);
    resetScrollMemory();
    document.body.replaceChildren();
    delete document.documentElement.dataset.termLayer;
    delete document.documentElement.dataset.motion;
    (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas = origOffscreen;
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('captures overscan.below = 1 when scrolled up, draws cursor on overscan row, resolves SCREEN hyperlink/selection, and keeps frameText clean', () => {
    const t = makeTerm(32, 5);
    t.resize(32, 5, 8, 16);
    for (let i = 0; i < 9; i++) t.writeText(`line-${i}\r\n`);
    t.writeText('\x1b]8;;https://overscan.example/\x1b\\OVERSCAN-LINK\x1b]8;;\x1b\\ tail');
    const f = newFrame(32, 5);

    // At live bottom: overscanBelow = 0, lines.length === rows, cursor on row 4.
    expect(t.update(f)).toBe(true);
    expect(f.overscanBelow).toBe(0);
    expect(f.lines.length).toBe(5);
    expect(f.cursor.visible).toBe(true);
    expect(f.cursor.y).toBe(4);
    expect(f.cursor.x).toBe('OVERSCAN-LINK tail'.length);

    // Scroll up 1 row: overscanBelow = 1, lines[5] holds the bottom row, and cursor slides onto row 5!
    t.scroll(-1);
    expect(t.update(f)).toBe(true);
    expect(f.overscanBelow).toBe(1);
    expect(f.lines.length).toBe(6);
    expect(rowText(f.lines[5]).trimEnd()).toBe('OVERSCAN-LINK tail');
    expect(f.cursor.visible).toBe(true);
    expect(f.cursor.y).toBe(5);
    expect(f.cursor.x).toBe('OVERSCAN-LINK tail'.length);

    // frameText() slices strictly to frame.rows (never leaks the overscan row).
    expect(frameText(f)).toHaveLength(5);
    expect(frameText(f)).not.toContain('OVERSCAN-LINK tail');

    // GhosttyPointTag.SCREEN resolves OSC 8 hyperlink & linkAtCell on overscan row 5.
    expect(t.hyperlinkAt(2, 5)).toBe('https://overscan.example/');
    const foundLink = linkAtCell(f, t, 2, 5);
    expect(foundLink?.link).toEqual({ kind: 'url', text: 'https://overscan.example/' });
    expect(foundLink?.cells).toEqual([{ y: 5, from: 0, to: 'OVERSCAN-LINK'.length }]);

    // Selection on overscan row 5 updates via updateSelectionOnly and returns exact text.
    f.dirty.clear();
    t.selectPress(0, 5, 2, 5 * 16 + 4, 1000);
    t.selectDrag(12, 5, 12 * 8 + 6, 5 * 16 + 4);
    expect(t.update(f)).toBe(true);
    expect([...f.dirty]).toEqual([5]);
    expect(f.lines[5].sel).toEqual([0, 12]);
    expect(t.selectionText()).toBe('OVERSCAN-LINK');
    t.clearSelection();

    // Scroll up 1 more row (now cursor is 2 rows below viewport): cursor hides cleanly.
    t.scroll(-1);
    t.update(f);
    expect(f.overscanBelow).toBe(1);
    expect(f.cursor.visible).toBe(false);

    // Entering alternate screen sets overscanBelow = 0.
    t.writeText('\x1b[?1049hALT');
    t.update(f);
    expect(f.overscanBelow).toBe(0);
    expect(f.lines.length).toBe(5);

    t.dispose();
  });

  it('SharedGLSlotRenderer.setScrollOffset updates compositor offset with zero FBO redraws and passes u_viewHeight clip', () => {
    const slot = makeSlotEl(document, { left: 0, top: 0, width: 240, height: 100 });
    const r = createSharedRenderer(slot.el)!;
    r.setMetrics(METRICS_A);

    const t = makeTerm(20, 5);
    for (let i = 0; i < 12; i++) t.writeText(`row-${i}${i < 11 ? '\r\n' : ''}`);
    const f = newFrame(20, 5);

    // At bottom: overscanBelow = 0 -> FBO height = 5 * 16 = 80; scrollOffset forced 0.
    t.update(f);
    r.render(f, LOOK, OV);
    r.setScrollOffset(10);
    expect(r.effectiveScrollOffsetPx).toBe(0);
    glRec.compositeCalls.length = 0;
    r.host.flushFrame();
    expect(glRec.compositeCalls.at(-1)).toMatchObject({
      scrollOffset: 0,
      viewHeight: 80,
      fboSize: [r.fboW, 80],
    });

    // Scrolled up 1 row: overscanBelow = 1 -> FBO height = 6 * 16 = 96, u_viewHeight stays 80!
    t.scroll(-1);
    t.update(f);
    r.render(f, LOOK, OV);
    const fboDrawsAfterScroll = r.fboDrawCount;

    // Sub-row scroll via setScrollOffset: ZERO FBO draws, updates u_scrollOffset and schedules composite!
    glRec.compositeCalls.length = 0;
    r.setScrollOffset(9.4);
    expect(r.effectiveScrollOffsetPx).toBe(9);
    expect(r.fboDrawCount).toBe(fboDrawsAfterScroll);
    r.host.flushFrame();
    expect(r.fboDrawCount).toBe(fboDrawsAfterScroll);
    expect(glRec.compositeCalls.at(-1)).toMatchObject({
      scrollOffset: 9,
      viewHeight: 80,
      fboSize: [r.fboW, 96],
    });

    t.dispose();
    r.dispose();
  });

  it('TermPane smooth-scrolls sub-pixel with zero WASM/FBO work within a row, shifts overlays, and bypasses for TUI/altScreen/reduced-motion', async () => {
    vi.useFakeTimers();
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

    const scrolls: Array<{ total: number; offset: number; len: number }> = [];
    const link = new PaneLink();
    const slot = makeSlotEl(document, { left: 0, top: 0, width: 320, height: 160 });
    const ta = document.createElement('textarea');
    slot.el.append(ta);
    const pane = new TermPane(slot.el, null, ta, { ...link.options('t-smooth'), onScroll: (b) => scrolls.push(b) }, DEFAULT_APPEARANCE);

    await vi.advanceTimersByTimeAsync(700);
    let burst = '';
    for (let i = 0; i < 40; i++) burst += `line-${String(i).padStart(2, '0')}\r\n`;
    link.handler!.output(enc(burst));
    await vi.advanceTimersByTimeAsync(700);

    const renderer = (pane as unknown as { renderer: SharedGLSlotRenderer }).renderer;
    const term = pane.term!;
    const ch = (pane as unknown as { viewport: { metrics: Metrics } }).viewport.metrics.ch;
    const maxOffset = term.scrollbar().offset;
    expect(maxOffset).toBeGreaterThan(0);

    // 1. Scroll up by 4px from bottom -> crosses into offset = maxOffset - 1, scrollOffsetPx = ch - 4.
    slot.el.dispatchEvent(new WheelEvent('wheel', { deltaY: -4, deltaMode: 0, bubbles: true, cancelable: true }));
    await vi.advanceTimersByTimeAsync(20);
    expect(term.scrollbar().offset).toBe(maxOffset - 1);
    expect(renderer.effectiveScrollOffsetPx).toBe(ch - 4);
    expect(pane.scrollOffsetCss).toBe(ch - 4);
    expect(scrolls.at(-1)?.offset).toBeCloseTo(maxOffset - 1 + (ch - 4) / ch, 4);
    // screenText() never leaks overscan row.
    expect(pane.screenText().split('\n')).toHaveLength(term.rows);

    // cellAtClient shifts py by scrollOffsetPx while keeping rawPy raw.
    const hit = cellAtClient(slot.el, { ...METRICS_A, ch }, 1, 10, (term.rows - 1) * ch + 6, ch - 4);
    expect(hit.row).toBe(term.rows);
    expect(hit.rawPy).toBe((term.rows - 1) * ch + 6);

    // 2. Scroll up another 3px within the SAME row -> ZERO term.scroll, ZERO term.update, ZERO FBO redraw!
    const scrollSpy = vi.spyOn(term, 'scroll');
    const updateSpy = vi.spyOn(term, 'update');
    const drawsBeforeSub = renderer.fboDrawCount;
    slot.el.dispatchEvent(new WheelEvent('wheel', { deltaY: -3, deltaMode: 0, bubbles: true, cancelable: true }));
    await vi.advanceTimersByTimeAsync(20);
    expect(scrollSpy).not.toHaveBeenCalled();
    expect(updateSpy).not.toHaveBeenCalled();
    expect(renderer.fboDrawCount).toBe(drawsBeforeSub);
    expect(renderer.effectiveScrollOffsetPx).toBe(ch - 7);
    expect(ta.style.top).toBe(`${term.rows * ch - (ch - 7)}px`);
    scrollSpy.mockRestore();
    updateSpy.mockRestore();

    // 3. Reduced motion bypass: resets scrollOffsetPx = 0 and steps integer lines.
    document.documentElement.dataset.motion = 'reduced';
    slot.el.dispatchEvent(new WheelEvent('wheel', { deltaY: -ch, deltaMode: 0, bubbles: true, cancelable: true }));
    await vi.advanceTimersByTimeAsync(20);
    expect(pane.scrollOffsetCss).toBe(0);
    expect(renderer.effectiveScrollOffsetPx).toBe(0);
    expect(term.scrollbar().offset).toBe(maxOffset - 2);
    delete document.documentElement.dataset.motion;

    // 4. Re-enter sub-row offset, then user input snaps to bottom and resets scrollOffsetPx = 0.
    slot.el.dispatchEvent(new WheelEvent('wheel', { deltaY: -5, deltaMode: 0, bubbles: true, cancelable: true }));
    await vi.advanceTimersByTimeAsync(20);
    expect(pane.scrollOffsetCss).toBeGreaterThan(0);
    pane.type('a');
    await vi.advanceTimersByTimeAsync(20);
    expect(pane.scrollOffsetCss).toBe(0);
    expect(term.atBottom).toBe(true);

    // 5. TUI mouseTracking bypass (non-Shift) sends SGR mouse wheel using raw viewport coordinates.
    link.written.length = 0;
    link.handler!.output(enc('\x1b[?1000;1006h'));
    await vi.advanceTimersByTimeAsync(20);
    slot.el.dispatchEvent(new WheelEvent('wheel', { deltaY: -ch, clientX: 12, clientY: 20, bubbles: true, cancelable: true }));
    expect(link.written).toEqual(['\x1b[<64;2;2M']);
    expect(pane.scrollOffsetCss).toBe(0);
    link.handler!.output(enc('\x1b[?1000;1006l'));
    await vi.advanceTimersByTimeAsync(20);

    // 6. Alternate screen + mode 1007 bypass sends ArrowUp/ArrowDown without sub-pixel offset.
    link.written.length = 0;
    link.handler!.output(enc('\x1b[?1049h\x1b[?1007h'));
    await vi.advanceTimersByTimeAsync(20);
    slot.el.dispatchEvent(new WheelEvent('wheel', { deltaY: -ch, bubbles: true, cancelable: true }));
    expect(link.written).toEqual(['\x1b[A']);
    expect(pane.scrollOffsetCss).toBe(0);

    pane.dispose();
  });

  it('renderState skips 256-entry palette diff on partial/clean updates, caches rowStyles per page serial, and preserves zero-BigInt wrap/scrollbar', () => {
    const t = makeTerm(20, 10);
    const rs = (t as unknown as { renderState: { styleFetches: number; paletteDiffs: number } }).renderState;
    const f = newFrame(20, 10);

    // Write 10 rows all sharing the same bold-red SGR style (1 page -> 1 style fetch across all 10 rows!).
    for (let i = 0; i < 10; i++) t.writeText(`\x1b[1;31mstyled-row-${i}\x1b[0m${i < 9 ? '\r\n' : ''}`);
    t.update(f);
    expect(rs.styleFetches).toBe(1);
    expect(rs.paletteDiffs).toBe(1);

    // Partial cell update: 0 palette diffs!
    const palBefore = rs.paletteDiffs;
    t.writeText('\x1b[1;1HEDIT');
    expect(t.update(f)).toBe(true);
    expect(rs.paletteDiffs).toBe(palBefore);

    // Clean update: short-circuits with false and 0 palette diffs!
    expect(t.update(f)).toBe(false);
    expect(rs.paletteDiffs).toBe(palBefore);

    // OSC 4 palette change sets FULL and updates palette!
    t.writeText('\x1b]4;1;rgb:12/34/56\x07');
    expect(t.update(f)).toBe(true);
    expect(rs.paletteDiffs).toBe(palBefore + 1);
    expect(f.colors.palette[1]).toBe(0x123456);

    // Zero-BigInt row.wrap detection works accurately on soft-wrapped lines.
    t.writeText('\x1b[2J\x1b[H' + 'W'.repeat(25));
    t.update(f);
    expect(f.lines[0].wrap).toBe(true);
    expect(f.lines[1].wrap).toBe(false);

    // scrollbar() reuses cached object when unchanged, allocates fresh snapshot when changed.
    const sb1 = t.scrollbar();
    const sb2 = t.scrollbar();
    expect(sb2).toBe(sb1);
    t.writeText('\r\n'.repeat(15));
    const sb3 = t.scrollbar();
    expect(sb3).not.toBe(sb1);
    expect(sb3.total).toBeGreaterThan(sb1.total);

    t.dispose();
  });

  it('performs spec-compliant ping-pong FBO scroll blits (READ != DRAW), detects edit-and-scroll, and orphans instance VBOs with STREAM_DRAW', () => {
    const slot = makeSlotEl(document, { left: 0, top: 0, width: 240, height: 160 });
    const r = createSharedRenderer(slot.el)!;
    r.setMetrics(METRICS_A);

    const t = makeTerm(20, 8);
    for (let i = 0; i < 20; i++) t.writeText(`line-${String(i).padStart(2, '0')}${i < 19 ? '\r\n' : ''}`);
    const f = newFrame(20, 8);
    t.update(f);
    r.render(f, LOOK, OV);

    // Verify VBO orphaning: STREAM_DRAW bufferData precedes every bufferSubData on ARRAY_BUFFER!
    expect(glRec.bufferSubDataCalls.length).toBeGreaterThan(0);
    const streamOrphans = glRec.bufferDataCalls.filter((c) => c.usage === 0x88e0 /* STREAM_DRAW */);
    expect(streamOrphans.length).toBe(glRec.bufferSubDataCalls.length);

    // 1. Stream 1 new line at bottom -> shifts up by 1 row (delta = -1):
    // ping-pong blitFramebuffer copies 7 unchanged rows (READ != DRAW, scissor disabled) and uploads <= 2 rows!
    glRec.blits.length = 0;
    const prevTex = r.fboTex;
    const uploadedBefore = r.dirtyRowsUploaded;
    t.writeText('\r\nline-20');
    t.update(f);
    r.render(f, LOOK, OV);

    expect(r.fboScrollBlits).toBe(1);
    expect(r.host.stats.fboScrollBlits).toBe(1);
    expect(glRec.blits).toHaveLength(1);
    expect(glRec.blits[0].readFbo).not.toBeNull();
    expect(glRec.blits[0].drawFbo).not.toBeNull();
    expect(glRec.blits[0].readFbo).not.toBe(glRec.blits[0].drawFbo);
    expect(glRec.blits[0].scissorEnabled).toBe(false);
    // delta = -1 on 8 rows * 16px = 128px: src Y [0, 112] -> dst Y [16, 128].
    expect(glRec.blits[0].src).toEqual([0, 0, r.fboW, 112]);
    expect(glRec.blits[0].dst).toEqual([0, 16, r.fboW, 128]);
    expect(r.fboTex).not.toBe(prevTex);
    // Only newly exposed row 7 + old cursor row 6 were compiled/uploaded (2 << 8)!
    expect(r.dirtyRowsUploaded - uploadedBefore).toBeLessThanOrEqual(2);

    // 2. Edit-and-scroll: append text to current bottom row AND push 1 newline in the same frame.
    // Row hash detects the edit on shifted row 6 AND draws exposed row 7!
    glRec.blits.length = 0;
    const uploadedEditBefore = r.dirtyRowsUploaded;
    t.writeText('-EDITED\r\nline-21');
    t.update(f);
    r.render(f, LOOK, OV);
    expect(r.fboScrollBlits).toBe(2);
    expect(glRec.blits).toHaveLength(1);
    expect(r.dirtyRowsUploaded - uploadedEditBefore).toBe(2); // row 6 (edited) + row 7 (new)

    // 3. Pure viewport scroll up by 1 (once already scrolled up so overscanBelow stays 1 -> 1):
    t.scroll(-1);
    t.update(f);
    r.render(f, LOOK, OV); // transitions overscanBelow 0 -> 1 (full redraw)
    glRec.blits.length = 0;
    const uploadedUpBefore = r.dirtyRowsUploaded;
    t.scroll(-1);
    t.update(f);
    r.render(f, LOOK, OV);
    expect(glRec.blits).toHaveLength(1);
    expect(glRec.blits[0].readFbo).not.toBe(glRec.blits[0].drawFbo);
    // delta = +1 on 9 rows (8 + 1 overscan) * 16px = 144px: src Y [16, 144] -> dst Y [0, 128].
    expect(glRec.blits[0].src).toEqual([0, 16, r.fboW, 144]);
    expect(glRec.blits[0].dst).toEqual([0, 0, r.fboW, 128]);
    // Pure scroll up by 1 row uploads at most 2 rows (exposed row 0 + cursor leaving row 8), not all 9!
    expect(r.dirtyRowsUploaded - uploadedUpBefore).toBeLessThanOrEqual(2);

    t.dispose();
    r.dispose();
  });

  it('skips hasColor() getImageData readback for CJK/Kana/Hangul/Cyrillic/Latin and prunes unused MetricPartitions', () => {
    // Codepoint classifier coverage.
    expect(mayBeColorEmojiCode('中'.codePointAt(0)!)).toBe(false);
    expect(mayBeColorEmojiCode('漢'.codePointAt(0)!)).toBe(false);
    expect(mayBeColorEmojiCode('あ'.codePointAt(0)!)).toBe(false);
    expect(mayBeColorEmojiCode('ア'.codePointAt(0)!)).toBe(false);
    expect(mayBeColorEmojiCode('한'.codePointAt(0)!)).toBe(false);
    expect(mayBeColorEmojiCode('Я'.codePointAt(0)!)).toBe(false);
    expect(mayBeColorEmojiCode('é'.codePointAt(0)!)).toBe(false);
    expect(mayBeColorEmojiCode('─'.codePointAt(0)!)).toBe(false);
    expect(mayBeColorEmojiCode('😀'.codePointAt(0)!)).toBe(true);
    expect(mayBeColorEmojiCode('🚀'.codePointAt(0)!)).toBe(true);
    expect(mayBeColorEmojiText('☀️')).toBe(true);
    expect(mayBeColorEmojiText('👨‍👩‍👧')).toBe(true);
    expect(mayBeColorEmojiText('1️⃣')).toBe(true);
    expect(mayBeColorEmojiText('e\u0301')).toBe(false);

    // Real SharedAtlas getImageData call counting.
    const fake2d = makeFake2D({ colored: true });
    (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas = class {
      constructor(
        public width: number,
        public height: number,
      ) {}
      getContext() {
        return fake2d.ctx;
      }
    };
    const atlas = new SharedAtlas(1024, document);
    const p = atlas.partition(METRICS_A);
    fake2d.resetCalls();

    // Rasterize CJK, Kana, Hangul, Cyrillic, accented Latin -> 0 getImageData calls!
    for (const ch of ['中', '文', '測', '試', 'あ', 'ア', '한', 'Я', 'é']) {
      const id = atlas.getCodeId(p, ch.codePointAt(0)!, 2, false, false);
      expect(atlas.slotColored[id]).toBe(0);
    }
    expect(fake2d.calls).toBe(0);

    // Rasterize color emoji -> calls getImageData and marks slotColored = 1!
    const emojiId = atlas.getCodeId(p, '😀'.codePointAt(0)!, 2, false, false);
    expect(fake2d.calls).toBe(1);
    expect(atlas.slotColored[emojiId]).toBe(1);

    // MetricPartition pruning when panes change font size or close.
    const slotA = makeSlotEl(document, { left: 0, top: 0, width: 160, height: 96 });
    const slotB = makeSlotEl(document, { left: 200, top: 0, width: 160, height: 96 });
    const rA = createSharedRenderer(slotA.el)!;
    const rB = createSharedRenderer(slotB.el)!;
    const host = getSharedWebGLHost(document)!;

    rA.setMetrics(METRICS_A);
    rB.setMetrics(METRICS_A);
    expect(host.atlas.partitionCount).toBe(1);

    rB.setMetrics(METRICS_B);
    expect(host.atlas.partitionCount).toBe(2);

    // Disposing rB prunes METRICS_B immediately; METRICS_A remains retained by rA.
    rB.dispose();
    expect(host.atlas.partitionCount).toBe(1);

    // Changing rA's font size prunes METRICS_A and leaves only METRICS_B.
    rA.setMetrics(METRICS_B);
    expect(host.atlas.partitionCount).toBe(1);

    // Disposing the last slot prunes all partitions cleanly.
    rA.dispose();
    expect(host.atlas.partitionCount).toBe(0);
  });

  it('time-slices SnapshotDecoder history across rAF frames and synchronously flushes on demand', () => {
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

    // Build a multi-page snapshot (~3000 rows => 5+ Ghostty history pages).
    const src = makeTerm(80, 24);
    const block = ('0123456789abcdef'.repeat(4) + '\r\n').repeat(500);
    for (let i = 0; i < 6; i++) src.writeText(block);
    const image = snapshot(vt, (src as unknown as { t: number }).t);
    src.dispose();

    // 1. Incremental decode (1 page per rAF slice) yields across multiple frames and completes cleanly.
    let curTerm: Terminal | undefined;
    let progressCount = 0;
    let completed = false;
    const replica = new TerminalReplica(
      vt,
      'ep1',
      {
        current: () => curTerm!,
        begin: () => {},
        install: (decoder, prefix) => {
          curTerm = new Terminal(vt, 1, 1, {}, { decoder, prefix });
        },
        complete: (restored) => {
          if (restored) completed = true;
        },
        onHistoryProgress: () => {
          progressCount++;
        },
      },
      undefined,
      { historyBudgetMs: 0, historyMaxSteps: 1 },
    );

    replica.accept(FrameKind.Snapshot, snapshotPayload(100n, image, 0, image.bytes.length));
    expect(curTerm).toBeDefined();
    expect(replica.ready).toBe(true);
    expect(replica.loadingHistory).toBe(true);
    expect(completed).toBe(false);
    expect(progressCount).toBe(1);
    expect(rafQueue.filter((r) => !r.cancelled)).toHaveLength(1);

    // Live output arrives mid-decode and is preserved in order!
    const live = enc('LIVE-MID');
    replica.accept(FrameKind.Output, deltaPayload(100n + BigInt(live.length), live));

    // Step one rAF slice -> still decoding, scrollbar total grows.
    const sbAfter1 = curTerm!.scrollbar().total;
    const firstRaf = rafQueue.shift()!;
    firstRaf.cb(16);
    expect(curTerm!.scrollbar().total).toBeGreaterThan(sbAfter1);
    expect(completed).toBe(false);

    // Demand immediate synchronous flush (e.g. user scrolled / searched / copied) -> finishes right now!
    replica.flushHistory();
    expect(completed).toBe(true);
    expect(replica.loadingHistory).toBe(false);
    expect(replica.cursor).toEqual({ epoch: 'ep1', seq: String(100n + BigInt(live.length)) });
    expect(curTerm!.scrollbar().total).toBeGreaterThan(2900);
    curTerm!.selectAll();
    expect(curTerm!.selectionText()).toContain('LIVE-MID');

    replica.dispose();
    curTerm!.dispose();
  });

  it('restorePaneScroll restores shifted scroll positions with zero term.update() calls', () => {
    const t = makeTerm(40, 10);
    for (let i = 0; i < 600; i++) t.writeText(`log-entry-${String(i).padStart(4, '0')} 中文\r\n`);

    // Remember scroll position at offset 200 (lines 200..202).
    const totalBefore = t.scrollbar().total;
    noteScroll('m1', 't-restore', {
      total: totalBefore,
      offset: 200,
      len: 10,
      rows: ['log-entry-0200 中文', 'log-entry-0201 中文', 'log-entry-0202 中文'],
    });

    // Simulate 150 new lines arriving before reconnect/restore (so lines 200..202 are far above `near`).
    for (let i = 600; i < 750; i++) t.writeText(`log-entry-${String(i).padStart(4, '0')} 中文\r\n`);

    const f = newFrame(40, 10);
    const updateSpy = vi.spyOn(t, 'update');
    restorePaneScroll('m1', 't-restore', t, f);

    // Restored exact offset 200 with ZERO full renderState updates!
    expect(updateSpy).not.toHaveBeenCalled();
    expect(t.scrollbar().offset).toBe(200);
    expect(t.screenRowsText(200, 3)).toEqual(['log-entry-0200 中文', 'log-entry-0201 中文', 'log-entry-0202 中文']);

    // Missing anchor (scrolled out of history) also runs with ZERO term.update() calls and falls back to `near`.
    const totalNow = t.scrollbar().total;
    noteScroll('m1', 't-missing', {
      total: totalNow,
      offset: 300,
      len: 10,
      rows: ['non-existent-anchor-row'],
    });
    t.scroll('bottom');
    restorePaneScroll('m1', 't-missing', t, f);
    expect(updateSpy).not.toHaveBeenCalled();
    expect(t.scrollbar().offset).toBe(300);

    updateSpy.mockRestore();
    t.dispose();
  });

  it('buffers mid-decode live output until history completes so \\x1b[3J clears scrollback cleanly, and flushes eagerly at 64 KiB', () => {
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

    // Multi-page snapshot (~2400 rows -> multiple Ghostty history pages).
    const src = makeTerm(80, 24);
    const block = ('0123456789abcdef'.repeat(4) + '\r\n').repeat(400);
    for (let i = 0; i < 6; i++) src.writeText(block);
    const image = snapshot(vt, (src as unknown as { t: number }).t);
    src.dispose();

    const clearAndTail = enc('\x1b[3JAFTER-CLEAR');

    // Reference: synchronous decode followed by \x1b[3J + live text.
    let refTerm: Terminal | undefined;
    const refReplica = new TerminalReplica(vt, 'ep-ref', {
      current: () => refTerm!,
      begin: () => {},
      install: (decoder, prefix) => {
        refTerm = new Terminal(vt, 1, 1, {}, { decoder, prefix });
      },
      complete: () => {},
    });
    refReplica.accept(FrameKind.Snapshot, snapshotPayload(100n, image, 0, image.bytes.length));
    refReplica.flushHistory();
    refReplica.accept(FrameKind.Output, deltaPayload(100n + BigInt(clearAndTail.length), clearAndTail));
    const refTotal = refTerm!.scrollbar().total;
    expect(refTotal).toBeLessThanOrEqual(30);
    refReplica.dispose();
    refTerm!.dispose();

    // Time-sliced decode: \x1b[3J arrives mid-decode and must NOT be resurrected by later history slices.
    let curTerm: Terminal | undefined;
    let completed = false;
    const replica = new TerminalReplica(
      vt,
      'ep1',
      {
        current: () => curTerm!,
        begin: () => {},
        install: (decoder, prefix) => {
          curTerm = new Terminal(vt, 1, 1, {}, { decoder, prefix });
        },
        complete: (restored) => {
          if (restored) completed = true;
        },
      },
      undefined,
      { historyBudgetMs: 0, historyMaxSteps: 1 },
    );

    replica.accept(FrameKind.Snapshot, snapshotPayload(100n, image, 0, image.bytes.length));
    expect(replica.loadingHistory).toBe(true);
    replica.accept(FrameKind.Output, deltaPayload(100n + BigInt(clearAndTail.length), clearAndTail));
    expect(replica.loadingHistory).toBe(true);
    expect(replica.cursor).toBeUndefined();

    let steps = 0;
    while (!completed) {
      const next = rafQueue.shift();
      expect(next).toBeDefined();
      if (!next!.cancelled) {
        steps++;
        next!.cb(16 * steps);
      }
    }
    expect(steps).toBeGreaterThan(1);
    expect(replica.loadingHistory).toBe(false);
    expect(replica.cursor).toEqual({ epoch: 'ep1', seq: String(100n + BigInt(clearAndTail.length)) });
    expect(curTerm!.scrollbar().total).toBe(refTotal);
    curTerm!.selectAll();
    expect(curTerm!.selectionText()).toContain('AFTER-CLEAR');
    replica.dispose();
    curTerm!.dispose();

    // 64 KiB cap flushes remaining history synchronously and preserves exact seq continuity.
    rafQueue.length = 0;
    let capTerm: Terminal | undefined;
    let capCompleted = false;
    const capReplica = new TerminalReplica(
      vt,
      'ep2',
      {
        current: () => capTerm!,
        begin: () => {},
        install: (decoder, prefix) => {
          capTerm = new Terminal(vt, 1, 1, {}, { decoder, prefix });
        },
        complete: (restored) => {
          if (restored) capCompleted = true;
        },
      },
      undefined,
      { historyBudgetMs: 0, historyMaxSteps: 1 },
    );
    capReplica.accept(FrameKind.Snapshot, snapshotPayload(100n, image, 0, image.bytes.length));
    const chunk1 = new Uint8Array(40 * 1024).fill(0x41);
    const chunk2 = new Uint8Array(30 * 1024).fill(0x42);
    const seq1 = 100n + BigInt(chunk1.length);
    const seq2 = seq1 + BigInt(chunk2.length);
    capReplica.accept(FrameKind.Output, deltaPayload(seq1, chunk1));
    expect(capReplica.loadingHistory).toBe(true);
    expect(capCompleted).toBe(false);
    capReplica.accept(FrameKind.Output, deltaPayload(seq2, chunk2));
    expect(capReplica.loadingHistory).toBe(false);
    expect(capCompleted).toBe(true);
    expect(capReplica.cursor).toEqual({ epoch: 'ep2', seq: String(seq2) });
    expect(rafQueue.every((r) => r.cancelled)).toBe(true);
    const tail = enc('TAIL');
    capReplica.accept(FrameKind.Output, deltaPayload(seq2 + BigInt(tail.length), tail));
    expect(capReplica.cursor).toEqual({ epoch: 'ep2', seq: String(seq2 + BigInt(tail.length)) });
    capReplica.dispose();
    capTerm!.dispose();
  });

  it('does not loop idle update() when cursor sits on WIDE_TAIL of overscan.below, and still reacts to wide-cell edits', () => {
    const t = makeTerm(20, 5);
    for (let i = 0; i < 8; i++) t.writeText(`line-${i}\r\n`);
    // Place a wide CJK glyph at row 4 cols 0..1 and park cursor on its trailing WIDE_TAIL cell (col 1).
    t.writeText('中\x1b[5;2H');
    const f = newFrame(20, 5);

    expect(t.update(f)).toBe(true);
    expect(f.cursor).toMatchObject({ visible: true, y: 4, x: 1, wideTail: true });

    // Scroll up 1 row: cursor projects onto overscan.below (row 5) with wideTail === true.
    t.scroll(-1);
    expect(t.update(f)).toBe(true);
    expect(f.overscanBelow).toBe(1);
    expect(f.cursor).toMatchObject({ visible: true, y: 5, x: 1, wideTail: true });

    // Idle update() MUST return false with no dirty rows (no perpetual redraw loop!).
    f.dirty.clear();
    expect(t.update(f)).toBe(false);
    expect(f.dirty.size).toBe(0);

    // Replacing the wide glyph with ASCII while cursor stays at (5, 1) recomputes wideTail -> false.
    t.writeText('\x1b[5;1Hab\x1b[5;2H');
    expect(t.update(f)).toBe(true);
    expect(f.cursor).toMatchObject({ visible: true, y: 5, x: 1, wideTail: false });
    f.dirty.clear();
    expect(t.update(f)).toBe(false);

    t.dispose();
  });

  it('uses a non-commutative row hash so fg/bg swaps and equal-color changes invalidate FBO scroll blits', () => {
    const t = makeTerm(20, 4);
    const f = newFrame(20, 4);

    // Swapping fg and bg on identical text must yield distinct row hashes.
    t.writeText('\x1b[1;1H\x1b[38;2;10;20;30m\x1b[48;2;40;50;60mX');
    t.update(f);
    const [h1A, h2A] = [f.rowHashes[0], f.rowHashes[1]];

    t.writeText('\x1b[1;1H\x1b[38;2;40;50;60m\x1b[48;2;10;20;30mX');
    t.update(f);
    const [h1B, h2B] = [f.rowHashes[0], f.rowHashes[1]];
    expect(h1A !== h1B || h2A !== h2B).toBe(true);

    // Equal fg === bg for two different colors must also yield distinct row hashes.
    t.writeText('\x1b[1;1H\x1b[38;2;10;20;30m\x1b[48;2;10;20;30mX');
    t.update(f);
    const [h1C1, h2C1] = [f.rowHashes[0], f.rowHashes[1]];

    t.writeText('\x1b[1;1H\x1b[38;2;90;80;70m\x1b[48;2;90;80;70mX');
    t.update(f);
    const [h1C2, h2C2] = [f.rowHashes[0], f.rowHashes[1]];
    expect(h1C1 !== h1C2 || h2C1 !== h2C2).toBe(true);

    t.dispose();
  });

  it('defers compositor scrollOffset across row crossings while DEC 2026 held, guards NaN, hides math on scrollTo, and resets on reduced motion in draw()', async () => {
    vi.useFakeTimers();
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

    const mathEvents: Array<unknown> = [];
    const link = new PaneLink();
    const slot = makeSlotEl(document, { left: 0, top: 0, width: 320, height: 160 });
    const ta = document.createElement('textarea');
    slot.el.append(ta);
    const pane = new TermPane(slot.el, null, ta, { ...link.options('t-defer'), onMath: (m) => mathEvents.push(m) }, DEFAULT_APPEARANCE);

    await vi.advanceTimersByTimeAsync(700);
    let burst = '';
    for (let i = 0; i < 40; i++) burst += `line-${String(i).padStart(2, '0')}\r\n`;
    link.handler!.output(enc(burst));
    await vi.advanceTimersByTimeAsync(700);

    const renderer = (pane as unknown as { renderer: SharedGLSlotRenderer }).renderer;
    const term = pane.term!;
    const ch = (pane as unknown as { viewport: { metrics: Metrics } }).viewport.metrics.ch;
    const maxOffset = term.scrollbar().offset;

    // NaN guards on both renderer.setScrollOffset and pane.scrollTo.
    renderer.setScrollOffset(Number.NaN);
    expect(renderer.effectiveScrollOffsetPx).toBe(0);
    pane.scrollTo(Number.NaN);
    expect(pane.scrollOffsetCss).toBe(0);
    expect(term.scrollbar().offset).toBe(maxOffset);

    // Move to a scrolled-up fractional position: offset = maxOffset - 1, scrollOffsetPx = ch - 4.
    slot.el.dispatchEvent(new WheelEvent('wheel', { deltaY: -4, deltaMode: 0, bubbles: true, cancelable: true }));
    await vi.advanceTimersByTimeAsync(20);
    expect(term.scrollbar().offset).toBe(maxOffset - 1);
    expect(renderer.effectiveScrollOffsetPx).toBe(ch - 4);

    // Enter DEC 2026 synchronized output hold, then cross a row boundary AND follow with a sub-row tick.
    // The compositor scrollOffset MUST stay frozen at ch - 4 until DEC 2026 ends and draw() updates the FBO!
    link.handler!.output(enc('\x1b[?2026h'));
    await vi.advanceTimersByTimeAsync(10);
    slot.el.dispatchEvent(new WheelEvent('wheel', { deltaY: -(ch - 2), deltaMode: 0, bubbles: true, cancelable: true }));
    expect(term.scrollbar().offset).toBe(maxOffset - 2);
    expect(pane.scrollOffsetCss).toBe(ch - 2);
    expect(renderer.effectiveScrollOffsetPx).toBe(ch - 4);
    slot.el.dispatchEvent(new WheelEvent('wheel', { deltaY: -2, deltaMode: 0, bubbles: true, cancelable: true }));
    expect(pane.scrollOffsetCss).toBe(ch - 4);
    expect(renderer.effectiveScrollOffsetPx).toBe(ch - 4);

    // End DEC 2026 hold -> draw() commits FBO + new scrollOffset atomically!
    slot.el.dispatchEvent(new WheelEvent('wheel', { deltaY: -3, deltaMode: 0, bubbles: true, cancelable: true }));
    expect(pane.scrollOffsetCss).toBe(ch - 7);
    expect(renderer.effectiveScrollOffsetPx).toBe(ch - 4);
    link.handler!.output(enc('\x1b[?2026l'));
    await vi.advanceTimersByTimeAsync(20);
    expect(renderer.effectiveScrollOffsetPx).toBe(ch - 7);

    // Toggling reduced motion between renders clears scrollOffsetPx inside draw().
    document.documentElement.dataset.motion = 'reduced';
    link.handler!.output(enc('tick'));
    await vi.advanceTimersByTimeAsync(20);
    expect(pane.scrollOffsetCss).toBe(0);
    expect(renderer.effectiveScrollOffsetPx).toBe(0);
    delete document.documentElement.dataset.motion;

    // scrollTo() calls hideMath() on the hover/math controller.
    const hoverMath = (pane as unknown as { hoverMath: { hideMath(): void } }).hoverMath;
    const hideSpy = vi.spyOn(hoverMath, 'hideMath');
    pane.scrollTo(maxOffset - 3.5);
    await vi.advanceTimersByTimeAsync(20);
    expect(hideSpy).toHaveBeenCalledTimes(1);
    expect(renderer.effectiveScrollOffsetPx).toBe(Math.round(0.5 * ch));
    hideSpy.mockRestore();

    pane.dispose();
  });
});
