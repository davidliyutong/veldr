// Per-terminal offscreen FBO slot renderer backed by a window's SharedWebGLHost.

import { sameMetrics, textPad, type MetricPartition, type Metrics } from '../atlas';
import type { Look, Overlay, Renderer } from '../renderer';
import type { SharedWebGLHost } from '../sharedCanvas';
import type { SlotHandle, SlotRect } from '../slotTracker';
import type { Frame } from '../terminal';
import { STRIDE, createNearestTex, makeRowBuf, type RowInstanceBuf } from './gl';
import { compileSlotRow } from './rowCompiler';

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
      compileSlotRow(
        frame.lines[y],
        y,
        cols,
        frame,
        look,
        ov,
        part,
        atlas,
        this.bgPixels,
        this.ensureRowBuf(y, cols),
        ownR,
        ownG,
        ownB,
        ownA,
      );
    }
    if (atlas.generation !== genBefore) {
      // Atlas grew or wrapped while compiling dirty rows: recompile dirty rows against fresh atlas coords.
      const genMid = atlas.generation;
      for (let i = 0; i < dirtyLen; i++) {
        const y = dirty[i];
        compileSlotRow(
          frame.lines[y],
          y,
          cols,
          frame,
          look,
          ov,
          part,
          atlas,
          this.bgPixels,
          this.ensureRowBuf(y, cols),
          ownR,
          ownG,
          ownB,
          ownA,
        );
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
