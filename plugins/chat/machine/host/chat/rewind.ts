// Rewind orchestration and journal truncation for a Chat.
import { Notice, noticeMethod } from '../../../../../backend/shared/proto/agentproto/index.ts';
import * as chat from '../../../../../backend/shared/proto/chatproto/index.ts';
import type { RewindParams, Session } from '../../adapter.ts';
import { markUsageStale } from '../../runtime.ts';
import { checkContent } from '../events.ts';
import { timeOf, type Journal, type Row } from '../journal.ts';
import type { Mark } from './flow.ts';
import type { ChatLifecycle } from './lifecycle.ts';
import { SESSION_ID, errorOf, isUserTurn, perr, transcriptUuid, turnBoundaryIdx } from './policy.ts';

/** Narrow Chat surface consumed by executeRewind (keeps rewind.ts acyclic). */
export interface RewindTarget {
  readonly id: string;
  readonly row: Row;
  readonly journal: Journal;
  readonly lifecycle: ChatLifecycle;
  isHeld(): boolean;
  busy(): boolean;
  beginRewind(): void;
  endRewind(): void;
  flush(): Promise<void>;
  ensureRunning(shareStart: boolean, alreadyHeld: boolean): Promise<chat.ChatError | undefined>;
  stopAgent(rest: string): Session | null;
  endSession(sess: Session | null, wait: boolean): Promise<void>;
  clearSeed(): Promise<void>;
  callValue<T>(f: (signal: AbortSignal) => Promise<T>): Promise<{ value: T } | { err: chat.ChatError }>;
  clearInfoTimer(): void;
  cancelPending(by: string, err?: chat.ChatError, includeAsync?: boolean): void;
  settle(): void;
  resetAfterTruncate(mark: Mark, first: number): void;
  save(): void;
  notify(): void;
  setManaged(m: chat.ManagedConfigState | undefined): void;
  pushControl(line: string): void;
  prompt(cmd: chat.Command): Promise<chat.ChatError | undefined>;
  emit(ev: chat.Event): void;
  logf(line: string): void;
}

/** Rewinds an idle chat to just before the user turn (EventType.User or
 * EventType.Queued(taken)) at cmd.seq, optionally restoring file checkpoints.
 * Returns an afterAck callback that broadcasts EventType.Reset and sends
 * optional edited content AFTER the caller writes CommandOp.Rewind's ack so
 * live clients never detach mid-command. */
export async function executeRewind(t: RewindTarget, cmd: chat.Command): Promise<{ err?: chat.ChatError; afterAck?: () => Promise<void> }> {
  if (t.lifecycle.deleted) return { err: perr(chat.Code.UnknownChat, 'no such chat') };
  if (t.lifecycle.starting || t.isHeld() || t.busy()) return { err: perr(chat.Code.Busy, 'a turn runs') };
  if (t.row.chat.handedOff) return { err: perr(chat.Code.HandedOff, 'the session went on in a terminal') };
  const targetSeq = cmd.seq;
  if (typeof targetSeq !== 'number' || !Number.isSafeInteger(targetSeq) || targetSeq < 1)
    return { err: perr(chat.Code.BadRequest, 'seq: a positive sequence number') };
  const hasContent = Array.isArray(cmd.content) && cmd.content.length > 0;
  let images = false;
  if (hasContent) {
    try {
      images = checkContent(cmd.content);
    } catch (e) {
      return { err: errorOf(e) };
    }
  }
  const clientId = cmd.clientId ?? '';
  if (typeof clientId !== 'string' || clientId.length > 256) return { err: perr(chat.Code.BadRequest, 'clientId too long') };

  // Enter the explicit 'rewinding' phase and hold this chat across all async
  // rewind steps so no concurrent prompt, second rewind, fork, switch, or
  // handoff can interleave and corrupt the journal.
  t.beginRewind();
  let resetSeq = 0;
  try {
    await t.flush();
    if (t.lifecycle.deleted) return { err: perr(chat.Code.UnknownChat, 'no such chat') };
    if (targetSeq > t.row.chat.seq) return { err: perr(chat.Code.NotFound, 'no event at seq') };
    const stored = await t.journal.allEvents(t.id);
    const parsed: chat.Event[] = [];
    for (const row of stored) {
      try {
        parsed.push(JSON.parse(row.line) as chat.Event);
      } catch {
        // skip unparseable line
      }
    }
    const idx = parsed.findIndex((ev) => ev.seq === targetSeq && isUserTurn(ev));
    if (idx < 0) return { err: perr(chat.Code.NotFound, 'no user message at seq') };

    // Refuse rewinding to a mid-turn steered Queued(taken) message inside an
    // already-open turn: backends like Codex revert at whole-turn granularity.
    if (parsed[idx]!.t === chat.EventType.Queued) {
      for (let i = idx - 1; i >= 0; i--) {
        const prev = parsed[i]!;
        if (prev.t === chat.EventType.Turn && (prev.state === chat.TurnState.End || prev.state === chat.TurnState.Error) && !prev.parent) {
          break;
        }
        if (isUserTurn(prev)) {
          return { err: perr(chat.Code.BadRequest, 'cannot rewind to a mid-turn steered message') };
        }
      }
    }

    // If an adapter emitted Turn(start) (plus host State/Info) right before Queued(taken),
    // rewind before that Turn(start) too so no orphan Turn(start) remains.
    const turnStartIdx = turnBoundaryIdx(parsed, idx);
    const beforeSeq = (parsed[turnStartIdx]!.seq ?? targetSeq) - 1;
    const targetEv = parsed[idx]!;
    const userMessageId = transcriptUuid(targetEv);
    const hasEarlierTurn = parsed.slice(0, turnStartIdx).some(isUserTurn);

    // Resolve Claude resumeBeforeId strictly from real transcript entry UUIDs (never msg_01.../toolu_01...).
    let resumeBeforeId: string | undefined;
    for (let i = turnStartIdx - 1; i >= 0; i--) {
      const ev = parsed[i]!;
      if (ev.parent) continue;
      const uid = transcriptUuid(ev);
      if (uid) {
        resumeBeforeId = uid;
        break;
      }
    }

    // Resolve Codex beforeTurnId from the target turn's EventType.Turn item.
    let beforeTurnId: string | undefined;
    for (let i = turnStartIdx; i < parsed.length; i++) {
      const ev = parsed[i]!;
      if (i > idx && isUserTurn(ev)) break;
      if (ev.t === chat.EventType.Turn && !ev.parent && ev.item) {
        beforeTurnId = ev.item;
        break;
      }
    }

    const restoreFiles = !!cmd.restoreFiles;
    // Wake sleeping chat before checking capabilities so pre-upgrade chats
    // and image capability checks reflect the live adapter's true capabilities.
    if (
      !t.lifecycle.sess &&
      t.row.chat.sessionId !== '' &&
      !t.row.fresh &&
      (hasEarlierTurn || restoreFiles || images || !t.row.chat.capabilities.rewind)
    ) {
      const wakeErr = await t.ensureRunning(true, true);
      if (wakeErr) return { err: wakeErr };
    }
    if (images && t.lifecycle.sess && !t.row.chat.capabilities.images) {
      return { err: perr(chat.Code.Unsupported, 'the agent takes no images') };
    }
    if (!t.row.chat.capabilities.rewind) {
      return { err: perr(chat.Code.Unsupported, 'the agent does not support native rewind') };
    }
    if (!hasEarlierTurn && !restoreFiles) {
      const old = t.stopAgent(chat.State.Sleeping);
      await t.endSession(old, true);
      t.row.chat.sessionId = '';
      t.row.fresh = true;
      t.row.preambleInjected = false;
      await t.clearSeed();
    } else {
      if (!t.lifecycle.sess?.rewind) {
        return { err: perr(chat.Code.Unsupported, 'the agent does not support native rewind') };
      }
      if (restoreFiles && !t.row.chat.capabilities.rewindFiles) {
        return { err: perr(chat.Code.Unsupported, 'the agent does not support restoring files') };
      }
      const params: RewindParams = {
        ...(userMessageId ? { userMessageId } : {}),
        ...(resumeBeforeId ? { resumeBeforeId } : {}),
        ...(beforeTurnId ? { beforeTurnId } : {}),
        ...(restoreFiles ? { restoreFiles: true } : {}),
      };
      const r = await t.callValue((signal) => t.lifecycle.sess!.rewind!(params, signal));
      if ('err' in r) return { err: r.err };
      if (r.value?.sessionId && SESSION_ID.test(r.value.sessionId)) t.row.chat.sessionId = r.value.sessionId;
      if (r.value?.fresh || !hasEarlierTurn) {
        t.row.fresh = true;
        t.row.preambleInjected = false;
      }
    }

    // Cancel any deferred info timer and ALL pending questions (including async)
    // and flush in-flight journal appends before truncating so nothing races truncateAfter.
    t.clearInfoTimer();
    t.cancelPending(chat.By.Cancel, undefined, true);
    t.settle();
    await t.flush();

    const trunc = await t.journal.truncateAfter(t.id, beforeSeq, { fresh: t.row.fresh });
    t.row.chat.seq = trunc.seq;
    t.row.bytes = trunc.bytes;
    t.row.turnEnd = trunc.turnEnd;
    t.row.historyAfter = trunc.historyAfter;
    t.row.chat.seen = Math.min(t.row.chat.seen, trunc.seq);
    t.row.chat.updated = timeOf(trunc.updated);
    if (t.row.chat.usage) {
      if (!hasEarlierTurn && !t.row.chat.usage.cost && !t.row.chat.usage.limits?.length) {
        delete t.row.chat.usage;
      } else {
        t.row.chat.usage = markUsageStale(t.row.chat.usage);
      }
    }
    const first = trunc.first === 0 ? trunc.seq + 1 : trunc.first;
    t.resetAfterTruncate({ seq: trunc.seq, historyAfter: trunc.historyAfter, turnEnd: trunc.turnEnd }, first);
    t.save();
    t.notify();
    resetSeq = trunc.seq;
  } finally {
    t.endRewind();
  }

  return {
    afterAck: async () => {
      // Notify live subscribers to discard events after resetSeq (sent strictly after ack).
      try {
        t.pushControl(chat.line({ t: chat.EventType.Reset, seq: resetSeq }));
      } catch {
        // ignore serialization failure
      }
      if (hasContent && !t.lifecycle.deleted && !t.lifecycle.stopped) {
        // Restore hub-authoritative managed state cleared by stopAgent() when
        // rewinding back to turn 1 so the follow-up wake loads the managed bundle.
        t.setManaged(cmd.managed);
        const pe = await t.prompt({
          op: chat.CommandOp.Prompt,
          id: cmd.id,
          content: cmd.content,
          ...(clientId ? { clientId } : {}),
          ...(cmd.managed ? { managed: cmd.managed } : {}),
        });
        if (pe && !t.lifecycle.deleted && !t.lifecycle.stopped) {
          t.logf(`rewind follow-up prompt failed: ${chat.errorText(pe)}`);
          t.emit({ t: chat.EventType.Notice, method: noticeMethod(Notice.Error), params: { message: pe.message, code: pe.code } });
          t.save();
          t.notify();
        }
      }
    },
  };
}
