// Files whose lines end in more than one way (LF and CRLF, or a lone CR).
// Monaco gives a model one kind of line ending: text shown in an editor or
// a diff comes back with every line ending alike, so saving it would
// rewrite every ending of such a file, and patches made of it would not
// match the file's lines. The setting git.mixedLineEndings says what the
// file explorer's editor and Git's diffs do with such a file: keep each
// line's own ending (restoreEols: the endings of the text as loaded come
// back after a line diff of it against the edited text; new lines take a
// neighbour's), unify them as Monaco does, or open it read-only.

import { diffSequences, type Hunk } from './sequenceDiff';
import { useSettings, settingValue } from './settings';

export type Eol = '\n' | '\r\n' | '\r' | '';

export type MixedLineEndings = 'keep' | 'unify' | 'readOnly';

/** The setting (plugins/git). */
export const MIXED_LINE_ENDINGS = 'git.mixedLineEndings';

const asMode = (v: unknown): MixedLineEndings => (v === 'unify' || v === 'readOnly' ? v : 'keep');

/** The setting's value now. */
export function mixedLineEndings(): MixedLineEndings {
  return asMode(settingValue(MIXED_LINE_ENDINGS));
}

/** The setting's value, followed. */
export function useMixedLineEndings(): MixedLineEndings {
  return asMode(useSettings((s) => s.values[MIXED_LINE_ENDINGS]?.value));
}

export interface SplitText {
  /** The lines without their endings. */
  lines: string[];
  /** Each line's ending; the last line's is ''. */
  eols: Eol[];
}

/** Lines as Monaco reads them: ended by CRLF, LF or a lone CR. Text that
 * ends with an ending has an empty last line. */
export function splitLines(s: string): SplitText {
  const lines: string[] = [];
  const eols: Eol[] = [];
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 10) {
      lines.push(s.slice(start, i));
      eols.push('\n');
      start = i + 1;
    } else if (c === 13) {
      lines.push(s.slice(start, i));
      if (s.charCodeAt(i + 1) === 10) {
        eols.push('\r\n');
        i++;
      } else eols.push('\r');
      start = i + 1;
    }
  }
  lines.push(s.slice(start));
  eols.push('');
  return { lines, eols };
}

/** How many lines end each way. */
export function eolCounts(s: string): { lf: number; crlf: number; cr: number } {
  const n = { lf: 0, crlf: 0, cr: 0 };
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 10) n.lf++;
    else if (c === 13) {
      if (s.charCodeAt(i + 1) === 10) {
        n.crlf++;
        i++;
      } else n.cr++;
    }
  }
  return n;
}

/** Whether lines of s end in more than one way. */
export function isMixed(s: string): boolean {
  const n = eolCounts(s);
  return (n.lf > 0 ? 1 : 0) + (n.crlf > 0 ? 1 : 0) + (n.cr > 0 ? 1 : 0) > 1;
}

/** Whether s has a CR that is not before an LF: a line break for Monaco,
 * none for git, whose lines end with LF. */
export function hasLoneCR(s: string): boolean {
  return eolCounts(s).cr > 0;
}

/** The ending most lines of s have (LF when it has none). */
export function dominantEol(s: string): Eol {
  const n = eolCounts(s);
  if (n.crlf > n.lf && n.crlf >= n.cr) return '\r\n';
  if (n.cr > n.lf && n.cr > n.crlf) return '\r';
  return '\n';
}

/** The ending Monaco gives every line of a model of s: CRLF when more
 * than half the endings have a CR, else LF. */
export function unifiedEol(s: string): '\n' | '\r\n' {
  const n = eolCounts(s);
  return n.cr + n.crlf > (n.cr + n.crlf + n.lf) / 2 ? '\r\n' : '\n';
}

/** An ending's name (LF, CRLF, CR). */
export const eolName = (e: Eol) => (e === '\r\n' ? 'CRLF' : e === '\r' ? 'CR' : 'LF');

/**
 * The edited text (as Monaco gives it back, with one kind of ending) with
 * the endings of the original's lines where they were kept: a line diff
 * of the original against the edited text pairs their equal lines, and a
 * changed line takes the ending of the line it replaced; a new line takes
 * the ending of the line before it (else of the line after the change,
 * else the original's most common). A last line without an ending stays
 * without one. Text that does not mix endings comes back as edited.
 */
export function restoreEols(original: string, edited: string): string {
  if (!isMixed(original)) return edited;
  const o = splitLines(original);
  const e = splitLines(edited);
  const fallback = dominantEol(original);
  const out: Eol[] = new Array(e.lines.length);
  // The ending of an edited line: none for the last one without; else
  // its own from the original, else a neighbour's.
  const pick = (j: number, own: Eol, next: Eol): Eol => {
    if (e.eols[j] === '') return '';
    if (own) return own;
    const before = j > 0 ? out[j - 1] : '';
    return before || next || fallback;
  };
  let i = 0;
  let j = 0;
  for (const [a0, a1, b0, b1] of [
    ...diffSequences(o.lines, e.lines),
    [o.lines.length, o.lines.length, e.lines.length, e.lines.length] as Hunk,
  ]) {
    // Equal lines before the change.
    for (; j < b0; i++, j++) out[j] = pick(j, o.eols[i], o.eols[a0] ?? '');
    for (let k = 0; b0 + k < b1; k++) out[b0 + k] = pick(b0 + k, a0 + k < a1 ? o.eols[a0 + k] : '', o.eols[a1] ?? '');
    i = a1;
    j = b1;
  }
  let s = '';
  for (let k = 0; k < e.lines.length; k++) s += e.lines[k] + out[k];
  return s;
}
