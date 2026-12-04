// @vitest-environment jsdom
//
// Comprehensive unit tests for P1 (items 8-10: zero-alloc dirty row rendering,
// numeric glyph IDs, selection-drag dirty isolation, incremental find,
// kept-alive hidden credit ack without rAF, resize deduplication) and P4
// (shared WebGL2 canvas per window, metric-partitioned glyph atlas, per-slot
// FBO lifecycle, dirty isolation, slot movement/hiding, context loss & rebuild,
// detached window independence, and Canvas 2D fallback).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { vtFromBytes } from '../vt/module';
import { Terminal, newFrame } from '../vt/terminal';
import { SharedAtlas, type Metrics } from '../vt/atlas';
import { createRenderer, lookOf, type Overlay } from '../vt/renderer';
import { SharedGLSlotRenderer, SharedWebGLHost, createSharedRenderer, getSharedWebGLHost, resetSharedWebGLHost } from '../vt/sharedCanvas';
import { deviceRect, resetSlotTracker, sameSlotRect, slotTrackerFor } from '../vt/slotTracker';
import { TermPane, type TermLink } from '../vt/pane';
import { appearanceOf } from '../appearance';
import { getPrefs } from '../prefs';
import type { AttachOptions, StreamHandler } from '../term/connection';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {} } }));

const { vtRef } = vi.hoisted(() => ({ vtRef: { current: undefined as unknown } }));
vi.mock('../vt/module', async (actual) => {
  const real = await actual<typeof import('../vt/module')>();
  return { ...real, loadVt: () => Promise.resolve(vtRef.current) };
});

// Load real libghostty-vt wasm in Node/jsdom for genuine terminal frames, selection, and search.
const fsModule = 'node:fs';
const fs = (await import(/* @vite-ignore */ fsModule)) as { readFileSync(p: string): Uint8Array<ArrayBuffer> };
const cwd = (globalThis as unknown as { process: { cwd(): string } }).process.cwd();
const vt = vtFromBytes(fs.readFileSync(`${cwd}/src/vt/ghostty-vt.wasm`));
vtRef.current = vt;

const ANSI = [
  0x000000, 0xcd0000, 0x00cd00, 0xcdcd00, 0x0000ee, 0xcd00cd, 0x00cdcd, 0xe5e5e5, 0x7f7f7f, 0xff0000, 0x00ff00, 0xffff00, 0x5c5cff,
  0xff00ff, 0x00ffff, 0xffffff,
];

const METRICS_A: Metrics = { cw: 8, ch: 16, fontPx: 13, family: 'monospace', weight: 400, baseline: 12, dpr: 1 };
const METRICS_B: Metrics = { cw: 10, ch: 20, fontPx: 16, family: 'monospace', weight: 400, baseline: 15, dpr: 1 };
const LOOK = lookOf('#334455', '#0a0a0a', 1, 1);
const OV: Overlay = { focused: true, blinkOn: true, matches: [] };

function makeTerm(cols = 20, rows = 6) {
  const t = new Terminal(vt, cols, rows);
  t.setColors({ fg: 0xf0f0f0, bg: 0x0a0a0a, cursor: 0xf0f0f0, palette: ANSI });
  t.setScrollback(5000);
  return t;
}

interface FakeGLRecord {
  id: number;
  contextOptions: unknown;
  lost: boolean;
  boundFbo: unknown;
  boundTex: unknown;
  boundProg: unknown;
  viewport: [number, number, number, number];
  scissor: [number, number, number, number];
  scissorEnabled: boolean;
  texturesCreated: number;
  texturesDeleted: number;
  fbosCreated: number;
  fbosDeleted: number;
  texSubUploads: Array<{ tex: unknown; x: number; y: number; w: number; h: number }>;
  bufferSubUploads: Array<{ byteLength: number }>;
  compositeDraws: Array<{
    viewport: [number, number, number, number];
    scissor: [number, number, number, number];
    tex: unknown;
  }>;
  fboBgDraws: Array<{ fbo: unknown; scissorEnabled: boolean; scissor: [number, number, number, number] }>;
  fboGlyphDraws: Array<{ fbo: unknown; instances: number }>;
  gl: WebGL2RenderingContext;
}

let nextGlId = 1;

/** Creates a faithful recording WebGL2RenderingContext mock. */
function makeFakeGL(contextOptions: unknown): FakeGLRecord {
  let objId = 1;
  const rec: FakeGLRecord = {
    id: nextGlId++,
    contextOptions,
    lost: false,
    boundFbo: null,
    boundTex: null,
    boundProg: null,
    viewport: [0, 0, 0, 0],
    scissor: [0, 0, 0, 0],
    scissorEnabled: false,
    texturesCreated: 0,
    texturesDeleted: 0,
    fbosCreated: 0,
    fbosDeleted: 0,
    texSubUploads: [],
    bufferSubUploads: [],
    compositeDraws: [],
    fboBgDraws: [],
    fboGlyphDraws: [],
    gl: null as unknown as WebGL2RenderingContext,
  };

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

    isContextLost: () => rec.lost,
    createProgram: () => ({ kind: 'prog', id: objId++ }),
    deleteProgram: () => {},
    createShader: () => ({ kind: 'shader', id: objId++ }),
    shaderSource: () => {},
    compileShader: () => {},
    getShaderParameter: () => true,
    getShaderInfoLog: () => '',
    attachShader: () => {},
    detachShader: () => {},
    deleteShader: () => {},
    linkProgram: () => {},
    getProgramParameter: () => true,
    getProgramInfoLog: () => '',
    getUniformLocation: (_p: unknown, name: string) => ({ name }),
    getAttribLocation: () => 0,
    createTexture: () => {
      rec.texturesCreated++;
      return { kind: 'tex', id: objId++ };
    },
    deleteTexture: () => {
      rec.texturesDeleted++;
    },
    bindTexture: (_t: number, tex: unknown) => {
      rec.boundTex = tex;
    },
    activeTexture: () => {},
    texParameteri: () => {},
    pixelStorei: () => {},
    texImage2D: () => {},
    texSubImage2D: (_t: number, _l: number, x: number, y: number, w: number, h: number) => {
      rec.texSubUploads.push({ tex: rec.boundTex, x, y, w, h });
    },
    createFramebuffer: () => {
      rec.fbosCreated++;
      return { kind: 'fbo', id: objId++ };
    },
    deleteFramebuffer: () => {
      rec.fbosDeleted++;
    },
    bindFramebuffer: (_t: number, fbo: unknown) => {
      rec.boundFbo = fbo;
    },
    framebufferTexture2D: () => {},
    createVertexArray: () => ({ kind: 'vao', id: objId++ }),
    deleteVertexArray: () => {},
    bindVertexArray: () => {},
    createBuffer: () => ({ kind: 'buf', id: objId++ }),
    deleteBuffer: () => {},
    bindBuffer: () => {},
    bufferData: () => {},
    bufferSubData: (_t: number, _o: number, data: ArrayBufferView) => {
      rec.bufferSubUploads.push({ byteLength: data.byteLength });
    },
    enableVertexAttribArray: () => {},
    vertexAttribPointer: () => {},
    vertexAttribDivisor: () => {},
    useProgram: (p: unknown) => {
      rec.boundProg = p;
    },
    uniform1i: () => {},
    uniform1f: () => {},
    uniform2f: () => {},
    uniform4f: () => {},
    enable: (cap: number) => {
      if (cap === 0x0c11) rec.scissorEnabled = true;
    },
    disable: (cap: number) => {
      if (cap === 0x0c11) rec.scissorEnabled = false;
    },
    blendFuncSeparate: () => {},
    viewport: (x: number, y: number, w: number, h: number) => {
      rec.viewport = [x, y, w, h];
    },
    scissor: (x: number, y: number, w: number, h: number) => {
      rec.scissor = [x, y, w, h];
    },
    clearColor: () => {},
    clear: () => {},
    drawArrays: () => {
      if (rec.boundFbo === null) {
        rec.compositeDraws.push({
          viewport: [...rec.viewport] as [number, number, number, number],
          scissor: [...rec.scissor] as [number, number, number, number],
          tex: rec.boundTex,
        });
      } else {
        rec.fboBgDraws.push({
          fbo: rec.boundFbo,
          scissorEnabled: rec.scissorEnabled,
          scissor: [...rec.scissor] as [number, number, number, number],
        });
      }
    },
    drawArraysInstanced: (_m: number, _f: number, _c: number, instances: number) => {
      rec.fboGlyphDraws.push({ fbo: rec.boundFbo, instances });
    },
    getExtension: () => ({ loseContext: () => {} }),
  };

  rec.gl = gl as unknown as WebGL2RenderingContext;
  return rec;
}

/** Fake 2D context for OffscreenCanvas / HTMLCanvasElement glyph rasterization and Canvas 2D fallback. */
function makeFake2D() {
  const ops: string[] = [];
  const ctx = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    globalAlpha: 1,
    font: '',
    textBaseline: '',
    clearRect: () => ops.push('clearRect'),
    fillRect: () => ops.push('fillRect'),
    drawImage: () => ops.push('drawImage'),
    save: () => {},
    restore: () => {},
    beginPath: () => {},
    rect: () => {},
    clip: () => {},
    moveTo: () => {},
    lineTo: () => {},
    arcTo: () => {},
    stroke: () => {},
    fillText: () => ops.push('fillText'),
    measureText: () => ({ width: 8, fontBoundingBoxAscent: 11, fontBoundingBoxDescent: 3 }),
    getImageData: (_x: number, _y: number, w: number, h: number) => ({ data: new Uint8ClampedArray(Math.max(1, w * h * 4)) }),
  };
  return { ctx, ops };
}

/** Creates a DOM element whose bounding rect can be updated dynamically. */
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

describe('device pixels of a slot', () => {
  it('are the box with each edge rounded, as the browser paints it, not a rounded size', () => {
    // 200.4 → 200 and 600.8 → 601: 401 wide, where a rounded width (400)
    // would leave the host's last column to whatever is behind the canvas.
    expect(deviceRect({ left: 100.2, top: 20.2, width: 200.2, height: 60.2, dpr: 2 })).toEqual({ x: 200, y: 40, width: 401, height: 121 });
    expect(deviceRect({ left: 10, top: 20, width: 300, height: 200, dpr: 1 })).toEqual({ x: 10, y: 20, width: 300, height: 200 });
    // Boxes side by side share their edge: no column between them, none drawn twice.
    for (const [left, width, dpr] of [
      [0.3, 100.3, 2],
      [12.7, 333.5, 2],
      [7.4, 50.4, 1.5],
      [260.1953125, 431.1953125, 2],
    ]) {
      const a = deviceRect({ left, top: 0, width, height: 10, dpr });
      const b = deviceRect({ left: left + width, top: 0, width: 80.3, height: 10, dpr });
      expect(a.x + a.width).toBe(b.x);
    }
  });

  it('change when an edge moves to another device pixel, though position and size round alike', () => {
    const a = { left: 10.1, top: 0, width: 20.1, height: 10, dpr: 2 };
    // 20.2 and 20.4 both round to 20, 40.2 to 40, but the right edge goes from 60 to 61.
    const b = { ...a, left: 10.2 };
    expect(sameSlotRect(a, b)).toBe(false);
    expect(sameSlotRect(a, { ...a, left: 10.12 })).toBe(true);
    expect(sameSlotRect(a, { ...a, dpr: 1 })).toBe(false);
    expect(sameSlotRect(null, null)).toBe(true);
    expect(sameSlotRect(a, null)).toBe(false);
  });
});

describe('P4 shared WebGL2 canvas & P1 terminal optimizations', () => {
  let glContexts: FakeGLRecord[];
  let allowWebGL2: boolean;
  let origOffscreen: unknown;

  beforeEach(() => {
    glContexts = [];
    allowWebGL2 = true;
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
        return makeFake2D().ctx;
      }
    };

    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
      this: HTMLCanvasElement,
      kind: string,
      opts?: unknown,
    ) {
      if (kind === 'webgl2') {
        if (!allowWebGL2) return null;
        const rec = makeFakeGL(opts);
        glContexts.push(rec);
        return rec.gl as never;
      }
      if (kind === '2d') return makeFake2D().ctx as never;
      return null;
    });
  });

  afterEach(() => {
    resetSharedWebGLHost(document);
    resetSlotTracker(document);
    document.body.replaceChildren();
    delete document.documentElement.dataset.termLayer;
    (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas = origOffscreen;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('draws multiple terminals on one shared WebGL2 canvas with single context, single metric-partitioned atlas, and per-slot viewport/scissor', () => {
    const slotA = makeSlotEl(document, { left: 0, top: 0, width: 160, height: 96 });
    const slotB = makeSlotEl(document, { left: 200, top: 40, width: 160, height: 96 });

    const rA = createSharedRenderer(slotA.el)!;
    const rB = createSharedRenderer(slotB.el)!;
    expect(rA).toBeInstanceOf(SharedGLSlotRenderer);
    expect(rB).toBeInstanceOf(SharedGLSlotRenderer);
    expect(rA.host).toBe(rB.host);

    // Exactly ONE shared WebGL2 canvas and ONE WebGL2 context with preserveDrawingBuffer: false.
    expect(document.querySelectorAll('canvas.term-shared-canvas')).toHaveLength(1);
    expect(slotA.el.querySelector('canvas')).toBeNull();
    expect(slotB.el.querySelector('canvas')).toBeNull();
    expect(glContexts).toHaveLength(1);
    expect(glContexts[0].contextOptions).toMatchObject({ preserveDrawingBuffer: false, alpha: true, premultipliedAlpha: true });
    expect(document.documentElement.dataset.termLayer).toBe('shared');

    rA.setMetrics(METRICS_A);
    rB.setMetrics(METRICS_A);
    expect(rA.host.atlas.partitionCount).toBe(1);

    const tA = makeTerm(20, 6);
    const tB = makeTerm(20, 6);
    tA.writeText('hello world');
    tB.writeText('hello world');
    const fA = newFrame(20, 6);
    const fB = newFrame(20, 6);
    tA.update(fA);
    tB.update(fB);

    const glRec = glContexts[0];
    rA.render(fA, LOOK, OV);
    const atlasUploadsAfterA = rA.host.stats.atlasSubUploads;
    expect(atlasUploadsAfterA).toBeGreaterThan(0);

    // Every glyph in 'hello world' is already cached in the shared partition -> 0 new atlas uploads for B!
    glRec.compositeDraws.length = 0;
    rB.render(fB, LOOK, OV);
    expect(rA.host.stats.atlasSubUploads).toBe(atlasUploadsAfterA);

    // Final composite draws 1 quad per visible slot with exact per-slot viewport & scissor (bottom-up Y).
    expect(glRec.compositeDraws).toHaveLength(2);
    expect(glRec.compositeDraws[0]).toMatchObject({
      viewport: [0, 600 - 96, 160, 96],
      scissor: [0, 600 - 96, 160, 96],
      tex: rA.fboTex,
    });
    expect(glRec.compositeDraws[1]).toMatchObject({
      viewport: [200, 600 - 136, 160, 96],
      scissor: [200, 600 - 136, 160, 96],
      tex: rB.fboTex,
    });

    // Different metrics allocate a distinct partition inside the SAME shared atlas without clearing partition 1.
    const genBefore = rA.host.atlas.generation;
    rB.setMetrics(METRICS_B);
    expect(rA.host.atlas.partitionCount).toBe(2);
    expect(rA.host.atlas.generation).toBe(genBefore);

    // Atlas uploads only newly added sub-rectangles (never the entire 1024x1024 atlas).
    const atlasSubBefore = glRec.texSubUploads.filter((u) => u.tex === rA.host.atlasTex).length;
    tB.writeText('Z');
    tB.update(fB);
    rB.render(fB, LOOK, OV);
    const newAtlasSubs = glRec.texSubUploads.filter((u) => u.tex === rA.host.atlasTex).slice(atlasSubBefore);
    expect(newAtlasSubs.length).toBeGreaterThan(0);
    for (const sub of newAtlasSubs) {
      expect(sub.w).toBeLessThan(rA.host.atlas.size);
      expect(sub.h).toBe(METRICS_B.ch);
    }

    tA.dispose();
    tB.dispose();
    rA.dispose();
    rB.dispose();
  });

  it('composites a slot at fractional CSS pixels over every device pixel its host is painted at', () => {
    Object.defineProperty(window, 'devicePixelRatio', { value: 2, configurable: true });
    const slot = makeSlotEl(document, { left: 100.2, top: 20.2, width: 200.2, height: 60.2 });
    const r = createSharedRenderer(slot.el)!;
    r.setMetrics(METRICS_A);
    const term = makeTerm(20, 6);
    const frame = newFrame(20, 6);
    term.update(frame);
    const glRec = glContexts[0];
    glRec.compositeDraws.length = 0;
    r.render(frame, LOOK, OV);
    // The canvas is 1200 device pixels high: the slot's 40..161 from the top.
    expect(glRec.compositeDraws.at(-1)).toMatchObject({ viewport: [200, 1200 - 161, 401, 121], scissor: [200, 1200 - 161, 401, 121] });
    term.dispose();
    r.dispose();
  });

  it('isolates dirty updates: modifying 1 terminal updates only its dirty rows and preserves sibling FBOs without redraw', () => {
    const slotA = makeSlotEl(document, { left: 0, top: 0, width: 160, height: 96 });
    const slotB = makeSlotEl(document, { left: 200, top: 0, width: 160, height: 96 });
    const rA = createSharedRenderer(slotA.el)!;
    const rB = createSharedRenderer(slotB.el)!;
    rA.setMetrics(METRICS_A);
    rB.setMetrics(METRICS_A);

    const tA = makeTerm(20, 6);
    const tB = makeTerm(20, 6);
    tA.writeText('row0\r\nrow1\r\nrow2\r\nrow3');
    tB.writeText('untouched B');
    const fA = newFrame(20, 6);
    const fB = newFrame(20, 6);
    tA.update(fA);
    tB.update(fB);

    rA.render(fA, LOOK, OV);
    rB.render(fB, LOOK, OV);

    const glRec = glContexts[0];
    const texB = rB.fboTex;
    const fboDrawsABefore = rA.fboDrawCount;
    const fboDrawsBBefore = rB.fboDrawCount;
    const dirtyUploadedABefore = rA.dirtyRowsUploaded;

    // Modify ONLY row 0 in terminal A; terminal B receives no changes.
    glRec.fboBgDraws.length = 0;
    glRec.compositeDraws.length = 0;
    tA.writeText('\x1b[1;1HEDIT');
    tA.update(fA);
    tB.update(fB);
    expect(fB.dirty.size).toBe(0);

    rA.render(fA, LOOK, OV);
    rB.render(fB, LOOK, OV);

    // Terminal A updated ONLY its dirty rows (not all 6 rows) with scissor enabled.
    expect(rA.fboDrawCount).toBe(fboDrawsABefore + 1);
    expect(rA.dirtyRowsUploaded - dirtyUploadedABefore).toBeLessThan(6);
    expect(glRec.fboBgDraws.every((d) => d.fbo === rA.fbo && d.scissorEnabled)).toBe(true);

    // Terminal B preserved its exact FBO texture with ZERO redraws.
    expect(rB.fboDrawCount).toBe(fboDrawsBBefore);
    expect(rB.fboTex).toBe(texB);

    // Composite still draws BOTH slots (preserving B's FBO on screen with preserveDrawingBuffer: false).
    expect(glRec.compositeDraws.map((d) => d.tex)).toEqual([rA.fboTex, texB]);

    tA.dispose();
    tB.dispose();
    rA.dispose();
    rB.dispose();
  });

  it('recomputes only composite on slot movement/sub-cell resize, releases FBO on hide, and redraws full screen on re-show', () => {
    const slotA = makeSlotEl(document, { left: 0, top: 0, width: 160, height: 96 });
    const slotB = makeSlotEl(document, { left: 200, top: 0, width: 160, height: 96 });
    const rA = createSharedRenderer(slotA.el)!;
    const rB = createSharedRenderer(slotB.el)!;
    rA.setMetrics(METRICS_A);
    rB.setMetrics(METRICS_A);

    const tA = makeTerm(20, 6);
    const tB = makeTerm(20, 6);
    tA.writeText('AAA');
    tB.writeText('BBB');
    const fA = newFrame(20, 6);
    const fB = newFrame(20, 6);
    tA.update(fA);
    tB.update(fB);
    rA.render(fA, LOOK, OV);
    rB.render(fB, LOOK, OV);

    const host = rA.host;
    const glRec = glContexts[0];
    const fboDrawsBefore = host.stats.fboDraws;
    const compositesBefore = host.stats.composites;

    // Move slot A and apply a sub-cell width change (+4px, same cols/rows).
    slotA.rect.left = 80;
    slotA.rect.top = 24;
    slotA.rect.width = 164;
    glRec.compositeDraws.length = 0;
    host.tracker.syncNow();

    expect(host.stats.composites).toBeGreaterThan(compositesBefore);
    expect(host.stats.fboDraws).toBe(fboDrawsBefore); // ZERO glyph/FBO redraws!
    expect(glRec.compositeDraws[0].viewport).toEqual([80, 600 - (24 + 96), 164, 96]);

    // Canvas resize (window resize) triggers full recomposite without FBO redraws.
    const compBeforeResize = host.stats.composites;
    Object.defineProperty(window, 'innerWidth', { value: 1200, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 700, configurable: true });
    glRec.compositeDraws.length = 0;
    host.tracker.syncNow();
    expect(host.canvas.width).toBe(1200);
    expect(host.canvas.height).toBe(700);
    expect(host.stats.composites).toBeGreaterThan(compBeforeResize);
    expect(host.stats.fboDraws).toBe(fboDrawsBefore);
    expect(glRec.compositeDraws).toHaveLength(2);

    // Hide slot B: releases its offscreen FBO texture immediately and recomposites only slot A.
    const releasesBefore = host.stats.fboReleases;
    const delFboBefore = glRec.fbosDeleted;
    const delTexBefore = glRec.texturesDeleted;
    glRec.compositeDraws.length = 0;
    rB.setVisible(false);

    expect(rB.fbo).toBeNull();
    expect(rB.fboTex).toBeNull();
    expect(host.stats.fboReleases).toBe(releasesBefore + 1);
    expect(glRec.fbosDeleted).toBeGreaterThan(delFboBefore);
    expect(glRec.texturesDeleted).toBeGreaterThan(delTexBefore);
    expect(glRec.compositeDraws).toHaveLength(1);
    expect(glRec.compositeDraws[0].tex).toBe(rA.fboTex);

    // Re-show slot B: recreates FBO and performs a full redraw from Ghostty screen state.
    const allocsBefore = host.stats.fboAllocations;
    const dirtyBeforeShow = rB.dirtyRowsUploaded;
    rB.setVisible(true);
    expect(fB.dirty.size).toBe(0); // Even with empty dirty set, re-show forces full redraw!
    glRec.compositeDraws.length = 0;
    rB.render(fB, LOOK, OV);

    expect(rB.fbo).not.toBeNull();
    expect(rB.fboTex).not.toBeNull();
    expect(host.stats.fboAllocations).toBe(allocsBefore + 1);
    expect(rB.dirtyRowsUploaded - dirtyBeforeShow).toBe(6); // Full 6-row redraw!
    expect(glRec.compositeDraws).toHaveLength(2);

    tA.dispose();
    tB.dispose();
    rA.dispose();
    rB.dispose();
  });

  it('rebuilds shared atlas, recreates visible FBOs, and redraws full screens on WebGL context loss and restore', () => {
    const slotA = makeSlotEl(document, { left: 0, top: 0, width: 160, height: 96 });
    const slotB = makeSlotEl(document, { left: 200, top: 0, width: 160, height: 96 });
    const rA = createSharedRenderer(slotA.el)!;
    const rB = createSharedRenderer(slotB.el)!;
    rA.setMetrics(METRICS_A);
    rB.setMetrics(METRICS_A);

    const tA = makeTerm(20, 6);
    const tB = makeTerm(20, 6);
    tA.writeText('visible-A');
    tB.writeText('hidden-B');
    const fA = newFrame(20, 6);
    const fB = newFrame(20, 6);
    tA.update(fA);
    tB.update(fB);
    rA.render(fA, LOOK, OV);
    rB.render(fB, LOOK, OV);
    // Hide B before context loss to verify hidden slots stay without FBOs after restore.
    rB.setVisible(false);

    const host = rA.host;
    const glRec = glContexts[0];
    const oldFboA = rA.fbo;
    const oldTexA = rA.fboTex;
    const oldAtlasTex = host.atlasTex;
    const oldAtlasGen = host.atlas.generation;
    const dirtyBeforeA = rA.dirtyRowsUploaded;

    // Trigger webglcontextlost on shared canvas.
    glRec.lost = true;
    const lostEv = new Event('webglcontextlost', { cancelable: true });
    host.canvas.dispatchEvent(lostEv);
    expect(lostEv.defaultPrevented).toBe(true);
    expect(host.contextLost).toBe(true);
    expect(rA.fbo).toBeNull();
    expect(rA.fboTex).toBeNull();

    // Rendering while lost is a safe no-op.
    const drawsWhileLost = rA.fboDrawCount;
    rA.render(fA, LOOK, OV);
    expect(rA.fboDrawCount).toBe(drawsWhileLost);

    // Trigger webglcontextrestored on shared canvas.
    glRec.lost = false;
    glRec.compositeDraws.length = 0;
    host.canvas.dispatchEvent(new Event('webglcontextrestored'));

    expect(host.contextLost).toBe(false);
    expect(host.stats.contextRestores).toBe(1);
    expect(host.atlasTex).not.toBe(oldAtlasTex);
    expect(host.atlas.generation).toBeGreaterThan(oldAtlasGen);
    // Visible slot A recreated its FBO and performed a full 6-row redraw + composite.
    expect(rA.fbo).not.toBeNull();
    expect(rA.fbo).not.toBe(oldFboA);
    expect(rA.fboTex).not.toBe(oldTexA);
    expect(rA.dirtyRowsUploaded - dirtyBeforeA).toBe(6);
    expect(glRec.compositeDraws).toHaveLength(1);
    expect(glRec.compositeDraws[0].tex).toBe(rA.fboTex);
    // Hidden slot B remained without an FBO.
    expect(rB.fbo).toBeNull();
    expect(rB.fboTex).toBeNull();

    tA.dispose();
    tB.dispose();
    rA.dispose();
    rB.dispose();
  });

  it('gives each detached window its own independent shared WebGL2 canvas, context, and atlas', () => {
    const detachedDoc = document.implementation.createHTMLDocument('detached-tab');
    const mainSlot = makeSlotEl(document, { left: 0, top: 0, width: 160, height: 96 });
    const detachedSlot = makeSlotEl(detachedDoc, { left: 0, top: 0, width: 160, height: 96 });

    try {
      const rMain = createSharedRenderer(mainSlot.el)!;
      const rDetached = createSharedRenderer(detachedSlot.el)!;

      expect(rMain.host).toBeInstanceOf(SharedWebGLHost);
      expect(rDetached.host).toBeInstanceOf(SharedWebGLHost);
      expect(rMain.host).not.toBe(rDetached.host);
      expect(rMain.host.canvas).not.toBe(rDetached.host.canvas);
      expect(rMain.host.gl).not.toBe(rDetached.host.gl);
      expect(rMain.host.atlas).not.toBe(rDetached.host.atlas);
      expect(rMain.host.tracker).not.toBe(rDetached.host.tracker);
      expect(document.querySelectorAll('canvas.term-shared-canvas')).toHaveLength(1);
      expect(detachedDoc.querySelectorAll('canvas.term-shared-canvas')).toHaveLength(1);
      expect(glContexts).toHaveLength(2);

      // Context loss on main window does not affect the detached window.
      glContexts[0].lost = true;
      rMain.host.canvas.dispatchEvent(new Event('webglcontextlost', { cancelable: true }));
      expect(rMain.host.contextLost).toBe(true);
      expect(rDetached.host.contextLost).toBe(false);

      rMain.dispose();
      rDetached.dispose();
    } finally {
      resetSharedWebGLHost(detachedDoc);
      resetSlotTracker(detachedDoc);
    }
  });

  it('falls back cleanly to per-pane Canvas 2D when WebGL2 is unavailable', () => {
    allowWebGL2 = false;
    const slot = makeSlotEl(document, { left: 0, top: 0, width: 160, height: 96 });

    expect(getSharedWebGLHost(document)).toBeNull();
    expect(document.querySelector('canvas.term-shared-canvas')).toBeNull();
    expect(document.documentElement.dataset.termLayer).toBeUndefined();

    let createdCanvas: HTMLCanvasElement | undefined;
    const renderer = createRenderer(null, 'webgl', false, {
      host: slot.el,
      ensureCanvas: () => {
        createdCanvas = document.createElement('canvas');
        createdCanvas.className = 'term-canvas';
        slot.el.prepend(createdCanvas);
        return createdCanvas;
      },
    });
    expect(renderer.kind).toBe('canvas');
    expect(renderer.shared).toBeUndefined();
    expect(createdCanvas).toBeDefined();
    expect(slot.el.querySelector('canvas.term-canvas')).toBe(createdCanvas);

    renderer.setMetrics(METRICS_A);
    renderer.resize(160, 96);
    const t = makeTerm(20, 6);
    t.writeText('fallback ok');
    const f = newFrame(20, 6);
    t.update(f);
    renderer.render(f, LOOK, OV);
    expect(f.dirty.size).toBe(0);

    t.dispose();
    renderer.dispose();
  });

  it('uses persistent per-row typed arrays and numeric glyph IDs with zero per-frame buffer reallocation', () => {
    const atlas = new SharedAtlas(1024, document);
    const p1 = atlas.partition(METRICS_A);
    const idA1 = atlas.getCodeId(p1, 0x41, 1, false, false);
    const idA2 = atlas.getCodeId(p1, 0x41, 1, false, false);
    const idBoldA = atlas.getCodeId(p1, 0x41, 1, true, false);
    expect(typeof idA1).toBe('number');
    expect(idA1).toBeGreaterThan(0);
    expect(idA2).toBe(idA1);
    expect(idBoldA).not.toBe(idA1);

    const slot = makeSlotEl(document, { left: 0, top: 0, width: 160, height: 96 });
    const r = createSharedRenderer(slot.el)!;
    r.setMetrics(METRICS_A);
    const t = makeTerm(20, 6);
    t.writeText('hello\r\nworld');
    const f = newFrame(20, 6);
    t.update(f);
    r.render(f, LOOK, OV);

    const internal = r as unknown as {
      bgPixels: Uint8Array;
      rowBufs: Array<{ buf: ArrayBuffer }>;
    };
    const bgBufBefore = internal.bgPixels.buffer;
    const row0BufBefore = internal.rowBufs[0].buf;
    const atlasUploadsBefore = r.host.stats.atlasSubUploads;

    // Redraw row 0 with already-cached characters: buffers are reused in place and 0 atlas uploads occur.
    t.writeText('\x1b[1;1Hlohel');
    t.update(f);
    r.render(f, LOOK, OV);
    expect(internal.bgPixels.buffer).toBe(bgBufBefore);
    expect(internal.rowBufs[0].buf).toBe(row0BufBefore);
    expect(r.host.stats.atlasSubUploads).toBe(atlasUploadsBefore);

    t.dispose();
    r.dispose();
  });

  it('selection drag marks only affected rows dirty (not the whole screen)', () => {
    const t = makeTerm(20, 10);
    t.resize(20, 10, 8, 16);
    for (let i = 0; i < 10; i++) t.writeText(`line-${i} abcdefgh${i < 9 ? '\r\n' : ''}`);
    const f = newFrame(20, 10);
    t.update(f);
    f.dirty.clear();

    // Press and drag within row 2 only -> only row 2 becomes dirty.
    t.selectPress(1, 2, 10, 2 * 16 + 4, 1000);
    t.selectDrag(6, 2, 54, 2 * 16 + 4);
    expect(t.update(f)).toBe(true);
    expect([...f.dirty]).toEqual([2]);
    expect(f.lines[2].sel).toEqual([1, 6]);
    f.dirty.clear();

    // Drag down into row 3 -> only rows whose selection changed (rows 2 and 3) become dirty.
    t.selectDrag(4, 3, 34, 3 * 16 + 4);
    expect(t.update(f)).toBe(true);
    const draggedDirty = [...f.dirty].sort((a, b) => a - b);
    expect(draggedDirty.every((y) => y === 2 || y === 3)).toBe(true);
    expect(draggedDirty).toContain(3);
    expect(draggedDirty).not.toContain(0);
    expect(draggedDirty).not.toContain(9);
    f.dirty.clear();

    // Dragging inside the exact same cell changes nothing -> 0 dirty rows.
    t.selectDrag(4, 3, 35, 3 * 16 + 4);
    expect(t.update(f)).toBe(false);
    expect(f.dirty.size).toBe(0);

    // Clearing selection marks only rows 2 and 3 dirty.
    t.clearSelection();
    expect(t.update(f)).toBe(true);
    expect([...f.dirty].sort((a, b) => a - b)).toEqual([2, 3]);

    t.dispose();
  });

  it('searches large scrollback incrementally via findStart/findTick/findFeed without blocking', () => {
    const t = makeTerm(40, 10);
    let bulk = '';
    for (let i = 0; i < 3000; i++) bulk += `entry-${i} needle-token\r\n`;
    t.writeText(bulk);

    t.findStart('needle-token');
    expect(t.findComplete()).toBe(false);

    // Step 1 page at a time: takes multiple ticks rather than scanning everything at once.
    let ticks = 0;
    let partialSeen = false;
    while (!t.findComplete() && ticks < 20) {
      const done = t.findTick(0, 1);
      ticks++;
      if (!done && t.findState().total > 0 && t.findState().total < 3000) partialSeen = true;
    }
    expect(t.findComplete()).toBe(true);
    expect(ticks).toBeGreaterThan(1);
    expect(partialSeen).toBe(true);
    expect(t.findState().total).toBe(3000);

    // Incremental feed picks up newly written output without restarting full scan.
    t.writeText('fresh needle-token\r\n');
    expect(t.findFeed(4, 2)).toBe(true);
    expect(t.findState().total).toBe(3001);

    t.findStart('');
    expect(t.findState().total).toBe(0);
    t.dispose();
  });

  it('kept-alive hidden TermPane returns stream credit immediately without scheduling a rAF, and deduplicates resize events', async () => {
    vi.useFakeTimers();
    const observers: Array<() => void> = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private readonly cb: () => void) {
          observers.push(() => this.cb());
        }
        observe() {}
        disconnect() {}
      },
    );
    const rafSpy = vi.fn((cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 0) as unknown as number);
    vi.stubGlobal('requestAnimationFrame', rafSpy);
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));

    let handler: StreamHandler | undefined;
    const resized: Array<[number, number]> = [];
    let acked = 0;
    const link: TermLink = {
      connected: true,
      attach(_o: AttachOptions, h: StreamHandler) {
        handler = h;
        return Promise.resolve(1);
      },
      write() {},
      ack(_s, n) {
        acked += n;
      },
      resize(_s, c, r) {
        resized.push([c, r]);
      },
      focus() {},
      detach() {},
    };

    const slot = makeSlotEl(document, { left: 0, top: 0, width: 800, height: 400 });
    const ta = document.createElement('textarea');
    slot.el.append(ta);

    // Pre-resolve loadVt via real wasm instance using module mock? Use dynamic TermPane with real vt injection.
    const pane = new TermPane(
      slot.el,
      null,
      ta,
      {
        m: 'a',
        address: 't1',
        connection: link,
        onConnection: () => () => {},
        viewOnly: () => false,
        appKey: () => false,
        activate: () => {},
        linkContext: () => ({ m: 'a', pane: 't1' }),
        mathHover: () => false,
        copyOnSelect: () => false,
        scrollback: () => 1000,
        setTitle: () => {},
        onFind: () => {},
        onClosed: () => {},
        onBell: () => {},
      },
      appearanceOf(getPrefs()),
    );
    // Let mocked loadVt() resolve and initialize the pane & attach stream.
    await vi.advanceTimersByTimeAsync(700);
    expect(handler).toBeDefined();

    // Finish first paint.
    handler!.output(new TextEncoder().encode('$ ready\r\n'));
    await vi.advanceTimersByTimeAsync(700);
    expect(pane.attached).toBe(true);

    // 1. Resize deduplication: repeated ResizeObserver + window.resize at identical size trigger zero redundant resizes.
    resized.length = 0;
    const slotRenderer = (pane as unknown as { renderer: SharedGLSlotRenderer }).renderer;
    const fboDrawsBefore = slotRenderer.fboDrawCount;
    for (const cb of observers) cb();
    window.dispatchEvent(new Event('resize'));
    await vi.advanceTimersByTimeAsync(50);
    expect(resized).toEqual([]);
    expect(slotRenderer.fboDrawCount).toBe(fboDrawsBefore);

    // 2. Hidden kept-alive terminal immediately returns stream credit WITHOUT scheduling a rAF.
    pane.setShown(false);
    acked = 0;
    rafSpy.mockClear();
    const payload = new TextEncoder().encode('background build line\r\n');
    handler!.output(payload);
    handler!.output(payload);
    expect(acked).toBe(payload.length * 2);
    expect(rafSpy).not.toHaveBeenCalled();

    pane.dispose();
    vi.useRealTimers();
  });

  it('SlotTracker coalesces multiple slot changes into one rAF frame for reusable WebContentsView/terminal placement', () => {
    vi.useFakeTimers();
    const rafCallbacks: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    vi.stubGlobal('cancelAnimationFrame', () => {});

    const tracker = slotTrackerFor(document);
    const el1 = makeSlotEl(document, { left: 10, top: 20, width: 300, height: 200 });
    const el2 = makeSlotEl(document, { left: 320, top: 20, width: 300, height: 200 });
    const changes1: Array<unknown> = [];
    const changes2: Array<unknown> = [];
    let frameCalls = 0;

    const h1 = tracker.register('browser-1', el1.el, { onChange: (r) => changes1.push(r) });
    const h2 = tracker.register('browser-2', el2.el, { onChange: (r) => changes2.push(r) });
    const offFrame = tracker.onFrame(() => frameCalls++);

    // Flush initial sync scheduled during registration.
    expect(rafCallbacks.length).toBe(1);
    rafCallbacks.shift()!(0);
    expect(frameCalls).toBe(1);
    changes1.length = 0;
    changes2.length = 0;

    // Move only el1 and collapse el2 to 0x0, nudging multiple times in one frame.
    el1.rect.left = 50;
    el2.rect.width = 0;
    h1.nudge();
    h2.nudge();
    tracker.scheduleSync();
    expect(rafCallbacks.length).toBe(1); // Coalesced to a single rAF!

    rafCallbacks.shift()!(16);
    expect(frameCalls).toBe(2);
    expect(changes1).toEqual([{ left: 50, top: 20, width: 300, height: 200, dpr: 1 }]);
    expect(changes2).toEqual([null]);

    // Syncing again with unchanged rects emits no duplicate onChange notifications.
    changes1.length = 0;
    changes2.length = 0;
    expect(tracker.syncNow()).toBe(false);
    expect(changes1).toEqual([]);
    expect(changes2).toEqual([]);

    offFrame();
    h1.dispose();
    h2.dispose();
    vi.useRealTimers();
  });

  it('TermPane keeps shared atlas intact on color/optionIsMeta changes and redraws full screen on hide/show and context restore', async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 0) as unknown as number);
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));

    let handler: StreamHandler | undefined;
    const link: TermLink = {
      connected: true,
      attach(_o, h) {
        handler = h;
        return Promise.resolve(1);
      },
      write() {},
      ack() {},
      resize() {},
      focus() {},
      detach() {},
    };

    const slot = makeSlotEl(document, { left: 0, top: 0, width: 160, height: 96 });
    const ta = document.createElement('textarea');
    slot.el.append(ta);

    const baseApp = appearanceOf(getPrefs());
    const pane = new TermPane(
      slot.el,
      null,
      ta,
      {
        m: 'a',
        address: 't2',
        connection: link,
        onConnection: () => () => {},
        viewOnly: () => false,
        appKey: () => false,
        activate: () => {},
        linkContext: () => ({ m: 'a', pane: 't2' }),
        mathHover: () => false,
        copyOnSelect: () => false,
        scrollback: () => 1000,
        setTitle: () => {},
        onFind: () => {},
        onClosed: () => {},
        onBell: () => {},
      },
      baseApp,
    );
    await vi.advanceTimersByTimeAsync(700);
    handler!.output(new TextEncoder().encode('hello shared world\r\n'));
    await vi.advanceTimersByTimeAsync(700);

    const host = getSharedWebGLHost(document)!;
    const atlasGenBefore = host.atlas.generation;
    const slotRenderer = (pane as unknown as { renderer: SharedGLSlotRenderer }).renderer;
    const drawsBeforeOpt = slotRenderer.fboDrawCount;

    // optionIsMeta change: zero atlas flush and zero FBO redraw!
    pane.setAppearance({ ...baseApp, optionIsMeta: !baseApp.optionIsMeta });
    await vi.advanceTimersByTimeAsync(50);
    expect(host.atlas.generation).toBe(atlasGenBefore);
    expect(slotRenderer.fboDrawCount).toBe(drawsBeforeOpt);

    // Color/cursor change without font metric change: redraws WITHOUT flushing glyph atlas!
    pane.setAppearance({ ...baseApp, cursorStyle: baseApp.cursorStyle === 'bar' ? 'block' : 'bar' });
    await vi.advanceTimersByTimeAsync(50);
    expect(host.atlas.generation).toBe(atlasGenBefore);
    expect(slotRenderer.fboDrawCount).toBeGreaterThan(drawsBeforeOpt);

    // Hide pane -> releases FBO; re-show -> allocates new FBO and redraws full screen from Ghostty state.
    const releasesBefore = host.stats.fboReleases;
    pane.setShown(false);
    expect(host.stats.fboReleases).toBe(releasesBefore + 1);
    expect(pane.usage.renderer).toBeUndefined();

    pane.setShown(true);
    await vi.advanceTimersByTimeAsync(50);
    expect(pane.usage.renderer).toBe('webgl');
    const restoredRenderer = (pane as unknown as { renderer: SharedGLSlotRenderer }).renderer;
    expect(restoredRenderer.fboTex).not.toBeNull();
    expect(restoredRenderer.fboDrawCount).toBeGreaterThan(0);

    // Context lost & restored on shared canvas -> TermPane redraws full screen into fresh FBO!
    const oldTex = restoredRenderer.fboTex;
    const drawsBeforeLoss = restoredRenderer.fboDrawCount;
    glContexts[0].lost = true;
    host.canvas.dispatchEvent(new Event('webglcontextlost', { cancelable: true }));
    expect(restoredRenderer.fboTex).toBeNull();
    glContexts[0].lost = false;
    host.canvas.dispatchEvent(new Event('webglcontextrestored'));
    expect(restoredRenderer.fboTex).not.toBeNull();
    expect(restoredRenderer.fboTex).not.toBe(oldTex);
    expect(restoredRenderer.fboDrawCount).toBeGreaterThan(drawsBeforeLoss);

    pane.dispose();
    vi.useRealTimers();
  });

  it('sizes the shared WebGL2 canvas backing store from devicePixelContentBoxSize (and falls back to fractional rect * dpr)', () => {
    const observed: Array<{ el: Element; box?: string; cb: ResizeObserverCallback }> = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private readonly cb: ResizeObserverCallback) {}
        observe(el: Element, opts?: ResizeObserverOptions) {
          observed.push({ el, box: opts?.box, cb: this.cb });
        }
        disconnect() {}
      },
    );

    // 110% Electron zoom on a 1438x800 DIP Retina window -> 2876x1600 physical px,
    // while integer `window.innerWidth = 1307` * `2.2` = `2875.4` -> `2875` (off by 1px!).
    Object.defineProperty(window, 'devicePixelRatio', { value: 2.2, configurable: true });
    Object.defineProperty(window, 'innerWidth', { value: 1307, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 727, configurable: true });

    const host = getSharedWebGLHost(document)!;
    const canvasObs = observed.find((o) => o.el === host.canvas);
    expect(canvasObs).toBeDefined();
    expect(canvasObs!.box).toBe('device-pixel-content-box');

    const compositesBefore = host.stats.composites;
    canvasObs!.cb(
      [{ devicePixelContentBoxSize: [{ inlineSize: 2876, blockSize: 1600 }] } as unknown as ResizeObserverEntry],
      {} as ResizeObserver,
    );
    expect(host.canvas.width).toBe(2876);
    expect(host.canvas.height).toBe(1600);
    expect(host.stats.composites).toBeGreaterThan(compositesBefore);
    // Subsequent ensureCanvasSize() keeps the exact physical backing store without truncating back to 2875.
    expect(host.ensureCanvasSize()).toBe(false);
    expect(host.canvas.width).toBe(2876);

    resetSharedWebGLHost(document);
    resetSlotTracker(document);

    // Fallback when engine rejects `device-pixel-content-box` (e.g. Safari): uses fractional canvas rect * dpr.
    const fallbackObserved: Element[] = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private readonly cb: ResizeObserverCallback) {
          void this.cb;
        }
        observe(el: Element, opts?: ResizeObserverOptions) {
          if (opts?.box === 'device-pixel-content-box') throw new TypeError('unsupported box');
          fallbackObserved.push(el);
        }
        disconnect() {}
      },
    );
    const host2 = getSharedWebGLHost(document)!;
    expect(fallbackObserved).toContain(host2.canvas);
    vi.spyOn(host2.canvas, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 1438 / 1.1,
      bottom: 800 / 1.1,
      width: 1438 / 1.1,
      height: 800 / 1.1,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    expect(host2.ensureCanvasSize()).toBe(true);
    expect(host2.canvas.width).toBe(2876);
    expect(host2.canvas.height).toBe(1600);
  });
});
