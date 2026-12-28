// Transcript import and terminal-handoff catch-up serialization for a Chat.
import type { ChatSpec } from '../../../../../backend/shared/agents/kinds.ts';
import type { Logger } from '../../../../../backend/shared/lib/log.ts';
import { Notice, noticeMethod } from '../../../../../backend/shared/proto/agentproto/index.ts';
import * as chat from '../../../../../backend/shared/proto/chatproto/index.ts';
import type { Adapter } from '../../adapter.ts';
import type { AgentProcesses } from '../../agentproc.ts';
import { resolveAdapterCommand } from '../../runtime.ts';
import { agentEnv, type Env } from '../env.ts';
import { AGENT_TITLE_RUNES, clip, lineOf } from '../events.ts';
import type { Row } from '../journal.ts';
import type { ChatLifecycle } from './lifecycle.ts';
import { CATCH_UP_MS, Way, errorOf, now } from './policy.ts';

/** Max buffered events per journal batch during history import. */
export const HISTORY_BATCH_MAX_EVENTS = 128;
/** Max buffered payload bytes per journal batch during history import. */
export const HISTORY_BATCH_MAX_BYTES = 512 << 10;

/** Host callbacks required by ChatHistory. */
export interface HistoryHost {
  readonly id: string;
  readonly row: Row;
  readonly lifecycle: ChatLifecycle;
  readonly hostSignal: AbortSignal;
  readonly startTimeout: number;
  readonly procs: AgentProcesses;
  readonly logger: Logger;
  spec(kind: string): { spec: ChatSpec; adapter: Adapter } | chat.ChatError;
  env(signal: AbortSignal): Promise<Env>;
  emit(ev: chat.Event): void;
  emitBatch(evs: readonly chat.Event[]): void;
  emitInfo(): void;
  madeSeq(): number;
  save(): void;
  notify(): void;
  track(p: Promise<unknown>): void;
  logf(line: string): void;
}

/** Serializes transcript imports and post-handoff terminal catch-ups so at most
 * one adapter.history() runs per chat at a time. */
export class ChatHistory {
  /** One history of the session at a time. */
  private catching: Promise<void> | null = null;
  private caughtUp = 0;
  private readonly host: HistoryHost;

  constructor(host: HistoryHost) {
    this.host = host;
  }

  /** Runs f as the chat's one history at a time: a catch-up never brings
   * in what an earlier one brought. */
  async withHistory(f: () => Promise<void>): Promise<void> {
    while (this.catching) await this.catching;
    const p = f().catch((e: Error) => this.host.logf(`history: ${e.message}`));
    this.catching = p;
    try {
      await p;
    } finally {
      if (this.catching === p) this.catching = null;
    }
  }

  /** Brings a session's conversation from its adapter into the log: all of
   * it, or for a catch-up what came after the log's last item. A catch-up of
   * a chat no longer handed off, or one of an attach while an agent runs or
   * starts, brings nothing. What it brings counts as seen. A failure is
   * stored as an error notice, but for a catch-up that finds no such item
   * or session (not_found): the session goes on without it, and the host
   * logs why. The caller holds the chat's history turn (withHistory). */
  async run(signal: AbortSignal, session: string, way: Way): Promise<void> {
    const h = this.host;
    const { kind, cwd } = h.row.chat;
    let after = '';
    if (way !== Way.ImportAll) {
      after = h.row.historyAfter;
      if (!h.row.chat.handedOff || h.lifecycle.deleted || h.lifecycle.sess !== null || (way === Way.CatchUpAttach && h.lifecycle.starting))
        return;
    }
    const found = h.spec(kind);
    if ('code' in found) return;
    const sig = AbortSignal.any([signal, AbortSignal.timeout(h.startTimeout)]);
    const env = agentEnv(await h.env(sig), found.spec.env, cwd);
    // Empty argv for an embedded runtime or an agent not in PATH (file-based history needs none).
    const resolved = await resolveAdapterCommand(found.adapter, found.spec, env, sig);
    const argv = resolved.ok ? resolved.argv : [];
    let n = 0;
    let err: chat.ChatError | undefined;
    const batch: chat.Event[] = [];
    let batchBytes = 0;
    const flushBatch = () => {
      if (batch.length === 0) return;
      const evs = batch.splice(0);
      batchBytes = 0;
      if (h.lifecycle.deleted) return;
      h.emitBatch(evs);
      h.row.chat.seen = h.madeSeq();
    };
    try {
      await found.adapter.history(
        { kind, argv, env, cwd, sessionId: session, after, procs: h.procs.forSession(h.id, kind, session), logger: h.logger },
        (ev) => {
          if (ev.live) return;
          switch (ev.t) {
            case chat.EventType.Info:
              if (way === Way.ImportAll && ev.chat && this.importTitle(sig, ev.chat.title, flushBatch)) n++;
              return;
            case chat.EventType.Ack:
            case chat.EventType.State:
              return;
          }
          if (h.lifecycle.deleted || sig.aborted) return;
          const line = lineOf(ev);
          const size = line !== null ? Buffer.byteLength(line, 'utf8') : 0;
          if (batch.length > 0 && batchBytes + size > HISTORY_BATCH_MAX_BYTES) flushBatch();
          batch.push(ev);
          batchBytes += size;
          n++;
          if (batch.length >= HISTORY_BATCH_MAX_EVENTS || batchBytes >= HISTORY_BATCH_MAX_BYTES) flushBatch();
        },
        sig,
      );
    } catch (e) {
      err = errorOf(e, sig);
    }
    flushBatch();
    if (err && !h.lifecycle.deleted) {
      if (way !== Way.ImportAll && err.code === chat.Code.NotFound) {
        h.logger(`chat ${h.id}: no catch-up of ${session} after ${clip(after, 64)}: ${chat.errorText(err)}`);
        if (n > 0) {
          h.save();
          h.notify();
        }
        return;
      }
      h.logf(`history of ${session}: ${chat.errorText(err)}`);
      h.emit({ t: chat.EventType.Notice, method: noticeMethod(Notice.Error), params: { message: err.message, code: err.code } });
      h.row.chat.seen = h.madeSeq();
    }
    if (n > 0 || err) {
      h.save();
      h.notify();
    }
  }

  /** Takes the title an import's adapter stated of the session as the
   * chat's, unless the user named the chat here; the clients are told at
   * once, with an info event that counts as seen. */
  private importTitle(signal: AbortSignal, title: string, beforeEmit?: () => void): boolean {
    const h = this.host;
    title = clip(title ?? '', AGENT_TITLE_RUNES).trim();
    if (title === '' || title === h.row.chat.title || h.row.renamed || h.lifecycle.deleted || signal.aborted) return false;
    beforeEmit?.();
    h.row.chat.title = title;
    h.emitInfo();
    h.row.chat.seen = h.madeSeq();
    return true;
  }

  /** Synchronously catches up terminal activity of a handed-off chat before
   * snapshotting it (e.g. Op.Switch). */
  async catchUpNow(): Promise<void> {
    const h = this.host;
    if (!h.row.chat.handedOff || h.lifecycle.sess !== null || h.lifecycle.starting || h.lifecycle.deleted || h.row.chat.sessionId === '')
      return;
    const session = h.row.chat.sessionId;
    this.caughtUp = now();
    await this.withHistory(() => this.run(h.hostSignal, session, Way.CatchUpAttach));
  }

  /** Brings what a handed off chat's session did in a terminal into the
   * log, unless that runs already or ran less than CATCH_UP_MS ago. */
  catchUpLater(): void {
    const h = this.host;
    const ok =
      h.row.chat.handedOff &&
      h.lifecycle.sess === null &&
      !h.lifecycle.starting &&
      !h.lifecycle.deleted &&
      h.row.chat.sessionId !== '' &&
      now() - this.caughtUp >= CATCH_UP_MS;
    if (!ok || this.catching) return;
    this.caughtUp = now();
    const session = h.row.chat.sessionId;
    h.track(this.withHistory(() => this.run(h.hostSignal, session, Way.CatchUpAttach)));
  }
}
