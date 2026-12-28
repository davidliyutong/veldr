// Chat fork, cross-agent switch (with lineage traversal), conversation export,
// and paged event history reads for Host.
import type { ChatSpec } from '../../../../../backend/shared/agents/kinds.ts';
import type { Logger } from '../../../../../backend/shared/lib/log.ts';
import { Notice, noticeMethod } from '../../../../../backend/shared/proto/agentproto/index.ts';
import * as chat from '../../../../../backend/shared/proto/chatproto/index.ts';
import type { Adapter, ClientInfo } from '../../adapter.ts';
import type { AgentProcesses } from '../../agentproc.ts';
import { resolveAdapterCommand } from '../../runtime.ts';
import { SESSION_ID, errorOf, isUserTurn, now, transcriptUuid, turnBoundaryIdx, type Chat } from '../chat.ts';
import { agentEnv, type Env } from '../env.ts';
import { AGENT_TITLE_RUNES, clip } from '../events.ts';
import { exportJson, exportMarkdown } from '../export.ts';
import { buildHandoffSeed, clampHandoffBytes, summarizeHandoffNotice, type HandoffSeed, type HandoffSegment } from '../handoff.ts';
import { emptyCapabilities, timeOf, type Journal, type Row } from '../journal.ts';
import type { Request } from '../requests.ts';
import { admitMode, refusal, startOptions, validateEnv, type HostTiming } from './runtime.ts';

/** Narrow Host surface required by fork, switch, export, and events ops. */
export interface TransferHost {
  readonly o: HostTiming;
  readonly logger: Logger;
  readonly procs: AgentProcesses;
  readonly client: ClientInfo;
  readonly journal: Journal;
  readonly signal: AbortSignal;
  readonly stopping: boolean;
  readonly chats: Map<string, Chat>;
  settings(): chat.ClampedHostSettings;
  spec(kind: string | undefined): { spec: ChatSpec; adapter: Adapter } | chat.ChatError;
  env(signal: AbortSignal): Promise<Env>;
  lookup(id: string | undefined): Chat | undefined;
  prepareChatConfig(r: Row, fromJournal: boolean): void;
  createChat(r: Row, env?: Record<string, string>, managed?: chat.ManagedConfigState): Chat;
  enqueueNewTurn<T>(fn: () => Promise<T>): Promise<T>;
  roomForChat(): Promise<chat.ChatError | undefined>;
  track(p: Promise<unknown>): void;
  pokeQuiet(): void;
  logf(line: string): void;
}

/** Forks a chat (optionally up to req.upToSeq) using native adapter.fork where
 * supported and falling back to a context-seeded session otherwise. */
export async function forkChatOp(h: TransferHost, req: Request): Promise<chat.Response> {
  const src = h.lookup(req.chat);
  if (!src || src.deleted) return refusal(chat.Code.UnknownChat, 'no such chat');
  // A side chat forks through the newest finished turn beside a turn that
  // runs: the events up to it are stored and no more change, so the chat
  // is not held, and its turn goes on.
  const side = req.side === true;
  const beside = side && !src.starting && !src.held && src.busy();
  if (!beside && (src.starting || src.held || src.busy())) return refusal(chat.Code.Busy, 'a turn runs');
  if (side && src.r.turnEnd === 0) return refusal(chat.Code.Busy, 'no turn of the chat has finished');
  if (h.stopping) return refusal(chat.Code.Ended, 'the host stops');
  const reqEnv = validateEnv(req.env);
  if (reqEnv === null) return refusal(chat.Code.BadRequest, 'env: invalid environment variables');
  const found = h.spec(src.r.chat.kind);
  if ('code' in found) return { error: found };
  if (req.collab && found.spec.collaboration === false) return refusal(chat.Code.Unsupported, 'collaboration unavailable');
  if (!beside) src.held = true;
  try {
    await src.flush();
    const upToSeq = beside ? src.r.turnEnd : side ? undefined : req.upToSeq;
    if (upToSeq !== undefined && (upToSeq < 1 || upToSeq > src.r.chat.seq)) return refusal(chat.Code.BadRequest, 'upToSeq out of range');

    const storedAll = await h.journal.allEvents(src.id);
    const parsedAll: chat.Event[] = [];
    for (const row of storedAll) {
      try {
        parsedAll.push(JSON.parse(row.line) as chat.Event);
      } catch {
        // skip
      }
    }
    const lastSeq = parsedAll.at(-1)?.seq ?? src.r.chat.seq;
    // Normalize upToSeq: when pointing at a user turn (User or Queued(taken)),
    // extend to the end of that turn (right before the next user turn, or full
    // session if it is the last turn) so journal and native session stay aligned.
    let resolvedUpToSeq = upToSeq;
    if (resolvedUpToSeq !== undefined) {
      const targetIdx = parsedAll.findIndex((e) => e.seq === resolvedUpToSeq);
      if (targetIdx >= 0 && isUserTurn(parsedAll[targetIdx]!)) {
        let nextUserIdx = -1;
        for (let i = targetIdx + 1; i < parsedAll.length; i++) {
          if (isUserTurn(parsedAll[i]!)) {
            nextUserIdx = i;
            break;
          }
        }
        if (nextUserIdx < 0) {
          resolvedUpToSeq = lastSeq;
        } else {
          const nextBoundary = turnBoundaryIdx(parsedAll, nextUserIdx);
          const endIdx = Math.max(targetIdx, nextBoundary - 1);
          resolvedUpToSeq = parsedAll[endIdx]!.seq ?? resolvedUpToSeq;
        }
      }
    }

    const partial = resolvedUpToSeq !== undefined && resolvedUpToSeq < lastSeq;
    const kept = partial ? parsedAll.filter((e) => (e.seq ?? 0) <= resolvedUpToSeq!) : parsedAll;
    const copyBound = partial ? resolvedUpToSeq : lastSeq > 0 ? lastSeq : undefined;

    // Extract native turn/message boundary hints for partial forks.
    let upToMessageId: string | undefined;
    let lastTurnId: string | undefined;
    let beforeTurnId: string | undefined;
    if (partial) {
      for (let i = kept.length - 1; i >= 0; i--) {
        const ev = kept[i]!;
        if (ev.parent) continue;
        if (!upToMessageId) {
          const uid = transcriptUuid(ev);
          if (uid) upToMessageId = uid;
        }
        if (!lastTurnId && ev.t === chat.EventType.Turn && ev.item) lastTurnId = ev.item;
        if (upToMessageId && lastTurnId) break;
      }
      for (const ev of parsedAll) {
        if ((ev.seq ?? 0) <= resolvedUpToSeq! || ev.parent || !ev.item) continue;
        if (ev.t === chat.EventType.Turn) {
          beforeTurnId = ev.item;
          break;
        }
      }
    }

    const customTitle = req.title ? clip(req.title, AGENT_TITLE_RUNES).trim() : '';
    const title = customTitle || (src.r.chat.title ? clip(`${src.r.chat.title} (${side ? 'side' : 'fork'})`, AGENT_TITLE_RUNES) : '');

    let nativeSessionId = '';
    const sliceBy = found.adapter.meta?.partialForkBy ?? 'any';
    const hasNativeSlice =
      !partial ||
      (sliceBy === 'none'
        ? false
        : sliceBy === 'message'
          ? !!upToMessageId
          : sliceBy === 'turn'
            ? !!(beforeTurnId || lastTurnId)
            : !!(upToMessageId || beforeTurnId || lastTurnId));
    if (found.adapter.fork && src.r.chat.sessionId !== '' && !src.r.fresh && hasNativeSlice) {
      const signal = AbortSignal.any([h.signal, AbortSignal.timeout(h.o.startTimeout)]);
      const env = agentEnv(await h.env(signal), found.spec.env, src.r.chat.cwd);
      const resolved = await resolveAdapterCommand(found.adapter, found.spec, env, signal);
      if (resolved.ok) {
        try {
          const res = await found.adapter.fork(
            {
              kind: src.r.chat.kind,
              argv: resolved.argv,
              env,
              cwd: src.r.chat.cwd,
              sessionId: src.r.chat.sessionId,
              ...(partial ? { partial: true } : {}),
              ...(upToMessageId ? { upToMessageId } : {}),
              ...(lastTurnId ? { lastTurnId } : {}),
              ...(beforeTurnId ? { beforeTurnId } : {}),
              ...(title ? { title } : {}),
              procs: h.procs.forSession(src.id, src.r.chat.kind, src.r.chat.sessionId),
              logger: h.logger,
              client: h.client,
            },
            signal,
          );
          if (res?.sessionId && SESSION_ID.test(res.sessionId)) nativeSessionId = res.sessionId;
        } catch (e) {
          const ce = errorOf(e, signal);
          if (ce.code !== chat.Code.Unsupported) return { error: ce };
        }
      }
    }

    const native = nativeSessionId !== '';
    // A side chat is the agent's own fork of the session or none: a chat
    // seeded with a digest would be another conversation.
    if (side && !native) return refusal(chat.Code.Unsupported, 'the agent does not fork this session');
    return await h.enqueueNewTurn(async (): Promise<chat.Response> => {
      const room = await h.roomForChat();
      if (room) return { error: room };
      if (h.stopping) return refusal(chat.Code.Ended, 'the host stops');
      const t = timeOf(now());
      const newId = chat.newChatID();
      const opts: chat.Options = { ...src.r.options };
      if (opts.mode === chat.Mode.Full && !h.settings().allowFull) opts.mode = chat.Mode.Default;
      const workspaceId =
        (typeof req.workspaceId === 'string' && req.workspaceId.trim() !== '' ? req.workspaceId.trim().slice(0, 128) : '') ||
        src.r.chat.workspaceId ||
        '';
      const r: Row = {
        chat: {
          id: newId,
          kind: src.r.chat.kind,
          title,
          cwd: src.r.chat.cwd,
          sessionId: nativeSessionId,
          state: chat.State.Starting,
          status: chat.Status.Idle,
          created: t,
          updated: t,
          seq: 0,
          seen: 0,
          capabilities: emptyCapabilities(),
          ...(side ? { sideOf: src.id } : {}),
          ...(workspaceId ? { workspaceId } : {}),
        },
        turnEnd: 0,
        options: opts,
        historyAfter: '',
        bytes: 0,
        fresh: !native,
        renamed: !!(customTitle || src.r.renamed || title),
        untrustedTold: false,
        ...(req.collab ? { collab: true } : {}),
      };
      h.prepareChatConfig(r, false);
      try {
        await h.journal.insertChat(r);
        const copied = await h.journal.copyEventsUpTo(src.id, newId, copyBound);
        r.chat.seq = copied.seq;
        r.chat.seen = copied.seq;
        r.bytes = copied.bytes;
        r.turnEnd = copied.turnEnd;
        r.historyAfter = copied.historyAfter;
        if (copied.lastAt) r.chat.updated = timeOf(copied.lastAt);
        await h.journal.saveChat(r);
      } catch (e) {
        h.logf(`fork chat ${src.id}: ${(e as Error).message}`);
        await h.journal.deleteChat(newId).catch(() => {});
        return refusal(chat.Code.Failed, 'the journal did not fork the chat');
      }
      const c = h.createChat(r, reqEnv, req.managed);
      c.first = 1;
      if (!native && kept.length > 0) {
        const lineage = await collectLineageSegments(h, src.id, copyBound);
        const seed = buildHandoffSeed(lineage.segments, {
          title: src.r.chat.title,
          cwd: src.r.chat.cwd,
          targetKind: src.r.chat.kind,
          ...(req.maxBytes !== undefined ? { maxBytes: clampHandoffBytes(req.maxBytes) } : {}),
          ...(lineage.fallbackSeed ? { fallbackSeed: lineage.fallbackSeed } : {}),
        });
        c.setSeed(seed);
        await h.journal.putSetting(`seed:${newId}`, seed).catch(() => {});
      }
      h.chats.set(newId, c);
      c.emit({
        t: chat.EventType.Notice,
        method: noticeMethod(Notice.Forked),
        params: { fromChat: src.id, native, ...(side ? { side: true } : {}), ...(partial ? { upToSeq: resolvedUpToSeq } : {}) },
      });
      c.r.chat.seen = c.madeSeq();
      const st = c.beginStart();
      const view = c.snapshot();
      c.save();
      c.notify();
      h.pokeQuiet();
      h.track(c.launch(st, nativeSessionId));
      return { ok: true, chat: view };
    });
  } finally {
    if (!beside) src.held = false;
  }
}

/** Walks `Notice.Switched` lineage backwards from `chatId` (up to depth 8,
 * cycle-protected) so chained agent switches (A -> B -> C) preserve earlier
 * history with per-turn agent attribution. Falls back to an unconsumed seed
 * when an ancestor chat was deleted from the journal. */
export async function collectLineageSegments(
  h: TransferHost,
  chatId: string,
  upToSeq?: number,
): Promise<{ segments: HandoffSegment[]; fallbackSeed?: HandoffSeed }> {
  const MAX_LINEAGE_DEPTH = 8;
  const visited = new Set<string>();
  const reversed: HandoffSegment[] = [];
  let fallbackSeed: HandoffSeed | undefined;
  let curId: string | undefined = chatId;
  let curUpToSeq = upToSeq;

  for (let depth = 0; depth < MAX_LINEAGE_DEPTH && curId; depth++) {
    if (visited.has(curId)) break;
    visited.add(curId);
    const c = h.chats.get(curId);
    if (!c || c.deleted) break;
    const stored = await h.journal.allEvents(curId, curUpToSeq);
    const parsed: chat.Event[] = [];
    let switchedFrom: { chatId: string; upToSeq?: number } | undefined;
    for (const row of stored) {
      try {
        const ev = JSON.parse(row.line) as chat.Event;
        parsed.push(ev);
        if (!switchedFrom && ev.t === chat.EventType.Notice && ev.method === noticeMethod(Notice.Switched)) {
          const p = ev.params as Record<string, unknown> | undefined;
          const fromChat = typeof p?.fromChat === 'string' && chat.validChatID(p.fromChat) ? p.fromChat : '';
          if (fromChat) {
            const rawBound = typeof p?.fromSeq === 'number' ? p.fromSeq : typeof p?.upToSeq === 'number' ? p.upToSeq : undefined;
            const bound = typeof rawBound === 'number' && Number.isSafeInteger(rawBound) && rawBound > 0 ? rawBound : undefined;
            switchedFrom = { chatId: fromChat, ...(bound !== undefined ? { upToSeq: bound } : {}) };
          }
        }
      } catch {
        // skip
      }
    }
    reversed.push({
      chatId: curId,
      kind: c.r.chat.kind,
      cwd: c.r.chat.cwd,
      ...(curUpToSeq !== undefined ? { upToSeq: curUpToSeq } : {}),
      events: parsed,
    });
    if (!switchedFrom) break;
    const parent = h.chats.get(switchedFrom.chatId);
    if (parent && !parent.deleted && !visited.has(switchedFrom.chatId)) {
      curId = switchedFrom.chatId;
      curUpToSeq = switchedFrom.upToSeq;
      continue;
    }
    // Ancestor chat is no longer in the journal: recover from an unconsumed seed
    // on the current chat if still available.
    const pending = await c.peekSeed();
    if (pending) fallbackSeed = pending;
    break;
  }

  reversed.reverse();
  return { segments: reversed, ...(fallbackSeed ? { fallbackSeed } : {}) };
}

/** Transfers conversation context from req.chat into a fresh native session of
 * req.targetKind in the same cwd using budgeted, attributed handoff selection. */
export async function switchChatOp(h: TransferHost, req: Request): Promise<chat.Response> {
  const src = h.lookup(req.chat);
  if (!src || src.deleted) return refusal(chat.Code.UnknownChat, 'no such chat');
  if (src.starting || src.held || src.busy()) return refusal(chat.Code.Busy, 'a turn runs');
  const reqEnv = validateEnv(req.env);
  if (reqEnv === null) return refusal(chat.Code.BadRequest, 'env: invalid environment variables');
  const found = h.spec(req.targetKind);
  if ('code' in found) return { error: found };
  if (req.collab && found.spec.collaboration === false) return refusal(chat.Code.Unsupported, 'collaboration unavailable');
  const opts = startOptions(req.options);
  if (!opts) return refusal(chat.Code.BadRequest, 'options out of their bounds');
  if (!admitMode(found.spec, req.targetKind!, opts, h.settings()))
    return refusal(chat.Code.NotAllowed, 'the requested full access policy is not allowed');
  if (h.stopping) return refusal(chat.Code.Ended, 'the host stops');
  src.held = true;
  try {
    if (src.r.chat.handedOff && !src.sess && !src.starting) await src.catchUpNow();
    await src.flush();
    const upToSeq = req.upToSeq;
    if (upToSeq !== undefined && (upToSeq < 1 || upToSeq > src.r.chat.seq)) return refusal(chat.Code.BadRequest, 'upToSeq out of range');
    const snapshotSeq = upToSeq ?? src.r.chat.seq;
    const lineage = await collectLineageSegments(h, src.id, upToSeq);
    const seed = buildHandoffSeed(lineage.segments, {
      title: src.r.chat.title,
      cwd: src.r.chat.cwd,
      targetKind: req.targetKind,
      ...(req.maxBytes !== undefined ? { maxBytes: clampHandoffBytes(req.maxBytes) } : {}),
      ...(lineage.fallbackSeed ? { fallbackSeed: lineage.fallbackSeed } : {}),
    });
    const injection: 'native_history' | 'attributed_context' = found.adapter.meta?.handoffInjection ?? 'attributed_context';
    const summary = summarizeHandoffNotice(seed, injection);

    return await h.enqueueNewTurn(async (): Promise<chat.Response> => {
      const room = await h.roomForChat();
      if (room) return { error: room };
      if (h.stopping) return refusal(chat.Code.Ended, 'the host stops');
      const t = timeOf(now());
      const newId = chat.newChatID();
      const title = src.r.chat.title;
      const workspaceId =
        (typeof req.workspaceId === 'string' && req.workspaceId.trim() !== '' ? req.workspaceId.trim().slice(0, 128) : '') ||
        src.r.chat.workspaceId ||
        '';
      const r: Row = {
        chat: {
          id: newId,
          kind: req.targetKind!,
          title,
          cwd: src.r.chat.cwd,
          sessionId: '',
          state: chat.State.Starting,
          status: chat.Status.Idle,
          created: t,
          updated: t,
          seq: 0,
          seen: 0,
          ...(workspaceId ? { workspaceId } : {}),
          capabilities: emptyCapabilities(),
        },
        turnEnd: 0,
        options: opts,
        historyAfter: '',
        bytes: 0,
        fresh: true,
        renamed: !!title,
        untrustedTold: false,
        ...(req.collab ? { collab: true } : {}),
      };
      h.prepareChatConfig(r, false);
      try {
        await h.journal.insertChat(r);
        await h.journal.putSetting(`seed:${newId}`, seed);
      } catch (e) {
        h.logf(`switch chat ${src.id}: ${(e as Error).message}`);
        await h.journal.deleteChat(newId).catch(() => {});
        return refusal(chat.Code.Failed, 'the journal did not create the switched chat');
      }
      const c = h.createChat(r, reqEnv, req.managed);
      c.first = 1;
      c.setSeed(seed);
      h.chats.set(newId, c);
      c.emit({
        t: chat.EventType.Notice,
        method: noticeMethod(Notice.Switched),
        params: {
          fromChat: src.id,
          fromKind: src.r.chat.kind,
          ...(snapshotSeq > 0 ? { fromSeq: snapshotSeq } : {}),
          ...(upToSeq !== undefined ? { upToSeq } : {}),
          ...summary,
        },
      });
      c.r.chat.seen = c.madeSeq();
      const st = c.beginStart();
      const view = c.snapshot();
      c.save();
      c.notify();
      h.pokeQuiet();
      h.track(c.launch(st, ''));
      return { ok: true, chat: view };
    });
  } finally {
    src.held = false;
  }
}

/** Exports req.chat's conversation up to optional req.upToSeq as Markdown or raw JSON. */
export async function exportChatOp(h: TransferHost, req: Request): Promise<chat.Response> {
  const src = h.lookup(req.chat);
  if (!src || src.deleted) return refusal(chat.Code.UnknownChat, 'no such chat');
  const format = req.format ?? 'markdown';
  if (format !== 'markdown' && format !== 'json') return refusal(chat.Code.BadRequest, 'format: markdown or json');
  await src.flush();
  const upToSeq = req.upToSeq;
  if (upToSeq !== undefined && (upToSeq < 1 || upToSeq > src.r.chat.seq)) return refusal(chat.Code.BadRequest, 'upToSeq out of range');
  const stored = await h.journal.allEvents(src.id, upToSeq);
  const parsed: chat.Event[] = [];
  for (const row of stored) {
    try {
      parsed.push(JSON.parse(row.line) as chat.Event);
    } catch {
      // skip
    }
  }
  if (format === 'json') {
    const data = exportJson(parsed, {
      chat: src.snapshot(),
      upToSeq,
      exportedAt: timeOf(now()),
    });
    return { ok: true, data };
  }
  const markdown = exportMarkdown(parsed, {
    title: src.r.chat.title,
    kind: src.r.chat.kind,
    cwd: src.r.chat.cwd,
    maxBytes: req.maxBytes,
  });
  return { ok: true, markdown };
}

/** Reads one page of stored events of req.chat strictly before req.before or
 * strictly after req.after (bounded by limit and MAX_EVENTS_PAGE_BYTES). */
export async function chatEventsOp(h: TransferHost, req: Request): Promise<chat.Response> {
  const src = h.lookup(req.chat);
  if (!src || src.deleted) return refusal(chat.Code.UnknownChat, 'no such chat');
  const hasBefore = req.before !== undefined;
  const hasAfter = req.after !== undefined;
  if (hasBefore === hasAfter) return refusal(chat.Code.BadRequest, 'specify exactly one of before or after');
  await src.flush();
  if (src.deleted) return refusal(chat.Code.UnknownChat, 'no such chat');
  const limit = Math.min(Math.max(1, req.limit ?? 200), chat.MAX_EVENTS_LIMIT);
  const maxBytes =
    req.maxBytes !== undefined ? Math.min(Math.max(64 << 10, req.maxBytes), chat.MAX_EVENTS_PAGE_BYTES) : chat.MAX_EVENTS_PAGE_BYTES;
  const last = src.r.chat.seq;
  if (hasBefore) {
    const page = await h.journal.eventsBefore(src.id, req.before!, limit, maxBytes);
    const lastSeq = page.events.at(-1)?.seq;
    const hasLater = lastSeq !== undefined ? lastSeq < last : req.before! <= last;
    return { ok: true, events: page.events, first: src.first, last, hasEarlier: page.hasEarlier, hasLater };
  }
  const page = await h.journal.eventsAfter(src.id, req.after!, last, limit, maxBytes);
  const firstSeq = page.events[0]?.seq;
  const hasEarlier = firstSeq !== undefined ? firstSeq > src.first : req.after! >= src.first;
  return { ok: true, events: page.events, first: src.first, last, hasEarlier, hasLater: page.hasLater };
}
