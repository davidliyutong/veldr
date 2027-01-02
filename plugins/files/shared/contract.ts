/** Per machine, the page requests watches for this many paths and polls the rest. */
export const MAX_PUSHED = 256;
export const MAX_STAT = 200;

/** The names hidden by default, as VS Code's files.exclude: version control
 * folders and the systems' folder files. */
export const DEFAULT_EXCLUDE = ['.git', '.svn', '.hg', 'CVS', '.DS_Store', 'Thumbs.db'];

/** At most this many patterns, of at most MAX_PATTERN bytes. */
export const MAX_PATTERNS = 100;
export const MAX_PATTERN = 200;

// A glob is a sequence of single-code-point tests separated by wildcards.
// The tree and the machine both compare the same, unnormalized basename.
type Term = '*' | ((c: string) => boolean);
const utf8 = new TextEncoder();
const basenamePattern = (p: string) => (p.startsWith('**/') ? p.slice(3) : p);

function parse(pattern: string): Term[] | undefined {
  const chars = [...pattern];
  const terms: Term[] = [];
  let i = 0;
  const member = () => {
    const c = chars[i++];
    if (c === '-' || c === ']') return;
    return c === '\\' ? chars[i++] : c;
  };
  while (i < chars.length) {
    const c = chars[i++];
    if (c === '*') {
      if (terms.at(-1) !== '*') terms.push('*');
    } else if (c === '?') terms.push(() => true);
    else if (c === '[') {
      const negate = chars[i] === '!' || chars[i] === '^';
      if (negate) i++;
      const ranges: [number, number][] = [];
      while (i < chars.length && chars[i] !== ']') {
        const lo = member()?.codePointAt(0);
        if (lo === undefined) return;
        let hi = lo;
        if (chars[i] === '-') {
          i++;
          const end = member()?.codePointAt(0);
          if (end === undefined || end < lo) return;
          hi = end;
        }
        ranges.push([lo, hi]);
      }
      if (!ranges.length || chars[i++] !== ']') return;
      terms.push((value) => {
        const point = value.codePointAt(0)!;
        return ranges.some(([lo, hi]) => lo <= point && point <= hi) !== negate;
      });
    } else {
      const literal = c === '\\' ? chars[i++] : c;
      if (literal === undefined) return;
      terms.push((value) => value === literal);
    }
  }
  return terms;
}

export function wellFormed(pattern: string) {
  return parse(pattern) !== undefined;
}

/** Why patterns are not names to exclude, or undefined: at most 100, each
 * of 1 to 200 bytes, without "/" but after a leading "**" (VS Code's form,
 * which matches a name in any folder too), well-formed globs
 * (wellFormed). */
export function excludeProblem(patterns: string[]): string | undefined {
  if (patterns.length > MAX_PATTERNS) return `at most ${MAX_PATTERNS} patterns`;
  for (const p of patterns) {
    const name = basenamePattern(p);
    if (name === '' || utf8.encode(p).length > MAX_PATTERN) return `a pattern is 1 to ${MAX_PATTERN} bytes`;
    if (name.includes('/')) return 'patterns match names, without /';
    if (!wellFormed(name)) return `not a pattern: ${p}`;
  }
  return undefined;
}

// The latest star can absorb any extra input. Revisiting earlier stars
// would try equivalent partitions of the same prefix. Each retry advances
// by a code point and examines at most the bounded pattern length.
function matches(terms: Term[], name: string[]) {
  let at = 0,
    next = 0,
    star = -1,
    resume = 0;
  while (at < name.length) {
    const term = terms[next];
    if (term === '*') {
      star = next++;
      resume = at;
    } else if (term?.(name[at]!)) {
      next++;
      at++;
    } else if (star >= 0) {
      next = star + 1;
      at = ++resume;
    } else return false;
  }
  return next === terms.length || (next === terms.length - 1 && terms[next] === '*');
}

export function compileExclude(patterns: readonly string[]): (name: string) => boolean {
  const literals = new Set<string>();
  const globs: Term[][] = [];
  for (const pattern of patterns) {
    const p = basenamePattern(pattern);
    if (!p || p.includes('/') || utf8.encode(pattern).length > MAX_PATTERN) continue;
    if (!/[?*\\[]/.test(p)) literals.add(p);
    else {
      const terms = parse(p);
      if (terms) globs.push(terms);
    }
  }
  return (name) => {
    if (literals.has(name)) return true;
    if (!globs.length) return false;
    const chars = [...name];
    return globs.some((terms) => matches(terms, chars));
  };
}

/** The most memory a filter may take, on the machine for its walk and in the
 * window for what it found. */
export const MAX_FILTER_BYTES = 200 << 20;

/** A file or folder the explorer's filter found. */
export interface FilterMatch {
  path: string;
  is_dir?: boolean;
}

/** Why a filter ended: everything was searched, it took too long, it would
 * hold too much memory, or the ignore files hold too many rules to tell what
 * they name. */
export const FILTER_ENDS = ['done', 'timeout', 'memory', 'rules'] as const;
export type FilterEnd = (typeof FILTER_ENDS)[number];

/** A line of a filter's answer: more matches, or its end. */
export type FilterEvent = { matches: FilterMatch[] } | { end: FilterEnd };
