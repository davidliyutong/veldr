// Machine-side transcript tailing for all 6 supported coding agents:
// Claude Code, Codex, Antigravity (agy), Kimi Code, Grok (JSONL files),
// and OpenCode (read-only SQLite via ReadOnlySQLiteWorker).
//
// Reads are strictly read-only, bounded in bytes and time, and never expose
// host filesystem paths or prose errors (error codes only).
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { byId, validSessionIdFor } from '#shared/agents/kinds.ts';
import {
  parseOpenCodeSession,
  tailJsonlTranscript,
  type JsonlTranscriptFormat,
  type Limits,
  type OpenCodeMessageInput,
} from '#shared/agents/transcript/index.ts';
import { TranscriptCode, TranscriptLimits, type TranscriptRef, type TranscriptTail } from '#shared/proto/agentproto/index.ts';
import { readOpenCodeSessionRows } from './opencode.ts';
import { Format, SessionError, formatOf, type Resolver } from './sessions.ts';

const POLL_WAIT_MS = 250;

function opaqueFileId(dev: number | bigint, ino: number | bigint, extra = ''): string {
  return createHash('sha256').update(`${dev}:${ino}:${extra}`).digest('hex').slice(0, 16);
}

function errorCode(e: unknown): string {
  if (e instanceof SessionError) {
    if (e.code === 'compressed') return TranscriptCode.Compressed;
    if (e.code === 'bad_id' || e.code === 'unknown_kind') return TranscriptCode.BadRequest;
  }
  return TranscriptCode.NotFound;
}

function toJsonlFormat(f: Format | null): JsonlTranscriptFormat | null {
  switch (f) {
    case Format.Claude:
      return 'claude';
    case Format.Codex:
      return 'codex';
    case Format.Agy:
      return 'agy';
    case Format.Kimi:
      return 'kimi';
    case Format.Grok:
      return 'grok';
    default:
      return null;
  }
}

export interface TailOptions {
  maxBytes?: number;
  lim?: Limits;
  signal?: AbortSignal;
}

/** Reads one page (forward or backward) of a single agent session transcript. */
export async function tailOneTranscript(r: Resolver, ref: TranscriptRef, opts: TailOptions = {}): Promise<TranscriptTail> {
  const base = { kind: ref.kind, session: ref.session };
  if (!byId(ref.kind)?.transcript || !validSessionIdFor(ref.kind, ref.session)) {
    return { ...base, first: 0, next: 0, code: TranscriptCode.BadRequest, events: [] };
  }
  const from = Number.isSafeInteger(ref.from) && ref.from >= 0 ? ref.from : 0;
  const back = ref.back === true;
  const maxBytes = Math.min(Math.max(opts.maxBytes ?? TranscriptLimits.maxTailBytes, 4096), TranscriptLimits.maxTailBytes);
  const fmt = formatOf(ref.kind);

  if (fmt === Format.OpenCode) {
    let loc;
    try {
      loc = await r.locate(ref.kind, ref.session);
    } catch (e) {
      return { ...base, first: from, next: from, code: errorCode(e), events: [] };
    }
    const st = await r.files.lstat(loc.path);
    const fileId = st ? opaqueFileId(st.dev, st.ino, ref.session) : '';
    const rows = await readOpenCodeSessionRows(r, loc.path, ref.session, opts.signal);
    if (!rows) {
      return { ...base, file: fileId || undefined, first: from, next: from, code: TranscriptCode.NotFound, events: [] };
    }
    const safeObj = (raw: string): Record<string, unknown> => {
      if (!raw) return {};
      try {
        const v: unknown = JSON.parse(raw);
        return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
      } catch {
        return {};
      }
    };
    const decodedMessages: OpenCodeMessageInput[] = rows.messages.map((m) => ({
      id: m.id,
      timeCreated: m.timeCreated,
      timeUpdated: m.timeCreated,
      data: safeObj(m.data),
      parts: m.parts.map((pt) => ({
        id: pt.id,
        timeCreated: pt.timeCreated,
        timeUpdated: pt.timeCreated,
        data: safeObj(pt.data),
      })),
    }));
    const effectiveFrom = !back && from > decodedMessages.length ? 0 : from;
    const page = parseOpenCodeSession(decodedMessages, effectiveFrom, back, maxBytes, opts.lim);
    const backEnd = from > 0 && from <= decodedMessages.length ? from : decodedMessages.length;
    return {
      ...base,
      ...(fileId ? { file: fileId } : {}),
      first: back ? page.next : effectiveFrom,
      next: back ? backEnd : page.next,
      ...(page.more ? { more: true } : {}),
      ...(rows.title ? { title: rows.title } : {}),
      events: page.events,
    };
  }

  const jsonlFmt = toJsonlFormat(fmt);
  if (!jsonlFmt) {
    return { ...base, first: 0, next: 0, code: TranscriptCode.BadRequest, events: [] };
  }

  let opened;
  try {
    opened = await r.openTranscript(ref.kind, ref.session);
  } catch (e) {
    return { ...base, first: from, next: from, code: errorCode(e), events: [] };
  }
  try {
    const st = await opened.fh.stat();
    const size = Number(st.size);
    const fileId = opaqueFileId(st.dev, st.ino);
    // If file shrank below `from` on a forward read (truncated/replaced), reset to 0.
    const effectiveFrom = !back && from > size ? 0 : from;
    const res = await tailJsonlTranscript(jsonlFmt, opened.fh, size, effectiveFrom, back, maxBytes, opts.lim, opts.signal);
    return {
      ...base,
      file: fileId,
      first: res.first,
      next: res.next,
      ...(res.more ? { more: true } : {}),
      ...(res.unknown > 0 ? { unknown: res.unknown } : {}),
      ...(res.title ? { title: res.title } : {}),
      events: res.events,
    };
  } finally {
    await opened.fh.close().catch(() => {});
  }
}

/** Reads one or more transcripts; when waitMs > 0 and every ref is a forward
 * tail that currently has no new events, waits (bounded by maxTailWaitMs and
 * signal) until any transcript grows or errors clear. */
export async function tailTranscripts(
  r: Resolver,
  refs: readonly TranscriptRef[],
  waitMs = 0,
  opts: TailOptions = {},
): Promise<TranscriptTail[]> {
  const cappedRefs = refs.slice(0, TranscriptLimits.maxTailRefs);
  const perRefBudget = Math.max(Math.floor((opts.maxBytes ?? TranscriptLimits.maxTailBytes) / Math.max(cappedRefs.length, 1)), 16 << 10);
  const clampedWait = Math.min(Math.max(Math.trunc(waitMs || 0), 0), TranscriptLimits.maxTailWaitMs);
  const deadline = clampedWait > 0 ? Date.now() + clampedWait : 0;
  const anyBack = cappedRefs.some((x) => x.back === true);

  for (;;) {
    const out: TranscriptTail[] = [];
    let hasUpdate = false;
    for (const ref of cappedRefs) {
      if (opts.signal?.aborted) break;
      const tail = await tailOneTranscript(r, ref, { ...opts, maxBytes: perRefBudget });
      out.push(tail);
      if (tail.events.length > 0 || tail.next !== ref.from || (tail.code && tail.code !== TranscriptCode.NotFound)) {
        hasUpdate = true;
      }
    }
    if (hasUpdate || anyBack || deadline === 0 || opts.signal?.aborted) return out;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return out;
    try {
      await delay(Math.min(POLL_WAIT_MS, remaining), undefined, { signal: opts.signal });
    } catch {
      return out;
    }
  }
}
