// The walker: a search without ripgrep. It reads the regular files of at
// most MAX_FILE_SIZE bytes below the directory that are not binary, not in
// the skipped folders or those inherited .gitignore files name, that match
// the includes and not the excludes; links are not followed. It reads at
// most MAX_FILES files, and only reads.
import { isUtf8 } from 'node:buffer';
import { Pending } from '../../../backend/shared/lib/wait.ts';
import { READ_CHUNK, readProjectFile, walkCalls, walkProject } from '../../../backend/machine/sys/project.ts';
import { RE2JS } from '../../../backend/shared/vendor/re2.ts';
import { Fail } from '../../../backend/shared/lib/fail.ts';
import { Collector, type Result } from './collector.ts';
import type { Span } from './excerpt.ts';
import { Matcher, SKIPPED, VCS_DIRS } from './glob.ts';
import { MAX_FILE_SIZE, MAX_FILES, type Query, type Stop } from './query.ts';
import { decodeMapped } from './utf8.ts';

/** Streaming read chunk size (64 KiB; reused across files in one walk). */
export const CHUNK_SIZE = READ_CHUNK;
/** Bounds a single line buffered by the walker (256 KiB, matching MAX_RG_LINE):
 * longer lines (typically minified bundles) are dropped in O(1) memory and
 * counted in skippedLongLines. */
export const MAX_WALK_LINE = 256 << 10;

/** A line's matcher: plain RE2 or boundary-aware whole-word RE2 (start-of-line
 * or preceded by a non-word character, followed by end-of-line or a non-word
 * character). */
export type LineMatcher = { whole: false; re: RE2JS } | { whole: true; start: RE2JS; after: RE2JS };

/** A query's expressions: matcher for a line; any, when it can tell, for a
 * whole file at once (MULTILINE, over its lines joined by "\n"), null when
 * the expression names the text's own start or end or turns flags off. */
export interface Compiled {
  matcher: LineMatcher;
  any: RE2JS | null;
}

/** Non-word character class for RE2JS whole-word boundaries, aligned with
 * ripgrep's Unicode `\w` (letters, combining marks, decimal digits, letter
 * numbers, connector punctuation, and ZWNJ/ZWJ join controls). Scoped with
 * `(?-i:...)` so case-insensitive queries never alter boundary classes. */
const NON_WORD = String.raw`(?-i:[^\p{L}\p{M}\p{Nd}\p{Nl}\p{Pc}\x{200c}\x{200d}])`;

/** The regular expression of a query: its text quoted unless it is a
 * regular expression, case-insensitive unless asked otherwise. Expressions
 * are RE2's (re2js), of the family of ripgrep's: matching takes time linear
 * in the text whatever the expression, so no query can hold the node's
 * thread; backreferences and lookaround are refused (bad_regex). */
export function compile(q: Pick<Query, 'query' | 'regex' | 'caseSensitive' | 'wholeWord'>): Compiled {
  const expr = q.regex ? q.query : RE2JS.quote(q.query);
  const flags = q.caseSensitive ? 0 : RE2JS.CASE_INSENSITIVE;
  try {
    // Validate the standalone expression first so unbalanced syntax cannot be
    // masked by the whole-word boundary wrapper.
    const re = RE2JS.compile(expr, flags);
    // \A and \z anchor at the whole text, and a flag group that turns flags
    // off ("(?-m)") could turn MULTILINE off: a look at the whole file could
    // then miss a line's match.
    const whole = !q.regex || !/\\[Az]|\(\?[a-zA-Z]*-/.test(expr);
    const any = whole ? RE2JS.compile(expr, flags | RE2JS.MULTILINE) : null;
    if (q.wholeWord) {
      const start = RE2JS.compile(`(?:^|${NON_WORD})(${expr})(?:$|${NON_WORD})`, flags);
      const after = RE2JS.compile(`${NON_WORD}(${expr})(?:$|${NON_WORD})`, flags);
      return { matcher: { whole: true, start, after }, any };
    }
    return { matcher: { whole: false, re }, any };
  } catch (e) {
    // The engine's words say what is wrong with the expression.
    throw new Fail('bad_regex', 400, (e as Error).message, { detail: (e as Error).message });
  }
}

/** UTF-16 start index of the code point immediately before `index`. */
function prevCodePointStart(text: string, index: number): number {
  if (index <= 0) return 0;
  if (index >= 2) {
    const lo = text.charCodeAt(index - 1);
    const hi = text.charCodeAt(index - 2);
    if (lo >= 0xdc00 && lo <= 0xdfff && hi >= 0xd800 && hi <= 0xdbff) return index - 2;
  }
  return index - 1;
}

/** UTF-16 end index of the code point starting at `index`. */
function nextCodePointEnd(text: string, index: number): number {
  if (index >= text.length) return text.length;
  return index + ((text.codePointAt(index) ?? 0) > 0xffff ? 2 : 1);
}

/** The matches in a line of text (UTF-16 indices), at most max of them;
 * empty matches find nothing to show. */
export function lineMatches(compiled: Compiled, text: string, max = Infinity): Span[] {
  const out: Span[] = [];
  if (!compiled.matcher.whole) {
    const m = compiled.matcher.re.matcher(text);
    while (out.length < max && m.find()) {
      const s = m.start();
      const e = m.end();
      if (e === s) continue;
      out.push([s, e]);
    }
    return out;
  }
  const mStart = compiled.matcher.start.matcher(text);
  const mAfter = compiled.matcher.after.matcher(text);
  let cursor = 0;
  let first = true;
  while (out.length < max && cursor <= text.length) {
    let m: ReturnType<RE2JS['matcher']>;
    let ok: boolean;
    if (first) {
      first = false;
      m = mStart;
      ok = m.find(0);
    } else {
      if (cursor === 0) break;
      m = mAfter;
      ok = m.find(prevCodePointStart(text, cursor));
    }
    if (!ok) break;
    const s = m.start(1);
    const e = m.end(1);
    if (e === s) {
      if (s >= text.length) break;
      cursor = nextCodePointEnd(text, s);
      continue;
    }
    out.push([s, e]);
    cursor = e;
  }
  return out;
}

/** The UTF-8 offsets of spans (ascending UTF-16 indices of text), counted
 * once along the text rather than from its start for each. */
function byteSpans(text: string, spans: Span[]): Span[] {
  let at = 0;
  let bytes = 0;
  const to = (k: number) => {
    bytes += Buffer.byteLength(text.slice(at, k));
    at = k;
    return bytes;
  };
  return spans.map(([s, e]) => [to(s), to(e)]);
}

/** Searches a single line (raw bytes without trailing '\n'), stripping a
 * trailing '\r' if present; false once c is full. */
function searchLine(c: Collector, q: Compiled, rel: string, lineNo: number, raw: Buffer): boolean {
  const line = raw.length > 0 && raw[raw.length - 1] === 0x0d ? raw.subarray(0, -1) : raw;
  const left = c.limit - c.res.matchCount;
  if (left <= 0) return false;
  if (isUtf8(line)) {
    const text = line.toString('utf8');
    const found = lineMatches(q, text, left);
    if (!found.length) return true;
    return c.add(rel, lineNo, line, byteSpans(text, found));
  }
  // Not UTF-8: each byte that is not UTF-8 decodes as one replacement character.
  const { text, byteAt } = decodeMapped(line);
  const found = lineMatches(q, text, left);
  if (!found.length) return true;
  return c.add(
    rel,
    lineNo,
    line,
    found.map(([s, e]) => [byteAt[s], byteAt[e]]),
  );
}

/** Counts newline bytes (0x0a) in buf[0..end). */
function countNewlines(buf: Buffer, end: number): number {
  let count = 0;
  for (let at = 0; at < end;) {
    const nl = buf.indexOf(0x0a, at);
    if (nl < 0 || nl >= end) break;
    count++;
    at = nl + 1;
  }
  return count;
}

/** Streaming line-by-line matcher for one file: carries incomplete lines
 * (including multi-byte UTF-8 sequences and CRLF pairs split across chunk
 * boundaries) in bounded memory up to maxLine bytes, dropping overlong lines in
 * O(1) memory and counting them in skippedLongLines. */
export class LineScanner {
  skippedLongLines = 0;
  private lineNo = 1;
  private parts: Buffer[] = [];
  private size = 0;
  private over = false;
  private readonly c: Collector;
  private readonly q: Compiled;
  private readonly rel: string;
  private readonly maxLine: number;

  constructor(c: Collector, q: Compiled, rel: string, maxLine = MAX_WALK_LINE) {
    this.c = c;
    this.q = q;
    this.rel = rel;
    this.maxLine = maxLine;
  }

  /** Feeds a chunk of file bytes; false once c is full. Safe with a reused read
   * buffer (carry-over bytes are copied before return). */
  push(chunk: Buffer): boolean {
    if (chunk.length === 0 || this.c.full) return !this.c.full;
    let at = 0;

    // Fast path: when starting at a fresh line boundary and the chunk is within
    // maxLine (so no complete line inside it can exceed maxLine), pre-filter the
    // complete-line prefix with one MULTILINE RE2 pass.
    if (!this.over && this.size === 0 && this.q.any && chunk.length <= this.maxLine) {
      const lastNl = chunk.lastIndexOf(0x0a);
      if (lastNl > 0) {
        const complete = chunk.subarray(0, lastNl);
        if (isUtf8(complete)) {
          const norm = complete.toString('utf8').replace(/\r\n/g, '\n').replace(/\r$/, '');
          if (!this.q.any.matcher(norm).find()) {
            this.lineNo += countNewlines(complete, complete.length) + 1;
            at = lastNl + 1;
          }
        }
      }
    }

    while (at < chunk.length && !this.c.full) {
      const nl = chunk.indexOf(0x0a, at);
      const end = nl < 0 ? chunk.length : nl;
      const piece = chunk.subarray(at, end);

      if (nl < 0) {
        if (!this.over) {
          if (this.size + piece.length > this.maxLine) {
            this.over = true;
            this.parts = [];
            this.size = 0;
          } else if (piece.length > 0) {
            this.parts.push(Buffer.from(piece));
            this.size += piece.length;
          }
        }
        break;
      }

      at = nl + 1;
      const no = this.lineNo++;
      if (this.over) {
        this.skippedLongLines++;
        this.over = false;
        this.parts = [];
        this.size = 0;
        continue;
      }
      if (this.size + piece.length > this.maxLine) {
        this.skippedLongLines++;
        this.parts = [];
        this.size = 0;
        continue;
      }
      let line: Buffer;
      if (this.size === 0) {
        line = piece;
      } else if (piece.length === 0) {
        line = this.parts.length === 1 ? this.parts[0]! : Buffer.concat(this.parts, this.size);
        this.parts = [];
        this.size = 0;
      } else {
        this.parts.push(piece);
        line = Buffer.concat(this.parts, this.size + piece.length);
        this.parts = [];
        this.size = 0;
      }
      if (!searchLine(this.c, this.q, this.rel, no, line)) return false;
    }
    return !this.c.full;
  }

  /** Flushes a final line not terminated by '\n'; false once c is full. */
  end(): boolean {
    if (this.c.full) return false;
    if (this.over) {
      this.skippedLongLines++;
      this.over = false;
      this.parts = [];
      this.size = 0;
      return true;
    }
    if (this.size === 0) return true;
    const line = this.parts.length === 1 ? this.parts[0]! : Buffer.concat(this.parts, this.size);
    this.parts = [];
    this.size = 0;
    return searchLine(this.c, this.q, this.rel, this.lineNo++, line);
  }
}

/** Adds the matches of each line of data to c; false once c is full. */
export function searchText(c: Collector, q: Compiled, rel: string, data: Buffer): boolean {
  const scanner = new LineScanner(c, q, rel);
  if (!scanner.push(data)) return false;
  return scanner.end();
}

/** Searches the files below q.dir. */
export async function walk(q: Query, stop: Stop, pending = new Pending()): Promise<Result> {
  const re = compile(q);
  const include = new Matcher(q.includes);
  const exclude = new Matcher(q.noIgnore ? [...VCS_DIRS, ...q.excludes] : [...SKIPPED, ...q.excludes]);
  const c = new Collector('builtin', q.limit);
  const buf = Buffer.allocUnsafe(CHUNK_SIZE);
  const calls = walkCalls(stop.signal, stop.timedOut, pending);
  let skippedLongLines = 0;
  const budget = { left: MAX_FILES * MAX_FILE_SIZE };
  const result = await walkProject({
    dir: q.dir,
    calls,
    pending,
    initial: null,
    ignore: !q.noIgnore,
    maxFiles: MAX_FILES,
    maxEntries: MAX_FILES * 2,
    accept: ({ rel, directory }) => !exclude.self(rel) && (directory || include.empty || include.any(rel)),
    async visit({ abs, rel, directory }) {
      if (directory) return true;
      const scanner = new LineScanner(c, re, rel);
      const outcome = await readProjectFile(abs, calls, buf, MAX_FILE_SIZE, budget, (chunk) => scanner.push(chunk));
      const cont = outcome === 'text' ? scanner.end() : outcome !== 'stop';
      skippedLongLines += scanner.skippedLongLines;
      return cont;
    },
  });
  if (result === 'rules') c.stop('rules');
  if (result === 'limit') c.stop('max_files');
  c.finish(stop.timedOut());
  if (skippedLongLines > 0) {
    c.res.skippedLongLines = skippedLongLines;
    c.stop('long_line');
  }
  return c.res;
}
