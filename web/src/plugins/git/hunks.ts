// What a diff pane's hunk toolbar and its editor's menu act on (DiffPane.tsx):
// the selected lines of the side focused last, when they touch a change, or
// else the change the cursor is in.
import type { LineChange, LineRange, Side } from './patch';

/** A change's lines on one side; a change with none there (lines only the
 * other side has) is at the line it follows (at least the first). */
export function changeLines(c: LineChange, side: Side): LineRange {
  const start = side === 'modified' ? c.modifiedStartLineNumber : c.originalStartLineNumber;
  const end = side === 'modified' ? c.modifiedEndLineNumber : c.originalEndLineNumber;
  return end === 0 ? { startLine: Math.max(1, start), endLine: Math.max(1, start) } : { startLine: start, endLine: end };
}

const overlaps = (a: LineRange, b: LineRange) => a.startLine <= b.endLine && b.startLine <= a.endLine;

/** What the hunk toolbar acts on: the selected ranges (ranges, from their
 * first line), or one change (change); undefined when neither touches a
 * change. */
export type HunkTarget = { side: Side; line: number } & ({ ranges: true; change?: undefined } | { ranges: false; change: LineChange });

/** The target of a side whose selections are sel (empty: a cursor). */
export function hunkTarget(
  changes: readonly LineChange[],
  side: Side,
  sel: readonly { ranges: LineRange; empty: boolean }[],
): HunkTarget | undefined {
  if (!changes.length || !sel.length) return undefined;
  if (sel.some((s) => !s.empty)) {
    const lines = sel.filter((s) => !s.empty).map((s) => s.ranges);
    if (!changes.some((c) => lines.some((r) => overlaps(changeLines(c, side), r)))) return undefined;
    return { side, line: Math.min(...lines.map((r) => r.startLine)), ranges: true };
  }
  const line = sel[0].ranges.startLine;
  const change = changes.find((c) => overlaps(changeLines(c, side), { startLine: line, endLine: line }));
  return change ? { side, line: changeLines(change, side).startLine, ranges: false, change } : undefined;
}
