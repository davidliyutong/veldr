// Markdown that is still arriving, drawn a block at a time: the text is
// cut at blank lines outside fenced code, display formulas, multi-line HTML
// comments and <details> blocks, so that blocks before the last one (which
// no longer change) are drawn once, and each increment draws only the last.
// Once the text is whole it is drawn as one (a list's items or a link's
// definition may span blocks).

import { codeSpans, spanEnd } from './math';

const FENCE = /^ {0,3}(`{3,}|~{3,})([^\r]*)\r?$/;
const DETAILS_OPEN = /<details(?:\s[^>]*)?>/gi;
const DETAILS_CLOSE = /<\/details\s*>/gi;

/** A fence's opening and closing lines, inside list items and quotes too. */
const OPEN_FENCE = /^[ \t>]*(`{3,}|~{3,})/;
const CLOSE_FENCE = /^[ \t>]*(`{3,}|~{3,})[ \t]*$/;

/** Top-level CommonMark fenced code block opening/closing lines (0-3 spaces indent). */
const TOP_OPEN_FENCE = /^( {0,3})(`{3,}|~{3,})([^\r]*)$/;
const TOP_CLOSE_FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
/** Languages with dedicated non-CodeBlock renderers (MermaidBlock, MathView). */
const SPECIAL_FENCE_INFO = /^(?:mermaid|math)$/i;

export interface OpenFencedCode {
  /** First whitespace-delimited info token (matching remark's `language-<info>`). */
  info: string;
  /** Unclosed code body with fence indentation stripped and one trailing newline trimmed. */
  code: string;
  /** 1-based ending line count of the segment for optional `sourceLines` sync. */
  lineCount: number;
}

/** Fast-path parser for a single top-level open fenced code block while
 * streaming (`live === true`). Returns `undefined` for non-fence prose,
 * closed fences, special renderers (`mermaid`/`math`), info strings with
 * escapes/entities, 4+ space indented code blocks, or single-line openings
 * before the first newline, so those go through the full Markdown pipeline. */
export function parseOpenFencedCode(segment: string): OpenFencedCode | undefined {
  const normalized = segment.includes('\r') ? segment.replace(/\r\n?/g, '\n') : segment;
  const nl = normalized.indexOf('\n');
  if (nl < 0) return undefined;
  const firstLine = normalized.slice(0, nl);
  const open = TOP_OPEN_FENCE.exec(firstLine);
  if (!open) return undefined;
  const indent = open[1].length;
  const fence = open[2];
  const rawInfo = open[3];
  // CommonMark §4.5: backtick code fence info strings cannot contain backticks.
  if (fence[0] === '`' && rawInfo.includes('`')) return undefined;
  // Defer backslash escapes or HTML character references in info strings to remark.
  if (rawInfo.includes('\\') || rawInfo.includes('&')) return undefined;
  const trimmedInfo = rawInfo.trim();
  const info = trimmedInfo ? trimmedInfo.split(/[ \t]+/, 1)[0] : '';
  if (SPECIAL_FENCE_INFO.test(info)) return undefined;

  const rawBody = normalized.slice(nl + 1);
  const lines = rawBody.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const close = TOP_CLOSE_FENCE.exec(lines[i]);
    if (close && close[1][0] === fence[0] && close[1].length >= fence.length) return undefined;
  }
  if (indent > 0) {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      let strip = 0;
      while (strip < indent && strip < line.length && line.charCodeAt(strip) === 32) strip++;
      if (strip < indent && strip < line.length && line.charCodeAt(strip) === 9) return undefined;
      if (strip > 0) lines[i] = line.slice(strip);
    }
  }
  // Strip one trailing newline after de-indenting, matching CommonMark + MarkdownBody's MdPre.
  return {
    info,
    code: lines.join('\n').replace(/\n$/, ''),
    lineCount: 1 + lines.length,
  };
}

/** Whether the Markdown source of a code block is a fenced block not closed
 * yet: text still arriving that has not reached its closing fence. */
export function isOpenFence(segment: string): boolean {
  const lines = segment.split(/\r?\n/);
  const open = OPEN_FENCE.exec(lines[0]);
  if (!open) return false;
  if (lines.length < 2) return true;
  const close = CLOSE_FENCE.exec(lines[lines.length - 1]);
  return !(close && close[1][0] === open[1][0] && close[1].length >= open[1].length);
}

/** Updates the unclosed HTML comment state across a line, ignoring `<!--`
 * inside inline code spans when outside an already-open comment. */
function trackComment(line: string, inComment: boolean): boolean {
  let pos = 0;
  let open = inComment;
  let spans: readonly [number, number][] | undefined;
  while (pos < line.length) {
    if (open) {
      const end = line.indexOf('-->', pos);
      if (end < 0) return true;
      open = false;
      pos = end + 3;
    } else {
      const start = line.indexOf('<!--', pos);
      if (start < 0) return false;
      spans ??= codeSpans(line);
      const end = spanEnd(spans, start);
      if (end >= 0) {
        pos = end;
        continue;
      }
      open = true;
      pos = start + 4;
    }
  }
  return open;
}

/** Strips inline code spans and inline HTML comments from a line so tags
 * written inside them do not affect `<details>` nesting. */
function proseOf(line: string): string {
  const spans = codeSpans(line);
  let out = '';
  let pos = 0;
  while (pos < line.length) {
    const end = spanEnd(spans, pos);
    if (end >= 0) {
      pos = end;
      continue;
    }
    if (line.startsWith('<!--', pos)) {
      const close = line.indexOf('-->', pos + 4);
      if (close < 0) break;
      pos = close + 3;
      continue;
    }
    const nextTick = line.indexOf('`', pos + 1);
    const nextComment = line.indexOf('<!--', pos + 1);
    let next = line.length;
    if (nextTick >= 0 && nextTick < next) next = nextTick;
    if (nextComment >= 0 && nextComment < next) next = nextComment;
    out += line.slice(pos, next);
    pos = next;
  }
  return out;
}

/** Counts net <details> nesting delta on a line outside inline code and HTML comments. */
function detailsDelta(line: string): number {
  const cleaned = proseOf(line);
  const opens = cleaned.match(DETAILS_OPEN)?.length ?? 0;
  const closes = cleaned.match(DETAILS_CLOSE)?.length ?? 0;
  return opens - closes;
}

/** Container prefix (`>` blockquote or list marker) stripped before checking
 * for reference-link / footnote definitions without regex backtracking. */
const CONTAINER_PREFIX = /^(?: {0,3}>[ \t]?| {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+)/;
/** Reference link or GFM footnote definition (`[id]: url` / `[^1]: note`)
 * that can resolve against content in another block. */
const CROSS_BLOCK_DEF = /^ {0,3}\[[^\]]+\]:/;
const SETEXT_UNDERLINE = /^ {0,3}(?:=+|-+)[ \t]*\r?$/;
const INDENTED_CONTINUATION = /^[ \t]+\S/;
const LIST_MARKER = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/;
const BLOCK_LIST_LINE = /(?:^|\n) {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/;

function isCrossBlockDef(line: string): boolean {
  if (!line.includes(']:')) return false;
  let rest = line;
  while (true) {
    const m = CONTAINER_PREFIX.exec(rest);
    if (!m) break;
    rest = rest.slice(m[0].length);
  }
  return CROSS_BLOCK_DEF.test(rest);
}

function firstLine(block: string): string {
  const nl = block.indexOf('\n');
  return nl < 0 ? block : block.slice(0, nl);
}

/** Incremental block-splitting state for streaming Markdown: holds settled
 * prefix blocks by reference so append-only updates scan only `md.slice(tailStart)`. */
export interface StreamBlocksState {
  readonly text: string;
  readonly blocks: readonly string[];
  readonly settledCount: number;
  readonly tailStart: number;
  readonly hasCrossBlock: boolean;
}

/** Incrementally splits Markdown into top-level blocks at blank lines outside
 * fenced code, display formulas (`$$`), multi-line HTML comments and `<details>`
 * blocks. When `prev` is given and `md` appends to `prev.text`, scans only
 * `md.slice(prev.tailStart)`, preserves exact `string` references for
 * `prev.blocks.slice(0, prev.settledCount)`, holds back the last block and any
 * block preceding a trailing setext underline (`---`/`===`) or list
 * continuation, and tracks cross-block reference-link / footnote definitions. */
export function streamBlocksIncremental(md: string, prev?: StreamBlocksState): StreamBlocksState {
  if (prev && md === prev.text) return prev;
  const reuse = Boolean(prev && md.startsWith(prev.text));
  const prefixCount = reuse ? prev!.settledCount : 0;
  const scanStart = reuse ? prev!.tailStart : 0;
  let hasCrossBlock = reuse ? prev!.hasCrossBlock : false;

  const scanned: string[] = [];
  const starts: number[] = [];
  let blockStart = -1;
  let blockEnd = -1;
  let fence: string | undefined;
  let math = false;
  let comment = false;
  let details = 0;

  let pos = scanStart;
  while (true) {
    const nl = md.indexOf('\n', pos);
    const lineEnd = nl < 0 ? md.length : nl;
    const line = md.slice(pos, lineEnd);
    const lineStart = pos;

    if (fence !== undefined) {
      if (blockStart < 0) blockStart = lineStart;
      blockEnd = lineEnd;
      const f = FENCE.exec(line);
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length && !f[2].trim()) fence = undefined;
    } else if (math) {
      if (blockStart < 0) blockStart = lineStart;
      blockEnd = lineEnd;
      if (line.trim() === '$$') math = false;
    } else if (comment) {
      if (blockStart < 0) blockStart = lineStart;
      blockEnd = lineEnd;
      comment = trackComment(line, true);
    } else {
      const f = FENCE.exec(line);
      if (f && !(f[1][0] === '`' && f[2].includes('`'))) {
        fence = f[1];
        if (blockStart < 0) blockStart = lineStart;
        blockEnd = lineEnd;
      } else if (line.trim() === '$$') {
        math = true;
        if (blockStart < 0) blockStart = lineStart;
        blockEnd = lineEnd;
      } else {
        if (!hasCrossBlock && isCrossBlockDef(line)) hasCrossBlock = true;
        if (trackComment(line, false)) {
          comment = true;
          if (blockStart < 0) blockStart = lineStart;
          blockEnd = lineEnd;
        } else {
          const nextDetails = Math.max(0, details + detailsDelta(line));
          if (details > 0 || nextDetails > 0) {
            details = nextDetails;
            if (blockStart < 0) blockStart = lineStart;
            blockEnd = lineEnd;
          } else if (line.trim() === '') {
            if (blockStart >= 0) {
              scanned.push(md.slice(blockStart, blockEnd));
              starts.push(blockStart);
              blockStart = -1;
            }
          } else {
            if (blockStart < 0) blockStart = lineStart;
            blockEnd = lineEnd;
          }
        }
      }
    }

    if (nl < 0) break;
    pos = nl + 1;
  }
  if (blockStart >= 0) {
    scanned.push(md.slice(blockStart, blockEnd));
    starts.push(blockStart);
  }

  const blocks: string[] = prefixCount > 0 ? prev!.blocks.slice(0, prefixCount) : [];
  for (let i = 0; i < scanned.length; i++) blocks.push(scanned[i]);

  for (let i = Math.max(1, prefixCount); i < blocks.length && !hasCrossBlock; i++) {
    const curFirst = firstLine(blocks[i]);
    if (INDENTED_CONTINUATION.test(curFirst) || (LIST_MARKER.test(curFirst) && BLOCK_LIST_LINE.test(blocks[i - 1]))) {
      hasCrossBlock = true;
    }
  }

  if (scanned.length === 0) {
    return {
      text: md,
      blocks,
      settledCount: prefixCount,
      tailStart: prefixCount > 0 ? prev!.tailStart : 0,
      hasCrossBlock,
    };
  }

  let newlySettled = scanned.length - 1;
  if (newlySettled > 0) {
    const tailFirst = firstLine(scanned[newlySettled]);
    if (SETEXT_UNDERLINE.test(tailFirst)) {
      newlySettled--;
    } else if (INDENTED_CONTINUATION.test(tailFirst)) {
      while (newlySettled > 0 && INDENTED_CONTINUATION.test(firstLine(scanned[newlySettled]))) {
        newlySettled--;
      }
    } else if (LIST_MARKER.test(tailFirst) && LIST_MARKER.test(firstLine(scanned[newlySettled - 1]))) {
      newlySettled--;
    }
  }

  return {
    text: md,
    blocks,
    settledCount: prefixCount + newlySettled,
    tailStart: starts[newlySettled],
    hasCrossBlock,
  };
}

/** The text's blocks: its parts between blank lines, keeping fenced code
 * blocks, display formulas between lines of `$$`, multi-line HTML comments
 * and `<details>` blocks whole. */
export function streamBlocks(md: string): string[] {
  return [...streamBlocksIncremental(md).blocks];
}
