export interface FindOptions {
  caseSensitive?: boolean;
  wholeWord?: boolean;
  regex?: boolean;
}

export interface TextMatch {
  start: number;
  end: number;
}

export interface CompiledFind {
  re?: RegExp;
  error?: string;
}

export interface FindSource {
  source?: string;
  error?: string;
}

/** Unicode word character class aligned with UAX #18 Annex C (`\w` in Rust regex / ripgrep):
 * alphabetic characters, combining marks, decimal digits, connector punctuation
 * (including `_`), and join controls (ZWNJ/ZWJ). */
export const FIND_WORD_CHAR = String.raw`[\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\p{Join_Control}]`;

/** Escapes a literal query for use inside a JavaScript `/u` regular expression. */
export function escapeFindLiteral(query: string): string {
  return query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Builds a `/u`-compatible regular expression source for `query` and `opts`,
 * validating regex queries standalone before applying whole-word boundaries so
 * unbalanced syntax can never be masked by the boundary wrapper. */
export function buildFindSource(query: string, opts: FindOptions = {}): FindSource {
  if (!query) return {};
  const flags = opts.caseSensitive ? 'gmu' : 'gimu';
  if (opts.regex) {
    try {
      new RegExp(query, flags);
    } catch (e) {
      return { error: e instanceof Error ? e.message : 'invalid regex' };
    }
  }
  const body = opts.regex ? query : escapeFindLiteral(query);
  const source = opts.wholeWord ? `(?<!${FIND_WORD_CHAR})(?:${body})(?!${FIND_WORD_CHAR})` : body;
  return { source };
}

/** Compiles a find query with optional case-sensitivity, whole-word, and
 * regular-expression matching. Returns `{ error }` for an invalid regex. */
export function compileFindQuery(query: string, opts: FindOptions = {}): CompiledFind {
  const built = buildFindSource(query, opts);
  if (!built.source) return built.error ? { error: built.error } : {};
  const flags = opts.caseSensitive ? 'gmu' : 'gimu';
  try {
    return { re: new RegExp(built.source, flags) };
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'invalid regex' };
  }
}

/** Finds all non-overlapping, non-empty matches of `query` in `text`. */
export function findTextMatches(text: string, query: string, opts: FindOptions = {}, maxMatches = 10_000): TextMatch[] {
  const compiled = compileFindQuery(query, opts);
  return compiled.re ? matchRanges(text, compiled.re, maxMatches) : [];
}

/** A compiled query can be reused for every text node in one document. */
export function matchRanges(text: string, re: RegExp, maxMatches: number): TextMatch[] {
  if (!text || maxMatches <= 0) return [];
  if (!re.global) throw Error('expected a global find expression');
  re.lastIndex = 0;
  const out: TextMatch[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (match[0].length === 0) {
      re.lastIndex += re.unicode && (text.codePointAt(re.lastIndex) ?? 0) > 0xffff ? 2 : 1;
      if (re.lastIndex > text.length) break;
      continue;
    }
    out.push({ start: match.index, end: match.index + match[0].length });
    if (out.length >= maxMatches) break;
  }
  return out;
}
