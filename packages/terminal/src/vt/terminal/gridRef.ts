// Viewport grid-reference and hyperlink helpers backed by libghostty-vt.

import { SUCCESS, type Vt } from '../runtime.ts';

/** Writes the grid reference of a viewport cell at out; false outside. */
export function refAt(
  vt: Vt,
  t: number,
  scratch: number,
  cols: number,
  rows: number,
  col: number,
  row: number,
  out: number,
  area: 'VIEWPORT' | 'SCREEN' = 'VIEWPORT',
): boolean {
  const P = 'GhosttyPoint';
  const pt = scratch + 256;
  vt.u8().fill(0, pt, pt + vt.size(P));
  const d = vt.dv();
  d.setInt32(pt + vt.off(P, 'tag'), vt.enumValue('GhosttyPointTag', area), true);
  const v = pt + vt.off(P, 'value');
  d.setUint16(v + vt.off('GhosttyPointCoordinate', 'x'), Math.max(0, Math.min(col, cols - 1)), true);
  d.setUint32(v + vt.off('GhosttyPointCoordinate', 'y'), Math.max(0, Math.min(row, rows - 1)), true);
  return vt.fn('ghostty_terminal_grid_ref')(t, pt, out) === SUCCESS;
}

/** The viewport cell of a grid reference, or null when it is not shown. */
export function viewportOf(vt: Vt, t: number, scratch: number, ref: number): { x: number; y: number } | null {
  const pt = scratch + 320;
  const C = 'GhosttyPointCoordinate';
  vt.u8().fill(0, pt, pt + vt.size(C));
  const r = vt.fn('ghostty_terminal_point_from_grid_ref')(t, ref, vt.enumValue('GhosttyPointTag', 'VIEWPORT'), pt);
  if (r !== SUCCESS) return null;
  const d = vt.dv();
  return { x: d.getUint16(pt + vt.off(C, 'x'), true), y: d.getUint32(pt + vt.off(C, 'y'), true) };
}

/** The OSC 8 hyperlink of a viewport cell. */
export function hyperlinkAt(vt: Vt, t: number, scratch: number, cols: number, rows: number, col: number, row: number): string | undefined {
  const ref = scratch + 384;
  if (!refAt(vt, t, scratch, cols, rows, col, row, ref)) return undefined;
  const buf = scratch + 2048;
  const out = scratch + 400;
  const r = vt.fn('ghostty_grid_ref_hyperlink_uri')(ref, buf, 2048, out);
  if (r !== SUCCESS) return undefined;
  const n = vt.dv().getUint32(out, true);
  return n ? vt.decode(buf, n) : undefined;
}
