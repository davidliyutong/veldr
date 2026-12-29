// A search's parameters once checked, limits, and VS Code-style glob splitting.
import type { SearchParams } from '../protocol.ts';

/** The matches one search page returns unless the caller asks for another page size. */
export const DEFAULT_RESULTS = 500;
/** Files larger than this are skipped (4 MiB). */
export const MAX_FILE_SIZE = 4 << 20;
/** Bounds the files a search reads. */
export const MAX_FILES = 100_000;
/** Bounds a single matching line (256 KiB); longer matching lines are skipped
 * and counted in skippedLongLines. */
export const MAX_LINE = 256 << 10;
/** Maximum length of a line preview, in Unicode code points. */
export const MAX_PREVIEW = 250;
/** Bounds the include or exclude patterns of a search. */
const MAX_PATTERNS = 100;

export interface Query extends SearchParams {
  /** The directory searched, absolute and clean. */
  dir: string;
  includes: string[];
  excludes: string[];
  /** The most matches. */
  limit: number;
}

/** Splits comma-separated patterns (commas inside braces are alternatives
 * of a pattern), dropping blanks, a leading "./" and a trailing "/". */
export function splitGlobs(s = ''): string[] {
  const out: string[] = [];
  const add = (p: string) => {
    p = p.trim();
    if (p.startsWith('./')) p = p.slice(2);
    p = p.replace(/\/+$/, '');
    if (p !== '' && p !== '/' && out.length < MAX_PATTERNS) out.push(p);
  };
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '{') depth++;
    else if (c === '}' && depth > 0) depth--;
    else if (c === ',' && depth === 0) {
      add(s.slice(start, i));
      start = i + 1;
    }
  }
  add(s.slice(start));
  return out;
}
