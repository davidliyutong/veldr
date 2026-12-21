// Pending permissions, user questions, and queued prompt tracking for a Chat.
import * as chat from '../../../../../backend/shared/proto/chatproto/index.ts';
import {
  OPTION_PLAN_PREFIX,
  type PermissionAnswer,
  type PermissionRequest,
  type QuestionAnswer,
  type QuestionRequest,
} from '../../adapter.ts';
import { checkAnswers, masked } from '../events.ts';
import type { Emitted } from './flow.ts';
import { MAX_PENDING, MAX_QUEUED, errEnded, errorOf, fullMode, newID, perr } from './policy.ts';

/** How a permission or a question was answered: the user's answer,
 * cancelled, or an error when the chat's agent ended. */
export interface Answer {
  perm: PermissionAnswer;
  q: QuestionAnswer;
  err?: chat.ChatError;
}

/** A permission or a question that waits for the user. */
export interface Pending {
  n: number;
  id: string;
  question: boolean;
  /** True for non-blocking async questions (do not set State.Waiting and
   * survive Turn.End). */
  async?: boolean;
  /** A permission's kind (file, command, tool, …). */
  kind?: string;
  /** A permission's allow_once optionId, if offered. */
  allowOnce?: string;
  /** A permission's optionIds. */
  options: string[];
  /** A question's. */
  questions: chat.Question[];
  resolve: (a: Answer) => void;
}

const cancelled = (err?: chat.ChatError): Answer => ({ perm: { cancelled: true }, q: { cancelled: true }, ...(err ? { err } : {}) });

/** Orders what waits, the oldest first. */
let pendingCount = 0;

/** Host callbacks required by PendingTracker. */
export interface PendingHost {
  canAsk(gen: number): boolean;
  markNotFresh(): void;
  emit(ev: chat.Event): Emitted;
  settle(): void;
  logf(line: string): void;
  readonly deleted: boolean;
  markNextTaken(): void;
  allowFull(): boolean;
  config(): readonly chat.ConfigOption[] | undefined;
}

const isFullPlanOption = (config: readonly chat.ConfigOption[] | undefined, optionId: string): boolean =>
  optionId.startsWith(OPTION_PLAN_PREFIX) && fullMode(config, optionId.slice(OPTION_PLAN_PREFIX.length));

/** Manages waiting permissions, waiting questions (blocking and async), and
 * adapter-queued messages for a Chat. */
export class PendingTracker {
  readonly pending = new Map<string, Pending>();
  /** The messages the adapter queued and did not tell taken or cancelled,
   * each with the seq of the queued event that first told it waiting. */
  readonly queued = new Map<string, number>();
  private readonly host: PendingHost;

  constructor(host: PendingHost) {
    this.host = host;
  }

  /** Whether any blocking (non-async) permission or question waits. */
  hasBlockingPending(): boolean {
    for (const p of this.pending.values()) if (!p.async) return true;
    return false;
  }

  /** Has a permission or a question wait for the user, and settles with the
   * answer: the user's, cancelled (the turn's cancel or end, signal's end,
   * too many waiting), or an error when the chat's agent ended. */
  private async ask(signal: AbortSignal, gen: number, p: Omit<Pending, 'n' | 'id' | 'resolve'>, ev: chat.Event): Promise<Answer> {
    const h = this.host;
    if (!h.canAsk(gen)) return cancelled(errEnded());
    // An agent that asks is in a turn of the session: it keeps it.
    h.markNotFresh();
    if (this.pending.size >= MAX_PENDING) {
      h.logf(`more than ${MAX_PENDING} permissions and questions wait: one more was cancelled`);
      return cancelled();
    }
    const { promise: answered, resolve } = Promise.withResolvers<Answer>();
    const pend: Pending = { ...p, n: ++pendingCount, id: newID(p.question ? 'q' : 'p'), resolve };
    ev.id = pend.id;
    this.pending.set(pend.id, pend);
    const emitted = h.emit(ev);
    if (!emitted.asIs) {
      // Nobody can answer what the log does not have as it is: too large
      // (a notice says it was left out), or not stored.
      this.pending.delete(pend.id);
      h.logf(`a ${ev.t} that could not be stored was cancelled`);
      return cancelled();
    }
    h.settle();
    void emitted.stored.then((ok) => {
      if (ok || this.pending.get(pend.id) !== pend) return;
      this.pending.delete(pend.id);
      pend.resolve(cancelled());
      h.settle();
    });
    const onAbort = () => {
      if (this.pending.get(pend.id) === pend) {
        const by = signal.reason === chat.By.Superseded ? chat.By.Superseded : chat.By.Cancel;
        this.resolve(pend, cancelled(), by);
        h.settle();
      }
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    try {
      return await answered;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  /** Answers what waits and says so; the caller settles the state. */
  resolve(p: Pending, a: Answer, by: string): void {
    this.pending.delete(p.id);
    if (p.question) {
      const ev: chat.Event = { t: chat.EventType.QuestionDone, id: p.id, by };
      if (!a.q.cancelled) ev.answers = masked(p.questions, a.q.answers);
      this.host.emit(ev);
    } else {
      const outcome: chat.Outcome = a.perm.cancelled
        ? { outcome: chat.OutcomeKind.Cancelled }
        : { outcome: chat.OutcomeKind.Selected, optionId: a.perm.option };
      this.host.emit({ t: chat.EventType.PermissionDone, id: p.id, by, outcome });
    }
    p.resolve(a);
  }

  /** Answers waiting requests as cancelled, oldest first, with err for the
   * adapter. With includeAsync = false, non-blocking async questions stay open. */
  cancelPending(by: string, err?: chat.ChatError, includeAsync = true): void {
    for (const p of [...this.pending.values()].filter((x) => includeAsync || !x.async).sort((a, b) => a.n - b.n))
      this.resolve(p, cancelled(err), by);
  }

  /** Auto-approves waiting non-plan permissions covered by a newly selected
   * full-access or accept-edits mode. */
  autoApproveForMode(grantsFull: boolean, grantsEdits: boolean): boolean {
    if (!grantsFull && !grantsEdits) return false;
    let settled = false;
    for (const p of [...this.pending.values()].sort((a, b) => a.n - b.n)) {
      if (p.question || !p.allowOnce || p.kind === chat.PermissionKind.Plan) continue;
      if (grantsFull || (grantsEdits && p.kind === chat.PermissionKind.File)) {
        this.resolve(p, { perm: { option: p.allowOnce }, q: { cancelled: true } }, chat.By.User);
        settled = true;
      }
    }
    return settled;
  }

  /** Gives a permission the user's answer: the first one counts. */
  answerPermission(cmd: chat.Command): chat.ChatError | undefined {
    if (this.host.deleted) return perr(chat.Code.UnknownChat, 'no such chat');
    const p = this.pending.get(cmd.request ?? '');
    if (!p || p.question) return perr(chat.Code.NotFound, 'no such permission waits');
    let a = cancelled();
    if (!cmd.cancelled) {
      if (!p.options.includes(cmd.option ?? '')) return perr(chat.Code.BadRequest, 'not an option of the permission');
      if (p.kind === chat.PermissionKind.Plan && isFullPlanOption(this.host.config(), cmd.option!) && !this.host.allowFull())
        return perr(chat.Code.NotAllowed, 'full access is not allowed on this machine');
      a = { perm: { option: cmd.option! }, q: { cancelled: true } };
    }
    this.resolve(p, a, chat.By.User);
    this.host.settle();
    return undefined;
  }

  /** Gives a question the user's answers, or skips it: the first answer
   * counts. */
  answerQuestion(cmd: chat.Command): chat.ChatError | undefined {
    if (this.host.deleted) return perr(chat.Code.UnknownChat, 'no such chat');
    const p = this.pending.get(cmd.request ?? '');
    if (!p || !p.question) return perr(chat.Code.NotFound, 'no such question waits');
    let a = cancelled();
    if (!cmd.cancelled) {
      try {
        a = { perm: { cancelled: true }, q: { answers: checkAnswers(p.questions, cmd.answers) } };
      } catch (e) {
        return errorOf(e);
      }
    }
    this.resolve(p, a, chat.By.User);
    this.host.settle();
    return undefined;
  }

  async askPermission(gen: number, r: PermissionRequest, signal: AbortSignal): Promise<PermissionAnswer> {
    const ids: string[] = [];
    const options: chat.PermissionOption[] = [];
    const kind = r.kind || chat.PermissionKind.Other;
    const allowFull = this.host.allowFull();
    const cfg = this.host.config();
    for (const o of r.options ?? []) {
      if (!o?.optionId || ids.includes(o.optionId)) continue;
      if (kind === chat.PermissionKind.Plan && !allowFull && isFullPlanOption(cfg, o.optionId)) continue;
      ids.push(o.optionId);
      options.push(o);
    }
    if (options.length === 0) return { cancelled: true };
    const ev: chat.Event = {
      t: chat.EventType.Permission,
      kind,
      ...(r.toolCall !== undefined ? { toolCall: r.toolCall } : {}),
      options,
      ...(r.parent ? { parent: r.parent } : {}),
    };
    const allowOnce = options.find((o) => o.kind === chat.OptionKind.AllowOnce)?.optionId;
    const a = await this.ask(signal, gen, { question: false, kind: ev.kind, allowOnce, options: ids, questions: [] }, ev);
    if (a.err) throw new chat.ChatProtoError(a.err);
    return a.perm;
  }

  /** Asks the user. A question without an id, or with the id of one before
   * it, is asked under an id of the host's: the answers come back to the
   * adapter under the ids it gave (the first answer of those of one id). */
  async askQuestion(gen: number, r: QuestionRequest, signal: AbortSignal): Promise<QuestionAnswer> {
    const qs = (r.questions ?? []).map((q) => ({ ...q }));
    if (qs.length === 0) return { cancelled: true };
    // The adapter's ids that stay: each one's first.
    const used = new Set<string>();
    const keep = qs.map((q) => {
      if (q.id && !used.has(q.id)) {
        used.add(q.id);
        return true;
      }
      return false;
    });
    const ids = new Map<string, string>(); // the host's id -> the adapter's
    qs.forEach((q, i) => {
      const id = q.id ?? '';
      if (!keep[i]) {
        let n = i + 1;
        while (used.has(`q${n}`)) n++;
        q.id = `q${n}`;
        used.add(q.id);
      }
      ids.set(q.id, id);
    });
    const ev: chat.Event = {
      t: chat.EventType.Question,
      questions: qs,
      ...(r.toolCall !== undefined ? { toolCall: r.toolCall } : {}),
      ...(r.parent ? { parent: r.parent } : {}),
      ...(r.async ? { async: true } : {}),
      ...(r.autoResolutionMs ? { autoResolutionMs: r.autoResolutionMs } : {}),
      ...(r.item ? { item: r.item } : {}),
    };
    const a = await this.ask(signal, gen, { question: true, async: !!r.async, options: [], questions: qs }, ev);
    if (a.err) throw new chat.ChatProtoError(a.err);
    if (a.q.cancelled) return a.q;
    const answers: Record<string, string[]> = {};
    for (const q of qs) {
      const vs = a.q.answers[q.id];
      const theirs = ids.get(q.id) ?? '';
      if (vs && !(theirs in answers)) answers[theirs] = vs;
    }
    return { answers };
  }

  /** Follows the messages the adapter queued: waiting until it tells them
   * taken or cancelled. */
  followQueued(ev: chat.Event, seq: number): void {
    if (!ev.message) return;
    if (ev.state === chat.QueuedState.Waiting) {
      if (this.queued.size < MAX_QUEUED && !this.queued.has(ev.message)) this.queued.set(ev.message, seq);
    } else if (ev.state === chat.QueuedState.Taken || ev.state === chat.QueuedState.Cancelled) {
      if (ev.state === chat.QueuedState.Taken) this.host.markNextTaken();
      this.queued.delete(ev.message);
    }
  }

  /** The seqs of the queued events that told the messages still waiting,
   * the oldest first: a page that attaches is given them (Host.attach),
   * so it shows the messages waiting. */
  waitingQueued(): number[] {
    return [...this.queued.values()].sort((a, b) => a - b);
  }
}
