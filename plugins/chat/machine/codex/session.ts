// A chat's Codex thread on an app-server process: Codex's turns, items and
// requests as the chat's events, the user's prompts as turns, and the end
// of the process.
//
// Everything runs on the host's one thread: the connection hands each
// notification and request to the session synchronously, in the order of
// the app-server's output, and the session calls the sink synchronously
// from there, from its methods and from the ends of its calls. What starts
// or steers a turn, compacts, carries out an approved plan or starts the
// app-server again holds the session's lock across its calls: one of
// them at a time.
import type { Logger } from '../../../../backend/shared/lib/log.ts';
import { Notice } from '../../../../backend/shared/proto/agentproto/index.ts';
import * as chat from '../../../../backend/shared/proto/chatproto/index.ts';
import {
  ChatProtoError,
  Code,
  EventType,
  Mode,
  QueuedState,
  TurnState,
  type ChatError,
  type Event,
} from '../../../../backend/shared/proto/chatproto/index.ts';
import {
  resolvePrePlanMode,
  type HandoffMessage,
  type PromptParams,
  type RewindParams,
  type RewindResult,
  type Session,
  type Sink,
  type StartParams,
} from '../adapter.ts';
import type { AgentProcess } from '../agentproc.ts';
import {
  coreHarnessConfigFromSettings,
  patchAppliedReport,
  resolveCodexContextLimits,
  runtimeCodexModelMaxWindow,
} from '../../shared/harness/index.ts';
import { COMMANDS, Models, Opt, hasEffort, isMode, threadParams, userMcpNames, type Settings } from './config.ts';
import { ItemType, Mapper, Tool, cutText, isObj, noticeEvent } from './mapping.ts';
import { Conn } from './rpc.ts';
import { ApprovalBridge, type ApprovalHost } from './approvals.ts';
import { NotificationRouter, type NotificationHost } from './notifications.ts';
import {
  Lock,
  callError,
  checkAccount,
  errEnded,
  initialize,
  listModels,
  perr,
  queuedEvent,
  startError,
  until,
  type AppServer,
  type Child,
  type CodexTiming,
  type Message,
  type OpenItem,
  type Pending,
  type PlanAsk,
} from './protocol.ts';
import { BackgroundTasks, type TasksHost } from './tasks.ts';
import { TurnController, type TurnHost } from './turns.ts';

export {
  CODEX_TIMING,
  IMPLEMENT_PLAN,
  MAX_TRACKED,
  PERMISSION_OPTIONS,
  PLAN_OPTIONS,
  agentVersion,
  callError,
  initialize,
  listModels,
  newID,
  refuse,
  startError,
  type CodexTiming,
} from './protocol.ts';

/** A chat's Codex thread on an app-server process. */
export class CodexSession implements Session {
  readonly done: Promise<ChatError | undefined>;
  private resolveDone!: (e: ChatError | undefined) => void;
  /** Ends with the session: what waits for the user returns then. */
  private readonly ac = new AbortController();
  /** Held by what starts or steers a turn, compacts, or starts the
   * app-server again. */
  private readonly lock = new Lock();
  private readonly p: StartParams;
  private readonly sink: Sink;
  private readonly logger: Logger;
  private readonly t: CodexTiming;
  private readonly m: Mapper;
  /** Tells the adapter the session ended. */
  private readonly forget: (s: CodexSession) => void;

  private c: AppServer | null = null;
  private serial = 0;
  private thread = '';
  private models = new Models();
  /** What the turns run with. */
  readonly st: Settings = { model: '', effort: '', mode: '' };
  /** Last non-plan permission mode, restored as the primary choice after a plan. */
  private prevMode: string = Mode.Default;
  private version = '';
  /** The running turn's id, once known. */
  private turn = '';
  /** The mode that started the currently running turn. */
  private turnMode = '';
  /** A turn runs (or was asked for). */
  private active = false;
  /** The running turn compacts. */
  private compacting = false;
  /** The clientUserMessageId of the turn's prompt. */
  private promptId = '';
  /** The turn's first user message is its prompt, which the host told. */
  private skipUser = false;
  private steers: Message[] = [];
  private queue: Message[] = [];
  private readonly items = new Map<string, OpenItem>();
  private readonly children = new Map<string, Child>();
  private readonly pending = new Map<string, Pending>();
  private keepQueueOnInterrupt = false;
  private drainOnInterrupt = false;
  private restarting = false;
  private closing = false;
  private ended = false;
  private err: ChatError | undefined;

  private readonly tasks: BackgroundTasks;
  private readonly approvals: ApprovalBridge;
  private readonly notifications: NotificationRouter;
  private readonly turns: TurnController;

  constructor(p: StartParams, sink: Sink, t: CodexTiming, forget: (s: CodexSession) => void) {
    this.p = p;
    this.sink = sink;
    this.logger = p.logger;
    this.t = t;
    this.m = new Mapper(p.cwd);
    this.forget = forget;
    this.done = new Promise((r) => (this.resolveDone = r));

    const self = this;
    const host: TasksHost & ApprovalHost & NotificationHost & TurnHost = {
      get ended() {
        return self.ended;
      },
      get closing() {
        return self.closing;
      },
      get restarting() {
        return self.restarting;
      },
      get thread() {
        return self.thread;
      },
      cwd: this.p.cwd,
      get srv() {
        return self.c;
      },
      st: this.st,
      get prevMode() {
        return self.prevMode;
      },
      allowFull: () => (this.sink.allowFull ? this.sink.allowFull() : !!this.p.settings.allowFull),
      applyPlanMode: (mode: string) => {
        this.st.mode = mode;
        if (mode !== Mode.Plan) this.prevMode = mode;
        this.sink.update(this.chatUpdate());
      },
      timing: this.t,
      signal: this.ac.signal,
      lock: this.lock,
      sink: this.sink,
      mapper: this.m,
      items: this.items,
      children: this.children,
      get ask() {
        return self.approvals.ask;
      },
      get turn() {
        return self.turn;
      },
      set turn(v) {
        self.turn = v;
      },
      get turnMode() {
        return self.turnMode;
      },
      set turnMode(v) {
        self.turnMode = v;
      },
      get active() {
        return self.active;
      },
      set active(v) {
        self.active = v;
      },
      get compacting() {
        return self.compacting;
      },
      set compacting(v) {
        self.compacting = v;
      },
      get promptId() {
        return self.promptId;
      },
      set promptId(v) {
        self.promptId = v;
      },
      get skipUser() {
        return self.skipUser;
      },
      set skipUser(v) {
        self.skipUser = v;
      },
      get steers() {
        return self.steers;
      },
      set steers(v) {
        self.steers = v;
      },
      get queue() {
        return self.queue;
      },
      set queue(v) {
        self.queue = v;
      },
      get keepQueueOnInterrupt() {
        return self.keepQueueOnInterrupt;
      },
      set keepQueueOnInterrupt(v) {
        self.keepQueueOnInterrupt = v;
      },
      get drainOnInterrupt() {
        return self.drainOnInterrupt;
      },
      set drainOnInterrupt(v) {
        self.drainOnInterrupt = v;
      },
      current: (srv) => this.current(srv),
      parentOf: (thread) => this.parentOf(thread),
      emit: (...evs) => this.emit(...evs),
      logf: (line) => this.logf(line),
      chatUpdate: () => this.chatUpdate(),
      commandRuns: () => this.commandRuns(),
      restart: () => this.restart(),
      startTurn: (input, clientMessage, signal) => this.turns.startTurn(input, clientMessage, signal),
      steerMessage: (msg, input, emitWaiting, signal, restoreAt) => this.turns.steerMessage(msg, input, emitWaiting, signal, restoreAt),
      sendQueued: (queue) => this.sendQueued(queue),
      startPlanAsk: (planId, text) => this.approvals.startPlanAsk(planId, text),
      startAsyncAsk: (qs, itemId, parent) => this.approvals.startAsyncAsk(qs, itemId, parent),
      supersedeAsyncAsk: () => this.approvals.supersedeAsyncAsk(),
      takePending: (blockingOnly) => this.approvals.takePending(blockingOnly),
      resolvePending: (srv, requestId) => this.approvals.resolveRequest(srv, requestId),
      publishTasks: () => this.tasks.publishTasks(),
      noteProcessIds: () => this.tasks.noteProcessIds(),
      syncBgIfActive: () => this.tasks.syncIfActive(),
      syncBgAfterTurn: () => this.tasks.syncAfterTurn(),
      clearTasksForRewind: () => this.tasks.clearForRewind(),
      markUsageStaleForCompact: () => this.notifications.markUsageStaleForCompact(),
      resetNotificationsForRewind: () => this.notifications.resetForRewind(),
    };
    this.tasks = new BackgroundTasks(host);
    this.approvals = new ApprovalBridge(host, this.pending);
    this.notifications = new NotificationRouter(host);
    this.turns = new TurnController(host);
  }

  private get ask(): PlanAsk | null {
    return this.approvals.ask;
  }

  get id(): string {
    return this.thread;
  }

  /** The app-server's process id, the leader of its process group; 0
   * before it started. */
  get pid(): number {
    return this.c?.proc.pid ?? 0;
  }

  /** Whether a turn runs or a plan waits for its approval: a prompt now is
   * not one the host records (tests). */
  get busy(): boolean {
    return this.active || this.ask !== null;
  }

  /** The app-server's connection, while it can answer questions (thread
   * lists, turns) for others. */
  get liveConn(): Conn | null {
    const c = this.c;
    if (this.ended || this.closing || this.restarting || this.thread === '' || !c || c.conn.ended) return null;
    return c.conn;
  }

  /** The connection of the running app-server (tests). */
  get conn(): Conn | null {
    return this.c?.conn ?? null;
  }

  /** The session's error, once it ended (tests). */
  get error(): ChatError | undefined {
    return this.err;
  }

  private logf(line: string): void {
    this.logger(`codex: ${line}`);
  }

  private emit(...evs: Event[]): void {
    for (const ev of evs) this.sink.event(ev);
  }

  /** Whether srv is the session's app-server. */
  private current(srv: AppServer): boolean {
    return srv === this.c && !this.ended;
  }

  /** The tool call of the subagent a thread is, "" for the session's own
   * thread; a subagent's thread the session did not see start is its own
   * parent. */
  private parentOf(thread: unknown): { parent: string; main: boolean } {
    if (typeof thread !== 'string' || thread === '' || thread === this.thread) return { parent: '', main: true };
    const ch = this.children.get(thread);
    return { parent: ch ? ch.call : thread, main: false };
  }

  /** Whether a command started and did not complete. */
  private commandRuns(): boolean {
    for (const oi of this.items.values()) if (oi.type === ItemType.Command) return true;
    return false;
  }

  // ---- the app-server ----

  /** The MCP servers of the user's configuration as seen from the
   * session's directory (config/read), but the session's own; none when
   * the app-server cannot tell. */
  private async userMcpServers(conn: Conn, signal: AbortSignal): Promise<string[]> {
    try {
      return userMcpNames(await conn.call('config/read', { cwd: this.p.cwd }, signal), this.p.mcpServers);
    } catch (e) {
      this.logf(`config/read: ${(e as Error).message}; the side chat starts the user's MCP servers`);
      return [];
    }
  }

  /** Starts an app-server and takes the session's thread on it: a new one
   * (resume ""), or resume's. first is the session's start: the models and
   * the settings are found then. */
  async connect(resume: string, first: boolean, signal: AbortSignal): Promise<void> {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(this.t.start)]);
    let proc: AgentProcess;
    try {
      proc = await this.p.procs.spawn(this.p.argv, { cwd: this.p.cwd, env: this.p.env });
    } catch (e) {
      throw perr(Code.StartFailed, (e as Error).message);
    }
    const serial = ++this.serial;
    let srv!: AppServer;
    const conn = new Conn(
      proc,
      {
        notification: (method, params, at) => this.notifications.notification(srv, method, params, at),
        request: (r) => this.approvals.request(srv, r),
      },
      this.logger,
    );
    srv = { serial, proc, conn };
    this.c = srv;
    void this.watch(srv);
    try {
      const version = await initialize(conn, this.p.client, deadline);
      let ms = new Models();
      if (first) {
        ms = await listModels(conn, deadline, (l) => this.logf(l));
        await checkAccount(conn, deadline);
      }
      let model = this.st.model;
      if (first) {
        // The first of the chat's models the app-server lists; none: the thread's own.
        const wants = chat.startModels(this.p.options);
        model = ms.length > 0 ? (wants.find((w) => ms.find(w)) ?? '') : (wants[0] ?? '');
        if (wants.length > 0 && model !== wants[0])
          this.logf(
            `the model ${JSON.stringify(wants[0])} is not offered; ${model !== '' ? JSON.stringify(model) : "the thread's own"} is used`,
          );
      }
      // A side chat starts none of the user's MCP servers again: its chat's
      // run already, and it asks one question (a Codex that cannot tell
      // them starts them as before).
      const off = this.p.side ? await this.userMcpServers(conn, deadline) : [];
      // Build session-scoped Codex threadConfig from AgentHarnessCompiler,
      // clamping context window & auto-compact against the resolved model's
      // runtime/table max window (omitting both when the model limit is unknown).
      const targetModelObj = model ? ms.find(model) : ms.list.find((m) => m.isDefault);
      const effectiveModelName = model || (targetModelObj ? Models.slug(targetModelObj) : '');
      const coreCfg = coreHarnessConfigFromSettings(this.p.settings);
      const limits = resolveCodexContextLimits(effectiveModelName, coreCfg, runtimeCodexModelMaxWindow(targetModelObj));
      const extraConfig: Record<string, unknown> = { ...(this.p.codexHarness?.threadConfig ?? {}) };
      delete extraConfig.model_context_window;
      delete extraConfig.model_auto_compact_token_limit;
      if (limits.modelContextWindow !== undefined) extraConfig.model_context_window = limits.modelContextWindow;
      if (limits.modelAutoCompactTokenLimit !== undefined) {
        extraConfig.model_auto_compact_token_limit = limits.modelAutoCompactTokenLimit;
      }
      const method = resume !== '' ? 'thread/resume' : 'thread/start';
      const res =
        resume !== ''
          ? await conn.call('thread/resume', threadParams(resume, this.p.cwd, model, this.p.mcpServers, off, extraConfig), deadline)
          : await conn.call('thread/start', threadParams('', this.p.cwd, model, this.p.mcpServers, off, extraConfig), deadline);
      const id = isObj(res) && isObj(res.thread) && typeof res.thread.id === 'string' ? res.thread.id : '';
      if (id === '') throw perr(Code.StartFailed, `${method} answered no thread`);
      if (first) this.thread = id;
      else if (id !== this.thread) this.logf(`thread/resume of ${this.thread} answered the thread ${id}`);
      this.version = version;
      if (first) {
        this.models = ms;
        this.st.model = model !== '' ? model : typeof res.model === 'string' ? res.model : '';
        const threadEffort = typeof res.reasoningEffort === 'string' ? res.reasoningEffort : '';
        this.st.effort = ms.effortFor(this.st.model, this.p.options.effort ?? '', threadEffort);
        const defaultMode = this.p.settings.defaultModes?.[this.p.kind] ?? this.p.settings.defaultMode;
        let mode = this.p.options.mode ?? '';
        if (!isMode(mode)) mode = defaultMode;
        if (!isMode(mode)) mode = Mode.Default;
        this.st.mode = mode;
        this.prevMode = resolvePrePlanMode(mode, defaultMode, isMode);
      }
      if (coreCfg.contextWindowTokens || coreCfg.autoCompactRatio) {
        this.sink.update((c) => {
          c.appliedReport = patchAppliedReport(c.appliedReport, 'context_window', limits.contextStatus, limits.contextDetail);
          c.appliedReport = patchAppliedReport(c.appliedReport, 'auto_compact', limits.compactStatus, limits.compactDetail);
        });
      }
    } catch (e) {
      throw new ChatProtoError(startError(proc, e));
    }
  }

  /** Ends the session when its app-server ends, unless the session replaced
   * it: once its output closed, or its process exited while a program it
   * started still holds the output, and what it left in its group is gone. */
  private async watch(srv: AppServer): Promise<void> {
    await Promise.race([srv.conn.closed, srv.proc.exited]);
    if (!srv.conn.ended) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([srv.conn.closed, new Promise<void>((r) => (timer = setTimeout(r, this.t.drain ?? 1000)))]);
      clearTimeout(timer);
    }
    await srv.proc.stop(this.t);
    srv.conn.close();
    if (srv !== this.c || this.restarting) return;
    let err: ChatError | undefined;
    if (!this.closing) {
      const status = srv.proc.status();
      const stderr = srv.proc.stderr();
      err = { code: Code.Ended, message: 'the app-server ended' + (status ? `: ${status}` : ''), ...(stderr ? { stderr } : {}) };
    }
    this.finish(err);
  }

  /** Ends the session: what waits is cancelled, a running turn ends
   * (cancelled after close, with the error otherwise). */
  finish(err: ChatError | undefined): void {
    if (this.ended) return;
    this.ended = true;
    this.err = err;
    const evs: Event[] = [];
    this.approvals.finishPlanAsk();
    this.approvals.supersedeAsyncAsk();
    if (this.active) {
      evs.push(
        err === undefined
          ? { t: EventType.Turn, ...(this.turn ? { item: this.turn } : {}), state: TurnState.End, stopReason: 'cancelled' }
          : { t: EventType.Turn, ...(this.turn ? { item: this.turn } : {}), state: TurnState.Error, error: err },
      );
    }
    // Steered into the turn, which had them (as a turn's end tells).
    for (const m of this.steers) evs.push(queuedEvent(m, QueuedState.Taken, false));
    for (const m of this.queue) evs.push(queuedEvent(m, QueuedState.Cancelled, false));
    this.steers = [];
    this.queue = [];
    this.keepQueueOnInterrupt = false;
    this.drainOnInterrupt = false;
    this.active = false;
    this.turn = '';
    this.turnMode = '';
    for (const ch of this.children.values()) {
      if (ch.running) evs.push(this.notifications.finishChild(ch, Tool.Cancelled));
    }
    this.tasks.finish();
    const pend = this.approvals.takePending();
    for (const p of pend) p.ac.abort();
    this.ac.abort();
    this.emit(...evs);
    this.resolveDone(err);
    this.forget(this);
  }

  /** Ends the app-server and starts another on the session's thread: Codex
   * does not stop the command of a turn it interrupted, the end of its
   * process does. */
  private async restart(): Promise<void> {
    if (!(await this.lock.acquire(this.ac.signal))) return;
    try {
      if (this.ended || this.closing || this.active || !this.commandRuns()) return;
      this.restarting = true;
      const old = this.c!;
      const thread = this.thread;
      const evs: Event[] = [];
      for (const id of [...this.items.keys()].sort()) {
        const oi = this.items.get(id)!;
        if (oi.shown) evs.push(this.notifications.cancelledEvent(id, oi));
        this.items.delete(id);
      }
      for (const p of this.approvals.takePending()) p.ac.abort();
      this.emit(...evs);
      this.logf('starting the app-server again: a command of the interrupted turn still runs');
      await old.proc.stop(this.t);
      for (const ch of this.children.values()) {
        if (ch.running) this.emit(this.notifications.finishChild(ch, Tool.Cancelled));
      }
      this.children.clear();
      this.tasks.resetForRestart();
      let err: ChatError | undefined;
      if (!this.closing) {
        try {
          await this.connect(thread, false, this.ac.signal);
        } catch (e) {
          err = callError(e);
        }
      }
      this.restarting = false;
      const c = this.c!;
      if (this.closing) {
        if (c !== old) await c.proc.stop(this.t);
        this.finish(undefined);
      } else if (err) {
        if (c !== old) void c.proc.stop(this.t);
        this.finish(err);
      } else {
        this.emit(noticeEvent(Notice.Restarted, '', { mode: this.st.mode }));
      }
    } finally {
      this.restarting = false;
      this.lock.release();
    }
  }

  // ---- Session ----

  prompt(p: PromptParams, signal: AbortSignal): Promise<void> {
    return this.turns.prompt(p, signal);
  }

  sendQueued(queue: Message[]): Promise<void> {
    return this.turns.sendQueued(queue);
  }

  cancel(signal: AbortSignal, opts?: { keepQueue?: boolean }): Promise<void> {
    return this.turns.cancel(signal, opts);
  }

  cancelQueued(message: string): Promise<void> {
    return this.turns.cancelQueued(message);
  }

  steerQueued(message: string, delivery: 'steer' | 'interrupt', signal: AbortSignal): Promise<void> {
    return this.turns.steerQueued(message, delivery, signal);
  }

  /** Replaces the session's cached model catalog after an Op.Models refresh. */
  applyModels(ms: Models): void {
    if (this.ended || this.closing) return;
    this.models = ms;
    this.st.effort = this.models.effortFor(this.st.model, this.st.effort, '');
    this.sink.update(this.chatUpdate());
  }

  injectHistory(messages: readonly HandoffMessage[], signal: AbortSignal): Promise<void> {
    return this.turns.injectHistory(messages, signal);
  }

  rewind(p: RewindParams, signal: AbortSignal): Promise<RewindResult> {
    return this.turns.rewind(p, signal);
  }

  stopTask(taskId: string, signal: AbortSignal): Promise<void> {
    return this.tasks.stopTask(taskId, signal);
  }

  /** Sets the model, the effort or the permission mode of the turns to
   * come: Codex takes them with each turn. */
  async setConfig(id: string, value: string): Promise<void> {
    if (this.ended) throw errEnded();
    const bad = (message: string) => perr(Code.BadRequest, message);
    switch (id) {
      case Opt.Model:
        if (!this.models.find(value) && value !== this.st.model) throw bad('no such model: ' + cutText(value, 128));
        this.st.model = value;
        this.st.effort = this.models.effortFor(value, this.st.effort, '');
        break;
      case Opt.Effort:
        if (!hasEffort(this.models.efforts(this.st.model) ?? [], value)) throw bad('no such effort for the model: ' + cutText(value, 64));
        this.st.effort = value;
        break;
      case Opt.Mode:
        if (!isMode(value)) throw bad('no such mode: ' + cutText(value, 64));
        this.st.mode = value;
        if (value !== Mode.Plan) this.prevMode = value;
        break;
      default:
        throw bad('no such option: ' + cutText(id, 64));
    }
    this.sink.update(this.chatUpdate());
  }

  /** What the chat states of the session now. */
  chatUpdate(): (c: chat.Chat) => void {
    const thread = this.thread;
    const version = this.version;
    const config = this.models.configOptions(this.st);
    const caps = this.models.capabilities(this.st);
    return (c) => {
      c.sessionId = thread;
      if (version) c.agentVersion = version;
      else delete c.agentVersion;
      c.config = config;
      c.commands = COMMANDS.map((x) => ({ ...x }));
      c.capabilities = { ...caps };
    };
  }

  compact(signal: AbortSignal): Promise<void> {
    return this.turns.compact(signal);
  }

  /** Ends the app-server gracefully: its input closed, SIGTERM and SIGKILL
   * only after their waits. Resolves once it is gone or signal ends. */
  async close(signal?: AbortSignal): Promise<void> {
    if (this.ended) return;
    this.closing = true;
    this.ask?.ac.abort();
    this.approvals.supersedeAsyncAsk();
    if (!this.c) return this.finish(undefined);
    void this.c.proc.stop(this.t);
    if (!signal) {
      await this.done;
      return;
    }
    await until(this.done, signal).catch(() => {});
  }
}
