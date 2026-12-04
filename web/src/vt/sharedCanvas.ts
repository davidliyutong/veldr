// Shared WebGL2 canvas per window (PLAN.md §3 P4):
//
// One fixed WebGL2 canvas sits behind the pane DOM per Document/Window
// (detached windows each own an independent host). All visible WebGL2
// terminals share one WebGL2 context and one metric-partitioned glyph atlas
// (SharedAtlas). Each visible terminal renders only its dirty rows into its
// own offscreen FBO texture using persistent per-row typed arrays and numeric
// glyph IDs (zero per-frame allocations). Whenever any terminal updates, any
// slot moves/resizes/hides, or the canvas resizes, the host composites all
// visible FBOs onto the shared canvas with per-slot viewport & scissor (one
// quad per slot, preserveDrawingBuffer: false).
//
// Hidden terminals release their offscreen FBO textures immediately and redraw
// their full screen from Ghostty state when shown again. On WebGL context loss
// and restore, the host rebuilds shaders and the shared atlas, recreates all
// visible terminal FBOs, and redraws their full screens.

import {
  CURSOR_BAR,
  CURSOR_BLOCK,
  CURSOR_HOLLOW,
  CURSOR_UNDERLINE,
  LINE_OVERLINE,
  LINE_STRIKE,
  SharedAtlas,
  sameMetrics,
  textPad,
  type MetricPartition,
  type Metrics,
} from './atlas';
import { deviceRect, slotTrackerFor, type SlotHandle, type SlotRect, type SlotTracker } from './slotTracker';
import {
  F_BOLD,
  F_FAINT,
  F_INVERSE,
  F_INVISIBLE,
  F_ITALIC,
  F_OVERLINE,
  F_STRIKE,
  UNDERLINE_SHIFT,
  WIDE_HEAD,
  WIDE_TAIL,
  WIDE_WIDE,
  type Frame,
  type Row,
} from './terminal';
import type { Cells, Look, Overlay, Renderer } from './renderer';

const VERT_BG = `#version 300 es
in vec2 a_pos;
void main() { gl_Position = vec4(a_pos, 0.0, 1.0); }`;

const FRAG_BG = `#version 300 es
precision highp float;
uniform sampler2D u_bg;
uniform vec2 u_cell;
uniform vec2 u_grid;
uniform float u_height;
uniform vec4 u_default;
out vec4 o;
void main() {
  vec2 p = vec2(gl_FragCoord.x, u_height - gl_FragCoord.y);
  vec2 c = floor(p / u_cell);
  if (c.x >= u_grid.x || c.y >= u_grid.y) { o = u_default; return; }
  o = texelFetch(u_bg, ivec2(c), 0);
}`;

const VERT_GLYPH = `#version 300 es
in vec2 a_corner;
in vec4 a_rect;
in vec4 a_uv;
in vec4 a_color;
in float a_colored;
uniform vec2 u_size;
uniform vec2 u_atlas;
out vec2 v_uv;
out vec4 v_color;
out float v_colored;
void main() {
  vec2 p = a_rect.xy + a_corner * a_rect.zw;
  gl_Position = vec4(p.x / u_size.x * 2.0 - 1.0, 1.0 - p.y / u_size.y * 2.0, 0.0, 1.0);
  v_uv = (a_uv.xy + a_corner * a_uv.zw) / u_atlas;
  v_color = a_color;
  v_colored = a_colored;
}`;

const FRAG_GLYPH = `#version 300 es
precision highp float;
uniform sampler2D u_tex;
in vec2 v_uv;
in vec4 v_color;
in float v_colored;
out vec4 o;
void main() {
  vec4 t = texture(u_tex, v_uv);
  o = v_colored > 0.5 ? vec4(t.rgb, t.a * v_color.a) : vec4(v_color.rgb, v_color.a * t.a);
}`;

const VERT_COMPOSITE = `#version 300 es
in vec2 a_pos;
void main() { gl_Position = vec4(a_pos, 0.0, 1.0); }`;

const FRAG_COMPOSITE = `#version 300 es
precision highp float;
uniform sampler2D u_tex;
uniform vec2 u_slotOrigin;
uniform vec2 u_fboSize;
uniform vec4 u_defaultBg;
out vec4 o;
void main() {
  float localX = gl_FragCoord.x - u_slotOrigin.x;
  float localY = u_slotOrigin.y - gl_FragCoord.y;
  if (localX < 0.0 || localY < 0.0 || localX >= u_fboSize.x || localY >= u_fboSize.y) {
    o = u_defaultBg;
    return;
  }
  ivec2 tc = clamp(ivec2(int(floor(localX)), int(floor(u_fboSize.y - localY))), ivec2(0), ivec2(u_fboSize) - 1);
  o = texelFetch(u_tex, tc, 0);
}`;

/** Bytes per glyph instance: rect (4f), atlas uv (4f), colored (1f), rgba color (4u8). */
const STRIDE = 40;
const STRIDE_F32 = STRIDE / 4;

/** Persistent typed-array buffer holding one row's compiled glyph instances. */
interface RowInstanceBuf {
  buf: ArrayBuffer;
  u8: Uint8Array;
  f32: Float32Array;
  cap: number;
  count: number;
}

function makeRowBuf(cap: number): RowInstanceBuf {
  const buf = new ArrayBuffer(cap * STRIDE);
  return { buf, u8: new Uint8Array(buf), f32: new Float32Array(buf), cap, count: 0 };
}

function growRowBuf(rb: RowInstanceBuf): void {
  const cap = Math.max(16, rb.cap * 2);
  const buf = new ArrayBuffer(cap * STRIDE);
  const u8 = new Uint8Array(buf);
  u8.set(rb.u8.subarray(0, rb.count * STRIDE));
  rb.buf = buf;
  rb.u8 = u8;
  rb.f32 = new Float32Array(buf);
  rb.cap = cap;
}

function cellInsideRow(cells: Cells[] | undefined, y: number, x: number): boolean {
  if (!cells) return false;
  for (let i = 0; i < cells.length; i++) {
    const c = cells[i];
    if (c.y === y && x >= c.from && x < c.to) return true;
  }
  return false;
}

function hasAnyOnRow(cells: Cells[] | undefined, y: number): boolean {
  if (!cells) return false;
  for (let i = 0; i < cells.length; i++) {
    if (cells[i].y === y) return true;
  }
  return false;
}

function createNearestTex(gl: WebGL2RenderingContext): WebGLTexture {
  const t = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return t;
}

function compileProgram(gl: WebGL2RenderingContext, vs: string, fs: string): WebGLProgram {
  const p = gl.createProgram()!;
  const shaders: WebGLShader[] = [];
  try {
    for (const [type, src] of [
      [gl.VERTEX_SHADER, vs],
      [gl.FRAGMENT_SHADER, fs],
    ] as const) {
      const s = gl.createShader(type)!;
      shaders.push(s);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? 'shader');
      gl.attachShader(p, s);
    }
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) ?? 'program');
  } catch (err) {
    gl.deleteProgram(p);
    throw err;
  } finally {
    for (const s of shaders) {
      gl.detachShader(p, s);
      gl.deleteShader(s);
    }
  }
  return p;
}

function getUniforms<K extends string>(gl: WebGL2RenderingContext, p: WebGLProgram, names: K[]): Record<K, WebGLUniformLocation | null> {
  return Object.fromEntries(names.map((n) => [n, gl.getUniformLocation(p, n)])) as Record<K, WebGLUniformLocation | null>;
}

/** Counters exposed for tests and diagnostics. */
export interface SharedCanvasStats {
  composites: number;
  fboDraws: number;
  fboAllocations: number;
  fboReleases: number;
  atlasSubUploads: number;
  contextRestores: number;
}

let nextSlotId = 1;

/** Per-window shared WebGL2 canvas, context, atlas, and slot compositor. */
export class SharedWebGLHost {
  readonly doc: Document;
  readonly canvas: HTMLCanvasElement;
  readonly gl: WebGL2RenderingContext;
  readonly atlas: SharedAtlas;
  readonly tracker: SlotTracker;
  readonly stats: SharedCanvasStats = {
    composites: 0,
    fboDraws: 0,
    fboAllocations: 0,
    fboReleases: 0,
    atlasSubUploads: 0,
    contextRestores: 0,
  };

  private readonly win: (Window & typeof globalThis) | undefined;
  private readonly slots = new Set<SharedGLSlotRenderer>();
  private readonly pendingDraws = new Set<() => void>();
  private readonly offFrame: () => void;
  private readonly canvasRo?: ResizeObserver;
  private observedDeviceW = 0;
  private observedDeviceH = 0;
  private observedForDpr = 0;
  private observedForRectW = 0;
  private observedForRectH = 0;
  private observedForWinW = 0;
  private observedForWinH = 0;

  bgProg!: WebGLProgram;
  glyphProg!: WebGLProgram;
  compositeProg!: WebGLProgram;
  atlasTex!: WebGLTexture;
  private quad!: WebGLBuffer;
  private corners!: WebGLBuffer;
  instances!: WebGLBuffer;
  vaoBg!: WebGLVertexArrayObject;
  vaoGlyph!: WebGLVertexArrayObject;
  vaoComposite!: WebGLVertexArrayObject;
  bgU!: Record<'u_bg' | 'u_cell' | 'u_grid' | 'u_height' | 'u_default', WebGLUniformLocation | null>;
  glyphU!: Record<'u_tex' | 'u_size' | 'u_atlas', WebGLUniformLocation | null>;
  compU!: Record<'u_tex' | 'u_slotOrigin' | 'u_fboSize' | 'u_defaultBg', WebGLUniformLocation | null>;

  private atlasTexSize = 0;
  private instanceCap = 0;
  private stagingBuf = new ArrayBuffer(0);
  private stagingU8 = new Uint8Array(0);

  private raf?: number;
  private inBatch = false;
  private needsComposite = false;
  private lost = false;
  private disposed = false;

  constructor(doc: Document) {
    this.doc = doc;
    this.win = (doc.defaultView as (Window & typeof globalThis) | null) ?? (typeof window !== 'undefined' ? window : undefined);
    const canvas = doc.createElement('canvas');
    canvas.className = 'term-shared-canvas';
    canvas.setAttribute('aria-hidden', 'true');
    const gl = canvas.getContext('webgl2', {
      alpha: true,
      premultipliedAlpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
    });
    if (!gl) throw new Error('no webgl2');
    this.canvas = canvas;
    this.gl = gl;
    this.atlas = new SharedAtlas(1024, doc);
    this.tracker = slotTrackerFor(doc);
    this.initGL();

    // Mount behind pane DOM and enable transparent terminal interiors.
    doc.body.prepend(canvas);
    doc.documentElement.dataset.termLayer = 'shared';
    canvas.addEventListener('webglcontextlost', this.onContextLost);
    canvas.addEventListener('webglcontextrestored', this.onContextRestored);

    // Track exact physical device-pixel backing-store size via ResizeObserver
    // so fractional zoomed viewports (e.g. Electron 110%/125%/150%) match
    // Blink's composited canvas pixel-for-pixel instead of truncating to integer
    // `window.innerWidth * dpr`.
    const RO = this.win?.ResizeObserver ?? (typeof ResizeObserver !== 'undefined' ? ResizeObserver : undefined);
    if (RO) {
      this.canvasRo = new RO((entries) => {
        if (this.disposed) return;
        const entry = entries?.[entries.length - 1];
        const dpBox = entry?.devicePixelContentBoxSize?.[0];
        if (dpBox && dpBox.inlineSize > 0 && dpBox.blockSize > 0) {
          const rect = this.canvas.getBoundingClientRect();
          this.observedDeviceW = Math.round(dpBox.inlineSize);
          this.observedDeviceH = Math.round(dpBox.blockSize);
          this.observedForDpr = this.win?.devicePixelRatio || 1;
          this.observedForRectW = rect.width;
          this.observedForRectH = rect.height;
          this.observedForWinW = this.win?.innerWidth || this.doc.documentElement?.clientWidth || 0;
          this.observedForWinH = this.win?.innerHeight || this.doc.documentElement?.clientHeight || 0;
        } else if (entry) {
          this.observedDeviceW = 0;
          this.observedDeviceH = 0;
        }
        if (this.ensureCanvasSize()) {
          this.needsComposite = true;
          if (!this.inBatch) this.composite();
        }
      });
      try {
        this.canvasRo.observe(canvas, { box: 'device-pixel-content-box' });
      } catch {
        this.canvasRo.observe(canvas);
      }
    }

    this.ensureCanvasSize();

    this.offFrame = this.tracker.onFrame((changed) => {
      if (this.disposed) return;
      const resized = this.ensureCanvasSize();
      if (changed || resized) {
        this.needsComposite = true;
        if (!this.inBatch) this.composite();
      }
    });
  }

  private initGL() {
    const gl = this.gl;
    this.bgProg = compileProgram(gl, VERT_BG, FRAG_BG);
    this.glyphProg = compileProgram(gl, VERT_GLYPH, FRAG_GLYPH);
    this.compositeProg = compileProgram(gl, VERT_COMPOSITE, FRAG_COMPOSITE);
    this.bgU = getUniforms(gl, this.bgProg, ['u_bg', 'u_cell', 'u_grid', 'u_height', 'u_default']);
    this.glyphU = getUniforms(gl, this.glyphProg, ['u_tex', 'u_size', 'u_atlas']);
    this.compU = getUniforms(gl, this.compositeProg, ['u_tex', 'u_slotOrigin', 'u_fboSize', 'u_defaultBg']);
    this.atlasTex = createNearestTex(gl);
    this.atlasTexSize = 0;

    // Shared fullscreen NDC quad buffer for bgProg and compositeProg.
    this.quad = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);

    this.vaoBg = gl.createVertexArray()!;
    gl.bindVertexArray(this.vaoBg);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    const bgPos = gl.getAttribLocation(this.bgProg, 'a_pos');
    gl.enableVertexAttribArray(bgPos);
    gl.vertexAttribPointer(bgPos, 2, gl.FLOAT, false, 0, 0);

    this.vaoComposite = gl.createVertexArray()!;
    gl.bindVertexArray(this.vaoComposite);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    const compPos = gl.getAttribLocation(this.compositeProg, 'a_pos');
    gl.enableVertexAttribArray(compPos);
    gl.vertexAttribPointer(compPos, 2, gl.FLOAT, false, 0, 0);

    // Instanced glyph VAO.
    this.vaoGlyph = gl.createVertexArray()!;
    gl.bindVertexArray(this.vaoGlyph);
    this.corners = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.corners);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
    const cornerLoc = gl.getAttribLocation(this.glyphProg, 'a_corner');
    gl.enableVertexAttribArray(cornerLoc);
    gl.vertexAttribPointer(cornerLoc, 2, gl.FLOAT, false, 0, 0);

    this.instances = gl.createBuffer()!;
    this.instanceCap = 0;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instances);
    const attr = (name: string, size: number, type: number, normalized: boolean, offset: number) => {
      const loc = gl.getAttribLocation(this.glyphProg, name);
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, size, type, normalized, STRIDE, offset);
      gl.vertexAttribDivisor(loc, 1);
    };
    attr('a_rect', 4, gl.FLOAT, false, 0);
    attr('a_uv', 4, gl.FLOAT, false, 16);
    attr('a_colored', 1, gl.FLOAT, false, 32);
    attr('a_color', 4, gl.UNSIGNED_BYTE, true, 36);
    gl.bindVertexArray(null);
  }

  get contextLost(): boolean {
    return this.lost || this.gl.isContextLost();
  }

  get slotCount(): number {
    return this.slots.size;
  }

  /** Creates a terminal slot renderer backed by this shared host. */
  createSlot(hostEl: HTMLElement, opts?: { onResize?: () => void }): SharedGLSlotRenderer {
    const slot = new SharedGLSlotRenderer(this, hostEl, `term-${nextSlotId++}`, opts?.onResize);
    this.slots.add(slot);
    return slot;
  }

  removeSlot(slot: SharedGLSlotRenderer) {
    if (!this.slots.delete(slot)) return;
    this.needsComposite = true;
    if (!this.inBatch && !this.disposed) this.composite();
  }

  /** Ensures shared canvas pixel dimensions match exact physical backing-store
   * pixels (preferring `devicePixelContentBoxSize`, then `canvas.getBoundingClientRect() * dpr`,
   * and finally `window.innerWidth/Height * dpr` in headless/jsdom environments). */
  ensureCanvasSize(): boolean {
    const dpr = this.win?.devicePixelRatio || 1;
    const rect = this.canvas.getBoundingClientRect();
    const vw = this.win?.innerWidth || this.doc.documentElement?.clientWidth || 0;
    const vh = this.win?.innerHeight || this.doc.documentElement?.clientHeight || 0;
    const hasRect = rect.width > 0 && rect.height > 0;
    const observedFresh =
      this.observedDeviceW > 0 &&
      this.observedDeviceH > 0 &&
      dpr === this.observedForDpr &&
      (hasRect
        ? Math.abs(rect.width - this.observedForRectW) < 0.01 && Math.abs(rect.height - this.observedForRectH) < 0.01
        : vw === this.observedForWinW && vh === this.observedForWinH);
    const targetW = observedFresh ? this.observedDeviceW : Math.max(0, Math.round((hasRect ? rect.width : vw) * dpr));
    const targetH = observedFresh ? this.observedDeviceH : Math.max(0, Math.round((hasRect ? rect.height : vh) * dpr));
    if (targetW === this.canvas.width && targetH === this.canvas.height) return false;
    this.canvas.width = targetW;
    this.canvas.height = targetH;
    return true;
  }

  /** Ensures the host's reusable CPU staging buffer fits `byteLength` bytes. */
  staging(byteLength: number): Uint8Array {
    if (this.stagingBuf.byteLength < byteLength) {
      const cap = Math.max(byteLength, this.stagingBuf.byteLength * 2, 4096);
      this.stagingBuf = new ArrayBuffer(cap);
      this.stagingU8 = new Uint8Array(this.stagingBuf);
    }
    return this.stagingU8.subarray(0, byteLength);
  }

  /** Uploads `bytes` to the shared glyph instance VBO, growing GPU storage only when needed. */
  uploadInstances(bytes: Uint8Array) {
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instances);
    if (this.instanceCap < bytes.byteLength) {
      this.instanceCap = Math.max(bytes.byteLength, this.instanceCap * 2, 4096);
      gl.bufferData(gl.ARRAY_BUFFER, this.instanceCap, gl.DYNAMIC_DRAW);
    }
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, bytes);
  }

  /** Uploads only the newly added sub-rectangles of the shared glyph atlas. */
  uploadAtlas() {
    const gl = this.gl;
    const a = this.atlas;
    gl.bindTexture(gl.TEXTURE_2D, this.atlasTex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    if (this.atlasTexSize !== a.size) {
      this.atlasTexSize = a.size;
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, a.size, a.size, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      if (a.dirtyCount === 0 && a.usedHeight > 0) a.markAllDirty();
    }
    const count = a.dirtyCount;
    if (count === 0) return;
    const rects = a.dirtyRects;
    for (let i = 0; i < count; i++) {
      const o = i * 4;
      const x = rects[o];
      const y = rects[o + 1];
      const w = Math.min(rects[o + 2], a.size - x);
      const h = Math.min(rects[o + 3], a.size - y);
      if (w <= 0 || h <= 0) continue;
      const img = a.ctx?.getImageData(x, y, w, h);
      if (img) {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y, w, h, gl.RGBA, gl.UNSIGNED_BYTE, img.data);
        this.stats.atlasSubUploads++;
      }
    }
    a.clearDirty();
  }

  private scheduleRaf(cb: FrameRequestCallback): number {
    if (this.win && typeof this.win.requestAnimationFrame === 'function') return this.win.requestAnimationFrame(cb);
    return requestAnimationFrame(cb);
  }

  private cancelRaf(id: number): void {
    if (this.win && typeof this.win.cancelAnimationFrame === 'function') this.win.cancelAnimationFrame(id);
    else cancelAnimationFrame(id);
  }

  /** Schedules a pane's draw callback into the shared single-rAF batch. */
  scheduleDraw(cb: () => void): () => void {
    if (this.disposed) return () => {};
    this.pendingDraws.add(cb);
    if (this.raf === undefined) {
      this.raf = this.scheduleRaf(() => {
        this.raf = undefined;
        this.flushFrame();
      });
    }
    return () => this.pendingDraws.delete(cb);
  }

  /** Marks that the shared canvas needs compositing (runs immediately outside a batch). */
  markComposite() {
    this.needsComposite = true;
    if (!this.inBatch && !this.disposed) this.composite();
  }

  /** Runs one coordinated animation frame: sync slots -> draw dirty FBOs -> composite once. */
  flushFrame() {
    if (this.disposed) return;
    this.inBatch = true;
    try {
      const moved = this.tracker.syncNow();
      const resized = this.ensureCanvasSize();
      if (moved || resized) this.needsComposite = true;
      if (this.pendingDraws.size > 0) {
        const batch = [...this.pendingDraws];
        this.pendingDraws.clear();
        for (let i = 0; i < batch.length; i++) batch[i]();
      }
    } finally {
      this.inBatch = false;
    }
    if (this.needsComposite) {
      this.needsComposite = false;
      this.composite();
    }
  }

  /** Composites all visible terminal FBOs onto the shared canvas (1 quad per slot). */
  composite() {
    if (this.disposed || this.contextLost) return;
    this.ensureCanvasSize();
    const canvasW = this.canvas.width;
    const canvasH = this.canvas.height;
    if (canvasW <= 0 || canvasH <= 0) return;

    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.BLEND);
    gl.viewport(0, 0, canvasW, canvasH);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    let drewAny = false;
    for (const slot of this.slots) {
      const rect = slot.slotRect;
      if (!slot.visible || !rect || !slot.fboTex || slot.fboW <= 0 || slot.fboH <= 0) continue;
      // Exactly the pixels the browser paints the transparent host at: a
      // pixel short and the page behind the canvas shows as a hairline.
      const { x: dstX, y: dstTop, width: dstW, height: dstH } = deviceRect(rect);
      const dstBottom = canvasH - (dstTop + dstH);

      const sx = Math.max(0, dstX);
      const sy = Math.max(0, dstBottom);
      const sw = Math.max(0, Math.min(canvasW, dstX + dstW) - sx);
      const sh = Math.max(0, Math.min(canvasH, dstBottom + dstH) - sy);
      if (sw <= 0 || sh <= 0) continue;

      if (!drewAny) {
        gl.enable(gl.SCISSOR_TEST);
        gl.useProgram(this.compositeProg);
        gl.bindVertexArray(this.vaoComposite);
        gl.activeTexture(gl.TEXTURE0);
        gl.uniform1i(this.compU.u_tex, 0);
        drewAny = true;
      }

      gl.viewport(dstX, dstBottom, dstW, dstH);
      gl.scissor(sx, sy, sw, sh);
      gl.bindTexture(gl.TEXTURE_2D, slot.fboTex);
      gl.uniform2f(this.compU.u_slotOrigin, dstX, canvasH - dstTop);
      gl.uniform2f(this.compU.u_fboSize, slot.fboW, slot.fboH);
      gl.uniform4f(this.compU.u_defaultBg, slot.ownR / 255, slot.ownG / 255, slot.ownB / 255, slot.ownA / 255);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }

    if (drewAny) {
      gl.disable(gl.SCISSOR_TEST);
      gl.bindVertexArray(null);
    }
    this.stats.composites++;
  }

  /** Context lost handler: prevents permanent loss and clears dead GPU handles. */
  private onContextLost = (e: Event) => {
    e.preventDefault();
    this.handleContextLost();
  };

  /** Context restored handler: rebuilds GL objects, atlas, visible FBOs, and full screens. */
  private onContextRestored = () => {
    this.handleContextRestored();
  };

  handleContextLost() {
    this.lost = true;
    this.atlasTexSize = 0;
    this.instanceCap = 0;
    for (const slot of this.slots) slot.invalidateGpuHandles();
  }

  handleContextRestored() {
    if (this.disposed) return;
    this.lost = false;
    try {
      this.initGL();
    } catch {
      this.lost = true;
      for (const slot of this.slots) slot.notifyPermanentLoss();
      return;
    }
    this.stats.contextRestores++;
    // Rebuild shared glyph atlas and trigger full FBO recreation + redraw on every visible slot.
    this.atlas.reset();
    this.inBatch = true;
    try {
      for (const slot of this.slots) {
        if (slot.visible) slot.restoreAfterContextLoss();
      }
    } finally {
      this.inBatch = false;
    }
    this.needsComposite = false;
    this.composite();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (this.raf !== undefined) {
      this.cancelRaf(this.raf);
      this.raf = undefined;
    }
    this.offFrame();
    this.canvasRo?.disconnect();
    this.pendingDraws.clear();
    for (const slot of [...this.slots]) slot.dispose();
    this.canvas.removeEventListener('webglcontextlost', this.onContextLost);
    this.canvas.removeEventListener('webglcontextrestored', this.onContextRestored);
    if (!this.lost) {
      const gl = this.gl;
      gl.deleteTexture(this.atlasTex);
      gl.deleteBuffer(this.quad);
      gl.deleteBuffer(this.corners);
      gl.deleteBuffer(this.instances);
      gl.deleteVertexArray(this.vaoBg);
      gl.deleteVertexArray(this.vaoGlyph);
      gl.deleteVertexArray(this.vaoComposite);
      gl.deleteProgram(this.bgProg);
      gl.deleteProgram(this.glyphProg);
      gl.deleteProgram(this.compositeProg);
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
    this.canvas.remove();
    if (this.doc.documentElement.dataset.termLayer === 'shared') {
      delete this.doc.documentElement.dataset.termLayer;
    }
    if (hosts.get(this.doc) === this) hosts.delete(this.doc);
  }
}

/** One terminal pane's slot renderer backed by a window's SharedWebGLHost.
 * Renders dirty rows into its own offscreen FBO texture using zero-allocation
 * persistent typed arrays and numeric glyph IDs. */
export class SharedGLSlotRenderer implements Renderer {
  readonly kind = 'webgl' as const;
  readonly shared = true as const;
  /** The shared canvas always has an alpha channel, supporting both opaque and translucent looks. */
  readonly translucent = true;

  private readonly slotHandle: SlotHandle;
  private partition?: MetricPartition;
  private m?: Metrics;
  private all = true;
  private visibleFlag = true;
  private disposed = false;

  // Per-terminal GPU resources (released when hidden or disposed).
  fbo: WebGLFramebuffer | null = null;
  fboTex: WebGLTexture | null = null;
  fboW = 0;
  fboH = 0;
  private bgTex: WebGLTexture | null = null;
  private bgCols = 0;
  private bgRows = 0;

  // Persistent per-row CPU typed arrays (reused across frames with zero allocation).
  private bgPixels = new Uint8Array(0);
  private rowBufs: RowInstanceBuf[] = [];
  private dirtyScratch = new Int32Array(64);
  private runStarts = new Int32Array(64);
  private runCounts = new Int32Array(64);

  // Premultiplied own background color (used by composite margin fill and bg change detection).
  ownR = 0;
  ownG = 0;
  ownB = 0;
  ownA = 255;
  private hasOwn = false;

  // Last rendered state (used for standalone context-restore redraw when no TermPane hook is set).
  private lastFrame?: Frame;
  private lastLook?: Look;
  private lastOverlay?: Overlay;
  private restoreCb?: () => void;
  private permanentLossCb?: () => void;

  /** Diagnostic counters for verifying dirty isolation and zero-redraw slot moves. */
  fboDrawCount = 0;
  dirtyRowsUploaded = 0;

  constructor(
    readonly host: SharedWebGLHost,
    readonly hostEl: HTMLElement,
    readonly slotId: string,
    onResize?: () => void,
  ) {
    this.slotHandle = host.tracker.register(slotId, hostEl, {
      visible: true,
      onChange: () => {
        // Slot moved/resized/hidden: only trigger recomposite, never redraw glyphs here.
        if (!this.disposed) this.host.markComposite();
      },
      onResize,
    });
  }

  get visible(): boolean {
    return this.visibleFlag && !this.disposed;
  }

  get slotRect(): SlotRect | null {
    return this.slotHandle.rect;
  }

  /** Registers callbacks for WebGL context restoration or unrecoverable loss. */
  onContextEvents(onRestore: () => void, onPermanentLoss?: () => void) {
    this.restoreCb = onRestore;
    this.permanentLossCb = onPermanentLoss;
  }

  /** Schedules a pane draw callback inside the shared host's coordinated rAF loop. */
  scheduleFrame(cb: () => void): () => void {
    return this.host.scheduleDraw(cb);
  }

  /** Shows or hides this slot. Hiding releases the offscreen FBO texture immediately. */
  setVisible(visible: boolean) {
    if (this.visibleFlag === visible || this.disposed) return;
    this.visibleFlag = visible;
    if (!visible) {
      this.releaseFbo();
      const hadRect = this.slotHandle.rect !== null;
      this.slotHandle.setVisible(false);
      // If slotHandle already had a rect, setVisible(false) emitted onChange -> markComposite().
      if (!hadRect) this.host.markComposite();
    } else {
      this.all = true;
      this.slotHandle.setVisible(true);
    }
  }

  invalidate() {
    this.all = true;
  }

  /** Forces atlas reset (e.g. when a webfont finishes loading with unchanged cell metrics). */
  invalidateAtlas() {
    this.host.atlas.reset();
    this.all = true;
  }

  setMetrics(m: Metrics) {
    if (sameMetrics(this.m, m) && this.partition) return;
    this.m = m;
    this.partition = this.host.atlas.partition(m);
    this.all = true;
  }

  resize(_width: number, _height: number) {
    // FBO dimensions track exact grid pixel size (cols * cw + textPad, rows * ch);
    // sub-cell pane size changes only recomposite via SlotTracker without redrawing glyphs.
    this.slotHandle.measureNow();
    this.host.markComposite();
  }

  /** Called by SharedWebGLHost when WebGL context is lost: drop stale handles without calling gl.delete*. */
  invalidateGpuHandles() {
    this.fbo = null;
    this.fboTex = null;
    this.fboW = 0;
    this.fboH = 0;
    this.bgTex = null;
    this.bgCols = 0;
    this.bgRows = 0;
    this.all = true;
  }

  /** Called by SharedWebGLHost on webglcontextrestored for every visible slot. */
  restoreAfterContextLoss() {
    this.all = true;
    if (this.restoreCb) {
      this.restoreCb();
    } else if (this.lastFrame && this.lastLook && this.lastOverlay) {
      this.render(this.lastFrame, this.lastLook, this.lastOverlay);
    }
  }

  notifyPermanentLoss() {
    this.permanentLossCb?.();
  }

  /** Releases offscreen FBO texture and background texture to reclaim GPU memory. */
  releaseFbo() {
    const gl = this.host.gl;
    if (!this.host.contextLost) {
      if (this.fbo) gl.deleteFramebuffer(this.fbo);
      if (this.fboTex) gl.deleteTexture(this.fboTex);
      if (this.bgTex) gl.deleteTexture(this.bgTex);
    }
    if (this.fbo || this.fboTex) this.host.stats.fboReleases++;
    this.fbo = null;
    this.fboTex = null;
    this.bgTex = null;
    this.fboW = 0;
    this.fboH = 0;
    this.bgCols = 0;
    this.bgRows = 0;
    this.all = true;
  }

  private ensureFbo(w: number, h: number): boolean {
    if (this.fbo && this.fboTex && this.fboW === w && this.fboH === h) return false;
    const gl = this.host.gl;
    if (!this.fbo) this.fbo = gl.createFramebuffer()!;
    if (!this.fboTex) this.fboTex = createNearestTex(gl);
    gl.bindTexture(gl.TEXTURE_2D, this.fboTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.fboTex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.fboW = w;
    this.fboH = h;
    this.host.stats.fboAllocations++;
    return true;
  }

  private ensureRowBuf(y: number, cols: number): RowInstanceBuf {
    while (this.rowBufs.length <= y) this.rowBufs.push(makeRowBuf(Math.max(cols + 4, 32)));
    return this.rowBufs[y];
  }

  private pushInstance(
    rb: RowInstanceBuf,
    atlas: SharedAtlas,
    glyphId: number,
    col: number,
    y: number,
    cw: number,
    ch: number,
    color: number,
    alpha255: number,
  ) {
    const i = rb.count;
    if (i >= rb.cap) growRowBuf(rb);
    rb.count = i + 1;
    const f = rb.f32;
    const u8 = rb.u8;
    const o = i * STRIDE_F32;
    const sx = atlas.slotX[glyphId];
    const sy = atlas.slotY[glyphId];
    const sw = atlas.slotW[glyphId];
    const sh = atlas.slotH[glyphId];
    f[o] = col * cw;
    f[o + 1] = y * ch;
    f[o + 2] = sw;
    f[o + 3] = sh;
    f[o + 4] = sx;
    f[o + 5] = sy;
    f[o + 6] = sw;
    f[o + 7] = sh;
    f[o + 8] = atlas.slotColored[glyphId];
    const b = i * STRIDE + 36;
    u8[b] = (color >> 16) & 0xff;
    u8[b + 1] = (color >> 8) & 0xff;
    u8[b + 2] = color & 0xff;
    u8[b + 3] = alpha255;
  }

  /** Zero-allocation compilation of one dirty row into bgPixels and persistent RowInstanceBuf. */
  private compileRow(row: Row, y: number, cols: number, frame: Frame, look: Look, ov: Overlay, part: MetricPartition) {
    const atlas = this.host.atlas;
    const m = part.m;
    const cw = m.cw;
    const ch = m.ch;
    const dfg = frame.colors.fg;
    const dbg = frame.colors.bg;
    const cur = frame.cursor;
    const cursorHere = cur.visible && cur.y === y && (ov.blinkOn || !cur.blinking || !ov.focused);
    const cursorColor = frame.colors.cursor >= 0 ? frame.colors.cursor : dfg;
    const sel = row.sel;
    const clear = (look.backgroundAlpha ?? 1) < 1;

    const matches = ov.matches;
    const hasMatches = hasAnyOnRow(matches, y);
    const hasHover = hasAnyOnRow(ov.hover, y);
    const hasMath = hasAnyOnRow(ov.math, y);

    const px = this.bgPixels;
    const rowBase = y * cols * 4;
    const rb = this.ensureRowBuf(y, cols);
    rb.count = 0;

    const ownR = this.ownR;
    const ownG = this.ownG;
    const ownB = this.ownB;
    const ownA = this.ownA;

    for (let x = 0; x < cols; x++) {
      const flags = row.flags[x];
      let fg = row.fg[x] >= 0 ? row.fg[x] : dfg;
      let bg = row.bg[x] >= 0 ? row.bg[x] : dbg;
      let own = row.bg[x] < 0;
      if (flags & F_INVERSE) {
        const tmp = fg;
        fg = bg;
        bg = tmp;
        own = false;
      }
      if (hasMatches) {
        let rank = 0;
        for (let mi = 0; mi < matches.length; mi++) {
          const mt = matches[mi];
          if (mt.y !== y || x < mt.from || x >= mt.to) continue;
          const r = mt.current ? 2 : 1;
          if (r > rank) {
            rank = r;
            bg = mt.current ? look.matchCurrent : look.match;
            own = false;
          }
        }
      }
      if (sel && x >= sel[0] && x <= sel[1]) {
        bg = look.selection;
        own = false;
      }

      const o = rowBase + x * 4;
      if (clear && own) {
        px[o] = ownR;
        px[o + 1] = ownG;
        px[o + 2] = ownB;
        px[o + 3] = ownA;
      } else {
        px[o] = (bg >> 16) & 0xff;
        px[o + 1] = (bg >> 8) & 0xff;
        px[o + 2] = bg & 0xff;
        px[o + 3] = 255;
      }

      const wide = row.wide[x];
      if (wide === WIDE_TAIL || wide === WIDE_HEAD) continue;
      const span = wide === WIDE_WIDE ? Math.min(2, cols - x) : 1;
      const onCursor = cursorHere && (cur.x === x || (cur.wideTail && cur.x === x + 1));
      let textColor = fg;
      if (onCursor && ov.focused && cur.style === 'block') {
        const cr = (cursorColor >> 16) & 0xff;
        const cg = (cursorColor >> 8) & 0xff;
        const cb = cursorColor & 0xff;
        for (let i = 0; i < span; i++) {
          const co = rowBase + (x + i) * 4;
          px[co] = cr;
          px[co + 1] = cg;
          px[co + 2] = cb;
          px[co + 3] = 255;
        }
        textColor = dbg;
      }

      const alpha255 = flags & F_FAINT ? 128 : 255;
      const code = row.codes[x];
      if (code && !(flags & F_INVISIBLE) && code !== 0x20) {
        const grapheme = row.text[x];
        const bold = (flags & F_BOLD) !== 0;
        const italic = (flags & F_ITALIC) !== 0;
        const gid =
          grapheme !== undefined
            ? atlas.getGraphemeId(part, grapheme, span, bold, italic)
            : atlas.getCodeId(part, code, span, bold, italic);
        this.pushInstance(rb, atlas, gid, x, y, cw, ch, textColor, alpha255);
      }

      let ul = (flags >> UNDERLINE_SHIFT) & 7;
      if (!ul && hasHover && cellInsideRow(ov.hover, y, x)) ul = 1;
      if (!ul && hasMath && cellInsideRow(ov.math, y, x)) ul = 4;
      if (ul) {
        const ulColor = row.ul[x] >= 0 && !(flags & F_INVERSE) ? row.ul[x] : textColor;
        const lid = atlas.getLineId(part, ul, span);
        this.pushInstance(rb, atlas, lid, x, y, cw, ch, ulColor, alpha255);
      }
      if (flags & F_STRIKE) {
        const lid = atlas.getLineId(part, LINE_STRIKE, span);
        this.pushInstance(rb, atlas, lid, x, y, cw, ch, textColor, alpha255);
      }
      if (flags & F_OVERLINE) {
        const lid = atlas.getLineId(part, LINE_OVERLINE, span);
        this.pushInstance(rb, atlas, lid, x, y, cw, ch, textColor, alpha255);
      }
    }

    if (cursorHere && cur.x < cols && !(ov.focused && cur.style === 'block')) {
      const span = row.wide[cur.x] === WIDE_WIDE ? Math.min(2, cols - cur.x) : 1;
      const cStyle = !ov.focused
        ? CURSOR_HOLLOW
        : cur.style === 'bar'
          ? CURSOR_BAR
          : cur.style === 'underline'
            ? CURSOR_UNDERLINE
            : cur.style === 'hollow'
              ? CURSOR_HOLLOW
              : CURSOR_BLOCK;
      const cid = atlas.getCursorId(part, cStyle, look.cursorWidth, span);
      this.pushInstance(rb, atlas, cid, cur.x, y, cw, ch, cursorColor, 255);
    }
  }

  render(frame: Frame, look: Look, ov: Overlay) {
    if (this.disposed || !this.visibleFlag || this.host.contextLost || !this.m || !this.partition) return;
    this.lastFrame = frame;
    this.lastLook = look;
    this.lastOverlay = ov;

    const m = this.m;
    const part = this.partition;
    const cols = frame.cols;
    const rows = frame.rows;
    if (cols <= 0 || rows <= 0) {
      frame.dirty.clear();
      return;
    }

    // Premultiplied own background color.
    const d = frame.colors.bg;
    const alpha = Math.min(1, Math.max(0, look.backgroundAlpha ?? 1));
    const ownR = Math.round(((d >> 16) & 0xff) * alpha);
    const ownG = Math.round(((d >> 8) & 0xff) * alpha);
    const ownB = Math.round((d & 0xff) * alpha);
    const ownA = Math.round(255 * alpha);
    if (!this.hasOwn || ownR !== this.ownR || ownG !== this.ownG || ownB !== this.ownB || ownA !== this.ownA) {
      this.ownR = ownR;
      this.ownG = ownG;
      this.ownB = ownB;
      this.ownA = ownA;
      this.hasOwn = true;
      this.all = true;
    }

    const fboW = Math.max(1, cols * m.cw + textPad(m));
    const fboH = Math.max(1, rows * m.ch);
    const fboChanged = this.ensureFbo(fboW, fboH);
    if (fboChanged || this.bgCols !== cols || this.bgRows !== rows) this.all = true;

    const full = this.all;
    if (!full && frame.dirty.size === 0) return;
    this.all = false;

    // Collect dirty row indexes into persistent scratch typed array (zero allocation).
    if (this.dirtyScratch.length < rows) {
      this.dirtyScratch = new Int32Array(Math.max(rows, this.dirtyScratch.length * 2));
      this.runStarts = new Int32Array(this.dirtyScratch.length);
      this.runCounts = new Int32Array(this.dirtyScratch.length);
    }
    const dirty = this.dirtyScratch;
    let dirtyLen = 0;
    if (full) {
      for (let y = 0; y < rows; y++) dirty[dirtyLen++] = y;
    } else {
      for (const y of frame.dirty) {
        if (y >= 0 && y < rows) dirty[dirtyLen++] = y;
      }
      if (dirtyLen > 1) dirty.subarray(0, dirtyLen).sort();
    }
    frame.dirty.clear();
    if (dirtyLen === 0) return;

    // Ensure bgPixels and bgTex match (cols, rows).
    const gl = this.host.gl;
    const rowStride = cols * 4;
    const needBgBytes = rowStride * rows;
    if (this.bgPixels.length !== needBgBytes) this.bgPixels = new Uint8Array(needBgBytes);

    if (!this.bgTex) this.bgTex = createNearestTex(gl);
    gl.bindTexture(gl.TEXTURE_2D, this.bgTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    if (this.bgCols !== cols || this.bgRows !== rows) {
      this.bgCols = cols;
      this.bgRows = rows;
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, cols, rows, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    }

    // Compile ONLY dirty rows into persistent bgPixels and RowInstanceBufs.
    const atlas = this.host.atlas;
    const genBefore = atlas.generation;
    for (let i = 0; i < dirtyLen; i++) {
      const y = dirty[i];
      this.compileRow(frame.lines[y], y, cols, frame, look, ov, part);
    }
    if (atlas.generation !== genBefore) {
      // Atlas grew or wrapped while compiling dirty rows: recompile dirty rows against fresh atlas coords.
      const genMid = atlas.generation;
      for (let i = 0; i < dirtyLen; i++) {
        const y = dirty[i];
        this.compileRow(frame.lines[y], y, cols, frame, look, ov, part);
      }
      if (atlas.generation !== genMid) this.all = true;
    }

    // Coalesce contiguous dirty rows into runs (zero allocation) and upload ONLY dirty bg rows.
    let runLen = 0;
    for (let i = 0; i < dirtyLen; i++) {
      const y = dirty[i];
      if (runLen > 0 && y === this.runStarts[runLen - 1] + this.runCounts[runLen - 1]) {
        this.runCounts[runLen - 1]++;
      } else if (runLen === 0 || y >= this.runStarts[runLen - 1] + this.runCounts[runLen - 1]) {
        this.runStarts[runLen] = y;
        this.runCounts[runLen] = 1;
        runLen++;
      }
    }
    gl.bindTexture(gl.TEXTURE_2D, this.bgTex);
    for (let r = 0; r < runLen; r++) {
      const y0 = this.runStarts[r];
      const n = this.runCounts[r];
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        0,
        y0,
        cols,
        n,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        this.bgPixels.subarray(y0 * rowStride, (y0 + n) * rowStride),
      );
    }
    this.dirtyRowsUploaded += dirtyLen;

    // Upload ONLY newly added glyph sub-rectangles to the shared atlas texture.
    this.host.uploadAtlas();

    // Pack ONLY dirty rows' glyph instances into the host staging buffer.
    let totalBytes = 0;
    for (let i = 0; i < dirtyLen; i++) {
      totalBytes += this.rowBufs[dirty[i]].count * STRIDE;
    }
    const instanceCount = totalBytes / STRIDE;
    if (instanceCount > 0) {
      const staging = this.host.staging(totalBytes);
      let at = 0;
      for (let i = 0; i < dirtyLen; i++) {
        const rb = this.rowBufs[dirty[i]];
        const len = rb.count * STRIDE;
        if (len > 0) {
          staging.set(rb.u8.subarray(0, len), at);
          at += len;
        }
      }
      this.host.uploadInstances(staging);
    }

    // Draw into this terminal's offscreen FBO texture.
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.viewport(0, 0, fboW, fboH);
    gl.disable(gl.BLEND);
    gl.useProgram(this.host.bgProg);
    gl.bindVertexArray(this.host.vaoBg);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.bgTex);
    gl.uniform1i(this.host.bgU.u_bg, 0);
    gl.uniform2f(this.host.bgU.u_cell, m.cw, m.ch);
    gl.uniform2f(this.host.bgU.u_grid, cols, rows);
    gl.uniform1f(this.host.bgU.u_height, fboH);
    gl.uniform4f(this.host.bgU.u_default, ownR / 255, ownG / 255, ownB / 255, ownA / 255);

    if (full) {
      gl.disable(gl.SCISSOR_TEST);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    } else {
      gl.enable(gl.SCISSOR_TEST);
      for (let r = 0; r < runLen; r++) {
        const y0 = this.runStarts[r];
        const n = this.runCounts[r];
        const sy = Math.max(0, fboH - (y0 + n) * m.ch);
        const sTop = Math.min(fboH, fboH - y0 * m.ch);
        const sh = sTop - sy;
        if (sh > 0) {
          gl.scissor(0, sy, fboW, sh);
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        }
      }
      gl.disable(gl.SCISSOR_TEST);
    }

    if (instanceCount > 0) {
      gl.enable(gl.BLEND);
      gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.useProgram(this.host.glyphProg);
      gl.bindVertexArray(this.host.vaoGlyph);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.host.atlasTex);
      gl.uniform1i(this.host.glyphU.u_tex, 0);
      gl.uniform2f(this.host.glyphU.u_size, fboW, fboH);
      gl.uniform2f(this.host.glyphU.u_atlas, atlas.size, atlas.size);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, instanceCount);
    }

    gl.bindVertexArray(null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    this.fboDrawCount++;
    this.host.stats.fboDraws++;
    this.host.markComposite();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.visibleFlag = false;
    this.slotHandle.dispose();
    this.releaseFbo();
    this.lastFrame = undefined;
    this.lastLook = undefined;
    this.lastOverlay = undefined;
    this.restoreCb = undefined;
    this.permanentLossCb = undefined;
    this.host.removeSlot(this);
  }
}

// Per-Document registry: each browser / detached Electron window owns its own
// independent SharedWebGLHost (canvas, WebGL2 context, metric-partitioned atlas).
const hosts = new WeakMap<Document, SharedWebGLHost | null>();

/** Returns this window's SharedWebGLHost, creating it lazily; null when WebGL2 is unavailable. */
export function getSharedWebGLHost(doc: Document = document): SharedWebGLHost | null {
  if (hosts.has(doc)) return hosts.get(doc) ?? null;
  try {
    const host = new SharedWebGLHost(doc);
    hosts.set(doc, host);
    return host;
  } catch {
    hosts.set(doc, null);
    return null;
  }
}

/** Creates a SharedGLSlotRenderer on `hostEl`'s window; null when WebGL2 is unavailable. */
export function createSharedRenderer(hostEl: HTMLElement, opts?: { onResize?: () => void }): SharedGLSlotRenderer | null {
  const doc = hostEl.ownerDocument ?? (typeof document !== 'undefined' ? document : undefined);
  if (!doc) return null;
  const host = getSharedWebGLHost(doc);
  if (!host) return null;
  return host.createSlot(hostEl, opts);
}

/** Disposes and clears the SharedWebGLHost for `doc` (tests / teardown). */
export function resetSharedWebGLHost(doc: Document = document): void {
  const host = hosts.get(doc);
  if (host) host.dispose();
  hosts.delete(doc);
}
