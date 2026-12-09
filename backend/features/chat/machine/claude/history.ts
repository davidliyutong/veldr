// Claude Code's sessions as the chat host lists and imports them: the
// transcripts of its projects directories (#machine/agents' Resolver finds
// and opens them as the user's own regular files, through no link), read
// asynchronously and mapped by the transcript's mapping
// (#shared/agents/transcript), the one the live session's messages go
// through, so that items are named alike.
import type { FileHandle } from 'node:fs/promises';
import { posix } from 'node:path';
import { validSessionId } from '#shared/agents/kinds.ts';
import { MAX_LINE as TRANSCRIPT_MAX_LINE, claudeFrame, eachClaude, type ReadAt } from '#shared/agents/transcript/index.ts';
import { formatRFC3339 } from '#shared/lib/times.ts';
import { Notice, Transcript, noticeMethod } from '#shared/proto/agentproto/index.ts';
import * as chat from '#shared/proto/chatproto/index.ts';
import { ChatProtoError, Code, EventType, TurnState, type Event } from '#shared/proto/chatproto/index.ts';
import { claudeProjectDirs, type Resolver } from '#machine/agents/sessions.ts';
import { resolvedRoot } from '#machine/agents/claude.ts';
import { gone as fileGone, readHead } from '#machine/agents/files.ts';
import { cut } from './config.ts';
import { badRequest } from './content.ts';
import { eventOf, headOf, isChunk, itemOf } from './items.ts';

/** The most of a transcript history reads, its end: an earlier part is
 * left out with a notice. */
export const MAX_HISTORY = 256 << 20;
/** The transcripts of a directory sessions considers. */
const MAX_LISTED = 4096;
/** How much of a transcript's start and end describe reads, and the most
 * lines of its start. */
const SESSION_HEAD = 1 << 20;
const SESSION_TAIL = 256 << 10;
const MAX_HEAD_LINES = 256;
/** The longest title. */
const MAX_TITLE = 512;

/** What describe reads of a transcript: its directory, its title, and the
 * title the user or Claude Code gave the session (agentTitle; "" for none,
 * title then the first prompt). */
export interface Described {
  cwd: string;
  title: string;
  agentTitle: string;
}

/** The text of a prompt's blocks, on one line. */
function promptText(blocks: unknown[] | undefined): string {
  const parts: string[] = [];
  for (const b of blocks ?? []) {
    if (typeof b !== 'object' || b === null) continue;
    const o = b as { type?: unknown; text?: unknown };
    if (o.type === 'text' && typeof o.text === 'string' && o.text.trim() !== '') parts.push(o.text.trim().split(/\s+/).join(' '));
  }
  return parts.join(' ');
}

/** The complete lines of b (each without its newline). */
function linesOf(b: Buffer, skipFirst: boolean): Buffer[] {
  const out: Buffer[] = [];
  let i = 0;
  if (skipFirst) {
    const nl = b.indexOf(0x0a);
    if (nl < 0) return out;
    i = nl + 1;
  }
  for (;;) {
    const nl = b.indexOf(0x0a, i);
    if (nl < 0) return out;
    out.push(b.subarray(i, nl));
    i = nl + 1;
  }
}

/** Reads a transcript's directory and titles from its start and its end:
 * the user's own title before one Claude Code made, the latest of each,
 * else the first prompt; null when it holds no conversation. */
export async function describeOpen(fh: FileHandle, size: number): Promise<Described | null> {
  let cwd = '';
  let title = '';
  let custom = '';
  let prompt = '';
  const take = (line: Buffer) => {
    const s = line.toString('utf8');
    if (cwd === '' && s.includes('"cwd"')) {
      try {
        const v = JSON.parse(s) as { type?: unknown; cwd?: unknown };
        if (typeof v.cwd === 'string' && v.cwd !== '' && (v.type === 'user' || v.type === 'assistant' || v.type === 'system'))
          cwd = clean(v.cwd);
      } catch {
        // no conversation line
      }
    }
    const fr = claudeFrame(s, { text: MAX_TITLE });
    if (fr.title !== '') {
      if (fr.custom) custom = fr.title;
      else title = fr.title;
    }
    for (const ev of fr.events) if (prompt === '' && ev.t === Transcript.User) prompt = promptText(ev.content);
  };
  const head = await readHead(fh, SESSION_HEAD);
  for (const l of linesOf(head, false).slice(0, MAX_HEAD_LINES)) take(l);
  if (size > SESSION_HEAD) {
    const start = Math.max(size - SESSION_TAIL, SESSION_HEAD);
    const b = Buffer.allocUnsafe(size - start);
    let got = 0;
    while (got < b.length) {
      const { bytesRead } = await fh.read(b, got, b.length - got, start + got);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    // The first line read is a part of one.
    for (const l of linesOf(b.subarray(0, got), true)) take(l);
  }
  if (cwd === '') return null;
  return { cwd, title: cut((custom || title || prompt).trim(), MAX_TITLE), agentTitle: cut((custom || title).trim(), MAX_TITLE) };
}

/** describeOpen of the transcript at path, a regular file of the user's
 * own reached through no link; null when it is none. */
async function describe(r: Resolver, path: string): Promise<Described | null> {
  let o;
  try {
    o = await r.files.openStrict(path);
  } catch {
    return null;
  }
  try {
    return await describeOpen(o.fh, Number(o.st.size));
  } catch {
    return null;
  } finally {
    await o.fh.close().catch(() => {});
  }
}

const clean = (p: string): string => {
  const c = posix.normalize(p);
  return c.length > 1 && c.endsWith('/') ? c.slice(0, -1) : c;
};

/** The title the user or Claude Code gave session id, as its transcript
 * has it; "" for none. */
export async function titleOf(r: Resolver, id: string): Promise<string> {
  const f = await r.locate('claude', id);
  const d = await describe(r, f.path);
  return d?.agentTitle.trim() ?? '';
}

/** A transcript sessions found. */
interface Listed {
  id: string;
  path: string;
  /** Its modification time in nanoseconds. */
  mod: bigint;
}

const cursorOf = (f: Listed): string => `${f.mod}:${f.id}`;

/** Whether f comes after the cursor c in sessions' order (the most recent
 * first, then by id). */
const after = (f: Listed, c: Listed | null): boolean => !c || (f.mod !== c.mod ? f.mod < c.mod : f.id > c.id);

function parseCursor(s: string): Listed | null {
  if (s === '') return null;
  const i = s.indexOf(':');
  const ns = s.slice(0, i);
  const id = s.slice(i + 1);
  if (i < 0 || !/^-?\d+$/.test(ns) || !validSessionId(id)) throw badRequest('not a cursor');
  return { id, path: '', mod: BigInt(ns) };
}

/** The transcripts in the projects directories of the configuration
 * directory d that may hold cwd's; the projects directory is resolved
 * through links, nothing below it is followed. */
async function transcriptsOf(r: Resolver, d: string, cwd: string): Promise<Listed[]> {
  const root = await resolvedRoot(r, posix.join(d, 'projects'));
  if (!root) return [];
  const out: Listed[] = [];
  for (const dir of await claudeProjectDirs(r, root, cwd)) {
    const st = await r.files.lstat(dir);
    if (!st?.isDirectory()) continue;
    const ents = await r.files.readDir(dir, MAX_LISTED);
    for (const e of ents) {
      if (!e.name.endsWith('.jsonl') || !e.isFile()) continue;
      const id = e.name.slice(0, -'.jsonl'.length);
      if (!validSessionId(id)) continue;
      const path = posix.join(dir, e.name);
      const s = await r.files.lstat(path);
      if (s?.isFile()) out.push({ id, path, mod: s.mtimeNs });
    }
  }
  return out;
}

/** Claude Code's sessions of a directory, the most recently active first:
 * the transcripts of its projects directories (of every configuration
 * directory of the user's) that say they ran in it, each a regular file of
 * the user's own reached through no link. The cursor is where the page
 * before ended. */
export async function sessionsOf(
  r: Resolver,
  cwd: string,
  cursor: string,
  page: number,
  signal: AbortSignal,
): Promise<{ sessions: chat.Session[]; next: string }> {
  if (!posix.isAbsolute(cwd)) throw badRequest('the directory is not an absolute path');
  cwd = clean(cwd);
  const c = parseCursor(cursor);
  const found: Listed[] = [];
  const seen = new Set<string>();
  for (const d of r.claudeDirs())
    for (const f of await transcriptsOf(r, d, cwd))
      if (!seen.has(f.id) && after(f, c)) {
        seen.add(f.id);
        found.push(f);
      }
  found.sort((a, b) => (a.mod !== b.mod ? (b.mod > a.mod ? 1 : -1) : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const sessions: chat.Session[] = [];
  let next = '';
  for (let i = 0; i < found.length; i++) {
    signal.throwIfAborted();
    if (sessions.length === page) {
      next = cursorOf(found[i - 1]!);
      break;
    }
    const f = found[i]!;
    const info = await describe(r, f.path);
    if (!info || info.cwd !== cwd) continue;
    const s: chat.Session = { sessionId: f.id, cwd };
    if (info.title) s.title = info.title;
    s.updatedAt = formatRFC3339(new Date(Number(f.mod / 1000000n)));
    sessions.push(s);
  }
  return { sessions, next };
}

/** Streaming depth-1 JSON scanner that extracts a line's top-level "uuid"
 * string value in O(1) memory regardless of line length (up to MAX_LINE). */
class UuidLineScanner {
  private depth = 0;
  private inStr = false;
  private esc = false;
  private expectKey = false;
  private readingKey = false;
  private afterKey = false;
  private readingVal = false;
  private key = '';
  private val = '';
  private found = '';
  private failed = false;

  reset(): void {
    this.depth = 0;
    this.inStr = false;
    this.esc = false;
    this.expectKey = false;
    this.readingKey = false;
    this.afterKey = false;
    this.readingVal = false;
    this.key = '';
    this.val = '';
    this.found = '';
    this.failed = false;
  }

  feed(buf: Uint8Array, start: number, end: number): void {
    if (this.found !== '' || this.failed) return;
    for (let i = start; i < end; i++) {
      const b = buf[i]!;
      if (this.inStr) {
        if (this.esc) {
          this.esc = false;
          if (this.readingKey) this.key += '?';
          else if (this.readingVal) this.readingVal = false;
          continue;
        }
        if (b === 0x5c /* \\ */) {
          this.esc = true;
          continue;
        }
        if (b === 0x22 /* " */) {
          this.inStr = false;
          if (this.readingKey) {
            this.readingKey = false;
            this.afterKey = true;
          } else if (this.readingVal) {
            this.readingVal = false;
            this.found = this.val;
            return;
          }
          continue;
        }
        if (this.readingKey) {
          if (this.key.length < 8) this.key += String.fromCharCode(b);
        } else if (this.readingVal) {
          if (this.val.length < 128) this.val += String.fromCharCode(b);
          else this.readingVal = false;
        }
        continue;
      }

      if (b === 0x20 || b === 0x09 || b === 0x0d) continue;

      if (this.depth === 0) {
        if (b === 0x7b /* { */) {
          this.depth = 1;
          this.expectKey = true;
        } else {
          this.failed = true;
          return;
        }
        continue;
      }

      if (b === 0x22 /* " */) {
        this.inStr = true;
        if (this.depth === 1 && this.expectKey) {
          this.expectKey = false;
          this.readingKey = true;
          this.key = '';
        } else if (this.depth === 1 && this.readingVal) {
          this.val = '';
        }
        continue;
      }

      if (this.depth === 1 && this.afterKey) {
        this.afterKey = false;
        if (b === 0x3a /* : */) {
          if (this.key === 'uuid') this.readingVal = true;
          continue;
        }
        this.failed = true;
        return;
      }

      if (this.depth === 1 && this.readingVal) this.readingVal = false;

      if (b === 0x7b /* { */ || b === 0x5b /* [ */) {
        this.depth++;
        this.expectKey = false;
      } else if (b === 0x7d /* } */ || b === 0x5d /* ] */) {
        this.depth--;
        this.expectKey = false;
        if (this.depth === 0) return;
      } else if (b === 0x2c /* , */ && this.depth === 1) {
        this.expectKey = true;
      }
    }
  }

  finish(): string {
    const out = this.found;
    this.reset();
    return validSessionId(out) ? out : '';
  }
}

/** Pass-through ReadAt proxy that captures each complete transcript line's
 * top-level "uuid" keyed by its byte offset, with zero extra disk reads. */
class UuidProxy implements ReadAt {
  private readonly uuids = new Map<number, string>();
  private readonly scanner = new UuidLineScanner();
  private lineStart: number;
  private lineLen = 0;
  private cont = false;
  private readonly fh: FileHandle;
  private readonly start: number;

  constructor(fh: FileHandle, start: number) {
    this.fh = fh;
    this.start = start;
    this.lineStart = start;
  }

  async read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesRead: number }> {
    const res = await this.fh.read(buffer, offset, length, position);
    if (res.bytesRead === 0) {
      if (this.lineLen > 0) {
        const uuid = !this.cont && this.lineLen <= TRANSCRIPT_MAX_LINE ? this.scanner.finish() : (this.scanner.reset(), '');
        if (uuid !== '') this.uuids.set(this.lineStart, uuid);
        this.lineLen = 0;
        this.cont = false;
      }
      return res;
    }
    if (position < this.start) {
      // eachClaude's 1-byte probe at start - 1 to check whether start begins a line.
      this.cont = !(res.bytesRead === 1 && buffer[offset] === 0x0a);
      return res;
    }
    const end = offset + res.bytesRead;
    let i = offset;
    while (i < end) {
      const nl = buffer.indexOf(0x0a, i);
      const segEnd = nl >= 0 && nl < end ? nl : end;
      this.lineLen += segEnd - i;
      if (!this.cont && this.lineLen <= TRANSCRIPT_MAX_LINE) this.scanner.feed(buffer, i, segEnd);
      if (nl >= 0 && nl < end) {
        const uuid = !this.cont && this.lineLen <= TRANSCRIPT_MAX_LINE ? this.scanner.finish() : (this.scanner.reset(), '');
        if (uuid !== '') this.uuids.set(this.lineStart, uuid);
        this.lineStart = position + (nl - offset) + 1;
        this.lineLen = 0;
        this.cont = false;
        i = nl + 1;
      } else {
        i = end;
      }
    }
    return res;
  }

  take(off: number): string {
    const u = this.uuids.get(off) ?? '';
    if (u !== '') this.uuids.delete(off);
    return u;
  }
}

interface Checkpoint {
  offset: number;
  /** Events in the matching line through the item. */
  skip: number;
  open: boolean;
  blocks: Map<string, number>;
}

/** The events of a transcript in order: its turns end
 * once each (a turn that ends without a line saying so at the next prompt
 * or the transcript's end), the usage of each response left out, items
 * named as the live session names them, and entryUuid set to each JSONL
 * line's top-level transcript UUID. */
async function walk(
  fh: FileHandle,
  size: number,
  emit: (ev: Event) => void,
  signal: AbortSignal,
  { after = '', resume }: { after?: string; resume?: Checkpoint } = {},
): Promise<Checkpoint | undefined> {
  const start = resume?.offset ?? Math.max(size - MAX_HISTORY, 0);
  if (!resume && start > 0) emit({ t: EventType.Notice, method: noticeMethod(Notice.Skipped), params: { bytes: start } });
  let open = resume?.open ?? false;
  const blocks = resume?.blocks ?? new Map<string, number>();
  let checkpoint: Checkpoint | undefined;
  // Keep the original value of counts changed since the last match. This
  // restores the start of its line without copying the whole map per match.
  const changed = new Map<string, number | undefined>();
  const proxy = new UuidProxy(fh, start);
  await eachClaude(
    proxy,
    start,
    size,
    {},
    (off, fr) => {
      const uuid = proxy.take(off);
      const wasOpen = open;
      let ordinal = 0;
      const put = (ev: Event) => {
        ordinal++;
        if (after && ev.item === after) {
          checkpoint = { offset: off, skip: ordinal, open: wasOpen, blocks };
          changed.clear();
        }
        if (!resume || off !== resume.offset || ordinal > resume.skip) emit(ev);
      };
      const previous = blocks.get(fr.message);
      let base = previous ?? 0;
      if (fr.first >= 0) base = fr.first;
      fr.events.forEach((tev, k) => {
        // The program's own queue: a chat has its own (queued events).
        if (tev.t === Transcript.Queue) return;
        const ev = eventOf(tev);
        if (tev.at) ev.at = tev.at;
        if (ev.t === EventType.Turn) {
          if (ev.state === TurnState.Start && open) {
            // The turn before ended without a line saying so.
            const end: Event = { t: EventType.Turn, state: TurnState.End };
            if (ev.at) end.at = ev.at;
            put(end);
          } else if (ev.state !== TurnState.Start && !open) {
            // Claude Code records the end twice (the response's stop and
            // turn_duration).
            return;
          }
          open = ev.state === TurnState.Start;
        } else if (ev.t === EventType.Update) {
          const h = headOf(ev.update);
          if (h.sessionUpdate === 'usage_update') return;
          if (isChunk(h.sessionUpdate) && fr.message !== '') ev.item = itemOf(fr.message, base + Math.max(fr.blocks[k] ?? -1, 0));
          else if (h.toolCallId !== '') ev.item = h.toolCallId;
          if (uuid !== '') ev.entryUuid = uuid;
        } else if (ev.t === EventType.User) {
          if (uuid !== '') {
            ev.item = uuid;
            ev.entryUuid = uuid;
          }
        } else if (ev.t === EventType.Notice) {
          if (uuid !== '') ev.entryUuid = uuid;
        }
        put(ev);
      });
      if (fr.message !== '') {
        const count = Math.max(previous ?? 0, base + fr.count);
        if (count !== previous) {
          if (checkpoint && !changed.has(fr.message)) changed.set(fr.message, previous);
          blocks.set(fr.message, count);
        }
      }
      return true;
    },
    signal,
  );
  if (open) emit({ t: EventType.Turn, state: TurnState.End });
  for (const [message, count] of changed) {
    if (count === undefined) blocks.delete(message);
    else blocks.set(message, count);
  }
  return checkpoint;
}

/** Emits the stored events of a session's conversation from its
 * transcript, oldest first; after the item an earlier history emitted last,
 * only what came after it (the turns made in a terminal since). The whole
 * conversation starts with an info event of the session's title, when the
 * transcript has one (the user's own before Claude Code's). */
export async function historyOf(
  r: Resolver,
  p: { sessionId: string; cwd: string; after: string },
  emit: (ev: Event) => void,
  signal: AbortSignal,
): Promise<void> {
  if (!validSessionId(p.sessionId)) throw badRequest('not a session id');
  let fh: FileHandle;
  try {
    fh = (await r.openLocated('claude', p.sessionId)).fh;
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === 'not_found' || code === 'compressed' || fileGone(e))
      throw new ChatProtoError({ code: Code.NotFound, message: 'claude: no transcript of the session' });
    throw e;
  }
  try {
    const st = await fh.stat();
    const info = await describeOpen(fh, st.size);
    if (info && info.cwd !== '' && p.cwd !== '' && info.cwd !== clean(p.cwd)) throw badRequest('the session ran in another directory');
    let resume: Checkpoint | undefined;
    if (p.after !== '') {
      resume = await walk(fh, st.size, () => {}, signal, { after: p.after });
      if (!resume) throw new ChatProtoError({ code: Code.NotFound, message: 'claude: the transcript has no item ' + p.after });
    } else if (info && info.agentTitle !== '') emit({ t: EventType.Info, chat: { title: info.agentTitle } as chat.Chat });
    // The turn's end the chat has after the item already.
    let skipping = !!resume;
    await walk(
      fh,
      st.size,
      (ev) => {
        if (skipping && ev.t === EventType.Turn && ev.state !== TurnState.Start) return;
        skipping = false;
        emit(ev);
      },
      signal,
      { resume },
    );
  } finally {
    await fh.close().catch(() => {});
  }
}
