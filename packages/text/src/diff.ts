// No DOM or Node APIs. Editor gutters, AI reviews, chat and commit summaries
// must identify the same unchanged lines within their respective budgets.
export const MAX_EDITS = 2000;
export const MAX_DIFF_BYTES = 1 << 20;
export const MAX_DIFF_LINES = 20_000;
export const MAX_DIFF_LINE_LENGTH = 16_384;

export const splitLines = (s: string) => (s === '' ? [] : s.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n'));
export const hasBinaryNul = (s: string) => s.includes('\0');

/** Check the budgets before allocating lines. Count unpaired surrogates
 * like TextEncoder and a final line break like splitLines. */
export function inspectText(text: string, maxLines = MAX_DIFF_LINES, maxBytes = MAX_DIFF_BYTES) {
  let lines = text.length > 0 ? 1 : 0;
  if (text.length > maxBytes) return { kind: 'large', lines } as const;
  let start = 0;
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.codePointAt(i)!;
    if (c === 0) return { kind: 'binary', lines } as const;
    bytes += c <= 0x7f ? 1 : c <= 0x7ff ? 2 : c <= 0xffff ? 3 : 4;
    if (c > 0xffff) i++;
    if (c === 10 || c === 13) {
      if (c === 13 && text.charCodeAt(i + 1) === 10) {
        bytes++;
        i++;
      }
      start = i + 1;
      if (start < text.length) lines++;
    }
    if (bytes > maxBytes || lines > maxLines || i + 1 - start > MAX_DIFF_LINE_LENGTH) return { kind: 'large', lines } as const;
  }
  return { kind: 'text', lines } as const;
}

export const isDiffSafeText = (text: string) => inspectText(text).kind === 'text';

export interface Change {
  /** Zero-based offsets in the original and modified texts. */
  before: number;
  after: number;
  removed: number;
  added: number;
}

function middle(a: readonly string[], b: readonly string[]) {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - end - 1] === b[b.length - end - 1]) end++;
  return { start, removed: a.length - start - end, added: b.length - start - end };
}

// Myers' frontier after d edits, indexed by the number of deletions.
// There can be at most a.length deletions and b.length insertions. Keep
// only reachable diagonals. Counting edits alone needs no trace.
type Frontier = { first: number; x: Int32Array };
function fromInsertion(previous: Frontier, deleted: number) {
  const i = deleted - previous.first;
  return i === 0 || (i < previous.x.length && previous.x[i - 1] < previous.x[i]);
}

function distance(a: readonly string[], b: readonly string[], budget: number, trace?: Frontier[]) {
  const n = a.length;
  const m = b.length;
  if (Math.abs(n - m) > budget) return;
  let previous: Frontier = { first: 0, x: new Int32Array(1) };
  for (let d = 0; d <= Math.min(n + m, budget); d++) {
    const first = Math.max(0, d - m);
    const last = Math.min(d, n);
    const row = new Int32Array(last - first + 1);
    for (let deleted = first; deleted <= last; deleted++) {
      const i = deleted - previous.first;
      let x = fromInsertion(previous, deleted) ? previous.x[i] : previous.x[i - 1] + 1;
      let y = x + d - 2 * deleted;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      if (x >= n && y >= m) return d;
      row[deleted - first] = x;
    }
    previous = { first, x: row };
    trace?.push(previous);
  }
}

/** Walk the chosen edits backwards. Adjacent edits form one replacement. */
function edits(a: string[], b: string[], start: number, budget: number): Change[] | undefined {
  const trace: Frontier[] = [];
  const d = distance(a, b, budget, trace);
  if (d === undefined) return;
  let deleted = (a.length - b.length + d) / 2;
  const changes: Change[] = [];
  for (let step = d; step > 0; step--) {
    const previous = trace[step - 1];
    const insert = fromInsertion(previous, deleted);
    if (!insert) deleted--;
    const before = start + previous.x[deleted - previous.first];
    const after = before + step - 1 - 2 * deleted;
    const next = changes.at(-1);
    const removed = insert ? 0 : 1;
    const added = insert ? 1 : 0;
    if (next && before + removed === next.before && after + added === next.after) {
      next.before = before;
      next.after = after;
      next.removed += removed;
      next.added += added;
    } else changes.push({ before, after, removed, added });
  }
  return changes.reverse();
}

/** Past the budget, keep the common ends and replace the middle once. */
export function lineEdits(a: string[], b: string[], maxEdits = MAX_EDITS, maxLines = MAX_DIFF_LINES) {
  const { start, removed, added } = middle(a, b);
  if (!removed && !added) return { changes: [], exact: true };
  if (removed <= maxLines && added <= maxLines) {
    const changes = edits(a.slice(start, start + removed), b.slice(start, start + added), start, maxEdits);
    if (changes) return { changes, exact: true };
  }
  return { changes: [{ before: start, after: start, removed, added }], exact: false };
}

/** Collapsed tools should never pay to build the full patch. */
export function countEdits(a: string[], b: string[], maxLines: number, cells: number) {
  const { start, removed, added } = middle(a, b);
  if (!removed || !added || removed > maxLines || added > maxLines) return { removed, added };
  if (removed * added > cells) return;
  const d = distance(a.slice(start, start + removed), b.slice(start, start + added), removed + added)!;
  const same = (removed + added - d) / 2;
  return { removed: removed - same, added: added - same };
}

export type DiffOp = ' ' | '+' | '-';
export interface DiffLine {
  op: DiffOp;
  text: string;
}

/** Unified patches show removed lines before replacements. */
export function patchLines(a: string[], b: string[], changes: Change[]) {
  const lines: DiffLine[] = [];
  let old = 0;
  for (const change of changes) {
    while (old < change.before) lines.push({ op: ' ', text: a[old++] });
    for (let i = 0; i < change.removed; i++) lines.push({ op: '-', text: a[old++] });
    for (let i = 0; i < change.added; i++) lines.push({ op: '+', text: b[change.after + i] });
  }
  while (old < a.length) lines.push({ op: ' ', text: a[old++] });
  return lines;
}

/** Half-open ranges in the patch, with overlapping context merged. */
export function hunkRanges(lines: readonly DiffLine[], context: number) {
  const ranges: Array<[number, number]> = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].op === ' ') continue;
    const start = Math.max(0, i - context);
    const end = Math.min(lines.length, i + context + 1);
    const prev = ranges.at(-1);
    if (prev && start <= prev[1]) prev[1] = end;
    else ranges.push([start, end]);
  }
  return ranges;
}
