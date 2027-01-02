// Path and URL detection in pane output, also over rows a long path was
// wrapped on. Cmd/Ctrl+click (or the pane's context menu) opens what is
// found (openLink.ts), resolving relative paths against the terminal's
// working directory.

import { t } from '@workspace/session-i18n';
import { safeWebUrl } from '@workspace/client-core/webUrl';

export interface LinkContext {
  m: string;
  /** The terminal's pane, which what it opens goes beside. */
  pane?: string;
  cwd?: string;
  home?: string;
}

// URLs stop before whitespace, quotes/angle brackets/backticks, CJK
// punctuation/quotes/brackets and CJK ideographs/kana/hangul so prose like
// “https://example.com/a。” or https://example.com/a，查看 never swallows
// surrounding Chinese text or punctuation.
const urlRe =
  /https?:\/\/[^\s"'<>`\u2018-\u201f\u2013\u2014\u2026\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]+/g;

// Location suffix on a path:
//  - :17, :17:5, :17-20, :17:5-20, :17:5-20:10
//  - :L17, :L17-L20, :L17-20, :L17C5-L20C10
//  - #L17, #L17-L20, #L17-20, #L17C5-L20C10
//  - (17), (17,5), (17, 5), (17-20), (17,5-20,10)
export const LOC_SRC =
  '(?:' +
  ':(?:L(\\d+)(?:C(\\d+))?(?:-L?(\\d+)(?:C(\\d+))?)?|(\\d+)(?::(\\d+))?(?:-(\\d+)(?::(\\d+))?)?)' +
  '|' +
  '#L(\\d+)(?:C(\\d+))?(?:-L?(\\d+)(?:C(\\d+))?)?' +
  '|' +
  '\\((\\d+)(?:,\\s*(\\d+))?(?:-(\\d+)(?:,\\s*(\\d+))?)?\\)' +
  ')';

const locSuffixRe = new RegExp(`${LOC_SRC}$`);

const BARE_EXTS =
  'png|jpe?g|gif|webp|avif|svg|bmp|ico|mp4|webm|mov|m4v|mkv|mp3|wav|ogg|flac|m4a|pdf|' +
  'md|mdx|markdown|txt|log|json|jsonc|ya?ml|toml|csv|tsv|ini|cfg|conf|xml|html?|css|scss|less|sql|' +
  'py|ts|tsx|js|jsx|mjs|cjs|go|rs|c|cc|cpp|h|hpp|java|kts?|scala|swift|rb|php|lua|zig|vue|svelte|sh|bash|zsh|ipynb|diff|patch|' +
  'MD|MDX|PNG|JPE?G|GIF|PDF|TXT|YA?ML|JSON';

const bareExtRe = new RegExp(`\\.(?:${BARE_EXTS})$`);

// Paths use ASCII path characters so adjacent CJK characters and Chinese
// punctuation (。, ，, ；, ：, ”, ’, ）, 】, 》, 、, …) are never swallowed.
export const pathRe = new RegExp(
  `(?:~|\\.{1,2})?(?:\\/[\\w.@+\\-~%]+)+\\/?(?:${LOC_SRC})?` +
    `|(?:[\\w.@+\\-~%]+\\/)+[\\w.@+\\-~%]+\\/?(?:${LOC_SRC})?` +
    `|[\\w@+\\-~%][\\w.@+\\-~%]*\\.(?:${BARE_EXTS})(?![\\w@+\\-~%]|\\.[\\w@+\\-~%])(?:${LOC_SRC})?`,
  'g',
);

/** Static visual media extensions (images and PDFs) that do not play or stream
 * audio/video in background tabs. */
export const staticMediaExt = /\.(png|jpe?g|gif|webp|avif|svg|bmp|ico|pdf)$/i;

/** Dynamic audio/video extensions whose media elements must not stay mounted
 * hidden in background tabs. */
export const avExt = /\.(mp4|webm|mov|m4v|mkv|ogv|mp3|wav|ogg|flac|m4a|aac|opus)$/i;

/** All media extensions shown by MediaView (union of static images/PDFs and audio/video). */
export const mediaExt = /\.(png|jpe?g|gif|webp|avif|svg|bmp|ico|mp4|webm|mov|m4v|mkv|ogv|mp3|wav|ogg|flac|m4a|aac|opus|pdf)$/i;

export interface ResolvedPath {
  path: string;
  line?: number;
  col?: number;
  endLine?: number;
  endCol?: number;
}

/** Parses an optional location suffix (:line, :line:col, :line-endLine,
 * :line:col-endLine:endCol, :L17-L20, #L17-L20, (17,5)) from the end of a path. */
export function parseLocation(raw: string): { path: string; line?: number; col?: number; endLine?: number; endCol?: number } {
  const m = locSuffixRe.exec(raw);
  if (!m) return { path: raw };
  const path = raw.slice(0, m.index);
  let line: number | undefined;
  let col: number | undefined;
  let endLine: number | undefined;
  let endCol: number | undefined;

  if (m[1] !== undefined) {
    // :L<line>[C<col>][-L?<endLine>[C<endCol>]]
    line = Number(m[1]);
    col = m[2] !== undefined ? Number(m[2]) : undefined;
    if (m[3] !== undefined) {
      const e = Number(m[3]);
      if (e >= line) {
        endLine = e;
        endCol = m[4] !== undefined ? Number(m[4]) : undefined;
      }
    }
  } else if (m[5] !== undefined) {
    // :<line>[:<col>][-<end>[:<endCol>]]
    line = Number(m[5]);
    col = m[6] !== undefined ? Number(m[6]) : undefined;
    if (m[7] !== undefined) {
      if (m[8] !== undefined) {
        // :line:col-endLine:endCol (or :line-endLine:endCol)
        const eLine = Number(m[7]);
        if (eLine >= line) {
          endLine = eLine;
          endCol = Number(m[8]);
        }
      } else if (col !== undefined) {
        // :line:col-endCol on the same line
        const eCol = Number(m[7]);
        if (eCol >= col) {
          endLine = line;
          endCol = eCol;
        }
      } else {
        // :line-endLine
        const eLine = Number(m[7]);
        if (eLine >= line) endLine = eLine;
      }
    }
  } else if (m[9] !== undefined) {
    // #L<line>[C<col>][-L?<endLine>[C<endCol>]]
    line = Number(m[9]);
    col = m[10] !== undefined ? Number(m[10]) : undefined;
    if (m[11] !== undefined) {
      const e = Number(m[11]);
      if (e >= line) {
        endLine = e;
        endCol = m[12] !== undefined ? Number(m[12]) : undefined;
      }
    }
  } else if (m[13] !== undefined) {
    // (<line>[, <col>][-<endLine>[, <endCol>]])
    line = Number(m[13]);
    col = m[14] !== undefined ? Number(m[14]) : undefined;
    if (m[15] !== undefined) {
      const eLine = Number(m[15]);
      if (eLine >= line) {
        endLine = eLine;
        endCol = m[16] !== undefined ? Number(m[16]) : undefined;
      }
    }
  }

  return {
    path,
    line,
    col,
    ...(endLine !== undefined ? { endLine } : {}),
    ...(endCol !== undefined ? { endCol } : {}),
  };
}

export function resolvePath(raw: string, ctx: LinkContext): ResolvedPath {
  const parsed = parseLocation(raw);
  let p = parsed.path;
  if (p.startsWith('~/') && ctx.home) p = ctx.home + p.slice(1);
  else if (!p.startsWith('/') && ctx.cwd) p = ctx.cwd.replace(/\/$/, '') + '/' + p;
  // Normalize ./ and ../ segments.
  const out: string[] = [];
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  return {
    path: '/' + out.join('/'),
    line: parsed.line,
    col: parsed.col,
    ...(parsed.endLine !== undefined ? { endLine: parsed.endLine } : {}),
    ...(parsed.endCol !== undefined ? { endCol: parsed.endCol } : {}),
  };
}

/** Trims trailing sentence punctuation and unbalanced closing brackets from a URL. */
function trimUrlEnd(url: string): string {
  let end = url.length;
  while (end > 0) {
    const ch = url[end - 1];
    if ('.,;:!?'.includes(ch)) {
      end--;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      const open = ch === ')' ? '(' : ch === ']' ? '[' : '{';
      let opens = 0;
      let closes = 0;
      for (let i = 0; i < end; i++) {
        if (url[i] === open) opens++;
        else if (url[i] === ch) closes++;
      }
      if (closes > opens) {
        end--;
        continue;
      }
    }
    break;
  }
  return url.slice(0, end);
}

/** Strips trailing sentence periods from a matched path unless it ends with
 * an explicit `.` / `..` path segment (e.g. `foo/..`). */
export function trimPathEnd(raw: string): string {
  if (locSuffixRe.test(raw)) return raw;
  let end = raw.length;
  while (end > 0 && raw[end - 1] === '.') {
    const sub = raw.slice(0, end);
    if (sub === '.' || sub === '..' || sub.endsWith('/.') || sub.endsWith('/..')) break;
    end--;
  }
  return raw.slice(0, end);
}

/** Context in which path heuristics filter ambiguous tokens. */
export type PathMatchMode = 'prose' | 'code' | 'output';

export interface FilePathMatch extends ResolvedPath {
  /** UTF-16 offsets in the searched text. */
  start: number;
  end: number;
  /** Exact matched text slice. */
  text: string;
}

const WELL_KNOWN_NAMES = new Set([
  'Makefile',
  'GNUmakefile',
  'Dockerfile',
  'Containerfile',
  'Jenkinsfile',
  'Vagrantfile',
  'Procfile',
  'Justfile',
  'Rakefile',
  'Gemfile',
  'Brewfile',
  'Podfile',
  'Cakefile',
  'CMakeLists.txt',
  'LICENSE',
  'README',
  'CHANGELOG',
  'CODEOWNERS',
]);

const MIME_PREFIX_RE = /^(?:application|audio|font|image|message|model|multipart|text|video)\//i;
const FILE_EXT_RE = /\.[A-Za-z][A-Za-z0-9_-]{0,9}$/;
const DOTFILE_RE = /^\.[A-Za-z][A-Za-z0-9._-]*$/;
const ALL_NUMERIC_SLASH_RE = /^\d+(?:\/\d+)+$/;
const NON_FILE_BARE_RE = /^(?:console|Math|logger)\.log$/i;
const FRAMEWORK_JS_RE =
  /^(?:Node|Next|Nuxt|Vue|React|Three|Chart|D3|PDF|Express|Electron|Alpine|Solid|Svelte|Astro|Remix|Preact|Ember|Backbone|Reveal|Highlight|Mermaid|KaTeX|Socket)\.js$/;
const CONTROL_CHAR_RE = /[\p{Cc}\p{Cf}]/u;
const PRE_SLASH_BLOCK_RE = /[A-Za-z0-9_@:/\\]/;
const PRE_WORD_BLOCK_RE = /[A-Za-z0-9_@/\\]/;
const POST_WORD_BLOCK_RE = /[A-Za-z0-9_]/;
const PY_LINE_TAIL_RE = /^["'],\s*line\s+(\d+)(?:,\s*col(?:umn)?\s*(\d+))?/i;

/** Whether a candidate string is an unambiguous file path for the given surface
 * (`prose`: agent prose; `code`: inline backtick span; `output`: tool/compiler output). */
export function isLikelyFilePath(raw: string, mode: PathMatchMode = 'prose'): boolean {
  if (!raw || raw.length < 2 || CONTROL_CHAR_RE.test(raw)) return false;
  const loc = parseLocation(raw);
  const p = loc.path;
  const hasLoc = loc.line !== undefined;
  if (!p || /^\/+$/.test(p) || p.startsWith('//') || p === '.' || p === '..') return false;

  if (p.startsWith('~/') || p.startsWith('./') || p.startsWith('../')) {
    const rest = p.replace(/^(?:~|\.\.?)\//, '');
    return rest.length > 0 && rest !== '.' && rest !== '..';
  }

  if (p.startsWith('/')) {
    const segs = p.split('/').filter(Boolean);
    if (segs.length === 0) return false;
    if (segs.length === 1) {
      return hasLoc || FILE_EXT_RE.test(segs[0]) || WELL_KNOWN_NAMES.has(segs[0]);
    }
    return !segs.every((s) => /^\d+$/.test(s));
  }

  if (p.includes('/')) {
    if (ALL_NUMERIC_SLASH_RE.test(p)) return false;
    const segs = p.split('/').filter(Boolean);
    if (segs.length < 2) return false;
    const last = segs[segs.length - 1];
    if (hasLoc) return true;
    if (segs.length === 2 && MIME_PREFIX_RE.test(p)) return false;
    if (FILE_EXT_RE.test(last) || DOTFILE_RE.test(last) || WELL_KNOWN_NAMES.has(last)) return true;
    if (segs.length >= 3) return true;
    if (mode === 'code' && p.endsWith('/')) return true;
    return mode === 'output';
  }

  if (NON_FILE_BARE_RE.test(p)) return false;
  if (hasLoc) return bareExtRe.test(p) || WELL_KNOWN_NAMES.has(p);
  if (mode === 'prose') return false;
  if (mode === 'code' && FRAMEWORK_JS_RE.test(p)) return false;
  return bareExtRe.test(p) || WELL_KNOWN_NAMES.has(p);
}

/** Finds unambiguous file paths and locations in a block of text (respecting
 * URLs, ASCII word boundaries and CJK adjacency). Bounded by `maxLinks`. */
export function findFilePaths(text: string, opts: { mode?: PathMatchMode; maxLinks?: number } = {}): FilePathMatch[] {
  const mode = opts.mode ?? 'prose';
  const maxLinks = opts.maxLinks ?? 64;
  if (!text || text.length < 2 || maxLinks <= 0) return [];
  if (!text.includes('/') && !text.includes('.')) return [];

  const urls: Array<{ start: number; end: number }> = [];
  if (text.includes('://')) {
    for (const m of text.matchAll(urlRe)) {
      const cleaned = trimUrlEnd(m[0]);
      if (cleaned.length > 'http://'.length) urls.push({ start: m.index!, end: m.index! + cleaned.length });
    }
  }

  const out: FilePathMatch[] = [];
  for (const m of text.matchAll(pathRe)) {
    if (out.length >= maxLinks) break;
    const start = m.index!;
    const cleaned = trimPathEnd(m[0]);
    const end = start + cleaned.length;
    if (end <= start) continue;
    if (urls.some((u) => start < u.end && end > u.start)) continue;
    if (out.some((l) => start < l.end && end > l.start)) continue;

    if (start > 0) {
      const prev = text[start - 1];
      if (cleaned.startsWith('/') ? PRE_SLASH_BLOCK_RE.test(prev) : PRE_WORD_BLOCK_RE.test(prev)) continue;
    }
    if (end < text.length && POST_WORD_BLOCK_RE.test(text[end])) continue;

    if (!isLikelyFilePath(cleaned, mode)) continue;

    const parsed = parseLocation(cleaned);
    // Recognize Python traceback tail (`File "/path/app.py", line 42`).
    if (parsed.line === undefined && mode === 'output' && end < text.length) {
      const tail = PY_LINE_TAIL_RE.exec(text.slice(end, end + 40));
      if (tail) {
        parsed.line = Number(tail[1]);
        if (tail[2] !== undefined) parsed.col = Number(tail[2]);
      }
    }
    out.push({ start, end, text: cleaned, ...parsed });
  }
  return out;
}

const FILE_SCHEME_RE = /^file:\/\/(?:localhost)?(\/[^\s]+)$/i;

/** Parses an inline `<code>` string if the entire trimmed text is a single
 * recognized file path (including `file:///` URIs and optional location suffix). */
export function parseInlineFilePath(raw: string): ResolvedPath | undefined {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length < 2 || CONTROL_CHAR_RE.test(trimmed)) return undefined;

  const fileUri = FILE_SCHEME_RE.exec(trimmed);
  if (fileUri) {
    const parsed = parseLocation(fileUri[1]);
    let decoded = parsed.path;
    try {
      decoded = decodeURIComponent(parsed.path);
    } catch {
      /* keep raw */
    }
    if (!decoded || CONTROL_CHAR_RE.test(decoded) || /^\/+$/.test(decoded)) return undefined;
    return { ...parsed, path: decoded };
  }

  // Disallow whitespace outside `(line, col)` location suffixes.
  const withoutParenSpace = trimmed.replace(/\(\d+,\s+\d+(?:-\d+,\s+\d+)?\)$/, '');
  if (/\s/.test(withoutParenSpace)) return undefined;
  if (urlRe.test(trimmed)) {
    urlRe.lastIndex = 0;
    return undefined;
  }
  urlRe.lastIndex = 0;

  // Well-known extensionless filenames with optional location (e.g. `Makefile`, `Dockerfile:12`).
  const loc = parseLocation(trimmed);
  if (WELL_KNOWN_NAMES.has(loc.path)) return loc;

  pathRe.lastIndex = 0;
  const m = pathRe.exec(trimmed);
  pathRe.lastIndex = 0;
  if (!m || m.index !== 0 || m[0].length !== trimmed.length) return undefined;
  if (!isLikelyFilePath(trimmed, 'code')) return undefined;
  return loc;
}

/** Formats a resolved file path with optional `:line[:col]` for tooltips. */
export function formatPathLocation(target: Pick<ResolvedPath, 'path' | 'line' | 'col'>): string {
  if (target.line === undefined) return target.path;
  return target.col !== undefined ? `${target.path}:${target.line}:${target.col}` : `${target.path}:${target.line}`;
}

export interface FoundLink {
  /** UTF-16 offsets in the searched text. */
  start: number;
  end: number;
  text: string;
  kind: 'url' | 'path';
}

/** URLs and paths in a line of text; overlapping matches keep the first. */
export function findLinks(text: string): FoundLink[] {
  const out: FoundLink[] = [];
  const add = (start: number, end: number, kind: FoundLink['kind']) => {
    if (end <= start) return;
    if (out.some((l) => start < l.end && end > l.start)) return;
    out.push({ start, end, text: text.slice(start, end), kind });
  };
  for (const m of text.matchAll(urlRe)) {
    const cleaned = trimUrlEnd(m[0]);
    if (cleaned.length > 'http://'.length) add(m.index!, m.index! + cleaned.length, 'url');
  }
  for (const m of text.matchAll(pathRe)) {
    const cleaned = trimPathEnd(m[0]);
    if (cleaned.length < 2 || /^\/+$/.test(cleaned)) continue;
    add(m.index!, m.index! + cleaned.length, 'path');
  }
  return out;
}

/** A row of a pane as Grid.rowText returns it: the column of each UTF-16
 * index of the text, then the column after the row. */
export interface RowText {
  text: string;
  colOf: number[];
  /** Soft-wrapped onto the next row by the terminal emulator. */
  wrap?: boolean;
  /** UTF-16 offset after the last written cell (distinguishes explicit spaces
   * from unwritten trailing padding on soft-wrapped rows). */
  writtenEnd?: number;
}

/** The cells [from, to) of row y. */
export interface Cells {
  y: number;
  from: number;
  to: number;
}

export interface WrappedLink {
  kind: FoundLink['kind'];
  text: string;
  /** Per row, in order. */
  cells: Cells[];
}

/** Rows a link may extend over above and below the row searched. */
const WRAP_ROWS = 20;

/** Box-drawing vertical borders / quote gutters TUIs place around wrapped rows. */
const LEFT_BORDER_RE = /^[ \t]*([│┃║▏▎▍▌┆┇┊┋])[ \t]*/;
const RIGHT_BORDER_RE = /([│┃║▕┆┇┊┋])[ \t]*$/;
const PATH_TAIL_RE = /[^\s"'`<>()[\]{}]+$/;
const PATH_HEAD_RE = /^[^\s"'`<>()[\]{}]+/;
const PATH_CHAR_END_RE = /[\w.@+\-~%/:?#&=]$/;
const PATH_CHAR_START_RE = /^[\w.@+\-~%/:?#&=]/;
const BREAK_END_RE = /[\/\-_.:?#&=]$/;
const EXT_HEAD_RE = /^[\w@+\-~%]*\.[a-zA-Z0-9]{1,8}(?:$|[:#(])/;
const locations = new RegExp(LOC_SRC, 'g');
const SLASH_PATH_RE = /^(?:https?:\/\/|\/|~\/|\.\.?\/|[^/\s]+\/)/;
const URL_START_RE = /^https?:\/\//;
/** The start of a path that is not relative to what precedes it. */
const ROOTED_RE = /^(?:~|\.{1,2})?\//;
/** What may follow the end of a word wrapped as the last of its row. */
const ROW_REST_RE = /^["'`)\]}>.,;:!?\s]*$/;

/** Whether a row's text reaches its last column (or was soft-wrapped). */
export function reachesEnd(r: RowText): boolean {
  if (r.wrap) return r.text.trim().length > 0;
  const n = r.text.replace(/\s+$/, '').length;
  return n > 0 && r.colOf[n] === r.colOf[r.colOf.length - 1];
}

interface RowContent {
  /** Index of the first inner character (after indentation and optional box gutter). */
  innerStart: number;
  /** Index after the last non-space inner character (before optional right box border). */
  innerEnd: number;
  /** Index after the end used when joining a soft-wrapped row (preserves explicit space). */
  wrapEnd: number;
  /** Column immediately after innerEnd. */
  endCol: number;
  /** Right boundary column of the row's content area (before any right box border). */
  contentRight: number;
  hasLeftBorder: boolean;
  hasRightBorder: boolean;
}

function rowContent(r: RowText): RowContent {
  const t = r.text;
  const totalCols = r.colOf[r.colOf.length - 1] ?? 0;
  const lb = LEFT_BORDER_RE.exec(t);
  const hasLeftBorder = !!lb;
  const innerStart = lb ? lb[0].length : t.length - t.trimStart().length;

  let hasRightBorder = false;
  let contentRight = totalCols;
  let innerEnd = t.trimEnd().length;
  const rb = RIGHT_BORDER_RE.exec(t);
  if (rb) {
    const borderIdx = t.lastIndexOf(rb[1]);
    if (borderIdx >= innerStart) {
      hasRightBorder = true;
      contentRight = r.colOf[borderIdx] ?? totalCols;
      innerEnd = t.slice(0, borderIdx).trimEnd().length;
    }
  }
  const endCol = r.colOf[innerEnd] ?? 0;
  let wrapEnd = innerEnd;
  if (r.wrap && !hasRightBorder) {
    if (r.writtenEnd !== undefined) wrapEnd = Math.min(t.length, Math.max(innerEnd, r.writtenEnd));
    else if (endCol < totalCols - 2) wrapEnd = t.length;
  }
  return { innerStart, innerEnd, wrapEnd, endCol, contentRight, hasLeftBorder, hasRightBorder };
}

/** A location can start at the break or straddle it, including inside a
 * column or range. Match the same grammar as the eventual click target. */
function joinsLocation(left: string, right: string): boolean {
  if (!/[:#(]/.test(left) && !/^[:#(]/.test(right)) return false;
  for (const m of (left + right).matchAll(locations)) {
    if (m.index > left.length) break;
    if (m.index + m[0].length <= left.length) continue;
    const file = PATH_TAIL_RE.exec(left.slice(0, m.index))?.[0];
    if (file && (file.includes('/') || bareExtRe.test(file))) return true;
  }
  return false;
}

/** Whether the path `tail` ends a row whole, so that `head` on the next row
 * is other text: the next entry of a file list, or prose. `atEdge`: the row
 * has no free column, so it may also have been cut inside the extension. */
function endsBefore(tail: string, head: string, atEdge: boolean): boolean {
  if (URL_START_RE.test(head)) return !/[=&?]$/.test(tail);
  if (tail.includes('://')) return false;
  // Entries of a list share their first directory.
  const first = /^(?:~|\.{1,2})?\/?[^/]+\//.exec(tail)?.[0];
  if (first && head.startsWith(first)) return true;
  if (!atEdge && ROOTED_RE.test(head)) return true;

  const path = tail.replace(/[.,:;!?]+$/, '');
  const located = locSuffixRe.test(path);
  if (located) return true;
  if (!bareExtRe.test(path)) return false;
  if (atEdge && /^[-_.]/.test(head)) return false;
  // One letter (.c, .h) is as likely the start of a longer extension.
  if (atEdge && !head.includes('/') && /\.\w$/.test(path)) return false;
  // .js|on, .ts|x:42
  const word = parseLocation(trimPathEnd(head)).path;
  return !(/^\w+$/.test(word) && bareExtRe.test(path + word));
}

// An opening quote or bracket on one row and its mate immediately after
// the link on the next can disambiguate even a break before a slash.
const closing = new Map([
  ['(', ')'],
  ['[', ']'],
  ['<', '>'],
  ['"', '"'],
  ["'", "'"],
  ['`', '`'],
]);

function joinsDelimitedLink(inner: string, tail: string, right: string): boolean {
  const close = closing.get(inner[inner.length - tail.length - 1]);
  if (!close || !right.includes(close)) return false;
  const joined = tail + right;
  return findLinks(joined).some((link) => link.start === 0 && link.end > tail.length && joined[link.end] === close);
}

/** Whether the URL or path ending row `prev` may continue onto `next`.
 * `before` is its part on the rows above `prev`. */
function continuesLink(prev: RowText, next: RowText, before: string): boolean {
  const p = rowContent(prev);
  const n = rowContent(next);
  if (p.innerEnd <= p.innerStart || n.innerEnd <= n.innerStart) return false;
  // Terminal soft-wrap: always continue, preserving any explicit trailing space.
  if (prev.wrap) return true;

  const nextSlice = next.text.slice(n.innerStart, n.innerEnd);
  const inner = prev.text.slice(p.innerStart, p.innerEnd);
  const rowTail = PATH_TAIL_RE.exec(inner)?.[0];
  const head = PATH_HEAD_RE.exec(nextSlice)?.[0];
  // Exact reach to the terminal edge (or 1-space inner padding before a right box border).
  const gap = p.contentRight - p.endCol;
  const atEdge = gap <= 0 || (p.hasRightBorder && gap <= 1);
  const nearEdge = gap <= Math.min(4, Math.max(p.innerStart, n.innerStart) + 1);
  if (nearEdge && joinsLocation(before + inner, nextSlice)) return true;
  if (nearEdge && rowTail && joinsDelimitedLink(inner, rowTail, nextSlice)) return true;
  if (!rowTail || !head) return atEdge;
  const tail = rowTail === inner ? before + rowTail : rowTail;
  const inLink = tail.includes('/');
  if ((inLink || atEdge) && endsBefore(tail, head, atEdge)) return false;

  // A directory can fill its row too. Prefer separate entries when a
  // standalone path precedes an indented filename or another rooted path.
  const standalone = !before && rowTail === inner && !p.hasRightBorder && !URL_START_RE.test(tail);
  if (nearEdge && inLink && standalone && !BREAK_END_RE.test(tail)) {
    const listing = n.innerStart > p.innerStart || (ROOTED_RE.test(tail) && ROOTED_RE.test(head));
    if (listing && isLikelyFilePath(head, 'output')) return false;
    if (/^\w+$/.test(head) && !ROW_REST_RE.test(nextSlice.slice(head.length))) return false;
  }
  if (atEdge) return true;
  if (!inLink || !PATH_CHAR_END_RE.test(tail) || !PATH_CHAR_START_RE.test(head)) return false;

  // Path/URL broken at a slash on a narrow line because the next segment did not fit.
  const firstSegLen = (head.match(/^[^/]+/)?.[0] ?? head).length;
  if (tail.endsWith('/') && SLASH_PATH_RE.test(tail) && p.endCol + firstSegLen > p.contentRight) return true;

  // Programs that wrap by themselves keep a few columns free on the right and
  // indent the rows after the first, which may start with a bullet instead.
  if (!p.hasRightBorder && n.innerStart < 2) return false;
  // Some also break after a hyphen when what follows it does not fit.
  if (tail.endsWith('-') && p.endCol + (/^[^/-]+/.exec(head)?.[0] ?? head).length > p.contentRight) return true;
  if (!nearEdge) return false;
  if (BREAK_END_RE.test(tail)) return true;
  if (EXT_HEAD_RE.test(head)) return true;
  // They cut inside a word only when it is longer than a row.
  if (rowTail.length + head.length <= p.endCol - n.innerStart) return false;
  if (head.includes('/')) return true;
  // A plain word is the rest of the link only when it fills its row as the
  // row above, or stands alone: prose goes on after it.
  return ROW_REST_RE.test(nextSlice.slice(head.length)) && (n.endCol === p.endCol || gap <= 2);
}

/** URLs and paths on row y of a pane whose rows are top to bottom
 * (exclusive), with the cells they cover. A row whose text wraps onto the
 * next row (terminal soft-wrap, edge-reaching wrap, box-bordered wrap, or a
 * narrow TUI wrap of a path/URL) goes on in the next row after that row's
 * indentation and optional box gutter. */
export function linksAround(y: number, top: number, bottom: number, row: (y: number) => RowText): WrappedLink[] {
  const rows = new Map<number, RowText>();
  const at = (r: number) => {
    let v = rows.get(r);
    if (!v) rows.set(r, (v = row(r)));
    return v;
  };
  // Top down, as whether a row continues depends on the link's part above it.
  let a = Math.max(top, y - WRAP_ROWS);
  let b = a;
  let before = '';
  for (; b + 1 < bottom && b - y < WRAP_ROWS; b++) {
    if (continuesLink(at(b), at(b + 1), before)) {
      const c = rowContent(at(b));
      const inner = at(b).text.slice(c.innerStart, c.innerEnd);
      const tail = PATH_TAIL_RE.exec(inner)?.[0] ?? '';
      before = tail.length === inner.length ? before + tail : tail;
    } else if (b >= y) break;
    else {
      a = b + 1;
      before = '';
    }
  }
  let text = '';
  const cellOf: Cells[] = [];
  for (let r = a; r <= b; r++) {
    const rt = at(r);
    const { text: t, colOf } = rt;
    const c = rowContent(rt);
    const start = r === a || (at(r - 1).wrap && !c.hasLeftBorder) ? 0 : c.innerStart;
    const end = r < b ? (rt.wrap ? c.wrapEnd : c.innerEnd) : c.hasRightBorder ? c.innerEnd : t.length;
    for (let i = start; i < end; i++) cellOf.push({ y: r, from: colOf[i], to: colOf[i + 1] });
    text += t.slice(start, end);
  }
  const out: WrappedLink[] = [];
  for (const l of findLinks(text)) {
    const cells: Cells[] = [];
    for (let i = l.start; i < l.end; i++) {
      const c = cellOf[i];
      const last = cells[cells.length - 1];
      if (last?.y === c.y) last.to = Math.max(last.to, c.to);
      else cells.push({ ...c });
    }
    if (cells.some((c) => c.y === y)) out.push({ kind: l.kind, text: l.text, cells });
  }
  return out;
}

const LEAD_WRAP = /^[\s"'`([{<\u201c\u2018\uff08\u3010\u300a\u300c\u300e\u3008\u3014\uff5b]*$/;
const TRAIL_WRAP =
  /^[\s"'`)\]}>.,;:!?\u3002\uff0c\uff1b\uff1a\uff01\uff1f\u3001\u201d\u2019\uff09\u3011\u300b\u300d\u300f\u3009\u3015\uff5d\u2026\u2014\u2013]*$/;

/** The URL or path a selection holds, when it holds nothing else but quotes
 * or punctuation (ASCII or CJK) around it. Line breaks are dropped with the
 * indentation and box borders around them, as for a path wrapped over several rows. */
export function selectedLink(text: string): Pick<FoundLink, 'kind' | 'text'> | undefined {
  const lines = text.trim().split('\n');
  for (let i = 0; i < lines.length; i++) {
    const part = lines[i].trim().replace(LEFT_BORDER_RE, '').replace(RIGHT_BORDER_RE, '').trimEnd();
    if (!part) return;
    const previous = lines[i - 1];
    if (previous && endsBefore(previous, part, true) && !joinsLocation(previous, part)) return;
    lines[i] = part;
  }
  const s = lines.join('');
  const l = findLinks(s).find((l) => LEAD_WRAP.test(s.slice(0, l.start)) && TRAIL_WRAP.test(s.slice(l.end)));
  return l && { kind: l.kind, text: l.text };
}

/** Tooltip for a link. */
export function linkTitle(l: { kind: FoundLink['kind']; text: string }): string {
  if (l.kind === 'url') return t('link.openUrl', { url: l.text });
  const base = parseLocation(l.text).path;
  return t(mediaExt.test(base) ? 'link.preview' : 'link.open');
}

/** Whether a link target may be opened: an absolute http(s) URL or mailto,
 * never on the page's own origin (see safeWebUrl). */
export function safeUrl(url: string): boolean {
  return safeWebUrl(url) !== undefined;
}
