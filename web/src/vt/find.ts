// Find in a terminal (docs/features/26-web-terminals.md) and shared text
// match helpers: the bar's state shared by the find bar and the terminal it
// searches, plus case-sensitive / whole-word / regex query matching utilities.

import { create } from 'zustand';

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
  const flags = opts.caseSensitive ? 'g' : 'gi';
  let source = opts.regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (opts.wholeWord) source = `\\b(?:${source})\\b`;
  try {
    return { re: new RegExp(source, flags) };
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'invalid regex' };
  }
}

/** Finds all non-overlapping, non-empty matches of `query` in `text`. */
export function findTextMatches(text: string, query: string, opts: FindOptions = {}, maxMatches = 10_000): TextMatch[] {
  const compiled = compileFindQuery(query, opts);
  if (!compiled.re || !text) return [];
  const re = compiled.re;
  re.lastIndex = 0;
  const out: TextMatch[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (match[0].length === 0) {
      re.lastIndex += 1;
      if (re.lastIndex > text.length) break;
      continue;
    }
    out.push({ start: match.index, end: match.index + match[0].length });
    if (out.length >= maxMatches) break;
  }
  return out;
}

export interface FindState {
  /** The terminal find is open in. */
  m?: string;
  terminal?: string;
  query: string;
  caseSensitive: boolean;
  regex: boolean;
  total: number;
  /** The current match, 0 the newest. */
  selected?: number;
  /** Counts requests to put the keyboard in the bar. */
  focusSeq: number;
  /** Counts steps through the matches: older (1) or newer (-1) in step. */
  stepSeq: number;
  step: 1 | -1;
}

export const useFind = create<FindState>(() => ({
  query: '',
  caseSensitive: false,
  regex: false,
  total: 0,
  focusSeq: 0,
  stepSeq: 0,
  step: 1,
}));

/** Opens find in a terminal, with text as the query when given. */
export function openFind(m: string, terminal: string, text?: string) {
  useFind.setState((s) => ({
    m,
    terminal,
    query: text ?? s.query,
    focusSeq: s.focusSeq + 1,
    ...(s.m !== m || s.terminal !== terminal ? { total: 0, selected: undefined } : {}),
  }));
}

export function closeFind() {
  useFind.setState({ m: undefined, terminal: undefined, total: 0, selected: undefined });
}

export function setFindQuery(query: string) {
  useFind.setState({ query });
}

export function setFindOptions(opts: Partial<Pick<FindState, 'caseSensitive' | 'regex'>>) {
  useFind.setState(opts);
}

/** Goes to the next older (true) or newer match. */
export function findStep(older: boolean) {
  useFind.setState((s) => (s.terminal ? { stepSeq: s.stepSeq + 1, step: older ? 1 : -1 } : {}));
}

/** The terminal reports its matches. */
export function findResult(total: number, selected: number | undefined) {
  useFind.setState({ total, selected });
}
