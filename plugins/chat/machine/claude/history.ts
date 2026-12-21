// Claude Code's sessions as the chat host lists and imports them: the
// transcripts of its projects directories (#machine/agents' Resolver finds
// and opens them as the user's own regular files, through no link), read
// asynchronously and mapped by the transcript's mapping
// (#shared/agents/transcript), the one the live session's messages go
// through, so that items are named alike.
import type { FileHandle } from 'node:fs/promises';
import { posix } from 'node:path';
import { validSessionId } from '../../../../backend/shared/agents/kinds.ts';
import { eachClaude } from '../../../../backend/shared/agents/transcript/index.ts';
import { formatRFC3339 } from '../../../../backend/shared/lib/times.ts';
import { Notice, Transcript, noticeMethod } from '../../../../backend/shared/proto/agentproto/index.ts';
import * as chat from '../../../../backend/shared/proto/chatproto/index.ts';
import { ChatProtoError, Code, EventType, TurnState, type Event } from '../../../../backend/shared/proto/chatproto/index.ts';
import { claudeProjectDirs, type Resolver } from '../../../../backend/machine/agents/sessions.ts';
import { resolvedRoot } from '../../../../backend/machine/agents/claude.ts';
import { gone as fileGone } from '../../../../backend/machine/agents/files.ts';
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

/** Prefer the latest custom title over generated titles and the first prompt.
 * Only conversation lines establish the working directory. */
export async function describeOpen(fh: FileHandle, size: number, signal?: AbortSignal): Promise<Described | null> {
  let cwd = '';
  let title = '';
  let custom = '';
  let prompt = '';
  const scan = async (start: number, end: number, limit = Infinity) => {
    let next = end;
    await eachClaude(
      fh,
      start,
      end,
      { text: MAX_TITLE },
      (off, frame, source) => {
        if (limit-- <= 0) {
          next = off;
          return false;
        }
        if (!cwd && source.cwd) cwd = clean(source.cwd);
        if (frame.title) {
          if (frame.custom) custom = frame.title;
          else title = frame.title;
        }
        for (const ev of frame.events) if (!prompt && ev.t === Transcript.User) prompt = promptText(ev.content);
        return true;
      },
      signal,
    );
    return next;
  };

  const next = await scan(0, Math.min(size, SESSION_HEAD), MAX_HEAD_LINES);
  if (next < size) await scan(Math.max(next, size - SESSION_TAIL), size);
  if (!cwd) return null;
  const agentTitle = cut(custom || title, MAX_TITLE);
  return { cwd, title: agentTitle || cut(prompt, MAX_TITLE), agentTitle };
}

/** describeOpen of the transcript at path, a regular file of the user's
 * own reached through no link; null when it is none. */
async function describe(r: Resolver, path: string, signal?: AbortSignal): Promise<Described | null> {
  let o;
  try {
    o = await r.files.openStrict(path);
  } catch {
    return null;
  }
  try {
    return await describeOpen(o.fh, Number(o.st.size), signal);
  } catch {
    signal?.throwIfAborted();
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
  return d?.agentTitle ?? '';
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
    const info = await describe(r, f.path, signal);
    if (!info || info.cwd !== cwd) continue;
    const s: chat.Session = { sessionId: f.id, cwd };
    if (info.title) s.title = info.title;
    s.updatedAt = formatRFC3339(new Date(Number(f.mod / 1000000n)));
    sessions.push(s);
  }
  return { sessions, next };
}

interface Checkpoint {
  offset: number;
  /** Events in the matching line through the item. */
  skip: number;
  /** Expected item identifier at (offset, skip) to detect mid-file rewrites between passes. */
  item: string;
  open: boolean;
  blocks: Map<string, number>;
}

type HistoryPass =
  | { kind: 'find'; item: string }
  | { kind: 'resume'; from: Checkpoint; emit: (ev: Event) => void }
  | { kind: 'read'; emit: (ev: Event) => void };

/** Find the last occurrence of an item (a tool result can share its call's ID)
 * or stream events without buffering the rest of the transcript. */
async function walk(
  fh: FileHandle,
  size: number,
  pass: HistoryPass,
  signal: AbortSignal,
): Promise<{ checkpoint?: Checkpoint; matched: boolean }> {
  const resume = pass.kind === 'resume' ? pass.from : undefined;
  const start = resume?.offset ?? Math.max(size - MAX_HISTORY, 0);
  if (pass.kind === 'read' && start > 0) pass.emit({ t: EventType.Notice, method: noticeMethod(Notice.Skipped), params: { bytes: start } });
  let open = resume?.open ?? false;
  const blocks = resume?.blocks ?? new Map<string, number>();
  let checkpoint: Checkpoint | undefined;
  let resumeMatched = pass.kind !== 'resume';
  let resumeFailed = false;
  // Keep the original value of counts changed since the last match. This
  // restores the start of its line without copying the whole map per match.
  const changed = new Map<string, number | undefined>();
  await eachClaude(
    fh,
    start,
    size,
    {},
    (off, fr, source) => {
      if (resumeFailed) return false;
      const uuid = source.uuid && validSessionId(source.uuid) ? source.uuid : '';
      const wasOpen = open;
      let ordinal = 0;
      const put = (ev: Event) => {
        if (resumeFailed) return;
        ordinal++;
        if (pass.kind === 'find') {
          if (ev.item === pass.item) {
            checkpoint = { offset: off, skip: ordinal, item: pass.item, open: wasOpen, blocks };
            changed.clear();
          }
          return;
        }
        if (pass.kind === 'resume') {
          if (off === pass.from.offset && ordinal < pass.from.skip) return;
          if (off === pass.from.offset && ordinal === pass.from.skip) {
            if (ev.item !== pass.from.item) {
              resumeFailed = true;
              return;
            }
            resumeMatched = true;
            return;
          }
          if (!resumeMatched) {
            resumeFailed = true;
            return;
          }
          // The host has already closed the turn containing the saved item.
          if (ev.t === EventType.Turn && ev.state !== TurnState.Start) return;
          pass = { kind: 'read', emit: pass.emit };
        }
        pass.emit(ev);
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
        }
        if (uuid && (ev.t === EventType.Update || ev.t === EventType.User || ev.t === EventType.Notice)) {
          ev.entryUuid = uuid;
          if (ev.t === EventType.User) ev.item = uuid;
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
      return !resumeFailed;
    },
    signal,
  );
  if (open && pass.kind === 'read') pass.emit({ t: EventType.Turn, state: TurnState.End });
  for (const [message, count] of changed) {
    if (count === undefined) blocks.delete(message);
    else blocks.set(message, count);
  }
  return { checkpoint, matched: resumeMatched && !resumeFailed };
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
    const info = await describeOpen(fh, st.size, signal);
    if (info && p.cwd && info.cwd !== clean(p.cwd)) throw badRequest('the session ran in another directory');
    if (p.after) {
      for (let attempt = 0; ; attempt++) {
        const curSize = attempt === 0 ? st.size : (await fh.stat()).size;
        const { checkpoint: from } = await walk(fh, curSize, { kind: 'find', item: p.after }, signal);
        if (!from) throw new ChatProtoError({ code: Code.NotFound, message: 'claude: the transcript has no item ' + p.after });
        const { matched } = await walk(fh, curSize, { kind: 'resume', from, emit }, signal);
        if (matched) break;
        if (attempt > 0) {
          throw new ChatProtoError({ code: Code.NotFound, message: 'claude: the transcript changed while reading ' + p.after });
        }
      }
    } else {
      if (info?.agentTitle) emit({ t: EventType.Info, chat: { title: info.agentTitle } as chat.Chat });
      await walk(fh, st.size, { kind: 'read', emit }, signal);
    }
  } finally {
    await fh.close().catch(() => {});
  }
}
