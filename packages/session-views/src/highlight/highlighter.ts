// Colors code by the roles of its tokens (roles.ts) with Shiki's grammars
// (languages.ts). Shiki and each grammar load on first use, so the main
// bundle carries neither; regular expressions run in the browser's own
// engine, without a second WebAssembly module.

import { LRUCache } from 'lru-cache';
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

const MAX_CACHE_CODE = 100_000;
/** Hard byte ceiling for the settled syntax-highlight LRU cache. */
export const HIGHLIGHT_CACHE_MAX_BYTES = 8 << 20;
/** Maximum cold code block length highlighted synchronously on mount. */
export const COLD_SYNC_MAX_CHARS = 4_000;
/** Maximum newly added lines highlighted synchronously when extending an incremental state. */
export const INCREMENTAL_SYNC_MAX_NEW_LINES = 40;
/** Per-slice main-thread budget (ms) for async cold large Shiki tokenization. */
const SLICE_BUDGET_MS = 4;

function highlightEntryBytes(lines: Piece[][], key: string): number {
  let bytes = key.length * 2 + 64;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    bytes += 64;
    for (let j = 0; j < line.length; j++) {
      bytes += 48 + line[j].text.length * 2;
    }
  }
  return Math.max(1, bytes);
}

const highlightCache = new LRUCache<string, Piece[][]>({
  max: 256,
  maxSize: HIGHLIGHT_CACHE_MAX_BYTES,
  sizeCalculation: highlightEntryBytes,
});
/** Separate handoff cache for live streaming `<Code>` incremental state so
 * fence-close / cross-block remounts adopt prior Shiki rule stacks without
 * writing transient prefixes into `highlightCache`. */
const streamingHandoffCache = new LRUCache<string, IncrementalHighlightState>({
  max: 16,
});
const highlightKey = (lang: string, code: string) => `${lang}\0${code}`;

function putCached(lang: string, code: string, lines: Piece[][]) {
  if (code.length <= MAX_CACHE_CODE) highlightCache.set(highlightKey(lang, code), lines);
}

/** Stashes a live `<Code>` block's incremental Shiki state into the separate
 * handoff cache (replacing any previous transient key for that block). */
export function stashStreamingHandoff(
  code: string,
  id: string | undefined,
  state: IncrementalHighlightState,
  prevCode?: string,
  prevLang?: string,
): void {
  const l = langOf(id);
  if (!l || code.length > MAX_HIGHLIGHT || state.lang !== l.id) return;
  const prevId = prevLang !== undefined ? langOf(prevLang)?.id : l.id;
  if (prevId && prevCode !== undefined && (prevId !== l.id || prevCode !== code)) {
    streamingHandoffCache.delete(highlightKey(prevId, prevCode));
  }
  streamingHandoffCache.set(highlightKey(l.id, code), state);
}

/** Looks up a matching or prefix-compatible incremental Shiki state from the
 * streaming handoff cache so remounted blocks adopt prior line stacks. */
export function lookupStreamingHandoff(code: string, id: string | undefined): IncrementalHighlightState | undefined {
  const l = langOf(id);
  if (!l || code.length > MAX_HIGHLIGHT) return undefined;
  const exact = streamingHandoffCache.get(highlightKey(l.id, code));
  if (exact) return exact;
  if (streamingHandoffCache.size === 0) return undefined;
  let best: IncrementalHighlightState | undefined;
  let bestPrefix = 0;
  let rawLines: string[] | undefined;
  for (const entry of streamingHandoffCache.values()) {
    if (entry.lang !== l.id || entry.rawLines.length === 0) continue;
    const first = entry.rawLines[0];
    if (first.length > 0 ? !code.startsWith(first) : code.length > 0 && code[0] !== '\n' && code[0] !== '\r') continue;
    rawLines ??= code.split(/\r?\n/);
    const limit = Math.min(entry.rawLines.length, rawLines.length);
    let prefix = 0;
    while (prefix < limit && entry.rawLines[prefix] === rawLines[prefix]) prefix++;
    if (prefix > bestPrefix && prefix >= entry.rawLines.length - 1) {
      best = entry;
      bestPrefix = prefix;
    }
  }
  return best;
}

/** Returns how many lines would need tokenizing to highlight `code` starting
 * from `prev` (or `Infinity` when `prev` is absent or for another language). */
export function countIncrementalNewLines(code: string, id: string | undefined, prev?: IncrementalHighlightState): number {
  const l = langOf(id);
  if (!l || !prev || prev.lang !== l.id) return Infinity;
  const rawLines = code.split(/\r?\n/);
  const limit = Math.min(prev.rawLines.length, rawLines.length);
  let prefix = 0;
  while (prefix < limit && prev.rawLines[prefix] === rawLines[prefix]) prefix++;
  return rawLines.length - prefix;
}

/** Synchronous cache lookup for previously highlighted code so remounted blocks
 * (e.g. virtualized chat messages) render highlighted on the very first frame. */
export function highlightCached(code: string, id: string | undefined): Piece[][] | undefined {
  const l = langOf(id);
  if (!l || code.length > MAX_HIGHLIGHT) return undefined;
  return highlightCache.get(highlightKey(l.id, code));
}

/** Code as lines of pieces by role, in the language of id (languages.ts).
 * Undefined for a language that is none of ours and for code too long to
 * color. */
export async function highlight(code: string, id: string | undefined): Promise<Piece[][] | undefined> {
  const l = langOf(id);
  if (!l || code.length > MAX_HIGHLIGHT) return undefined;
  const cached = highlightCache.get(highlightKey(l.id, code));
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

type Tokenizer = { kind: 'loading'; pending: Promise<LineTokenizer> } | { kind: 'ready'; value: LineTokenizer };
const tokenizers = new Map<string, Tokenizer>();

export async function lineTokenizer(id: string): Promise<LineTokenizer | undefined> {
  const l = langOf(id);
  if (!l) return;
  const current = tokenizers.get(l.id);
  if (current) return current.kind === 'ready' ? current.value : current.pending;
  const pending = loadTokenizer(l);
  tokenizers.set(l.id, { kind: 'loading', pending });
  try {
    const value = await pending;
    tokenizers.set(l.id, { kind: 'ready', value });
    return value;
  } catch (error) {
    tokenizers.delete(l.id);
    throw error;
  }
}

async function loadTokenizer(l: Lang): Promise<LineTokenizer> {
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
  return t as LineTokenizer;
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

/** Options for incremental highlighting calls. */
export interface HighlightIncrementalOptions {
  /** Whether to write the highlighted lines into the shared LRU cache
   * (default true). Pass false for live streaming prefixes so transient
   * snapshots do not evict settled blocks across the app. */
  cache?: boolean;
}

function runIncremental(
  lang: string,
  code: string,
  tok: LineTokenizer,
  prev?: IncrementalHighlightState,
  cache = true,
): IncrementalHighlightState {
  const rawLines = code.split(/\r?\n/);
  const canReuse = prev && prev.lang === lang;
  let prefix = 0;
  if (canReuse) {
    const limit = Math.min(prev.rawLines.length, rawLines.length);
    while (prefix < limit && prev.rawLines[prefix] === rawLines[prefix]) prefix++;
    if (prefix === rawLines.length && rawLines.length === prev.rawLines.length) {
      if (cache) putCached(lang, code, prev.lines);
      return prev;
    }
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
  if (cache) putCached(lang, code, lines);
  return { lang, rawLines, states, lines };
}

/** Synchronous incremental tokenization when the language's line tokenizer is
 * already loaded; returns undefined before the grammar has loaded. */
export function highlightIncrementalSync(
  code: string,
  id: string | undefined,
  prev?: IncrementalHighlightState,
  options?: HighlightIncrementalOptions,
): IncrementalHighlightState | undefined {
  const l = langOf(id);
  if (!l || code.length > MAX_HIGHLIGHT) return undefined;
  const tokenizer = tokenizers.get(l.id);
  if (tokenizer?.kind !== 'ready') return;
  return runIncremental(l.id, code, tokenizer.value, prev, options?.cache ?? true);
}

/** Incrementally highlights code by reusing unchanged prefix lines and Shiki
 * rule stacks from `prev`, tokenizing only newly appended or edited lines. */
export async function highlightIncremental(
  code: string,
  id: string | undefined,
  prev?: IncrementalHighlightState,
  options?: HighlightIncrementalOptions,
): Promise<IncrementalHighlightState | undefined> {
  const l = langOf(id);
  if (!l || code.length > MAX_HIGHLIGHT) return undefined;
  const tok = await lineTokenizer(l.id);
  if (!tok) return undefined;
  return runIncremental(l.id, code, tok, prev, options?.cache ?? true);
}

interface SliceJob {
  readonly lang: string;
  readonly code: string;
  readonly tok: LineTokenizer;
  readonly rawLines: string[];
  readonly lines: Piece[][];
  readonly states: unknown[];
  readonly canReuse: boolean;
  readonly prev?: IncrementalHighlightState;
  readonly cache: boolean;
  state: unknown;
  index: number;
  aborted: boolean;
  readonly onDone: (res: IncrementalHighlightState) => void;
}

const sliceQueue: SliceJob[] = [];
let sliceScheduled = false;
let sliceChannel: MessageChannel | undefined;

function closeSliceChannelIfIdle() {
  if (sliceQueue.length === 0 && !sliceScheduled && sliceChannel) {
    sliceChannel.port1.onmessage = null;
    sliceChannel.port1.close();
    sliceChannel.port2.close();
    sliceChannel = undefined;
  }
}

function scheduleSliceDrain() {
  if (sliceScheduled) return;
  sliceScheduled = true;
  if (typeof MessageChannel !== 'undefined') {
    if (!sliceChannel) {
      sliceChannel = new MessageChannel();
      sliceChannel.port1.onmessage = () => drainSliceQueue();
      (sliceChannel.port1 as { unref?: () => void }).unref?.();
      (sliceChannel.port2 as { unref?: () => void }).unref?.();
    }
    sliceChannel.port2.postMessage(undefined);
    return;
  }
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => drainSliceQueue());
  } else {
    setTimeout(drainSliceQueue, 0);
  }
}

function drainSliceQueue() {
  sliceScheduled = false;
  const deadline = performance.now() + SLICE_BUDGET_MS;
  while (sliceQueue.length > 0) {
    const job = sliceQueue[0];
    if (job.aborted) {
      sliceQueue.shift();
      continue;
    }
    while (job.index < job.rawLines.length) {
      if (job.aborted) break;
      const i = job.index;
      const lineText = job.rawLines[i];
      if (job.canReuse && job.prev && i < job.prev.rawLines.length && job.prev.rawLines[i] === lineText) {
        const prevIn = i > 0 ? job.prev.states[i - 1] : job.tok.initial;
        if (job.tok.same(job.state, prevIn)) {
          job.lines.push(job.prev.lines[i]);
          job.state = job.prev.states[i];
          job.states.push(job.state);
          job.index++;
          if (performance.now() >= deadline) break;
          continue;
        }
      }
      const r = job.tok.line(lineText, job.state);
      job.lines.push(tokensToPieces(lineText, r.tokens));
      job.state = r.state;
      job.states.push(job.state);
      job.index++;
      if (performance.now() >= deadline) break;
    }
    if (job.aborted) {
      sliceQueue.shift();
      continue;
    }
    if (job.index >= job.rawLines.length) {
      sliceQueue.shift();
      const result: IncrementalHighlightState = {
        lang: job.lang,
        rawLines: job.rawLines,
        states: job.states,
        lines: job.lines,
      };
      if (job.cache) putCached(job.lang, job.code, result.lines);
      job.onDone(result);
    }
    if (performance.now() >= deadline) break;
  }
  if (sliceQueue.length > 0) scheduleSliceDrain();
  else closeSliceChannelIfIdle();
}

/** Schedules large cold or heavy incremental tokenization across 4ms
 * main-thread slices, returning a synchronous abort function for unmount /
 * scroll-away cleanup. */
export function scheduleHighlightSliced(
  code: string,
  id: string | undefined,
  prev: IncrementalHighlightState | undefined,
  options: HighlightIncrementalOptions | undefined,
  onDone: (res: IncrementalHighlightState | undefined) => void,
): () => void {
  const l = langOf(id);
  if (!l || code.length > MAX_HIGHLIGHT) return () => {};
  const cache = options?.cache ?? true;
  let aborted = false;
  let job: SliceJob | undefined;

  const enqueue = (tok: LineTokenizer) => {
    if (aborted) return;
    const rawLines = code.split(/\r?\n/);
    const canReuse = Boolean(prev && prev.lang === l.id);
    let prefix = 0;
    if (canReuse && prev) {
      const limit = Math.min(prev.rawLines.length, rawLines.length);
      while (prefix < limit && prev.rawLines[prefix] === rawLines[prefix]) prefix++;
      if (prefix === rawLines.length && rawLines.length === prev.rawLines.length) {
        if (cache) putCached(l.id, code, prev.lines);
        onDone(prev);
        return;
      }
    }
    const lines: Piece[][] = canReuse && prev ? prev.lines.slice(0, prefix) : [];
    const states: unknown[] = canReuse && prev ? prev.states.slice(0, prefix) : [];
    const state = prefix > 0 ? states[prefix - 1] : tok.initial;
    job = {
      lang: l.id,
      code,
      tok,
      rawLines,
      lines,
      states,
      canReuse,
      prev,
      cache,
      state,
      index: prefix,
      aborted: false,
      onDone,
    };
    sliceQueue.push(job);
    scheduleSliceDrain();
  };

  const ready = tokenizers.get(l.id);
  if (ready?.kind === 'ready') {
    enqueue(ready.value);
  } else {
    void lineTokenizer(l.id).then(
      (tok) => {
        if (aborted) return;
        if (!tok) {
          onDone(undefined);
          return;
        }
        enqueue(tok);
      },
      () => {},
    );
  }

  return () => {
    aborted = true;
    if (job) {
      job.aborted = true;
      const idx = sliceQueue.indexOf(job);
      if (idx >= 0) sliceQueue.splice(idx, 1);
      job = undefined;
      closeSliceChannelIfIdle();
    }
  };
}
