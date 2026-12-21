// Coding agent session transcripts (Claude Code, Codex, Antigravity, Kimi Code,
// Grok, OpenCode) parsed into the conversation events of agentproto (Transcript*):
// ACP v1 session updates, the user's prompts, turns and notices (docs/features/35).
//
// Every read is bounded: the text of an event, the output of a tool call,
// the length of a line (longer ones are skipped with a notice), the events
// and the decoded values of a line; and it ends with its signal.
import { TranscriptLimits, transcriptSeq, type TranscriptEvent } from '#shared/proto/agentproto/index.ts';
import { AgyRun } from './agy.ts';
import { parseClaude, parseClaudeSDK, type ClaudeSource } from './claude.ts';
import { CODEX_BACK_BYTES, CODEX_BACK_LINES, CodexForm, CodexRun, codexEvidence, codexTurnModel } from './codex.ts';
import { LineOut, NOTICE_SKIPPED, bounds, type Limits } from './events.ts';
import { PiRun, piRecord } from './pi.ts';
import { parseGrokLine } from './grok.ts';
import { parseKimiLine } from './kimi.ts';

export { cutText, type Limits } from './events.ts';
export { AgyRun, agyFrame } from './agy.ts';
export {
  CODEX_BACK_BYTES,
  CODEX_BACK_LINES,
  CodexForm,
  CodexRun,
  codexEvidence,
  codexFrame,
  codexTurnModel,
  shellCommand,
} from './codex.ts';
export { grokFrame, parseGrokLine } from './grok.ts';
export { kimiFrame, parseKimiLine } from './kimi.ts';
export { mapOpenCodeMessage, parseOpenCodeSession, type OpenCodeMessageInput } from './opencode.ts';

/** JSONL transcript formats read from a file. */
export type JsonlTranscriptFormat = 'claude' | 'codex' | 'agy' | 'kimi' | 'grok' | 'pi';

/** The longest line read: a longer one is skipped with a notice. Claude
 * Code keeps pasted images in its lines as base64, so lines of several
 * megabytes are ordinary. */
export const MAX_LINE = 8 << 20;

/** What one line of a Claude Code transcript gives, read on its own: its
 * events, and what a reader that follows a whole conversation needs to
 * name the items they belong to (the chat host's import, its adapter's
 * live frames). */
export interface Frame {
  /** The line's events, in their order. */
  events: TranscriptEvent[];
  /** For each event, the index among the line's content blocks of the
   * block it was made of; -1 for an event of no block. */
  blocks: number[];
  /** The assistant message whose content blocks the line holds, and how
   * many it holds; first is the index in the message of the first of them,
   * -1 when the line does not say (an SDK frame, an older transcript). */
  message: string;
  count: number;
  first: number;
  /** What could not be read. */
  unknown: number;
  /** The session's title the line gives; custom: the user named it. */
  title: string;
  custom: boolean;
}

const decoder = new TextDecoder();

/** The Frame of one line of a Claude Code transcript, or of one assistant
 * or user message of Claude Code's SDK protocol (its tool_use_result is
 * the line's toolUseResult), within lim. A line longer than MAX_LINE bytes
 * gives a notice that it was skipped. */
export function claudeFrame(line: Uint8Array | string, lim?: Limits): Frame {
  const o = new LineOut(bounds(lim));
  const bytes = typeof line === 'string' ? Buffer.byteLength(line) : line.length;
  if (bytes > MAX_LINE) o.notice(NOTICE_SKIPPED, { bytes });
  else if (bytes > 0) parseClaude(typeof line === 'string' ? line : decoder.decode(line), o);
  return frameOf(o);
}

/** The equivalent mapping for an already parsed SDK message. */
export function claudeSDKFrame(message: unknown, lim?: Limits): Frame {
  const o = new LineOut(bounds(lim));
  parseClaudeSDK(message, o);
  return frameOf(o);
}

function frameOf(o: LineOut): Frame {
  if (o.over) o.unknown++;
  return {
    events: o.made.map((m) => m.ev),
    blocks: o.made.map((m) => m.block - 1),
    message: o.message,
    count: o.count,
    first: o.first - 1,
    unknown: o.unknown,
    title: o.title,
    custom: o.custom,
  };
}

/** What eachClaude and tailJsonlTranscript read from: a FileHandle's read. */
export interface ReadAt {
  read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
}

/** A line of a transcript: a complete one (it ends in a newline), or the
 * part of a long line the read saw. */
interface RawLine {
  /** The offset of its first byte; n its length with the newline (for an
   * open or a continued line, of the part the read saw). */
  off: number;
  n: number;
  /** Its bytes without the newline; null when it is longer than MAX_LINE
   * (long). */
  b: Buffer | null;
  long: boolean;
  /** The part ends without the line's newline: the line does not end yet. */
  open: boolean;
  /** The part does not begin at the line's start (the read began inside
   * the line): it makes no notice, the part with the start does. */
  cont: boolean;
}

const CHUNK = 64 << 10;

async function readChecked(r: ReadAt, buf: Buffer, pos: number, signal?: AbortSignal): Promise<number> {
  if (signal?.aborted) throw signal.reason ?? new DOMException('aborted', 'AbortError');
  return (await r.read(buf, 0, buf.length, pos)).bytesRead;
}

/** The lines of r from an offset on, up to a size read before. */
async function* lines(r: ReadAt, from: number, size: number, signal?: AbortSignal): AsyncGenerator<RawLine> {
  let off = Math.min(Math.max(from, 0), size);
  // Whether off starts a line: the file's start or the byte after a newline.
  let cont = false;
  if (off > 0) {
    const one = Buffer.alloc(1);
    cont = !((await readChecked(r, one, off - 1, signal)) === 1 && one[0] === 0x0a);
  }
  let start = off;
  let parts: Buffer[] = [];
  let got = 0;
  let long = cont;
  const buf = Buffer.allocUnsafe(CHUNK);
  while (off < size) {
    const n = await readChecked(r, buf.subarray(0, Math.min(CHUNK, size - off)), off, signal);
    if (n === 0) throw new Error('transcript: the file changed while it was read');
    let i = 0;
    while (i < n) {
      const nl = buf.indexOf(0x0a, i);
      const end = nl >= 0 && nl < n ? nl + 1 : n;
      const piece = buf.subarray(i, end);
      if (!long) {
        if (got + piece.length > MAX_LINE + 1) {
          long = true;
          parts = [];
        } else parts.push(Buffer.from(piece));
      }
      got += piece.length;
      off += piece.length;
      i = end;
      if (end <= n && piece[piece.length - 1] === 0x0a) {
        const line = long ? null : Buffer.concat(parts, got).subarray(0, got - 1);
        yield { off: start, n: off - start, b: line, long, open: false, cont };
        start = off;
        parts = [];
        got = 0;
        long = false;
        cont = false;
      }
    }
  }
  // What is left is a line that does not end (yet); a long one's part is
  // skipped with a notice.
  if (long && off > start) yield { off: start, n: off - start, b: null, long: true, open: true, cont };
}

/** Reads complete lines backwards from `end` down to `floor`, yielding
 * newest-first. Lines without a trailing newline at EOF (still being written)
 * are ignored. */
async function* linesBack(
  r: ReadAt,
  end: number,
  floor: number,
  blockSize = CHUNK,
  signal?: AbortSignal,
): AsyncGenerator<{ off: number; n: number; b: Buffer | null; long: boolean }> {
  let pos = Math.max(0, end);
  const minPos = Math.max(0, floor);
  if (pos <= minPos) return;

  // Locate the last newline at or before `pos` so an incomplete final line is skipped.
  let tail: Buffer = Buffer.alloc(0);
  let tailEnd = pos;
  let foundTrailingNewline = false;

  // Fast check: if `pos` is immediately after '\n', step past that trailing '\n'
  // while keeping `tailEnd = end` so the final line's span includes its '\n'
  // without emitting a phantom 0-byte line at EOF.
  if (pos > minPos) {
    const one = Buffer.alloc(1);
    const got = await readChecked(r, one, pos - 1, signal);
    if (got === 1 && one[0] === 0x0a) {
      foundTrailingNewline = true;
      pos--;
    }
  }

  let longLine = false;
  let longLen = 0;

  while (pos > minPos) {
    const take = Math.min(blockSize, pos - minPos);
    pos -= take;
    const chunk = Buffer.allocUnsafe(take);
    let readTotal = 0;
    while (readTotal < take) {
      const n = await readChecked(r, chunk.subarray(readTotal), pos + readTotal, signal);
      if (n === 0) return;
      readTotal += n;
    }

    let cursor = take;
    while (cursor > 0) {
      const nl = chunk.lastIndexOf(0x0a, cursor - 1);
      if (!foundTrailingNewline) {
        if (nl < 0) {
          cursor = 0;
          break;
        }
        // Discard incomplete trailing bytes after the last newline.
        foundTrailingNewline = true;
        tail = Buffer.alloc(0);
        tailEnd = pos + nl + 1;
        cursor = nl;
        continue;
      }

      if (nl < 0) {
        // No newline in remaining prefix of this chunk; prepend to tail.
        const segLen = cursor;
        if (longLine) {
          longLen += segLen;
        } else if (segLen + tail.length > MAX_LINE) {
          longLine = true;
          longLen = segLen + tail.length;
          tail = Buffer.alloc(0);
        } else {
          tail = tail.length === 0 ? Buffer.from(chunk.subarray(0, cursor)) : Buffer.concat([chunk.subarray(0, cursor), tail]);
        }
        cursor = 0;
        break;
      }

      // Line spans from (pos + nl + 1) to tailEnd (inclusive of trailing '\n').
      const lineOff = pos + nl + 1;
      const lineSpan = tailEnd - lineOff;
      const prefix = chunk.subarray(nl + 1, cursor);
      if (longLine || prefix.length + tail.length > MAX_LINE) {
        yield { off: lineOff, n: lineSpan, b: null, long: true };
      } else {
        const body = tail.length === 0 ? Buffer.from(prefix) : Buffer.concat([prefix, tail]);
        // Strip the trailing '\n' if tailEnd included it (tailEnd was right after '\n').
        const clean = body.length > 0 && body[body.length - 1] === 0x0a ? body.subarray(0, body.length - 1) : body;
        yield { off: lineOff, n: lineSpan, b: clean, long: false };
      }
      tail = Buffer.alloc(0);
      tailEnd = pos + nl + 1;
      longLine = false;
      longLen = 0;
      cursor = nl;
    }
  }

  // Emit the line starting at minPos if minPos is the start of the file (or after a newline).
  if (foundTrailingNewline && tailEnd > minPos) {
    let startsLine = minPos === 0;
    if (!startsLine) {
      const one = Buffer.alloc(1);
      const got = await readChecked(r, one, minPos - 1, signal);
      startsLine = got === 1 && one[0] === 0x0a;
    }
    if (startsLine) {
      const lineSpan = tailEnd - minPos;
      if (longLine || longLen > MAX_LINE) {
        yield { off: minPos, n: lineSpan, b: null, long: true };
      } else {
        const clean = tail.length > 0 && tail[tail.length - 1] === 0x0a ? tail.subarray(0, tail.length - 1) : tail;
        yield { off: minPos, n: lineSpan, b: clean, long: false };
      }
    }
  }
}

/** Reads the Claude Code transcript r forward, from the first line that
 * starts at or after from to size, and calls fn with each complete line's
 * offset and Frame until fn returns false or signal ends (which throws its
 * reason). A line longer than MAX_LINE gives a notice that it was skipped;
 * a last line without its newline (still being written) is not read. */
export async function eachClaude(
  r: ReadAt,
  from: number,
  size: number,
  lim: Limits,
  fn: (off: number, f: Frame, source: ClaudeSource) => boolean,
  signal?: AbortSignal,
): Promise<void> {
  const l = bounds(lim);
  for await (const line of lines(r, from, size, signal)) {
    // The rest of a line that began before from.
    if (line.cont) continue;
    const o = new LineOut(l);
    const source: ClaudeSource = {};
    if (line.long) o.notice(NOTICE_SKIPPED, { bytes: line.open ? line.n : line.n - 1 });
    else {
      const text = trimLine(line.b!);
      if (text.length > 0) parseClaude(decoder.decode(text), o, source);
    }
    if (!fn(line.off, frameOf(o), source)) return;
  }
}

/** Looks back from `off` to discover Codex's rollout form (old vs new) and
 * most recent model name within CODEX_BACK_BYTES / CODEX_BACK_LINES. */
async function lookBackCodex(r: ReadAt, off: number, signal?: AbortSignal): Promise<CodexRun> {
  const run = new CodexRun();
  if (off <= 0) return run;
  const floor = Math.max(off - CODEX_BACK_BYTES - MAX_LINE - 1, 0);
  let bytes = 0;
  let count = 0;
  for await (const l of linesBack(r, off, floor, 4 << 10, signal)) {
    bytes += l.n;
    count++;
    if (!l.long && l.b && l.b.length > 0) {
      const text = decoder.decode(trimLine(l.b));
      if (run.form === CodexForm.Unknown) run.form = codexEvidence(text);
      if (run.model === '') run.model = codexTurnModel(text);
    }
    if ((run.form !== CodexForm.Unknown && run.model !== '') || count >= CODEX_BACK_LINES || bytes >= CODEX_BACK_BYTES) {
      break;
    }
  }
  return run;
}

export interface JsonlTailResult {
  events: TranscriptEvent[];
  first: number;
  next: number;
  more: boolean;
  unknown: number;
  title: string;
}

function parseLineWithFormat(
  format: JsonlTranscriptFormat,
  text: string,
  off: number,
  o: LineOut,
  codexRun: CodexRun | null,
  agyRun: AgyRun | null,
  piRun: PiRun | null,
): void {
  switch (format) {
    case 'claude':
      parseClaude(text, o);
      break;
    case 'codex':
      codexRun!.parse(text, off, o);
      break;
    case 'agy':
      agyRun!.parse(text, off, o);
      break;
    case 'kimi':
      parseKimiLine(text, off, o);
      break;
    case 'pi':
      piRun!.parse(text, o);
      break;
    case 'grok':
      parseGrokLine(text, off, o);
      break;
  }
}

function estimateEventBytes(evs: readonly TranscriptEvent[]): number {
  let n = 0;
  for (const e of evs) n += Buffer.byteLength(JSON.stringify(e)) + 2;
  return n;
}

async function piAt(r: ReadAt, off: number, signal?: AbortSignal) {
  if (off > 0)
    for await (const line of linesBack(r, off, Math.max(0, off - MAX_LINE - 1), CHUNK, signal)) {
      const row = line.b ? piRecord(decoder.decode(line.b)) : undefined;
      if (row?.type !== 'session' && typeof row?.id === 'string') return new PiRun(row.id);
      break;
    }
  return new PiRun();
}

/** Reads a bounded forward or backward page from a JSONL transcript. */
export async function tailJsonlTranscript(
  format: JsonlTranscriptFormat,
  r: ReadAt,
  size: number,
  from: number,
  back: boolean,
  maxBytes: number = TranscriptLimits.maxTailBytes,
  lim?: Limits,
  signal?: AbortSignal,
  expectedSession?: string,
): Promise<JsonlTailResult> {
  const l = bounds(lim);
  const budget = Math.min(Math.max(maxBytes, 4096), TranscriptLimits.maxTailBytes);
  if (size <= 0) return { events: [], first: 0, next: 0, more: false, unknown: 0, title: '' };

  if (format === 'pi') {
    const header = (await lines(r, 0, Math.min(size, CHUNK), signal).next()).value;
    if (!header || header.open) return { events: [], first: 0, next: 0, more: false, unknown: 0, title: '' };
    const row = header.b ? piRecord(decoder.decode(header.b)) : undefined;
    if (expectedSession && row?.id !== expectedSession) return { events: [], first: 0, next: 0, more: false, unknown: 1, title: '' };
    if (row?.type !== 'session' || row.version !== 3) {
      const o = new LineOut(l);
      o.notice('unsupported_session_version');
      const events = back || from === 0 ? o.made.map(({ ev }) => ({ ...ev, seq: transcriptSeq(0, 0) })) : [];
      return { events, first: 0, next: size, more: false, unknown: 0, title: '' };
    }
  }
  if (back) {
    const end = from <= 0 || from > size ? size : from;
    const rawLines: Array<{ off: number; n: number; text: string | null; long: boolean }> = [];
    let rawBudget = 0;
    // Collect enough raw lines going backwards so after parsing we satisfy `budget`
    // (capped at 4x budget or MAX_LINE so we never scan a huge file in one call).
    const maxRawScan = Math.min(Math.max(budget * 6, 256 << 10), MAX_LINE * 2);
    let firstOff = end;
    let lastEnd = end;
    for await (const line of linesBack(r, end, 0, CHUNK, signal)) {
      if (rawLines.length === 0) lastEnd = line.off + line.n;
      const text = line.long || !line.b ? null : decoder.decode(trimLine(line.b));
      rawLines.push({ off: line.off, n: line.n, text, long: line.long });
      firstOff = line.off;
      rawBudget += line.n;
      if (rawBudget >= maxRawScan) break;
    }
    if (rawLines.length === 0) {
      return { events: [], first: 0, next: 0, more: false, unknown: 0, title: '' };
    }
    rawLines.reverse();

    const piRun = format === 'pi' ? await piAt(r, firstOff, signal) : null;
    const codexRun = format === 'codex' ? await lookBackCodex(r, firstOff, signal) : null;
    if (codexRun) {
      codexRun.prepare(rawLines.map((x) => x.text ?? ''));
    }
    const agyRun = format === 'agy' ? new AgyRun() : null;

    // Parse collected lines chronologically so stateful runs (Codex/Agy) pair cleanly,
    // then keep the trailing slice that fits within `budget` bytes.
    const parsed: Array<{
      off: number;
      end: number;
      evs: TranscriptEvent[];
      bytes: number;
      unknown: number;
      title: string;
      custom: boolean;
    }> = [];
    for (const item of rawLines) {
      const o = new LineOut(l);
      if (item.long) o.notice(NOTICE_SKIPPED, { bytes: Math.max(item.n - 1, 0) });
      else if (item.text && item.text.length > 0) parseLineWithFormat(format, item.text, item.off, o, codexRun, agyRun, piRun);
      if (o.over) o.unknown++;
      const evs = o.made.map((m, idx) => ({ ...m.ev, seq: transcriptSeq(item.off, idx) }));
      parsed.push({
        off: item.off,
        end: item.off + item.n,
        evs,
        bytes: estimateEventBytes(evs),
        unknown: o.unknown,
        title: o.title,
        custom: o.custom,
      });
    }

    let keptBytes = 0;
    let keepFrom = parsed.length;
    for (let i = parsed.length - 1; i >= 0; i--) {
      const p = parsed[i]!;
      if (keepFrom < parsed.length && keptBytes + p.bytes > budget && keptBytes > 0) break;
      keptBytes += p.bytes;
      keepFrom = i;
    }
    const kept = parsed.slice(keepFrom);
    const outFirst = kept.length > 0 ? kept[0]!.off : firstOff;
    const outNext = kept.length > 0 ? kept[kept.length - 1]!.end : lastEnd;
    let unknown = 0;
    let title = '';
    let custom = false;
    const events: TranscriptEvent[] = [];
    for (const p of kept) {
      events.push(...p.evs);
      unknown += p.unknown;
      if (p.title && (!custom || p.custom)) {
        title = p.title;
        custom = p.custom;
      }
    }
    return { events, first: outFirst, next: outNext, more: outFirst > 0, unknown, title };
  }

  // Forward read starting at `from`.
  const start = Math.min(Math.max(from, 0), size);
  const piRun = format === 'pi' ? await piAt(r, start, signal) : null;
  const codexRun = format === 'codex' ? await lookBackCodex(r, start, signal) : null;
  const agyRun = format === 'agy' ? new AgyRun() : null;
  const events: TranscriptEvent[] = [];
  let outFirst = start;
  let outNext = start;
  let gotFirst = false;
  let usedBytes = 0;
  let unknown = 0;
  let title = '';
  let custom = false;
  let more = false;

  // For Codex starting mid-file without prior evidence, collect a small batch first if needed.
  for await (const line of lines(r, start, size, signal)) {
    if (line.cont) {
      outNext = line.off + line.n;
      continue;
    }
    if (line.open && !line.long) break;
    const text = line.long || !line.b ? '' : decoder.decode(trimLine(line.b));
    if (codexRun && codexRun.form === CodexForm.Unknown && codexRun.fallback === CodexForm.Unknown && text) {
      const ev = codexEvidence(text);
      if (ev !== CodexForm.Unknown) codexRun.fallback = ev;
    }
    const o = new LineOut(l);
    if (line.long) o.notice(NOTICE_SKIPPED, { bytes: line.open ? line.n : line.n - 1 });
    else if (text.length > 0) parseLineWithFormat(format, text, line.off, o, codexRun, agyRun, piRun);
    if (o.over) o.unknown++;
    const evs = o.made.map((m, idx) => ({ ...m.ev, seq: transcriptSeq(line.off, idx) }));
    const evBytes = estimateEventBytes(evs);
    if (events.length > 0 && usedBytes + evBytes > budget) {
      more = true;
      break;
    }
    if (!gotFirst) {
      outFirst = line.off;
      gotFirst = true;
    }
    events.push(...evs);
    usedBytes += evBytes;
    unknown += o.unknown;
    if (o.title && (!custom || o.custom)) {
      title = o.title;
      custom = o.custom;
    }
    outNext = line.off + line.n;
  }

  return { events, first: outFirst, next: outNext, more: more || outNext < size, unknown, title };
}

/** A line's bytes without the space around them. */
function trimLine(b: Buffer): Buffer {
  let i = 0;
  let j = b.length;
  const sp = (c: number) => c === 0x20 || (c >= 0x09 && c <= 0x0d);
  while (i < j && sp(b[i])) i++;
  while (j > i && sp(b[j - 1])) j--;
  return b.subarray(i, j);
}
