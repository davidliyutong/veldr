// WebGL2 shaders, texture/program helpers, instance buffer structs, and
// diagnostic stat types for the shared WebGL2 terminal canvas (sharedCanvas.ts).

import type { Cells } from '../renderer';

export const VERT_BG = `#version 300 es
in vec2 a_pos;
void main() { gl_Position = vec4(a_pos, 0.0, 1.0); }`;

export const FRAG_BG = `#version 300 es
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

export const VERT_GLYPH = `#version 300 es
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

export const FRAG_GLYPH = `#version 300 es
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

export const VERT_COMPOSITE = `#version 300 es
in vec2 a_pos;
void main() { gl_Position = vec4(a_pos, 0.0, 1.0); }`;

export const FRAG_COMPOSITE = `#version 300 es
precision highp float;
uniform sampler2D u_tex;
uniform vec2 u_slotOrigin;
uniform vec2 u_fboSize;
uniform float u_scrollOffset;
uniform float u_viewHeight;
uniform vec4 u_defaultBg;
out vec4 o;
void main() {
  float localX = gl_FragCoord.x - u_slotOrigin.x;
  float localY = u_slotOrigin.y - gl_FragCoord.y;
  if (localX < 0.0 || localY < 0.0 || localX >= u_fboSize.x || localY >= u_viewHeight) {
    o = u_defaultBg;
    return;
  }
  ivec2 tc = clamp(ivec2(int(floor(localX)), int(floor(u_fboSize.y - (localY + u_scrollOffset)))), ivec2(0), ivec2(u_fboSize) - 1);
  o = texelFetch(u_tex, tc, 0);
}`;

/** Bytes per glyph instance: rect (4f), atlas uv (4f), colored (1f), rgba color (4u8). */
export const STRIDE = 40;
export const STRIDE_F32 = STRIDE / 4;

/** Persistent typed-array buffer holding one row's compiled glyph instances. */
export interface RowInstanceBuf {
  buf: ArrayBuffer;
  u8: Uint8Array;
  f32: Float32Array;
  cap: number;
  count: number;
}

export function makeRowBuf(cap: number): RowInstanceBuf {
  const buf = new ArrayBuffer(cap * STRIDE);
  return { buf, u8: new Uint8Array(buf), f32: new Float32Array(buf), cap, count: 0 };
}

export function growRowBuf(rb: RowInstanceBuf): void {
  const cap = Math.max(16, rb.cap * 2);
  const buf = new ArrayBuffer(cap * STRIDE);
  const u8 = new Uint8Array(buf);
  u8.set(rb.u8.subarray(0, rb.count * STRIDE));
  rb.buf = buf;
  rb.u8 = u8;
  rb.f32 = new Float32Array(buf);
  rb.cap = cap;
}

export function cellInsideRow(cells: Cells[] | undefined, y: number, x: number): boolean {
  if (!cells) return false;
  for (let i = 0; i < cells.length; i++) {
    const c = cells[i];
    if (c.y === y && x >= c.from && x < c.to) return true;
  }
  return false;
}

export function hasAnyOnRow(cells: Cells[] | undefined, y: number): boolean {
  if (!cells) return false;
  for (let i = 0; i < cells.length; i++) {
    if (cells[i].y === y) return true;
  }
  return false;
}

export function createNearestTex(gl: WebGL2RenderingContext): WebGLTexture {
  const t = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return t;
}

export function compileProgram(gl: WebGL2RenderingContext, vs: string, fs: string): WebGLProgram {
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

export function getUniforms<K extends string>(
  gl: WebGL2RenderingContext,
  p: WebGLProgram,
  names: K[],
): Record<K, WebGLUniformLocation | null> {
  return Object.fromEntries(names.map((n) => [n, gl.getUniformLocation(p, n)])) as Record<K, WebGLUniformLocation | null>;
}

/** Counters exposed for tests and diagnostics. */
export interface SharedCanvasStats {
  composites: number;
  fboDraws: number;
  fboScrollBlits: number;
  fboAllocations: number;
  fboReleases: number;
  atlasSubUploads: number;
  contextRestores: number;
}
