// User-facing Chat command handlers: prompt/turn initiation, cancellation,
// configuration updates, queued-message steering, compaction, stopTask,
// rename, and terminal handoff.
import { randomUUID } from 'node:crypto';
import { Notice, noticeMethod } from '../../../../../backend/shared/proto/agentproto/index.ts';
import * as chat from '../../../../../backend/shared/proto/chatproto/index.ts';
import type { Session } from '../../adapter.ts';
import { markUsageStale } from '../../runtime.ts';
import { AGENT_TITLE_RUNES, checkContent, clip, promptTitle } from '../events.ts';
import type { HandoffSeed } from '../handoff.ts';
import type { Journal, Row } from '../journal.ts';
import type { PromptDedup } from './dedup.ts';
import type { ChatLifecycle } from './lifecycle.ts';
import type { PendingTracker } from './pending.ts';
import { checkDelivery, errorOf, isAcceptEditsMode, newID, perr } from './policy.ts';
import type { HandoffSeedManager } from './seed.ts';

/** Narrow Chat surface required by user command handlers. */
export interface CommandHost {
  readonly id: string;
  readonly row: Row;
  readonly journal: Journal;
  readonly lifecycle: ChatLifecycle;
  readonly dedup: PromptDedup;
  readonly pendingTracker: PendingTracker;
  readonly seeds: HandoffSeedManager;
  readonly held: boolean;
  readonly allowFull: () => boolean;
  agent(): Session;
  busy(): boolean;
  ensureRunning(shareStart?: boolean, alreadyHeld?: boolean): Promise<chat.ChatError | undefined>;
  call(f: (signal: AbortSignal) => Promise<void>): Promise<chat.ChatError | undefined>;
  stopAgent(rest: string): Session | null;
  endSession(sess: Session | null, wait: boolean): Promise<void>;
  endNext(): void;
  emit(ev: chat.Event): void;
  emitInfo(): void;
  settle(): void;
  notify(): void;
  logf(line: string): void;
}

/** Takes a message of the user: deduplicates retried clientIds, wakes a
 * sleeping chat if needed, starts a turn on an idle chat, or forwards
 * queue/steer/interrupt delivery while busy. */
export async function runPrompt(h: CommandHost, cmd: chat.Command): Promise<chat.ChatError | undefined> {
  let images: boolean;
  try {
    images = checkContent(cmd.content);
  } catch (e) {
    return errorOf(e);
  }
  const clientId = cmd.clientId ?? '';
  if (typeof clientId !== 'string' || clientId.length > 256) return perr(chat.Code.BadRequest, 'clientId too long');
  if (clientId !== '' && !h.lifecycle.deleted) {
    try {
      await h.dedup.restore(h.id, h.journal);
    } catch (e) {
      return errorOf(e);
    }
    if (h.dedup.isDuplicate(clientId)) {
      h.logf('a prompt it took already came again');
      return undefined;
    }
    const f = h.dedup.inFlight(clientId);
    if (f) return f;
    return h.dedup.runInFlight(clientId, () => promptOnce(h, cmd, images));
  }
  return promptOnce(h, cmd, images);
}

async function promptOnce(h: CommandHost, cmd: chat.Command, images: boolean): Promise<chat.ChatError | undefined> {
  const delivery = cmd.delivery;
  const badDelivery = checkDelivery(delivery);
  if (badDelivery) return badDelivery;
  const msg = newID('m');
  const content = cmd.content ?? [];
  const clientId = cmd.clientId ?? '';
  const wakeErr = await h.ensureRunning();
  if (wakeErr) return wakeErr;
  if (h.lifecycle.deleted) return perr(chat.Code.UnknownChat, 'no such chat');
  const sess = h.lifecycle.sess;
  if (sess && images && !h.row.chat.capabilities.images) return perr(chat.Code.Unsupported, 'the agent takes no images');
  if (sess && h.busy()) {
    if (delivery === chat.Delivery.Steer && !h.row.chat.capabilities.steer)
      return perr(chat.Code.Unsupported, 'the agent does not support steering');
    const gen = h.lifecycle.gen;
    const uuid = randomUUID();
    const { seed, handoffContext } = await h.seeds.preparePromptHandoff(sess, gen, content, false);
    if (delivery === chat.Delivery.Interrupt) {
      h.pendingTracker.cancelPending(chat.By.Cancel, undefined, false);
      h.settle();
    }
    const err = await h.call((signal) =>
      sess.prompt(
        {
          content,
          ...(handoffContext ? { handoffContext } : {}),
          message: msg,
          clientId,
          recorded: false,
          ...(delivery ? { delivery } : {}),
          uuid,
        },
        signal,
      ),
    );
    if (err && seed) await h.seeds.restoreSeed(seed);
    return err;
  }
  return startTurn(h, content, clientId, msg);
}

async function startTurn(h: CommandHost, content: unknown[], clientId: string, msg: string): Promise<chat.ChatError | undefined> {
  let titled = false;
  if (h.row.chat.title === '') {
    const t = promptTitle(content);
    if (t !== '') {
      h.row.chat.title = t;
      titled = true;
    }
  }
  const uuid = randomUUID();
  const sess = h.lifecycle.sess!;
  const gen = h.lifecycle.gen;
  h.lifecycle.beginTurnStarting();
  let seed: HandoffSeed | undefined;
  let handoffContext: string | undefined;
  try {
    ({ seed, handoffContext } = await h.seeds.preparePromptHandoff(sess, gen, content, true));
    if (h.lifecycle.gen !== gen || h.lifecycle.deleted) {
      if (seed) await h.seeds.restoreSeed(seed);
      return perr(chat.Code.Ended, "the chat's agent ended");
    }
    h.emit({ t: chat.EventType.User, item: uuid, entryUuid: uuid, content, ...(clientId ? { clientId } : {}) });
    h.lifecycle.enterTurn();
    h.seeds.beginTurn(seed);
  } finally {
    h.lifecycle.endTurnStarting();
  }
  h.settle();
  if (titled) h.emitInfo();
  const e = await h.call((signal) =>
    sess.prompt(
      {
        content,
        ...(handoffContext ? { handoffContext } : {}),
        message: msg,
        clientId,
        recorded: true,
        uuid,
      },
      signal,
    ),
  );
  if (e && h.lifecycle.gen === gen) {
    const toRestore = h.seeds.takeTurnSeedOnZeroOutputError();
    if (toRestore) await h.seeds.restoreSeed(toRestore);
  }
  if (e && h.lifecycle.gen === gen && h.lifecycle.turn) {
    h.lifecycle.exitTurn();
    h.seeds.clearTurnSeed();
    h.pendingTracker.cancelPending(chat.By.Ended, undefined, false);
    h.emit({ t: chat.EventType.Turn, state: chat.TurnState.Error, error: e });
    h.settle();
    h.notify();
  }
  return e;
}

/** Cancels the running turn and any blocking waiting requests. */
export async function runCancelTurn(h: CommandHost): Promise<chat.ChatError | undefined> {
  let sess: Session;
  try {
    sess = h.agent();
  } catch (e) {
    return errorOf(e);
  }
  const next = h.lifecycle.next;
  h.pendingTracker.queued.clear();
  h.endNext();
  if (!h.lifecycle.turn && !next && !h.pendingTracker.hasBlockingPending()) return undefined;
  h.pendingTracker.cancelPending(chat.By.Cancel, undefined, false);
  h.settle();
  return h.call((signal) => sess.cancel(signal));
}

/** Sets a configuration option (model, effort, or mode), waking a sleeping chat
 * when allowed and auto-approving matching pending permissions on mode escalation. */
export async function runSetConfig(h: CommandHost, id: string, value: string): Promise<chat.ChatError | undefined> {
  if (h.lifecycle.deleted) return perr(chat.Code.UnknownChat, 'no such chat');
  const grantsFull = (o: chat.ConfigOption, v: chat.ConfigValue) =>
    v.full === true || (o.category === chat.Category.Mode && v.value === chat.Mode.Full);
  const cached = (h.row.chat.config ?? []).find((x) => x.id === id);
  const cachedVal = cached?.options.find((x) => x.value === value);
  if (cached && cachedVal && grantsFull(cached, cachedVal) && !h.allowFull())
    return perr(chat.Code.NotAllowed, 'full access is not allowed on this machine');
  if (!h.lifecycle.sess && !h.row.chat.handedOff && h.row.chat.state !== chat.State.Closed) {
    const wakeErr = await h.ensureRunning(true);
    if (wakeErr) return wakeErr;
  }
  let sess: Session;
  try {
    sess = h.agent();
  } catch (e) {
    return errorOf(e);
  }
  const o = (h.row.chat.config ?? []).find((x) => x.id === id);
  if (!o) return perr(chat.Code.BadRequest, 'no such configuration option');
  const v = o.options.find((x) => x.value === value);
  if (!v) return perr(chat.Code.BadRequest, 'not a value of the option');
  const full = grantsFull(o, v);
  if (full && !h.allowFull()) return perr(chat.Code.NotAllowed, 'full access is not allowed on this machine');
  const category = o.category;
  const gen = h.lifecycle.gen;
  const e = await h.call((signal) => sess.setConfig(id, value, signal));
  if (e) return e;
  // The agent can acknowledge a mode after revocation. Never commit that
  // acknowledgement or use it to settle a pending permission.
  if (full && !h.allowFull()) return perr(chat.Code.NotAllowed, 'full access was revoked');
  if (h.lifecycle.gen !== gen) return undefined;
  h.row.chat.config = (h.row.chat.config ?? []).map((x) => (x.id === id ? { ...x, currentValue: value } : x));
  if (category === chat.Category.Model) h.row.options.model = value;
  else if (category === chat.Category.ThoughtLevel) h.row.options.effort = value;
  else if (category === chat.Category.Mode) {
    h.row.options.mode = value;
    if (h.pendingTracker.autoApproveForMode(full, isAcceptEditsMode(value))) h.settle();
  }
  h.emitInfo();
  return undefined;
}

/** Withdraws a queued message. */
export async function runCancelQueued(h: CommandHost, message: string | undefined): Promise<chat.ChatError | undefined> {
  if (!message || message.length > 64) return perr(chat.Code.BadRequest, 'no such message');
  let sess: Session;
  try {
    sess = h.agent();
  } catch (e) {
    return errorOf(e);
  }
  return h.call((signal) => sess.cancelQueued(message, signal));
}

/** Promotes a queued message to steer mid-turn or interrupt-and-send immediately. */
export async function runSteerQueued(
  h: CommandHost,
  message: string | undefined,
  delivery: string | undefined,
): Promise<chat.ChatError | undefined> {
  if (!message || message.length > 64) return perr(chat.Code.BadRequest, 'no such message');
  const mode = (delivery || chat.Delivery.Steer) as 'steer' | 'interrupt';
  if (mode !== chat.Delivery.Steer && mode !== chat.Delivery.Interrupt) return perr(chat.Code.BadRequest, 'delivery: steer or interrupt');
  let sess: Session;
  try {
    sess = h.agent();
  } catch (e) {
    return errorOf(e);
  }
  if (mode === chat.Delivery.Steer && !h.row.chat.capabilities.steer)
    return perr(chat.Code.Unsupported, 'the agent does not support steering');
  if (!sess.steerQueued) return perr(chat.Code.Unsupported, 'the agent cannot promote queued messages');
  if (mode === chat.Delivery.Interrupt) {
    h.pendingTracker.cancelPending(chat.By.Cancel, undefined, false);
    h.settle();
  }
  return h.call((signal) => sess.steerQueued!(message, mode, signal));
}

/** Compacts the conversation's context, waking a sleeping chat first if needed. */
export async function runCompact(h: CommandHost, instructions?: string): Promise<chat.ChatError | undefined> {
  if (instructions !== undefined && Buffer.byteLength(instructions) > 4096) return perr(chat.Code.BadRequest, 'instructions too long');
  if (h.lifecycle.deleted) return perr(chat.Code.UnknownChat, 'no such chat');
  if (!h.lifecycle.sess && !h.lifecycle.starting && !h.row.chat.handedOff && h.row.chat.sessionId !== '' && !h.row.fresh) {
    const e = await h.ensureRunning();
    if (e) return e;
  }
  let sess: Session;
  try {
    sess = h.agent();
  } catch (e) {
    return errorOf(e);
  }
  if (!h.row.chat.capabilities.compact) return perr(chat.Code.Unsupported, 'the agent does not compact');
  const err = await h.call((signal) => sess.compact(signal, instructions || undefined));
  if (!err && h.row.chat.usage) {
    if (!h.row.chat.usage.stale) h.row.chat.usage = markUsageStale(h.row.chat.usage);
    h.emitInfo();
  }
  return err;
}

/** Terminates a running background task or subagent by BackgroundTask.id. */
export async function runStopTask(h: CommandHost, taskId: string | undefined): Promise<chat.ChatError | undefined> {
  if (!taskId || Buffer.byteLength(taskId) > 256) return perr(chat.Code.BadRequest, 'invalid task id');
  let sess: Session;
  try {
    sess = h.agent();
  } catch (e) {
    return errorOf(e);
  }
  if (!sess.stopTask || !h.row.chat.capabilities.stopTask) return perr(chat.Code.Unsupported, 'the agent cannot stop background tasks');
  return h.call((signal) => sess.stopTask!(taskId, signal));
}

/** Sets the chat's title. */
export function runRename(h: CommandHost, title: unknown): chat.ChatError | undefined {
  const t = clip(typeof title === 'string' ? title : '', AGENT_TITLE_RUNES).trim();
  if (t === '') return perr(chat.Code.BadRequest, 'an empty title');
  if (h.lifecycle.deleted) return perr(chat.Code.UnknownChat, 'no such chat');
  h.row.chat.title = t;
  h.row.renamed = true;
  h.emitInfo();
  return undefined;
}

/** Ends the chat's agent for its session to go on in a terminal. */
export async function runHandoff(h: CommandHost): Promise<chat.ChatError | undefined> {
  if (h.lifecycle.deleted) return perr(chat.Code.UnknownChat, 'no such chat');
  if (h.lifecycle.starting || h.held || h.busy()) return perr(chat.Code.Busy, 'a turn runs');
  if (h.row.chat.sessionId === '' || h.row.fresh) return perr(chat.Code.NotFound, 'the chat has no session with a turn');
  const sess = h.stopAgent(chat.State.Sleeping);
  h.row.chat.handedOff = true;
  delete h.row.chat.closed;
  h.emit({ t: chat.EventType.Notice, method: noticeMethod(Notice.HandedOff) });
  h.emitInfo();
  await h.endSession(sess, true);
  return undefined;
}
