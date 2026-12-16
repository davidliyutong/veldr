// The patch and its collapsed count use the same line comparison. Only the
// open view pays to materialize the trace and display lines.
import { countEdits, hunkRanges, lineEdits, patchLines as renderEdits, splitLines, type DiffLine } from '@workspace/text/diff';
export { splitLines, type DiffLine, type DiffOp } from '@workspace/text/diff';

export interface LineDiff {
  lines: DiffLine[];
  added: number;
  removed: number;
  /** The lines were compared one by one; false when what differs was too
   * long (MAX_DIFF_LINES), and the diff is its lines before, removed, and
   * after, added. */
  exact: boolean;
}

/** Only budget the changing middle. Beyond this, show a replacement. */
export const MAX_DIFF_LINES = 2000;

export function lineDiff(oldText: string | null | undefined, newText: string): LineDiff {
  const a = splitLines(oldText ?? '');
  const b = splitLines(newText);
  const { changes, exact } = lineEdits(a, b, 2 * MAX_DIFF_LINES, MAX_DIFF_LINES);
  let added = 0,
    removed = 0;
  for (const edit of changes) {
    added += edit.added;
    removed += edit.removed;
  }
  return { lines: renderEdits(a, b, changes), added, removed, exact };
}

export function diffStat(oldText: string | null | undefined, newText: string, cells: number) {
  return countEdits(splitLines(oldText ?? ''), splitLines(newText), MAX_DIFF_LINES, cells);
}

/** A line of a diff as drawn, or a run of unchanged lines left out. */
export type DiffRow = DiffLine | { op: 'skip'; count: number };

/** The changed lines with up to context unchanged lines around each run of
 * them; the other unchanged lines are runs left out. */
export function hunks(lines: readonly DiffLine[], context = 3): DiffRow[] {
  const out: DiffRow[] = [];
  let cursor = 0;
  for (const [start, end] of hunkRanges(lines, context)) {
    if (cursor < start) out.push({ op: 'skip', count: start - cursor });
    for (cursor = start; cursor < end; cursor++) out.push(lines[cursor]);
  }
  if (cursor && cursor < lines.length) out.push({ op: 'skip', count: lines.length - cursor });
  return out;
}

/** What a line of a patch is: added, removed, a hunk's header, a file's
 * header (or other lines about the patch) or context. */
export type PatchKind = 'add' | 'del' | 'hunk' | 'meta' | 'ctx';

export interface PatchLine {
  kind: PatchKind;
  text: string;
  /** The line's first character marks it (+, - or a space) rather than
   * being its text: a line of a hunk, or one apply_patch adds outside one. */
  marked: boolean;
  /** Where in the file after the change it is (from 1), for a line of a
   * hunk whose header numbers it: a removed line, where it was. */
  line?: number;
  /** The file of the header before it, when the patch names one. */
  path?: string;
}

export interface Patch {
  lines: PatchLine[];
  added: number;
  removed: number;
  /** The files it changes, in order. */
  paths: string[];
}

// A file's header in git's format ("diff --git", "--- a/x", "+++ b/x",
// "index", modes, renames) or in the agents' apply_patch format ("*** Begin
// Patch", "*** Update File: x").
const HEADER =
  /^(?:diff |index |--- |\+\+\+ |\*\*\* |new file|deleted file|old mode|new mode|similarity|dissimilarity|rename |copy |Binary files)/;
const FILE = /^(?:\+\+\+ (?:b\/)?|\*\*\* (?:Update|Add|Delete) File: |\*\*\* Move to: )(.+)$/;

const HUNK = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** A patch's lines by what they are. In a hunk (after "@@", for as many
 * lines as its header counts, or up to a header when it counts none) a line
 * is what its first character says; outside one, a header line is the
 * file's, and lines starting with + or - are a file's (apply_patch adds
 * files so). */
export function patchLines(text: string): Patch {
  const lines: PatchLine[] = [];
  const paths: string[] = [];
  let added = 0;
  let removed = 0;
  let inHunk = false;
  // The lines of each side the hunk has still; -1 when it does not say.
  let oldLeft = -1;
  let newLeft = -1;
  // The next line's number in the file after the change; 0 when unknown.
  let at = 0;
  let file: string | undefined;
  for (const line of splitLines(text)) {
    let kind: PatchKind;
    let marked = false;
    let num = 0;
    if (line.startsWith('@@')) {
      kind = 'hunk';
      inHunk = true;
      const m = HUNK.exec(line);
      oldLeft = m ? Number(m[1] ?? 1) : -1;
      newLeft = m ? Number(m[3] ?? 1) : -1;
      at = m ? Math.max(1, Number(m[2])) : 0;
    } else if (inHunk && (line[0] === '+' || line[0] === '-' || line[0] === ' ' || line === '')) {
      kind = line[0] === '+' ? 'add' : line[0] === '-' ? 'del' : 'ctx';
      marked = true;
      num = at;
      if (at && kind !== 'del') at++;
      if (oldLeft >= 0) {
        if (kind !== 'add') oldLeft--;
        if (kind !== 'del') newLeft--;
        if (oldLeft <= 0 && newLeft <= 0) inHunk = false;
      }
    } else if (line.startsWith('\\')) {
      kind = 'meta';
    } else if (HEADER.test(line)) {
      kind = 'meta';
      inHunk = false;
      at = 0;
      const named = FILE.exec(line)?.[1]?.trim();
      if (named && named !== '/dev/null') {
        file = named;
        if (!paths.includes(named)) paths.push(named);
      }
    } else if (line[0] === '+' || line[0] === '-') {
      kind = line[0] === '+' ? 'add' : 'del';
      marked = true;
    } else kind = 'ctx';
    if (kind === 'add') added++;
    else if (kind === 'del') removed++;
    lines.push(num ? { kind, text: line, marked, line: num, ...(file ? { path: file } : {}) } : { kind, text: line, marked });
  }
  return { lines, added, removed, paths };
}
