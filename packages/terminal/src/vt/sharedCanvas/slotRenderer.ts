// Per-terminal offscreen FBO slot renderer backed by a window's SharedWebGLHost.

import { sameMetrics, textPad, type MetricPartition, type Metrics } from '../atlas';
import type { Look, Overlay, Renderer } from '../renderer';
import type { SharedWebGLHost } from '../sharedCanvas';
import type { SlotHandle, SlotRect } from '../slotTracker';
import { detectRowShift, type Frame } from '../terminal/types';
import { STRIDE, createNearestTex, makeRowBuf, type RowInstanceBuf } from './gl';
import { compileSlotRow } from './rowCompiler';

/** One terminal pane's slot renderer backed by a window's SharedWebGLHost.
 * Renders dirty rows into its own offscreen FBO texture using zero-allocation
 * persistent typed arrays, numeric glyph IDs, ping-pong FBO scroll blits, and
 * sub-row compositor scroll offsets. */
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
  // Secondary ping-pong FBO/texture allocated lazily for spec-compliant non-overlapping scroll blits.
  private fboAlt: WebGLFramebuffer | null = null;
  private fboAltTex: WebGLTexture | null = null;
  private fboAltW = 0;
  private fboAltH = 0;
  private bgTex: WebGLTexture | null = null;
  private bgCols = 0;
  private bgRows = 0;

  // Sub-row smooth-scroll compositor state (integer device pixels).
  scrollOffsetPx = 0;
  overscanBelow: 0 | 1 = 0;
  viewHeightPx = 0;

  // Persistent per-row CPU typed arrays (reused across frames with zero allocation).
  private bgPixels = new Uint8Array(0);
  private rowBufs: RowInstanceBuf[] = [];
  private rowBufsScratch: RowInstanceBuf[] = [];
  private dirtyScratch = new Int32Array(64);
  private dirtyFlags = new Uint8Array(64);
  private runStarts = new Int32Array(64);
  private runCounts = new Int32Array(64);

  // Previous rendered row signatures for FBO scroll-blit shift detection and diffing.
  private prevRowIds = new Uint32Array(0);
  private prevRowHashes = new Uint32Array(0);
  private hasPrevRows = false;
  private prevCols = 0;
  private prevTotalRows = 0;
  private prevFg = -1;
  private prevCursorColor = -1;
  private prevCursorDrawnY = -1;
  private prevLookSel = -1;
  private prevLookMatch = -1;
  private prevLookMatchCur = -1;
  private prevLookCursorW = -1;
  private readonly prevOverlayRows = new Set<number>();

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

  /** Diagnostic counters for verifying dirty isolation, scroll blits, and zero-redraw moves. */
  fboDrawCount = 0;
  fboScrollBlits = 0;
  dirtyRowsUploaded = 0;

  constructor(
    readonly host: SharedWebGLHost,
    readonly hostEl: HTMLElement,
    readonly slotId: string,
    onResize?: (entry?: ResizeObserverEntry) => void,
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

  /** Effective sub-row pixel offset applied by the compositor (forced 0 when no overscan row exists). */
  get effectiveScrollOffsetPx(): number {
    return this.overscanBelow ? this.scrollOffsetPx : 0;
  }

  /** Updates the integer device-pixel vertical scroll offset and schedules a
   * compositor pass ONLY (zero WASM calls, zero FBO redraws). */
  setScrollOffset(px: number) {
    if (this.disposed) return;
    const safe = Number.isFinite(px) ? px : 0;
    const maxPx = this.m ? Math.max(0, this.m.ch - 1) : 0;
    const next = Math.min(maxPx, Math.max(0, Math.round(safe)));
    if (next === this.scrollOffsetPx) return;
    this.scrollOffsetPx = next;
    if (this.visibleFlag && this.fboTex) this.host.markComposite();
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
      this.hasPrevRows = false;
      this.slotHandle.setVisible(true);
    }
  }

  invalidate() {
    this.all = true;
    this.hasPrevRows = false;
  }

  /** Forces atlas reset (e.g. when a webfont finishes loading with unchanged cell metrics). */
  invalidateAtlas() {
    this.host.atlas.reset();
    this.all = true;
    this.hasPrevRows = false;
  }

  setMetrics(m: Metrics) {
    if (sameMetrics(this.m, m) && this.partition) return;
    const prev = this.partition;
    this.m = m;
    this.partition = this.host.atlas.acquirePartition(m);
    if (prev && prev !== this.partition) this.host.atlas.releasePartition(prev);
    this.scrollOffsetPx = 0;
    this.all = true;
    this.hasPrevRows = false;
  }

  resize(_width: number, _height: number) {
    // FBO dimensions track exact grid pixel size (cols * cw + textPad, totalRows * ch);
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
    this.fboAlt = null;
    this.fboAltTex = null;
    this.fboAltW = 0;
    this.fboAltH = 0;
    this.bgTex = null;
    this.bgCols = 0;
    this.bgRows = 0;
    this.all = true;
    this.hasPrevRows = false;
  }

  /** Called by SharedWebGLHost on webglcontextrestored for every visible slot. */
  restoreAfterContextLoss() {
    this.all = true;
    this.hasPrevRows = false;
    if (this.restoreCb) {
      this.restoreCb();
    } else if (this.lastFrame && this.lastLook && this.lastOverlay) {
      this.render(this.lastFrame, this.lastLook, this.lastOverlay);
    }
  }

  notifyPermanentLoss() {
    this.permanentLossCb?.();
  }

  /** Releases offscreen FBO texture(s) and background texture to reclaim GPU memory. */
  releaseFbo() {
    const gl = this.host.gl;
    if (!this.host.contextLost) {
      if (this.fbo) gl.deleteFramebuffer(this.fbo);
      if (this.fboTex) gl.deleteTexture(this.fboTex);
      if (this.fboAlt) gl.deleteFramebuffer(this.fboAlt);
      if (this.fboAltTex) gl.deleteTexture(this.fboAltTex);
      if (this.bgTex) gl.deleteTexture(this.bgTex);
    }
    if (this.fbo || this.fboTex) this.host.stats.fboReleases++;
    this.fbo = null;
    this.fboTex = null;
    this.fboAlt = null;
    this.fboAltTex = null;
    this.bgTex = null;
    this.fboW = 0;
    this.fboH = 0;
    this.fboAltW = 0;
    this.fboAltH = 0;
    this.bgCols = 0;
    this.bgRows = 0;
    this.all = true;
    this.hasPrevRows = false;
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

  private ensureAltFbo(w: number, h: number): void {
    if (this.fboAlt && this.fboAltTex && this.fboAltW === w && this.fboAltH === h) return;
    const gl = this.host.gl;
    if (!this.fboAlt) this.fboAlt = gl.createFramebuffer()!;
    if (!this.fboAltTex) this.fboAltTex = createNearestTex(gl);
    gl.bindTexture(gl.TEXTURE_2D, this.fboAltTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fboAlt);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.fboAltTex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.fboAltW = w;
    this.fboAltH = h;
  }

  private ensureRowBuf(y: number, cols: number): RowInstanceBuf {
    while (this.rowBufs.length <= y) this.rowBufs.push(makeRowBuf(Math.max(cols + 4, 32)));
    return this.rowBufs[y];
  }

  private rotateRowBufs(totalRows: number, cols: number, delta: number) {
    while (this.rowBufs.length < totalRows) this.rowBufs.push(makeRowBuf(Math.max(cols + 4, 32)));
    if (this.rowBufsScratch.length < totalRows) this.rowBufsScratch.length = totalRows;
    for (let y = 0; y < totalRows; y++) {
      this.rowBufsScratch[y] = this.rowBufs[(y - delta + totalRows) % totalRows];
    }
    for (let y = 0; y < totalRows; y++) {
      this.rowBufs[y] = this.rowBufsScratch[y];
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

    const below: 0 | 1 = frame.overscanBelow && frame.lines.length > rows ? 1 : 0;
    const totalRows = rows + below;
    this.overscanBelow = below;
    this.viewHeightPx = rows * m.ch;
    if (below === 0) this.scrollOffsetPx = 0;

    // Premultiplied own background color.
    const d = frame.colors.bg;
    const alpha = Math.min(1, Math.max(0, look.backgroundAlpha ?? 1));
    const ownR = Math.round(((d >> 16) & 0xff) * alpha);
    const ownG = Math.round(((d >> 8) & 0xff) * alpha);
    const ownB = Math.round((d & 0xff) * alpha);
    const ownA = Math.round(255 * alpha);
    if (
      !this.hasOwn ||
      ownR !== this.ownR ||
      ownG !== this.ownG ||
      ownB !== this.ownB ||
      ownA !== this.ownA ||
      this.prevFg !== frame.colors.fg ||
      this.prevCursorColor !== frame.colors.cursor ||
      this.prevLookSel !== look.selection ||
      this.prevLookMatch !== look.match ||
      this.prevLookMatchCur !== look.matchCurrent ||
      this.prevLookCursorW !== look.cursorWidth
    ) {
      this.ownR = ownR;
      this.ownG = ownG;
      this.ownB = ownB;
      this.ownA = ownA;
      this.prevFg = frame.colors.fg;
      this.prevCursorColor = frame.colors.cursor;
      this.prevLookSel = look.selection;
      this.prevLookMatch = look.match;
      this.prevLookMatchCur = look.matchCurrent;
      this.prevLookCursorW = look.cursorWidth;
      this.hasOwn = true;
      this.all = true;
    }

    const fboW = Math.max(1, cols * m.cw + textPad(m));
    const fboH = Math.max(1, totalRows * m.ch);
    const fboChanged = this.ensureFbo(fboW, fboH);
    if (fboChanged || this.bgCols !== cols || this.bgRows !== totalRows) {
      this.all = true;
      this.hasPrevRows = false;
    }

    const full = this.all;
    if (!full && frame.dirty.size === 0) return;
    this.all = false;

    const gl = this.host.gl;
    const cur = frame.cursor;
    const curDrawnY = cur.visible && (ov.blinkOn || !cur.blinking || !ov.focused) && cur.y >= 0 && cur.y < totalRows ? cur.y : -1;

    // Ensure scratch arrays fit totalRows.
    if (this.dirtyScratch.length < totalRows) {
      const cap = Math.max(totalRows, this.dirtyScratch.length * 2);
      this.dirtyScratch = new Int32Array(cap);
      this.dirtyFlags = new Uint8Array(cap);
      this.runStarts = new Int32Array(cap);
      this.runCounts = new Int32Array(cap);
    }

    // Ensure bgPixels and bgTex match (cols, totalRows).
    const rowStride = cols * 4;
    const needBgBytes = rowStride * totalRows;
    if (this.bgPixels.length !== needBgBytes) this.bgPixels = new Uint8Array(needBgBytes);

    if (!this.bgTex) this.bgTex = createNearestTex(gl);
    gl.bindTexture(gl.TEXTURE_2D, this.bgTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    if (this.bgCols !== cols || this.bgRows !== totalRows) {
      this.bgCols = cols;
      this.bgRows = totalRows;
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, cols, totalRows, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    }

    // Detect uniform vertical row shift via Ghostty Row.Id for spec-compliant
    // ping-pong FBO scroll blit (never blit overlapping src/dst on the same FBO).
    const scrollDelta =
      !full &&
      frame.hasRowIds &&
      this.hasPrevRows &&
      this.prevCols === cols &&
      this.prevTotalRows === totalRows &&
      typeof gl.blitFramebuffer === 'function'
        ? detectRowShift(this.prevRowIds, frame.rowIds, totalRows)
        : 0;

    const dirty = this.dirtyScratch;
    let dirtyLen = 0;

    if (scrollDelta !== 0) {
      this.ensureAltFbo(fboW, fboH);
      let srcY0: number;
      let srcY1: number;
      let dstY0: number;
      let dstY1: number;
      if (scrollDelta > 0) {
        // Content shifted DOWN by scrollDelta rows (viewport scrolled up).
        const shiftPx = scrollDelta * m.ch;
        srcY0 = shiftPx;
        srcY1 = fboH;
        dstY0 = 0;
        dstY1 = fboH - shiftPx;
        this.bgPixels.copyWithin(scrollDelta * rowStride, 0, (totalRows - scrollDelta) * rowStride);
      } else {
        // Content shifted UP by k rows (new lines at bottom / viewport scrolled down).
        const k = -scrollDelta;
        const shiftPx = k * m.ch;
        srcY0 = 0;
        srcY1 = fboH - shiftPx;
        dstY0 = shiftPx;
        dstY1 = fboH;
        this.bgPixels.copyWithin(0, k * rowStride, totalRows * rowStride);
      }

      gl.disable(gl.SCISSOR_TEST);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.fbo);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.fboAlt);
      gl.blitFramebuffer(0, srcY0, fboW, srcY1, 0, dstY0, fboW, dstY1, gl.COLOR_BUFFER_BIT, gl.NEAREST);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);

      // Swap ping-pong FBO pair so the blitted surface becomes active.
      const tmpFbo = this.fbo;
      const tmpTex = this.fboTex;
      this.fbo = this.fboAlt;
      this.fboTex = this.fboAltTex;
      this.fboAlt = tmpFbo;
      this.fboAltTex = tmpTex;
      this.fboScrollBlits++;
      this.host.stats.fboScrollBlits++;

      this.rotateRowBufs(totalRows, cols, scrollDelta);

      // Mark ONLY newly exposed rows, modified overlap rows (by 64-bit rowHash),
      // and rows affected by cursor or overlay transitions.
      const flags = this.dirtyFlags;
      flags.fill(0, 0, totalRows);
      for (let y = 0; y < totalRows; y++) {
        const exposed = scrollDelta > 0 ? y < scrollDelta : y >= totalRows + scrollDelta;
        if (exposed) {
          flags[y] = 1;
        } else {
          const oldY = y - scrollDelta;
          if (frame.rowHashes[y * 2] !== this.prevRowHashes[oldY * 2] || frame.rowHashes[y * 2 + 1] !== this.prevRowHashes[oldY * 2 + 1]) {
            flags[y] = 1;
          }
        }
      }
      if (this.prevCursorDrawnY >= 0) {
        const shiftedCur = this.prevCursorDrawnY + scrollDelta;
        if (shiftedCur >= 0 && shiftedCur < totalRows) flags[shiftedCur] = 1;
      }
      if (curDrawnY >= 0) flags[curDrawnY] = 1;
      for (const oldY of this.prevOverlayRows) {
        const shifted = oldY + scrollDelta;
        if (shifted >= 0 && shifted < totalRows) flags[shifted] = 1;
      }
      for (let i = 0; i < ov.matches.length; i++) {
        const y = ov.matches[i].y;
        if (y >= 0 && y < totalRows) flags[y] = 1;
      }
      if (ov.hover) {
        for (let i = 0; i < ov.hover.length; i++) {
          const y = ov.hover[i].y;
          if (y >= 0 && y < totalRows) flags[y] = 1;
        }
      }
      if (ov.math) {
        for (let i = 0; i < ov.math.length; i++) {
          const y = ov.math[i].y;
          if (y >= 0 && y < totalRows) flags[y] = 1;
        }
      }
      for (let y = 0; y < totalRows; y++) {
        if (flags[y]) dirty[dirtyLen++] = y;
      }
    } else if (full) {
      for (let y = 0; y < totalRows; y++) dirty[dirtyLen++] = y;
    } else {
      for (const y of frame.dirty) {
        if (y >= 0 && y < totalRows) dirty[dirtyLen++] = y;
      }
      if (dirtyLen > 1) dirty.subarray(0, dirtyLen).sort();
    }
    frame.dirty.clear();

    // Record row IDs, hashes, cursor, and overlay rows for the next frame's blit detection.
    if (frame.hasRowIds && frame.rowIds.length >= totalRows * 4 && frame.rowHashes.length >= totalRows * 2) {
      if (this.prevRowIds.length !== totalRows * 4) this.prevRowIds = new Uint32Array(totalRows * 4);
      if (this.prevRowHashes.length !== totalRows * 2) this.prevRowHashes = new Uint32Array(totalRows * 2);
      this.prevRowIds.set(frame.rowIds.subarray(0, totalRows * 4));
      this.prevRowHashes.set(frame.rowHashes.subarray(0, totalRows * 2));
      this.hasPrevRows = true;
      this.prevCols = cols;
      this.prevTotalRows = totalRows;
    } else {
      this.hasPrevRows = false;
    }
    this.prevCursorDrawnY = curDrawnY;
    this.prevOverlayRows.clear();
    for (let i = 0; i < ov.matches.length; i++) {
      const y = ov.matches[i].y;
      if (y >= 0 && y < totalRows) this.prevOverlayRows.add(y);
    }
    if (ov.hover) {
      for (let i = 0; i < ov.hover.length; i++) {
        const y = ov.hover[i].y;
        if (y >= 0 && y < totalRows) this.prevOverlayRows.add(y);
      }
    }
    if (ov.math) {
      for (let i = 0; i < ov.math.length; i++) {
        const y = ov.math[i].y;
        if (y >= 0 && y < totalRows) this.prevOverlayRows.add(y);
      }
    }

    if (dirtyLen === 0) {
      if (scrollDelta !== 0) this.host.markComposite();
      return;
    }

    // Compile ONLY dirty rows into persistent bgPixels and RowInstanceBufs.
    const atlas = this.host.atlas;
    // Retry once if compiling rows changed the atlas coordinates. If it
    // changes again, the next frame rebuilds every row.
    for (let pass = 0; pass < 2; pass++) {
      const generation = atlas.generation;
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
      if (atlas.generation === generation) break;
      if (pass === 1) this.all = true;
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
    gl.uniform2f(this.host.bgU.u_grid, cols, totalRows);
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
    if (this.partition) {
      this.host.atlas.releasePartition(this.partition);
      this.partition = undefined;
    }
    this.lastFrame = undefined;
    this.lastLook = undefined;
    this.lastOverlay = undefined;
    this.restoreCb = undefined;
    this.permanentLossCb = undefined;
    this.host.removeSlot(this);
  }
}
