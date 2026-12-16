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

/** Compiles a find query with optional case-sensitivity, whole-word, and
 * regular-expression matching. Returns `{ error }` for an invalid regex. */
export function compileFindQuery(query: string, opts: FindOptions = {}): CompiledFind {
  if (!query) return {};
  const flags = (opts.caseSensitive ? 'g' : 'gi') + (opts.wholeWord ? 'u' : '');
  let source = opts.regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (opts.wholeWord) {
    const word = String.raw`[\p{L}\p{M}\p{N}\p{Pc}]`;
    source = `(?<!${word})(?:${source})(?!${word})`;
  }
  try {
    return { re: new RegExp(source, flags) };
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
