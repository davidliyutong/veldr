import { mainWindow } from '@workspace/client-core/window';
// Shared WebGL2 canvas per window (docs/features/26-web-terminals.md#one-webgl2-canvas-per-window):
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

import { SharedAtlas } from './atlas';
import { deviceRect, slotTrackerFor, type SlotTracker } from './slotTracker';
import {
  FRAG_BG,
  FRAG_COMPOSITE,
  FRAG_GLYPH,
  STRIDE,
  VERT_BG,
  VERT_COMPOSITE,
  VERT_GLYPH,
  compileProgram,
  createNearestTex,
  getUniforms,
  type SharedCanvasStats,
} from './sharedCanvas/gl';
import { SharedGLSlotRenderer } from './sharedCanvas/slotRenderer';

export { SharedGLSlotRenderer, type SharedCanvasStats };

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
    fboScrollBlits: 0,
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
  // Single host-shared scratch FBO/texture for spec-compliant non-overlapping scroll blits.
  scratchFbo: WebGLFramebuffer | null = null;
  scratchTex: WebGLTexture | null = null;
  scratchW = 0;
  scratchH = 0;
  private quad!: WebGLBuffer;
  private corners!: WebGLBuffer;
  instances!: WebGLBuffer;
  vaoBg!: WebGLVertexArrayObject;
  vaoGlyph!: WebGLVertexArrayObject;
  vaoComposite!: WebGLVertexArrayObject;
  bgU!: Record<'u_bg' | 'u_cell' | 'u_grid' | 'u_height' | 'u_default', WebGLUniformLocation | null>;
  glyphU!: Record<'u_tex' | 'u_size' | 'u_atlas', WebGLUniformLocation | null>;
  compU!: Record<'u_tex' | 'u_slotOrigin' | 'u_fboSize' | 'u_scrollOffset' | 'u_viewHeight' | 'u_defaultBg', WebGLUniformLocation | null>;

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
    this.win = (doc.defaultView as (Window & typeof globalThis) | null) ?? (typeof mainWindow() !== 'undefined' ? mainWindow() : undefined);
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
          if (!this.inBatch) {
            this.needsComposite = false;
            this.composite();
          } else {
            this.needsComposite = true;
          }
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
      if (this.inBatch) {
        if (changed) this.needsComposite = true;
        return;
      }
      const resized = this.ensureCanvasSize();
      if (changed || resized || this.needsComposite) {
        if (this.pendingDraws.size === 0) {
          this.needsComposite = false;
          if (this.raf !== undefined) {
            this.cancelRaf(this.raf);
            this.raf = undefined;
          }
          this.composite();
        } else {
          this.needsComposite = true;
        }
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
    this.compU = getUniforms(gl, this.compositeProg, [
      'u_tex',
      'u_slotOrigin',
      'u_fboSize',
      'u_scrollOffset',
      'u_viewHeight',
      'u_defaultBg',
    ]);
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
  createSlot(hostEl: HTMLElement, opts?: { onResize?: (entry?: ResizeObserverEntry) => void }): SharedGLSlotRenderer {
    const slot = new SharedGLSlotRenderer(this, hostEl, `term-${nextSlotId++}`, opts?.onResize);
    this.slots.add(slot);
    return slot;
  }

  removeSlot(slot: SharedGLSlotRenderer) {
    if (!this.slots.delete(slot)) return;
    this.trimScratchFbo();
    if (!this.disposed && !this.contextLost && this.atlas.partitionCount === 0 && this.atlasTexSize > this.atlas.size) {
      const gl = this.gl;
      const size = this.atlas.size;
      this.atlasTexSize = size;
      gl.bindTexture(gl.TEXTURE_2D, this.atlasTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, size, size, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    }
    this.markComposite();
  }

  private ensureScratchFbo(w: number, h: number): void {
    if (this.scratchFbo && this.scratchTex && this.scratchW >= w && this.scratchH >= h) return;
    let maxActiveW = w;
    let maxActiveH = h;
    for (const s of this.slots) {
      if (s.fbo && s.fboTex) {
        if (s.fboW > maxActiveW) maxActiveW = s.fboW;
        if (s.fboH > maxActiveH) maxActiveH = s.fboH;
      }
    }
    const nextW = Math.max(Math.min(this.scratchW, maxActiveW), w);
    const nextH = Math.max(Math.min(this.scratchH, maxActiveH), h);
    const gl = this.gl;
    if (!this.scratchFbo) this.scratchFbo = gl.createFramebuffer()!;
    if (!this.scratchTex) this.scratchTex = createNearestTex(gl);
    gl.bindTexture(gl.TEXTURE_2D, this.scratchTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, nextW, nextH, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.scratchFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.scratchTex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.scratchW = nextW;
    this.scratchH = nextH;
  }

  /** Performs a spec-compliant non-overlapping vertical scroll blit for `slot`
   * using the single host-shared scratch FBO. Equal-sized slots take a 1-blit
   * swap fast path; mixed split sizes take 2 non-overlapping blits with zero
   * `texImage2D` reallocation. */
  blitScroll(slot: SharedGLSlotRenderer, srcY0: number, srcY1: number, dstY0: number, dstY1: number): void {
    if (!slot.fbo || !slot.fboTex || slot.fboW <= 0 || slot.fboH <= 0) return;
    const w = slot.fboW;
    const h = slot.fboH;
    this.ensureScratchFbo(w, h);
    const gl = this.gl;
    gl.disable(gl.SCISSOR_TEST);
    if (this.scratchW === w && this.scratchH === h) {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, slot.fbo);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.scratchFbo);
      gl.blitFramebuffer(0, srcY0, w, srcY1, 0, dstY0, w, dstY1, gl.COLOR_BUFFER_BIT, gl.NEAREST);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);

      const tmpFbo = slot.fbo;
      const tmpTex = slot.fboTex;
      slot.fbo = this.scratchFbo;
      slot.fboTex = this.scratchTex;
      this.scratchFbo = tmpFbo;
      this.scratchTex = tmpTex;
    } else {
      const copyH = srcY1 - srcY0;
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, slot.fbo);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.scratchFbo);
      gl.blitFramebuffer(0, srcY0, w, srcY1, 0, 0, w, copyH, gl.COLOR_BUFFER_BIT, gl.NEAREST);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.scratchFbo);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, slot.fbo);
      gl.blitFramebuffer(0, 0, w, copyH, 0, dstY0, w, dstY1, gl.COLOR_BUFFER_BIT, gl.NEAREST);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    }
  }

  /** Deletes the host scratch FBO when no active slot FBOs remain, or shrinks
   * it to `(maxW, maxH)` when its area exceeds 2x the largest active slot. */
  trimScratchFbo(): void {
    if (!this.scratchFbo && !this.scratchTex) return;
    if (this.contextLost) {
      this.scratchFbo = null;
      this.scratchTex = null;
      this.scratchW = 0;
      this.scratchH = 0;
      return;
    }
    let maxW = 0;
    let maxH = 0;
    for (const s of this.slots) {
      if (s.fbo && s.fboTex && s.fboW > 0 && s.fboH > 0) {
        if (s.fboW > maxW) maxW = s.fboW;
        if (s.fboH > maxH) maxH = s.fboH;
      }
    }
    const gl = this.gl;
    if (maxW === 0 || maxH === 0) {
      if (this.scratchFbo) gl.deleteFramebuffer(this.scratchFbo);
      if (this.scratchTex) gl.deleteTexture(this.scratchTex);
      this.scratchFbo = null;
      this.scratchTex = null;
      this.scratchW = 0;
      this.scratchH = 0;
      return;
    }
    if (this.scratchW * this.scratchH > 2 * maxW * maxH) {
      gl.bindTexture(gl.TEXTURE_2D, this.scratchTex);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, maxW, maxH, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      this.scratchW = maxW;
      this.scratchH = maxH;
    }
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

  /** Uploads `bytes` to the shared glyph instance VBO, orphaning previous storage
   * before `bufferSubData` so multi-pane frames never stall on GPU pipeline hazards. */
  uploadInstances(bytes: Uint8Array) {
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instances);
    if (this.instanceCap < bytes.byteLength) {
      this.instanceCap = Math.max(bytes.byteLength, this.instanceCap * 2, 4096);
    }
    gl.bufferData(gl.ARRAY_BUFFER, this.instanceCap, gl.STREAM_DRAW ?? gl.DYNAMIC_DRAW);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, bytes);
  }

  /** Uploads only the newly added sub-rectangles of the shared glyph atlas.
   * Uses WebGL2 UNPACK_ROW_LENGTH/UNPACK_SKIP_* to upload directly from the
   * 2D atlas canvas without `getImageData()` readbacks when supported. */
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
    const directSubUpload =
      typeof gl.UNPACK_ROW_LENGTH === 'number' && typeof gl.UNPACK_SKIP_PIXELS === 'number' && typeof gl.UNPACK_SKIP_ROWS === 'number';
    if (directSubUpload) {
      try {
        gl.pixelStorei(gl.UNPACK_ROW_LENGTH, a.size);
        for (let i = 0; i < count; i++) {
          const o = i * 4;
          const x = rects[o];
          const y = rects[o + 1];
          const w = Math.min(rects[o + 2], a.size - x);
          const h = Math.min(rects[o + 3], a.size - y);
          if (w <= 0 || h <= 0) continue;
          gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, x);
          gl.pixelStorei(gl.UNPACK_SKIP_ROWS, y);
          gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y, w, h, gl.RGBA, gl.UNSIGNED_BYTE, a.canvas);
          this.stats.atlasSubUploads++;
        }
      } finally {
        gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
        gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
        gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
      }
    } else {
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

  /** Marks that the shared canvas needs compositing on the shared rAF loop. */
  markComposite() {
    if (this.disposed) return;
    this.needsComposite = true;
    if (!this.inBatch && this.raf === undefined) {
      this.raf = this.scheduleRaf(() => {
        this.raf = undefined;
        this.flushFrame();
      });
    }
  }

  /** Runs one coordinated animation frame: sync slots -> draw dirty FBOs -> composite once. */
  flushFrame() {
    if (this.disposed) return;
    if (this.raf !== undefined) {
      this.cancelRaf(this.raf);
      this.raf = undefined;
    }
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

  /** Composites all visible terminal FBOs onto the shared canvas (1 quad per slot).
   * Callers size the canvas via ensureCanvasSize() before any DOM writes so
   * compositing after batched draws never triggers a forced synchronous layout. */
  composite() {
    if (this.disposed || this.contextLost) return;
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
      gl.uniform1f(this.compU.u_scrollOffset, slot.effectiveScrollOffsetPx);
      gl.uniform1f(this.compU.u_viewHeight, slot.viewHeightPx);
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
    this.scratchFbo = null;
    this.scratchTex = null;
    this.scratchW = 0;
    this.scratchH = 0;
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
    // Size the canvas before restoreAfterContextLoss() runs any DOM writes.
    this.ensureCanvasSize();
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
      if (this.scratchFbo) gl.deleteFramebuffer(this.scratchFbo);
      if (this.scratchTex) gl.deleteTexture(this.scratchTex);
      this.scratchFbo = null;
      this.scratchTex = null;
      this.scratchW = 0;
      this.scratchH = 0;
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

// Per-Document registry: each browser / detached Electron window owns its own
// independent SharedWebGLHost (canvas, WebGL2 context, metric-partitioned atlas).
const hosts = new WeakMap<Document, SharedWebGLHost | null>();

/** Returns this window's SharedWebGLHost, creating it lazily; null when WebGL2 is unavailable. */
export function getSharedWebGLHost(doc: Document = mainWindow()?.document): SharedWebGLHost | null {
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
export function createSharedRenderer(
  hostEl: HTMLElement,
  opts?: { onResize?: (entry?: ResizeObserverEntry) => void },
): SharedGLSlotRenderer | null {
  const doc = hostEl.ownerDocument ?? (typeof mainWindow()?.document !== 'undefined' ? mainWindow()?.document : undefined);
  if (!doc) return null;
  const host = getSharedWebGLHost(doc);
  if (!host) return null;
  return host.createSlot(hostEl, opts);
}

/** Disposes and clears the SharedWebGLHost for `doc` (tests / teardown). */
export function resetSharedWebGLHost(doc: Document = mainWindow()?.document): void {
  const host = hosts.get(doc);
  if (host) host.dispose();
  hosts.delete(doc);
}
