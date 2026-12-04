// The walker: a search without ripgrep. It reads the regular files of at
// most MAX_FILE_SIZE bytes below the directory that are not binary, not in
// the skipped folders or those the top-level .gitignore names, that match
// the includes and not the excludes; links are not followed. It reads at
// most MAX_FILES files, and only reads.
import { isUtf8 } from 'node:buffer';
import { constants, type Dirent } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import { posix } from 'node:path';
import { RE2JS } from 're2js';
import { Fail } from '#shared/lib/fail.ts';
import { Collector, type Result } from './collector.ts';
import type { Span } from './excerpt.ts';
import { Matcher, SKIPPED, VCS_DIRS } from './glob.ts';
import { MAX_FILE_SIZE, MAX_FILES, type Query, type Stop } from './query.ts';
import { decodeMapped } from './utf8.ts';

/** Streaming read chunk size (64 KiB; reused across files in one walk). */
export const CHUNK_SIZE = 64 << 10;
/** How much of a file is looked at for a NUL byte, which makes it binary
 * (as git and ripgrep tell). */
const BINARY_SNIFF = 8 << 10;
/** Bounds a single line buffered by the walker (256 KiB, matching MAX_RG_LINE):
 * longer lines (typically minified bundles) are dropped in O(1) memory and
 * counted in skippedLongLines. */
export const MAX_WALK_LINE = 256 << 10;
/** Bounds the top-level .gitignore read. */
const MAX_GITIGNORE = 256 << 10;

/** A query's expressions: re for a line; any, when it can tell, for a
 * whole file at once (MULTILINE, over its lines joined by "\n"), null when
 * the expression names the text's own start or end or turns flags off. */
export interface Compiled {
  re: RE2JS;
  any: RE2JS | null;
}

/** The regular expression of a query: its text quoted unless it is a
 * regular expression, case-insensitive unless asked otherwise. Expressions
 * are RE2's (re2js), of the family of ripgrep's: matching takes time linear
 * in the text whatever the expression, so no query can hold the node's
 * thread; backreferences and lookaround are refused (bad_regex). */
export function compile(q: Pick<Query, 'query' | 'regex' | 'caseSensitive'>): Compiled {
  const expr = q.regex ? q.query : RE2JS.quote(q.query);
  const flags = q.caseSensitive ? 0 : RE2JS.CASE_INSENSITIVE;
  try {
    const re = RE2JS.compile(expr, flags);
    // \A and \z anchor at the whole text, and a flag group that turns flags
    // off ("(?-m)") could turn MULTILINE off: a look at the whole file could
    // then miss a line's match.
    const whole = !q.regex || !/\\[Az]|\(\?[a-zA-Z]*-/.test(expr);
    return { re, any: whole ? RE2JS.compile(expr, flags | RE2JS.MULTILINE) : null };
  } catch (e) {
    // The engine's words say what is wrong with the expression.
    throw new Fail('bad_regex', 400, (e as Error).message, { detail: (e as Error).message });
  }
}

const WORD = /[\p{L}\p{Nd}_]/u;

/** Whether the match [s, e) of text stands as a whole word: no word
 * character right before or after it. */
function wordAt(text: string, s: number, e: number): boolean {
  if (s > 0) {
    const lo = s >= 2 && /[\udc00-\udfff]/.test(text[s - 1]) && /[\ud800-\udbff]/.test(text[s - 2]) ? s - 2 : s - 1;
    if (WORD.test(String.fromCodePoint(text.codePointAt(lo)!))) return false;
  }
  if (e < text.length && WORD.test(String.fromCodePoint(text.codePointAt(e)!))) return false;
  return true;
}

/** The matches in a line of text (UTF-16 indices), at most max of them;
 * empty matches find nothing to show. */
export function lineMatches(re: RE2JS, text: string, whole: boolean, max = Infinity): Span[] {
  const out: Span[] = [];
  const m = re.matcher(text);
  while (out.length < max && m.find()) {
    const s = m.start();
    const e = m.end();
    if (e === s || (whole && !wordAt(text, s, e))) continue;
    out.push([s, e]);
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

/** The patterns of the top-level .gitignore of dir (the walker's
 * approximation of ripgrep's ignore rules): blank lines, comments and
 * negations are left out. */
export async function gitignore(dir: string): Promise<string[]> {
  let text: string;
  try {
    const f = await open(posix.join(dir, '.gitignore'), constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const buf = Buffer.alloc(MAX_GITIGNORE);
      const { bytesRead } = await f.read(buf, 0, buf.length, 0);
      text = buf.subarray(0, bytesRead).toString('utf8');
    } finally {
      await f.close();
    }
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const raw of text.split('\n')) {
    const l = raw.trim();
    if (l === '' || l.startsWith('#') || l.startsWith('!')) continue;
    const p = l.replace(/\/+$/, '');
    if (p !== '') out.push(p);
  }
  return out;
}

/** Searches a single line (raw bytes without trailing '\n'), stripping a
 * trailing '\r' if present; false once c is full. */
function searchLine(c: Collector, q: Compiled, whole: boolean, rel: string, lineNo: number, raw: Buffer): boolean {
  const line = raw.length > 0 && raw[raw.length - 1] === 0x0d ? raw.subarray(0, -1) : raw;
  const left = c.limit - c.res.matchCount;
  if (left <= 0) return false;
  if (isUtf8(line)) {
    const text = line.toString('utf8');
    const found = lineMatches(q.re, text, whole, left);
    if (!found.length) return true;
    return c.add(rel, lineNo, line, byteSpans(text, found));
  }
  // Not UTF-8: each byte that is not UTF-8 decodes as one replacement character.
  const { text, byteAt } = decodeMapped(line);
  const found = lineMatches(q.re, text, whole, left);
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
  private readonly whole: boolean;
  private readonly rel: string;
  private readonly maxLine: number;

  constructor(c: Collector, q: Compiled, whole: boolean, rel: string, maxLine = MAX_WALK_LINE) {
    this.c = c;
    this.q = q;
    this.whole = whole;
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
      if (!searchLine(this.c, this.q, this.whole, this.rel, no, line)) return false;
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
    return searchLine(this.c, this.q, this.whole, this.rel, this.lineNo++, line);
  }
}

/** Streams a regular file of at most MAX_FILE_SIZE bytes in CHUNK_SIZE chunks,
 * sniffing the first BINARY_SNIFF bytes for NUL before emitting any matches so
 * binary files abort immediately without reading the rest. Returns whether the
 * walk should continue (false once c is full or stopped) and skipped long lines. */
async function searchFile(
  p: string,
  rel: string,
  buf: Buffer,
  c: Collector,
  q: Compiled,
  whole: boolean,
  stop: Stop,
): Promise<{ cont: boolean; skippedLongLines: number }> {
  let f;
  try {
    f = await open(p, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch {
    return { cont: true, skippedLongLines: 0 };
  }
  try {
    const st = await f.stat();
    if (!st.isFile() || st.size === 0 || st.size > MAX_FILE_SIZE) return { cont: true, skippedLongLines: 0 };

    // Read the first chunk (at least BINARY_SNIFF bytes unless EOF) and abort
    // immediately if a NUL byte is found.
    let init = 0;
    let eof = false;
    while (init < BINARY_SNIFF && init < buf.length) {
      if (stop.signal.aborted || stop.timedOut()) return { cont: false, skippedLongLines: 0 };
      const want = Math.min(buf.length - init, MAX_FILE_SIZE - init + 1);
      const { bytesRead } = await f.read(buf, init, want, init);
      if (bytesRead === 0) {
        eof = true;
        break;
      }
      const prev = init;
      init += bytesRead;
      if (buf.subarray(prev, Math.min(init, BINARY_SNIFF)).includes(0)) return { cont: true, skippedLongLines: 0 };
    }
    if (init === 0 || init > MAX_FILE_SIZE) return { cont: true, skippedLongLines: 0 };

    const scanner = new LineScanner(c, q, whole, rel);
    let total = init;
    if (!scanner.push(buf.subarray(0, init))) return { cont: false, skippedLongLines: scanner.skippedLongLines };

    while (!eof) {
      if (stop.signal.aborted || stop.timedOut()) return { cont: false, skippedLongLines: scanner.skippedLongLines };
      const want = Math.min(buf.length, MAX_FILE_SIZE - total + 1);
      const { bytesRead } = await f.read(buf, 0, want, total);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_FILE_SIZE) {
        // File grew past MAX_FILE_SIZE since f.stat(): stop scanning it.
        return { cont: true, skippedLongLines: scanner.skippedLongLines };
      }
      if (!scanner.push(buf.subarray(0, bytesRead))) return { cont: false, skippedLongLines: scanner.skippedLongLines };
    }
    const cont = scanner.end();
    return { cont, skippedLongLines: scanner.skippedLongLines };
  } catch {
    return { cont: true, skippedLongLines: 0 };
  } finally {
    await f.close().catch(() => {});
  }
}

/** Adds the matches of each line of data to c; false once c is full. */
export function searchText(c: Collector, q: Compiled, whole: boolean, rel: string, data: Buffer): boolean {
  const scanner = new LineScanner(c, q, whole, rel);
  if (!scanner.push(data)) return false;
  return scanner.end();
}

/** Names compared by their bytes. */
const byBytes = (a: Dirent, b: Dirent) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name));

/** Searches the files below q.dir. */
export async function walk(q: Query, stop: Stop): Promise<Result> {
  const re = compile(q);
  const include = new Matcher(q.includes);
  const exclude = new Matcher(q.noIgnore ? [...VCS_DIRS, ...q.excludes] : [...SKIPPED, ...(await gitignore(q.dir)), ...q.excludes]);
  const c = new Collector('builtin', q.limit);
  const buf = Buffer.allocUnsafe(CHUNK_SIZE);
  let files = 0;
  let skippedLongLines = 0;
  let done = false;
  const visit = async (dir: string, rel: string): Promise<void> => {
    let ents: Dirent[];
    try {
      ents = await readdir(dir, { withFileTypes: true });
    } catch {
      return; // a folder that cannot be read is left out
    }
    ents.sort(byBytes);
    for (const d of ents) {
      if (done || stop.signal.aborted || stop.timedOut()) {
        done = true;
        return;
      }
      const r = rel ? `${rel}/${d.name}` : d.name;
      const p = posix.join(dir, d.name);
      if (d.isDirectory()) {
        if (!exclude.self(r)) await visit(p, r);
        continue;
      }
      if (!d.isFile() || exclude.self(r) || (!include.empty && !include.any(r))) continue;
      if (files >= MAX_FILES) {
        c.stop('max_files');
        done = true;
        return;
      }
      files++;
      const res = await searchFile(p, r, buf, c, re, !!q.wholeWord, stop);
      skippedLongLines += res.skippedLongLines;
      if (!res.cont) {
        done = true;
        return;
      }
    }
  };
  await visit(q.dir, '');
  c.finish(stop.timedOut());
  if (skippedLongLines > 0) {
    c.res.skippedLongLines = skippedLongLines;
    c.stop('long_line');
  }
  return c.res;
}
