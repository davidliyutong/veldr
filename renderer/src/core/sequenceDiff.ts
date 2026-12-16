/** The most edits a sequence diff looks for before it takes the rest as one
 * change (its time and memory grow with their square). */
const MAX_EDITS = 1000;

/** A run of tokens that differ: a[a0, a1) became b[b0, b1). */
export type Hunk = [a0: number, a1: number, b0: number, b1: number];

/** The runs of tokens that differ between a and b (Myers' diff, after the
 * tokens both start and end with); past maxEdits, what is between the
 * common start and end is one run. */
export function diffSequences(a: readonly string[], b: readonly string[], maxEdits = MAX_EDITS): Hunk[] {
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let ea = a.length;
  let eb = b.length;
  while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) {
    ea--;
    eb--;
  }
  if (s === ea && s === eb) return [];
  if (s === ea || s === eb) return [[s, ea, s, eb]];
  const matches = myers(a.slice(s, ea), b.slice(s, eb), maxEdits);
  if (!matches) return [[s, ea, s, eb]];
  const out: Hunk[] = [];
  let i = 0;
  let j = 0;
  for (const [x, y] of [...matches, [ea - s, eb - s] as [number, number]]) {
    if (x > i || y > j) out.push([s + i, s + x, s + j, s + y]);
    i = x + 1;
    j = y + 1;
  }
  return out;
}

/** The pairs of equal tokens of Myers' shortest edit script, in order;
 * undefined when it needs more than maxEdits edits. */
function myers(a: readonly string[], b: readonly string[], maxEdits: number): Array<[number, number]> | undefined {
  const n = a.length;
  const m = b.length;
  const max = Math.min(n + m, maxEdits);
  const off = max + 1;
  const v = new Int32Array(2 * max + 3);
  // trace[d]: v[-d..d] after step d.
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= max && found < 0; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
    trace.push(v.slice(off - d, off + d + 1));
  }
  if (found < 0) return undefined;
  const pairs: Array<[number, number]> = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const prev = trace[d - 1];
    const at = (k: number) => prev[k + d - 1];
    const k = x - y;
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
    const pk = down ? k + 1 : k - 1;
    const px = at(pk);
    const py = px - pk;
    // After the edit, the snake to (x, y) is equal tokens.
    const sx = down ? px : px + 1;
    const sy = down ? py + 1 : py;
    while (x > sx && y > sy) pairs.push([--x, --y]);
    x = px;
    y = py;
  }
  while (x > 0 && y > 0) pairs.push([--x, --y]);
  return pairs.reverse();
}
