// Bridges Codex app-server permission/question requests, post-turn plan
// approvals, and non-blocking async questions to the chat host Sink.
import { Notice } from '../../../../backend/shared/proto/agentproto/index.ts';
import * as chat from '../../../../backend/shared/proto/chatproto/index.ts';
import { Code, Mode, QueuedState, type Event } from '../../../../backend/shared/proto/chatproto/index.ts';
import {
  OPTION_ALLOW_ONCE,
  OPTION_ALLOW_SESSION,
  OPTION_PLAN_PREFIX,
  type PermissionAnswer,
  type QuestionAnswer,
  type Sink,
} from '../adapter.ts';
import type { ReadonlySessionLifecycle } from '../session-lifecycle.ts';
import type { ServerRequests, UserInput } from './appserver.gen.ts';
import { isMode, type Settings } from './config.ts';
import type { ReadonlyCodexTurnLifecycle } from './lifecycle.ts';
import {
  ItemType,
  MAX_TITLE,
  Tool,
  cutText,
  fileDiffs,
  isObj,
  noticeEvent,
  shellScript,
  strOf,
  textBlock,
  toUserInput,
  toolCall,
  type AsyncQuestion,
  type Mapper,
  type Obj,
} from './mapping.ts';
import type { ServerRequest } from './rpc.ts';
import {
  IMPLEMENT_PLAN,
  M,
  MAX_QUEUE,
  PERMISSION_OPTIONS,
  callError,
  codexPlanOptions,
  newID,
  pendingKey,
  perr,
  queuedEvent,
  refuse,
  userEvent,
  type AppServer,
  type Lock,
  type Message,
  type OpenItem,
  type Pending,
  type PlanAsk,
} from './protocol.ts';

/** Narrow session surface needed to bridge approvals, plans, and questions. */
export interface ApprovalHost {
  readonly session: ReadonlySessionLifecycle;
  readonly turn: ReadonlyCodexTurnLifecycle;
  readonly st: Settings;
  readonly prevMode: string;
  readonly signal: AbortSignal;
  readonly lock: Lock;
  readonly sink: Sink;
  readonly mapper: Mapper;
  readonly items: ReadonlyMap<string, OpenItem>;
  readonly queue: Message[];
  allowFull(): boolean;
  applyPlanMode(mode: string): void;
  current(srv: AppServer): boolean;
  parentOf(thread: unknown): { parent: string; main: boolean };
  emit(...evs: Event[]): void;
  logf(line: string): void;
  chatUpdate(): (c: chat.Chat) => void;
  startTurn(input: UserInput[], clientMessage: string, signal: AbortSignal): Promise<void>;
  steerMessage(msg: Message, input: UserInput[], emitWaiting: boolean, signal: AbortSignal, restoreAt?: number): Promise<void>;
}

/** Handles app-server approval/question requests, post-turn plan approvals,
 * and non-blocking async questions from agentMessage items. */
export class ApprovalBridge {
  private readonly host: ApprovalHost;
  readonly pending: Map<string, Pending>;
  private ask: PlanAsk | null = null;
  private asyncAsk: PlanAsk | null = null;

  constructor(host: ApprovalHost, pending = new Map<string, Pending>()) {
    this.host = host;
    this.pending = pending;
  }

  get hasPlanAsk(): boolean {
    return this.ask !== null;
  }

  /** Supersedes an open plan approval ask and returns its settlement promise,
   * or null synchronously when no plan ask is active. */
  supersedePlanAsk(): Promise<void> | null {
    const a = this.ask;
    if (!a) return null;
    a.superseded = true;
    a.ac.abort();
    return a.done;
  }

  /** Aborts any open plan approval ask without waiting. */
  cancelPlanAsk(): void {
    this.ask?.ac.abort();
  }

  /** Empties the requests that wait (or only blocking ones when blockingOnly). */
  takePending(blockingOnly = false): Pending[] {
    if (!blockingOnly) {
      const out = [...this.pending.values()];
      this.pending.clear();
      return out;
    }
    const out: Pending[] = [];
    for (const [k, p] of this.pending) {
      if (p.async) continue;
      this.pending.delete(k);
      out.push(p);
    }
    return out;
  }

  /** Marks a waiting server request as resolved by the app-server itself. */
  resolveRequest(srv: AppServer, requestId: unknown): void {
    const p = this.pending.get(pendingKey(srv, JSON.stringify(requestId) ?? ''));
    if (p) {
      p.resolved = true;
      p.ac.abort();
    }
  }

  /** Supersedes an open non-blocking async question ask, if any. */
  supersedeAsyncAsk(): void {
    const a = this.asyncAsk;
    if (!a) return;
    a.superseded = true;
    a.ac.abort(chat.By.Superseded);
    this.asyncAsk = null;
  }

  /** Supersedes and aborts any open plan approval ask when the session ends. */
  finishPlanAsk(): void {
    if (this.ask) {
      this.ask.superseded = true;
      this.ask.ac.abort();
    }
    this.ask = null;
  }

  /** Registers a post-turn plan approval ask synchronously and returns the
   * callback that presents it once the turn's end event has been emitted. */
  startPlanAsk(planId: string, text: string): () => void {
    const { promise: done, resolve } = Promise.withResolvers<void>();
    const a: PlanAsk = { ac: new AbortController(), done, superseded: false };
    this.ask = a;
    return () => void this.askPlan(a, resolve, planId, text);
  }

  /** Launches a non-blocking question ask for an agentMessage's async
   * questions; supersedes any prior unanswered async question ask. */
  startAsyncAsk(qs: AsyncQuestion[], itemId: string, parent: string): void {
    if (this.host.session.isStopping || qs.length === 0) return;
    this.supersedeAsyncAsk();
    const { promise: done, resolve } = Promise.withResolvers<void>();
    const a: PlanAsk = { ac: new AbortController(), done, superseded: false };
    this.asyncAsk = a;
    void this.askAsyncQuestions(a, resolve, qs, itemId, parent);
  }

  /** Answers a request of the app-server: approvals and questions are the
   * user's, the others are refused. */
  request(srv: AppServer, r: ServerRequest): void {
    if (!this.host.current(srv)) return refuse(r);
    switch (r.method) {
      case M.CommandApproval:
      case M.FileChangeApproval:
      case M.RequestUserInput: {
        // Registered before the next line is read: serverRequest/resolved
        // may follow at once.
        const p: Pending = { ac: new AbortController(), resolved: false };
        const key = pendingKey(srv, r.key);
        this.pending.set(key, p);
        const ask =
          r.method === M.RequestUserInput
            ? this.askQuestions(r, p)
            : this.askApproval(r, p, r.method === M.CommandApproval ? chat.PermissionKind.Command : chat.PermissionKind.File);
        void ask
          .catch((e: unknown) => {
            this.host.logf(`answering ${r.method}: ${(e as Error).message}`);
            if (!p.resolved) refuse(r);
          })
          .finally(() => {
            if (this.pending.get(key) === p) this.pending.delete(key);
            p.ac.abort();
          });
        return;
      }
    }
    refuse(r);
  }

  /** The signal of a request that waits: it ends with the request, the
   * session, or the app-server settling it on its own. */
  private waitSignal(p: Pending): AbortSignal {
    return AbortSignal.any([p.ac.signal, this.host.signal]);
  }

  /** Asks the user to allow a command or a change of files. Mid-turn mode
   * upgrades (Full, or AcceptEdits for in-workspace file changes) take effect
   * immediately without prompting again during the running turn. */
  private async askApproval(r: ServerRequest, p: Pending, kind: string): Promise<void> {
    const params = (isObj(r.params) ? r.params : {}) as Partial<ServerRequests[typeof M.CommandApproval]['params']> &
      Partial<ServerRequests[typeof M.FileChangeApproval]['params']>;
    if (
      (this.host.st.mode === Mode.Full && this.host.allowFull()) ||
      (this.host.st.mode === Mode.AcceptEdits &&
        this.host.turn.mode === Mode.Default &&
        kind === chat.PermissionKind.File &&
        !params.grantRoot)
    ) {
      if (!p.resolved) r.reply({ decision: 'accept' });
      return;
    }
    const { parent } = this.host.parentOf(params.threadId);
    const itemId = typeof params.itemId === 'string' ? params.itemId : '';
    const oi = this.host.items.get(itemId);
    const input: Obj = {};
    if (params.reason) input.reason = params.reason;
    let tc: Obj;
    if (kind === chat.PermissionKind.Command) {
      let script = shellScript(strOf(params.command), params.commandActions);
      if (script === '' && oi?.item.type === ItemType.Command) script = shellScript(strOf(oi.item.command), oi.item.commandActions);
      tc = toolCall(itemId, script, 'execute', Tool.Pending);
      input.command = script;
      if (params.cwd) input.cwd = params.cwd;
      if (params.networkApprovalContext !== undefined && params.networkApprovalContext !== null)
        input.network = params.networkApprovalContext;
    } else {
      tc = toolCall(itemId, '', 'edit', Tool.Pending);
      if (oi?.item.type === ItemType.FileChange) {
        const { content, locations, titles } = fileDiffs(oi.item.changes, this.host.mapper);
        tc.title = cutText(titles.join(', '), MAX_TITLE);
        if (content.length > 0) {
          tc.content = content;
          tc.locations = locations;
        }
      }
      if (params.grantRoot) input.grantRoot = params.grantRoot;
    }
    tc.rawInput = input;
    let ans: PermissionAnswer;
    try {
      ans = await this.host.sink.permission({ kind, toolCall: tc, options: PERMISSION_OPTIONS, parent }, this.waitSignal(p));
    } catch {
      ans = { cancelled: true };
    }
    if (p.resolved) return;
    let decision: ServerRequests[typeof M.CommandApproval]['result']['decision'] &
      ServerRequests[typeof M.FileChangeApproval]['result']['decision'] = 'cancel';
    if (!ans.cancelled) {
      switch (ans.option) {
        case OPTION_ALLOW_ONCE:
          decision = 'accept';
          break;
        case OPTION_ALLOW_SESSION:
          // Never an execpolicy or network amendment: those are saved.
          decision = 'acceptForSession';
          break;
        default:
          decision = 'decline';
      }
    }
    r.reply({ decision });
  }

  /** Asks the user the questions of request_user_input (plan mode's or
   * non-blocking async questions); skipped, they are answered with no
   * answers. A question without options takes the user's own words, whatever
   * its isOther says: it could not be answered otherwise. */
  private async askQuestions(r: ServerRequest, p: Pending): Promise<void> {
    const params = (isObj(r.params) ? r.params : {}) as Partial<ServerRequests[typeof M.RequestUserInput]['params']>;
    const isAsync = params.isBlocking === false;
    p.async = isAsync;
    const autoResolutionMs =
      typeof params.autoResolutionMs === 'number' && params.autoResolutionMs > 0 ? params.autoResolutionMs : undefined;
    const item = typeof params.itemId === 'string' && params.itemId !== '' ? params.itemId : undefined;
    const qs: chat.Question[] = [];
    const ids = new Set<string>();
    for (const q of Array.isArray(params.questions) ? params.questions : []) {
      if (!isObj(q)) continue;
      const options = Array.isArray(q.options) ? q.options : [];
      const cq: chat.Question = { id: q.id, ...(q.header ? { header: q.header } : {}), question: q.question };
      if (q.isOther || options.length === 0) cq.allowOther = true;
      if (q.isSecret) cq.secret = true;
      if (options.length > 0)
        cq.options = options.map((o) => ({ label: o.label, ...(o.description ? { description: o.description } : {}) }));
      qs.push(cq);
      ids.add(q.id);
    }
    const { parent } = this.host.parentOf(params.threadId);
    let ans: QuestionAnswer;
    try {
      ans = await this.host.sink.question(
        {
          questions: qs,
          parent,
          ...(isAsync ? { async: true } : {}),
          ...(autoResolutionMs !== undefined ? { autoResolutionMs } : {}),
          ...(item ? { item } : {}),
        },
        this.waitSignal(p),
      );
    } catch {
      ans = { cancelled: true };
    }
    if (p.resolved) return;
    const answers: ServerRequests[typeof M.RequestUserInput]['result']['answers'] = {};
    if (!ans.cancelled) for (const [id, a] of Object.entries(ans.answers)) if (ids.has(id)) answers[id] = { answers: a };
    r.reply({ answers });
  }

  /** Asks to approve the plan of the turn that just ended. Approved, the
   * plan is carried out in the mode chosen, in the next turn; refused, the
   * chat goes on planning. */
  private async askPlan(a: PlanAsk, settle: () => void, planId: string, text: string): Promise<void> {
    const tc = {
      toolCallId: planId,
      title: 'Plan',
      kind: 'switch_mode',
      status: Tool.Pending,
      content: [{ type: 'content', content: textBlock(text) }],
      rawInput: { plan: text },
    };
    const options = codexPlanOptions(this.host.allowFull(), this.host.prevMode);
    let ans: PermissionAnswer;
    try {
      ans = await this.host.sink.permission(
        { kind: chat.PermissionKind.Plan, toolCall: tc, options, parent: '' },
        AbortSignal.any([a.ac.signal, this.host.signal]),
      );
    } catch {
      ans = { cancelled: true };
    }
    a.ac.abort();
    if (this.ask === a) this.ask = null;
    settle();
    if (ans.cancelled || a.superseded || !ans.option.startsWith(OPTION_PLAN_PREFIX)) return;
    const mode = ans.option.slice(OPTION_PLAN_PREFIX.length);
    if (mode === Mode.Plan || !isMode(mode)) return;
    if (mode === Mode.Full && !this.host.allowFull()) return;
    if (!(await this.host.lock.acquire(this.host.signal))) return;
    try {
      if (this.host.session.isStopping || this.host.turn.isActive || a.superseded) return;
      if (mode === Mode.Full && !this.host.allowFull()) return;
      this.host.applyPlanMode(mode);
      this.host.emit(userEvent({ content: [textBlock(IMPLEMENT_PLAN)], message: '', clientId: '' }));
      try {
        await this.host.startTurn([{ type: 'text', text: IMPLEMENT_PLAN, text_elements: [] }], '', this.host.signal);
      } catch (e) {
        const message = callError(e).message;
        this.host.logf(`carrying out the plan: ${message}`);
        this.host.emit(noticeEvent(Notice.Error, '', { message }));
      }
    } finally {
      this.host.lock.release();
    }
  }

  /** Presents agentMessage.questions as a non-blocking question card and
   * sends the answer to the running turn or starts the next one. */
  private async askAsyncQuestions(a: PlanAsk, settle: () => void, qs: AsyncQuestion[], itemId: string, parent: string): Promise<void> {
    const chatQuestions: chat.Question[] = qs.map((q, i) => ({
      id: `q${i + 1}`,
      question: q.title,
      allowOther: true,
      ...(q.options && q.options.length > 0 ? { options: q.options.map((label) => ({ label })) } : {}),
    }));
    let ans: QuestionAnswer;
    try {
      ans = await this.host.sink.question(
        { questions: chatQuestions, parent, async: true, item: itemId },
        AbortSignal.any([a.ac.signal, this.host.signal]),
      );
    } catch {
      ans = { cancelled: true };
    }
    a.ac.abort();
    if (this.asyncAsk === a) this.asyncAsk = null;
    settle();
    if (ans.cancelled || a.superseded) return;
    const lines: string[] = [];
    for (const q of chatQuestions) {
      const vals = (ans.answers[q.id] ?? []).map((v) => v.trim()).filter((v) => v !== '');
      if (vals.length === 0) continue;
      lines.push(`${q.question}: ${vals.join(', ')}`);
    }
    const reply = lines.join('\n');
    if (reply === '') return;
    if (!(await this.host.lock.acquire(this.host.signal))) return;
    try {
      if (this.host.session.isStopping || a.superseded) return;
      const content = [textBlock(reply)];
      const msg: Message = { content, message: newID(), clientId: '' };
      const input = toUserInput(content);
      if (this.host.turn.isActive) {
        if (this.host.queue.length + this.host.turn.steerCount >= MAX_QUEUE) throw perr(Code.Busy, 'too many messages wait for the turn');
        if (this.host.turn.steerableTurnId !== null) return await this.host.steerMessage(msg, input, true, this.host.signal);
        this.host.queue.push(msg);
        this.host.emit(queuedEvent(msg, QueuedState.Waiting, true));
        return;
      }
      this.host.emit(userEvent(msg));
      await this.host.startTurn(input, msg.message, this.host.signal);
    } catch (e) {
      const message = callError(e).message;
      this.host.logf(`sending async question answer: ${message}`);
      this.host.emit(noticeEvent(Notice.Error, '', { message }));
    } finally {
      this.host.lock.release();
    }
  }
}
