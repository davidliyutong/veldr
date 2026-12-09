// Colors code by the roles of its tokens (roles.ts) with Shiki's grammars
// (languages.ts). Shiki and each grammar load on first use, so the main
// bundle carries neither; regular expressions run in the browser's own
// engine, without a second WebAssembly module.

import type { HighlighterCore } from 'shiki/core';
import { langOf, type Lang } from './languages';
import { ROLE_THEME, roleOfColor, roleTheme, type Role } from './roles';

/** Text of one role (none: plain text). */
export interface Piece {
  text: string;
  role?: Role;
}

/** Code longer than this stays plain: tokenizing runs on the page's thread. */
export const MAX_HIGHLIGHT = 300_000;

/** A line longer than this is not tokenized (minified files). */
const MAX_LINE = 20_000;
/** The most time a line may take, in ms. */
const LINE_TIME = 500;

let core: Promise<HighlighterCore> | undefined;

function highlighter(): Promise<HighlighterCore> {
  core ??= (async () => {
    const [{ createHighlighterCore }, { createJavaScriptRegexEngine }] = await Promise.all([
      import('shiki/core'),
      import('shiki/engine/javascript'),
    ]);
    // A pattern the browser's engine cannot run is skipped, not an error:
    // the rest of the grammar still colors.
    return createHighlighterCore({ themes: [roleTheme], langs: [], engine: createJavaScriptRegexEngine({ forgiving: true }) });
  })().catch((e) => {
    core = undefined;
    throw e;
  });
  return core;
}

const grammars = new Map<string, Promise<HighlighterCore>>();

/** The highlighter with l's grammar loaded. */
function withLanguage(l: Lang): Promise<HighlighterCore> {
  let p = grammars.get(l.id);
  if (!p) {
    p = highlighter()
      .then(async (hl) => {
        await hl.loadLanguage(l.grammar);
        return hl;
      })
      .catch((e) => {
        grammars.delete(l.id);
        throw e;
      });
    grammars.set(l.id, p);
  }
  return p;
}

const nameOf = (l: Lang) => l.shiki ?? l.id;

function join(pieces: Piece[]): Piece[] {
  const out: Piece[] = [];
  for (const p of pieces) {
    const last = out[out.length - 1];
    if (last && last.role === p.role) last.text += p.text;
    else if (p.text) out.push({ ...p });
  }
  return out;
}

const MAX_HIGHLIGHT_CACHE = 256;
const MAX_CACHE_CODE = 100_000;
const highlightCache = new Map<string, Piece[][]>();

function getCached(lang: string, code: string): Piece[][] | undefined {
  const key = `${lang}\0${code}`;
  const hit = highlightCache.get(key);
  if (hit) {
    highlightCache.delete(key);
    highlightCache.set(key, hit);
  }
  return hit;
}

function putCached(lang: string, code: string, lines: Piece[][]) {
  if (code.length > MAX_CACHE_CODE) return;
  const key = `${lang}\0${code}`;
  if (highlightCache.has(key)) highlightCache.delete(key);
  else if (highlightCache.size >= MAX_HIGHLIGHT_CACHE) {
    const oldest = highlightCache.keys().next().value;
    if (oldest !== undefined) highlightCache.delete(oldest);
  }
  highlightCache.set(key, lines);
}

/** Synchronous cache lookup for previously highlighted code so remounted blocks
 * (e.g. virtualized chat messages) render highlighted on the very first frame. */
export function highlightCached(code: string, id: string | undefined): Piece[][] | undefined {
  const l = langOf(id);
  if (!l || code.length > MAX_HIGHLIGHT) return undefined;
  return getCached(l.id, code);
}

/** Code as lines of pieces by role, in the language of id (languages.ts).
 * Undefined for a language that is none of ours and for code too long to
 * color. */
export async function highlight(code: string, id: string | undefined): Promise<Piece[][] | undefined> {
  const l = langOf(id);
  if (!l || code.length > MAX_HIGHLIGHT) return undefined;
  const cached = getCached(l.id, code);
  if (cached) return cached;
  const hl = await withLanguage(l);
  const lines = hl.codeToTokensBase(code, {
    lang: nameOf(l),
    theme: ROLE_THEME,
    tokenizeMaxLineLength: MAX_LINE,
    tokenizeTimeLimit: LINE_TIME,
  });
  const result = lines.map((line) => join(line.map((t) => ({ text: t.content, role: roleOfColor(t.color) }))));
  putCached(l.id, code, result);
  return result;
}

/** A language's tokenizer line by line, for an editor that keeps a state
 * per line. */
export interface LineTokenizer<S = unknown> {
  initial: S;
  /** The roles of a line from the state its predecessor ended in: where
   * each run starts, and the state the line ends in. */
  line(text: string, state: S): { state: S; tokens: { start: number; role?: Role }[] };
  same(a: S, b: S): boolean;
}

const tokenizerPromises = new Map<string, Promise<LineTokenizer>>();
const resolvedTokenizers = new Map<string, LineTokenizer>();

/** The line tokenizer of the language of id; undefined when it is none of
 * ours. */
export async function lineTokenizer(id: string): Promise<LineTokenizer | undefined> {
  const l = langOf(id);
  if (!l) return undefined;
  const ready = resolvedTokenizers.get(l.id);
  if (ready) return ready;
  let pending = tokenizerPromises.get(l.id);
  if (!pending) {
    pending = (async () => {
      const [hl, { EncodedTokenMetadata, INITIAL }] = await Promise.all([withLanguage(l), import('shiki/textmate')]);
      const grammar = hl.getLanguage(nameOf(l));
      const roles = hl.setTheme(ROLE_THEME).colorMap.map(roleOfColor);
      type Stack = typeof INITIAL;
      const t: LineTokenizer<Stack> = {
        initial: INITIAL,
        line(text, state) {
          if (text.length >= MAX_LINE) return { state, tokens: [{ start: 0 }] };
          const r = grammar.tokenizeLine2(text, state, LINE_TIME);
          const tokens: { start: number; role?: Role }[] = [];
          for (let i = 0; i < r.tokens.length; i += 2) {
            const role = roles[EncodedTokenMetadata.getForeground(r.tokens[i + 1])];
            const last = tokens[tokens.length - 1];
            if (!last || last.role !== role) tokens.push({ start: r.tokens[i], role });
          }
          return { state: r.ruleStack, tokens };
        },
        same: (a, b) => a === b || a.equals(b),
      };
      const tok = t as LineTokenizer;
      resolvedTokenizers.set(l.id, tok);
      return tok;
    })().catch((e) => {
      tokenizerPromises.delete(l.id);
      throw e;
    });
    tokenizerPromises.set(l.id, pending);
  }
  return pending;
}

/** Per-line incremental Shiki tokenization state for streaming code blocks. */
export interface IncrementalHighlightState {
  readonly lang: string;
  readonly rawLines: string[];
  readonly states: unknown[];
  readonly lines: Piece[][];
}

function tokensToPieces(lineText: string, tokens: { start: number; role?: Role }[]): Piece[] {
  if (!lineText) return [];
  const pieces: Piece[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const start = tokens[i].start;
    const end = i + 1 < tokens.length ? tokens[i + 1].start : lineText.length;
    if (end > start) pieces.push({ text: lineText.slice(start, end), role: tokens[i].role });
  }
  return join(pieces);
}

function runIncremental(lang: string, code: string, tok: LineTokenizer, prev?: IncrementalHighlightState): IncrementalHighlightState {
  const rawLines = code.split(/\r?\n/);
  const canReuse = prev && prev.lang === lang;
  let prefix = 0;
  if (canReuse) {
    const limit = Math.min(prev.rawLines.length, rawLines.length);
    while (prefix < limit && prev.rawLines[prefix] === rawLines[prefix]) prefix++;
    if (prefix === rawLines.length && rawLines.length === prev.rawLines.length) return prev;
  }
  const lines: Piece[][] = canReuse ? prev.lines.slice(0, prefix) : [];
  const states: unknown[] = canReuse ? prev.states.slice(0, prefix) : [];
  let state = prefix > 0 ? states[prefix - 1] : tok.initial;
  for (let i = prefix; i < rawLines.length; i++) {
    const lineText = rawLines[i];
    if (canReuse && i < prev.rawLines.length && prev.rawLines[i] === lineText) {
      const prevIn = i > 0 ? prev.states[i - 1] : tok.initial;
      if (tok.same(state, prevIn)) {
        lines.push(prev.lines[i]);
        state = prev.states[i];
        states.push(state);
        continue;
      }
    }
    const r = tok.line(lineText, state);
    lines.push(tokensToPieces(lineText, r.tokens));
    state = r.state;
    states.push(state);
  }
  putCached(lang, code, lines);
  return { lang, rawLines, states, lines };
}

/** Synchronous incremental tokenization when the language's line tokenizer is
 * already loaded; returns undefined before the grammar has loaded. */
export function highlightIncrementalSync(
  code: string,
  id: string | undefined,
  prev?: IncrementalHighlightState,
): IncrementalHighlightState | undefined {
  const l = langOf(id);
  if (!l || code.length > MAX_HIGHLIGHT) return undefined;
  const tok = resolvedTokenizers.get(l.id);
  if (!tok) return undefined;
  return runIncremental(l.id, code, tok, prev);
}

/** Incrementally highlights code by reusing unchanged prefix lines and Shiki
 * rule stacks from `prev`, tokenizing only newly appended or edited lines. */
export async function highlightIncremental(
  code: string,
  id: string | undefined,
  prev?: IncrementalHighlightState,
): Promise<IncrementalHighlightState | undefined> {
  const l = langOf(id);
  if (!l || code.length > MAX_HIGHLIGHT) return undefined;
  const tok = await lineTokenizer(l.id);
  if (!tok) return undefined;
  return runIncremental(l.id, code, tok, prev);
}
