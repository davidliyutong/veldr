// A chat: one agent session in one directory. Its journal's row, its agent
// while one runs, the permissions and questions that wait, and the
// connections attached to it.
//
// Its events go to the journal (journal.ts, a worker thread) and reach its
// connections only once they are stored, in the order they were made: an
// event the journal refuses is told to nobody, and neither is anything the
// chat made after it (live increments too), so its log never has a hole and
// a client that attaches again from its last sequence number misses
// nothing. Until an event is stored, the chat's row as the clients see it
// (its seq, updated, turn end) is the one before it.
import type { Logger } from '../../../../backend/shared/lib/log.ts';
import * as chat from '../../../../backend/shared/proto/chatproto/index.ts';
import type { Session, Sink } from '../adapter.ts';
import {
  runCancelQueued,
  runCancelTurn,
  runCompact,
  runHandoff,
  runPrompt,
  runRename,
  runSetConfig,
  runSteerQueued,
  runStopTask,
  type CommandHost,
} from './chat/commands.ts';
import { PromptDedup } from './chat/dedup.ts';
import { ChatFlow, type Emitted } from './chat/flow.ts';
import { ChatHistory } from './chat/history.ts';
import {
  CHAT_TRANSITIONS,
  ChatLifecycle,
  InvalidChatTransitionError,
  assertTransition,
  canTransition,
  deriveChatState,
  type ChatPhase,
  type ChatPhaseKind,
  type Start,
} from './chat/lifecycle.ts';
import { PendingTracker, type Pending } from './chat/pending.ts';
import {
  MAX_BACKLOG,
  MAX_PENDING,
  SESSION_ID,
  STATE_BYTES,
  Way,
  errEnded,
  errorOf,
  fullMode,
  isUserTurn,
  modeOption,
  newID,
  now,
  perr,
  refuse,
  safeMode,
  transcriptUuid,
  turnBoundaryIdx,
  validOption,
  type ChatHost,
} from './chat/policy.ts';
import { executeRewind } from './chat/rewind.ts';
import { HandoffSeedManager } from './chat/seed.ts';
import { ensureAgentRunning, handleAgentEvent, launchAgent, recoverChat, type SessionRuntimeHost } from './chat/session.ts';
import { ChatUpdates } from './chat/updates.ts';
import { capStderr } from './events.ts';
import type { HandoffSeed } from './handoff.ts';
import type { Row } from './journal.ts';
import type { Subscriber } from './subscriber.ts';

export {
  CHAT_TRANSITIONS,
  ChatLifecycle,
  InvalidChatTransitionError,
  MAX_BACKLOG,
  MAX_PENDING,
  SESSION_ID,
  STATE_BYTES,
  Way,
  assertTransition,
  canTransition,
  deriveChatState,
  errorOf,
  fullMode,
  isUserTurn,
  modeOption,
  newID,
  now,
  perr,
  safeMode,
  transcriptUuid,
  turnBoundaryIdx,
  validOption,
  type ChatHost,
  type ChatPhase,
  type ChatPhaseKind,
  type Emitted,
  type Start,
};

export class Chat {
  readonly h: ChatHost;
  /** The row as stored: its seq, updated, turnEnd, historyAfter and bytes
   * are of the last event the journal took. */
  r: Row;
  /** Explicit lifecycle state machine (idle | starting | active | rewinding | closing | stopped). */
  readonly lifecycle = new ChatLifecycle();
  /** A prompt, rewind, or fork holds the chat across async transitions. */
  held = false;
  idleSince = 0;
  idleTimer: ReturnType<typeof setTimeout> | null = null;

  private nextTimer: ReturnType<typeof setTimeout> | null = null;
  private untrustedGen = 0;
  private extraEnv?: Record<string, string>;
  private pendingManaged?: chat.ManagedConfigState;
  private relaunchManaged?: chat.ManagedConfigState;

  private readonly dedup: PromptDedup;
  private readonly flow: ChatFlow;
  private readonly pendingTracker: PendingTracker;
  private readonly seeds: HandoffSeedManager;
  private readonly historyMgr: ChatHistory;
  private readonly updates: ChatUpdates;
  private readonly runtimeHost: SessionRuntimeHost;
  private readonly commandHost: CommandHost;

  constructor(h: ChatHost, r: Row, restoreClientIDs = false, extraEnv?: Record<string, string>, managed?: chat.ManagedConfigState) {
    this.h = h;
    this.r = r;
    this.extraEnv = extraEnv ? { ...extraEnv } : undefined;
    this.pendingManaged = managed ? { enabled: managed.enabled, version: managed.version } : undefined;
    const self = this;

    this.dedup = new PromptDedup(restoreClientIDs);
    this.flow = new ChatFlow(
      {
        id: r.chat.id,
        row: r,
        journal: h.journal,
        lifecycle: this.lifecycle,
        maxChatBytes: () => h.settings().maxChatBytes,
        snapshot: () => this.snapshot(),
        logf: (l) => this.logf(l),
        notify: () => this.notify(),
        wrote: (n) => h.wrote(n),
        journalFailed: (err) => this.journalFailed(err),
        markStoringClient: (c) => this.dedup.markStoring(c),
        unmarkStoringClient: (c) => this.dedup.unmarkStoring(c),
        tookClient: (c) => this.tookClient(c),
      },
      { seq: r.chat.seq, historyAfter: r.historyAfter, turnEnd: r.turnEnd },
    );
    this.pendingTracker = new PendingTracker({
      canAsk: (gen) => this.gen === gen && !this.deleted && (!!this.sess || this.starting),
      markNotFresh: () => void (this.r.fresh = false),
      emit: (ev) => this.emit(ev),
      settle: () => this.settle(),
      logf: (l) => this.logf(l),
      get deleted() {
        return self.deleted;
      },
      markNextTaken: () => this.lifecycle.markNextTaken(),
      allowFull: () => !!h.settings().allowFull,
      config: () => this.r.chat.config,
    });
    this.seeds = new HandoffSeedManager(
      {
        id: r.chat.id,
        journal: h.journal,
        hostSignal: h.signal,
        callTimeout: h.o.callTimeout,
        targetContextTokens: () => this.r.chat.usage?.size || undefined,
        isCurrentGen: (gen) => this.gen === gen && !this.deleted,
        markNotFresh: () => void (this.r.fresh = false),
        save: () => this.save(),
        logf: (l) => this.logf(l),
      },
      restoreClientIDs,
    );
    this.historyMgr = new ChatHistory({
      id: r.chat.id,
      row: r,
      lifecycle: this.lifecycle,
      hostSignal: h.signal,
      startTimeout: h.o.startTimeout,
      procs: h.procs,
      logger: h.logger,
      spec: (k) => h.spec(k),
      env: (sig) => h.env(sig),
      emit: (ev) => void this.emit(ev),
      emitBatch: (evs) => void this.emitBatch(evs),
      emitInfo: () => this.emitInfo(),
      madeSeq: () => this.madeSeq(),
      save: () => this.save(),
      notify: () => this.notify(),
      track: (p) => h.track(p),
      logf: (l) => this.logf(l),
    });
    this.updates = new ChatUpdates({
      row: r,
      lifecycle: this.lifecycle,
      hostStopping: () => h.stopping,
      allowFull: () => !!h.settings().allowFull,
      infoDelay: h.o.infoDelay,
      snapshot: () => this.snapshot(),
      emit: (ev) => void this.emit(ev),
      save: () => this.save(),
      broadcast: (st) => h.broadcast(st),
      track: (p) => h.track(p),
      call: (f) => this.call(f),
      stopAgent: (rest, e, turnErr) => this.stopAgent(rest, e, turnErr),
      endSession: (sess, wait) => h.endSession(sess, wait),
      beginStart: () => this.beginStart(),
      launch: (st, resume) => this.launch(st, resume),
      logf: (l) => this.logf(l),
    });
    this.runtimeHost = {
      id: r.chat.id,
      row: r,
      journal: h.journal,
      lifecycle: this.lifecycle,
      pendingTracker: this.pendingTracker,
      dedup: this.dedup,
      seeds: this.seeds,
      historyMgr: this.historyMgr,
      updates: this.updates,
      startTimeout: h.o.startTimeout,
      baseDir: h.baseDir,
      get hostStopping() {
        return h.stopping;
      },
      procs: h.procs,
      client: h.client,
      logger: h.logger,
      get held() {
        return self.held;
      },
      set held(v: boolean) {
        self.held = v;
      },
      get untrustedGen() {
        return self.untrustedGen;
      },
      set untrustedGen(v: number) {
        self.untrustedGen = v;
      },
      get extraEnv() {
        return self.extraEnv;
      },
      set extraEnv(v: Record<string, string> | undefined) {
        self.extraEnv = v;
      },
      get pendingManaged() {
        return self.pendingManaged;
      },
      set pendingManaged(v: chat.ManagedConfigState | undefined) {
        self.pendingManaged = v;
      },
      settings: () => h.settings(),
      spec: (k) => h.spec(k),
      collabMcp: () => h.collabMcp(r.chat.id),
      checkCwd: (cwd) => h.checkCwd(cwd),
      env: (sig) => h.env(sig),
      trusted: (cwd) => h.trusted(cwd),
      inTerminal: (k, cwd, s) => h.inTerminal(k, cwd, s),
      makeRoom: () => h.makeRoom(this),
      endLate: (sess) => h.endLate(sess),
      track: (p) => h.track(p),
      pokeQuiet: () => h.pokeQuiet(),
      sink: (gen) => this.sink(gen),
      beginStart: () => this.beginStart(),
      stopAgent: (rest, e, turnErr) => this.stopAgent(rest, e, turnErr),
      madeSeq: () => this.madeSeq(),
      emit: (ev) => void this.emit(ev),
      live: (ev) => this.live(ev),
      emitInfo: () => this.emitInfo(),
      settle: () => this.settle(),
      save: () => this.save(),
      notify: () => this.notify(),
      awaitNext: () => this.awaitNext(),
      endNext: () => this.endNext(),
      logf: (l) => this.logf(l),
    };
    this.commandHost = {
      id: r.chat.id,
      row: r,
      journal: h.journal,
      lifecycle: this.lifecycle,
      dedup: this.dedup,
      pendingTracker: this.pendingTracker,
      seeds: this.seeds,
      get held() {
        return self.held;
      },
      allowFull: () => !!h.settings().allowFull,
      agent: () => this.agent(),
      busy: () => this.busy(),
      ensureRunning: (share, alreadyHeld) => ensureAgentRunning(this.runtimeHost, share, alreadyHeld),
      call: (f) => this.call(f),
      stopAgent: (rest) => this.stopAgent(rest),
      endSession: (sess, wait) => h.endSession(sess, wait),
      endNext: () => this.endNext(),
      emit: (ev) => void this.emit(ev),
      emitInfo: () => this.emitInfo(),
      settle: () => this.settle(),
      notify: () => this.notify(),
      logf: (l) => this.logf(l),
    };
  }

  // ---- lifecycle & submodule projections ----

  get id(): string {
    return this.r.chat.id;
  }
  get phase(): ChatPhase {
    return this.lifecycle.phase;
  }
  get sess(): Session | null {
    return this.lifecycle.sess;
  }
  get gen(): number {
    return this.lifecycle.gen;
  }
  get starting(): boolean {
    return this.lifecycle.starting;
  }
  get start(): Start | null {
    return this.lifecycle.start;
  }
  get turn(): boolean {
    return this.lifecycle.turn;
  }
  get next(): boolean {
    return this.lifecycle.next;
  }
  get nextTaken(): boolean {
    return this.lifecycle.nextTaken;
  }
  get rest(): string {
    return this.lifecycle.rest;
  }
  set rest(v: string) {
    this.lifecycle.setRest(v);
  }
  get deleted(): boolean {
    return this.lifecycle.deleted;
  }
  set deleted(v: boolean) {
    if (v) this.lifecycle.markDeleted();
  }
  get stopped(): boolean {
    return this.lifecycle.stopped;
  }
  set stopped(v: boolean) {
    if (v) this.lifecycle.markHostStopped();
  }
  get first(): number {
    return this.flow.first;
  }
  set first(v: number) {
    this.flow.first = v;
  }
  get subs(): Set<Subscriber> {
    return this.flow.subs;
  }
  get brokenLog(): boolean {
    return this.flow.brokenLog;
  }
  get pending(): Map<string, Pending> {
    return this.pendingTracker.pending;
  }
  get queued(): Map<string, number> {
    return this.pendingTracker.queued;
  }
  get infoDirty(): boolean {
    return this.updates.infoDirty;
  }
  set infoDirty(v: boolean) {
    this.updates.infoDirty = v;
  }
  get infoTimer(): ReturnType<typeof setTimeout> | null {
    return this.updates.infoTimer;
  }
  set infoTimer(v: ReturnType<typeof setTimeout> | null) {
    this.updates.infoTimer = v;
  }

  private get log(): Logger {
    return this.h.logger;
  }
  private logf(line: string): void {
    this.log(`chat ${this.id}: ${line}`);
  }

  // ---- seeds, flow, snapshots, persistence ----

  setSeed(seed: HandoffSeed | undefined): void {
    this.seeds.setSeed(seed);
  }
  peekSeed(): Promise<HandoffSeed | undefined> {
    return this.seeds.peekSeed();
  }
  flush(): Promise<void> {
    return this.flow.flush();
  }
  updateModels(models: readonly chat.ModelOption[]): void {
    this.updates.updateModels(models);
  }
  madeSeq(): number {
    return this.flow.madeSeq();
  }
  tookClient(id: string | undefined): void {
    this.dedup.tookClient(id);
  }

  snapshot(): chat.Chat {
    const c = this.r.chat;
    c.status = chat.statusOf(c.state, this.r.turnEnd, c.seen);
    const s: chat.Chat = { ...c, capabilities: { ...c.capabilities } };
    if (c.config) s.config = c.config.map((o) => ({ ...o, options: o.options ? o.options.map((v) => ({ ...v })) : o.options }));
    if (c.commands) s.commands = c.commands.map((x) => ({ ...x }));
    if (c.usage) s.usage = { ...c.usage, ...(c.usage.limits ? { limits: c.usage.limits.map((l) => ({ ...l })) } : {}) };
    if (c.tasks) s.tasks = c.tasks.map((t) => ({ ...t }));
    if (c.appliedReport) s.appliedReport = c.appliedReport.map((a) => ({ ...a }));
    if (c.error) s.error = { ...c.error };
    return s;
  }

  row(): Row {
    return { ...this.r, chat: this.snapshot(), options: { ...this.r.options } };
  }

  save(): void {
    if (this.deleted || this.stopped) return;
    this.h.journal.saveChat(this.row()).catch((e: Error) => this.logf(`save: ${e.message}`));
  }

  notify(): void {
    this.updates.notify();
  }
  setLastState(st: chat.ChatState): void {
    this.updates.setLastState(st);
  }
  emit(ev: chat.Event): Emitted {
    return this.flow.emit(ev);
  }
  emitBatch(evs: readonly chat.Event[]): Emitted {
    return this.flow.emitBatch(evs);
  }
  live(ev: chat.Event): void {
    this.flow.live(ev);
  }
  trim(keep: number): Promise<void> {
    return this.flow.trim(keep);
  }
  subscribe(s: Subscriber, from: number, win?: { fromSeq: number; toSeq: number; hasLater: boolean; queued?: chat.Event[] }): boolean {
    return this.flow.subscribe(s, from, win);
  }
  unsubscribe(s: Subscriber): void {
    this.flow.unsubscribe(s);
  }
  emitInfo(): void {
    this.updates.emitInfo();
  }

  journalFailed(err: Error): void {
    if (this.flow.brokenLog || this.stopped) return;
    this.flow.brokenLog = true;
    const e = perr(chat.Code.Failed, "the chat's log could not be written: " + err.message);
    setTimeout(() => {
      if (this.deleted || this.stopped) return;
      this.logf(`failed: ${e.message}`);
      const sess = this.stopAgent(chat.State.Failed, e, e);
      this.notify();
      void this.h.endSession(sess, false);
      this.h.pokeQuiet();
    }, 0);
  }

  // ---- state settlement & timers ----

  setState(state: string): void {
    if (this.r.chat.state === state || this.deleted) return;
    this.r.chat.state = state;
    if (state !== chat.State.Failed) delete this.r.chat.error;
    const ev: chat.Event = { t: chat.EventType.State, state };
    if (state === chat.State.Failed && this.r.chat.error) ev.error = this.r.chat.error;
    if (state === chat.State.Idle) this.idleSince = now();
    this.emit(ev);
    this.armIdle();
    this.save();
    this.notify();
    this.h.pokeQuiet();
  }

  settle(): void {
    this.setState(this.lifecycle.deriveState(this.pendingTracker.hasBlockingPending()));
  }
  busy(): boolean {
    return this.lifecycle.isBusy(this.pendingTracker.hasBlockingPending());
  }
  canRetire(): boolean {
    return !this.starting && !this.held && !this.busy() && !this.h.changes.has(this.id);
  }

  private awaitNext(): void {
    this.endNext();
    if (this.queued.size === 0 || !this.lifecycle.beginAwaitNext()) return;
    const gen = this.gen;
    this.nextTimer = setTimeout(() => {
      if (this.gen !== gen || !this.next || this.deleted) return;
      this.logf(`no turn took the ${this.queued.size} queued messages`);
      this.endNext();
      this.settle();
      this.notify();
    }, this.h.o.callTimeout);
  }

  private endNext(): void {
    this.lifecycle.endAwaitNext();
    if (this.nextTimer) clearTimeout(this.nextTimer);
    this.nextTimer = null;
  }

  armIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (this.deleted || !this.sess || this.r.chat.state !== chat.State.Idle) return;
    const minutes = this.h.settings().idleStopMinutes;
    const wait = Math.max(minutes * this.h.o.minute - (now() - this.idleSince), 0);
    const gen = this.gen;
    const since = this.idleSince;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.gen !== gen || !this.sess || this.r.chat.state !== chat.State.Idle || this.idleSince !== since) return;
      if (!this.canRetire()) return;
      this.logf(`its agent stopped, idle for ${this.h.settings().idleStopMinutes} minutes`);
      const sess = this.stopAgent(chat.State.Sleeping);
      void this.h.endSession(sess, false);
    }, wait);
  }

  // ---- lifecycle, history, and commands ----

  recover(): Promise<void> {
    return recoverChat(this.runtimeHost);
  }

  beginStart(): Start {
    delete this.r.chat.archived;
    const st = this.lifecycle.beginStart();
    this.settle();
    return st;
  }

  stopAgent(rest: string, e?: chat.ChatError, turnErr?: chat.ChatError): Session | null {
    e = capStderr(e);
    turnErr = capStderr(turnErr);
    const { sess, wasTurn } = this.lifecycle.beginDetach(rest);
    this.seeds.clearTurnSeed();
    this.extraEnv = undefined;
    this.pendingManaged = undefined;
    delete this.r.chat.managedVersion;
    this.endNext();
    this.queued.clear();
    this.cancelPending(chat.By.Ended, errEnded(), true);
    if (this.r.chat.tasks) delete this.r.chat.tasks;
    if (wasTurn) this.emit({ t: chat.EventType.Turn, state: chat.TurnState.Error, error: turnErr ?? errEnded() });
    this.lifecycle.finishDetach(rest);
    if (rest === chat.State.Failed) {
      if (e) this.r.chat.error = e;
      else delete this.r.chat.error;
      if (this.r.chat.state === chat.State.Failed) {
        this.emit({ t: chat.EventType.State, state: chat.State.Failed, ...(e ? { error: e } : {}) });
        this.save();
      }
    }
    this.settle();
    return sess;
  }

  /** Sets the hub-authoritative managed config state for the next agent start
   * or wake (undefined fails closed and loads zero managed content). */
  setManaged(m: chat.ManagedConfigState | undefined): void {
    this.pendingManaged = m ? { enabled: m.enabled, version: m.version } : undefined;
  }

  launch(st: Start, resume: string): Promise<void> {
    if (this.relaunchManaged) {
      this.pendingManaged = this.relaunchManaged;
      this.relaunchManaged = undefined;
    }
    return launchAgent(this.runtimeHost, st, resume);
  }
  revokeFull(): Session | null {
    const prevManaged = this.r.chat.managedVersion
      ? { enabled: true, version: this.r.chat.managedVersion }
      : this.pendingManaged
        ? { ...this.pendingManaged }
        : undefined;
    this.relaunchManaged = prevManaged;
    try {
      const found = this.h.spec(this.r.chat.kind);
      return this.updates.revokeFull(!('code' in found));
    } finally {
      this.relaunchManaged = undefined;
    }
  }
  withHistory(f: () => Promise<void>): Promise<void> {
    return this.historyMgr.withHistory(f);
  }
  async importAndLaunch(st: Start, resume: string, imports: boolean): Promise<void> {
    if (imports) await this.historyMgr.withHistory(() => this.historyMgr.run(st.abort.signal, resume, Way.ImportAll));
    await this.launch(st, resume);
  }
  catchUpNow(): Promise<void> {
    return this.historyMgr.catchUpNow();
  }
  catchUpLater(): void {
    this.historyMgr.catchUpLater();
  }

  private agent(): Session {
    if (this.deleted) throw refuse(chat.Code.UnknownChat, 'no such chat');
    if (this.starting) throw refuse(chat.Code.Busy, 'the chat is starting');
    if (!this.sess && this.r.chat.handedOff) throw refuse(chat.Code.HandedOff, 'the session went on in a terminal');
    if (!this.sess) throw refuse(chat.Code.Sleeping, "the chat's agent does not run");
    return this.sess;
  }

  private async call(f: (signal: AbortSignal) => Promise<void>): Promise<chat.ChatError | undefined> {
    const signal = AbortSignal.any([this.h.signal, AbortSignal.timeout(this.h.o.callTimeout)]);
    try {
      await f(signal);
      return undefined;
    } catch (e) {
      return errorOf(e, signal);
    }
  }

  private async callValue<T>(f: (signal: AbortSignal) => Promise<T>): Promise<{ value: T } | { err: chat.ChatError }> {
    const signal = AbortSignal.any([this.h.signal, AbortSignal.timeout(this.h.o.callTimeout)]);
    try {
      return { value: await f(signal) };
    } catch (e) {
      return { err: errorOf(e, signal) };
    }
  }

  prompt(cmd: chat.Command): Promise<chat.ChatError | undefined> {
    return runPrompt(this.commandHost, cmd);
  }
  cancelTurn(): Promise<chat.ChatError | undefined> {
    return runCancelTurn(this.commandHost);
  }
  cancelPending(by: string, err?: chat.ChatError, includeAsync = true): void {
    this.pendingTracker.cancelPending(by, err, includeAsync);
  }
  answerPermission(cmd: chat.Command): chat.ChatError | undefined {
    return this.pendingTracker.answerPermission(cmd);
  }
  answerQuestion(cmd: chat.Command): chat.ChatError | undefined {
    return this.pendingTracker.answerQuestion(cmd);
  }
  setConfig(id: string, value: string): Promise<chat.ChatError | undefined> {
    return runSetConfig(this.commandHost, id, value);
  }
  cancelQueued(message: string | undefined): Promise<chat.ChatError | undefined> {
    return runCancelQueued(this.commandHost, message);
  }
  steerQueued(message: string | undefined, delivery: string | undefined): Promise<chat.ChatError | undefined> {
    return runSteerQueued(this.commandHost, message, delivery);
  }
  compact(instructions?: string): Promise<chat.ChatError | undefined> {
    return runCompact(this.commandHost, instructions);
  }
  stopTask(taskId: string | undefined): Promise<chat.ChatError | undefined> {
    return runStopTask(this.commandHost, taskId);
  }
  rename(title: unknown): chat.ChatError | undefined {
    return runRename(this.commandHost, title);
  }
  handoff(): Promise<chat.ChatError | undefined> {
    const found = this.h.spec(this.r.chat.kind);
    if ('code' in found) return Promise.resolve(found);
    if (found.spec.privateSessions) return Promise.resolve(perr(chat.Code.Unsupported, 'private chat sessions'));
    return runHandoff(this.commandHost);
  }
  waitingQueued(): number[] {
    return this.pendingTracker.waitingQueued();
  }

  rewind(cmd: chat.Command): Promise<{ err?: chat.ChatError; afterAck?: () => Promise<void> }> {
    return executeRewind(
      {
        id: this.id,
        row: this.r,
        journal: this.h.journal,
        lifecycle: this.lifecycle,
        isHeld: () => this.held,
        busy: () => this.busy(),
        beginRewind: () => {
          this.lifecycle.beginRewind(this.pendingTracker.hasBlockingPending());
          this.held = true;
        },
        endRewind: () => {
          this.held = false;
          this.lifecycle.endRewind();
        },
        flush: () => this.flush(),
        ensureRunning: (share, alreadyHeld) => ensureAgentRunning(this.runtimeHost, share, alreadyHeld),
        stopAgent: (rest) => this.stopAgent(rest),
        endSession: (sess, wait) => this.h.endSession(sess, wait),
        clearSeed: () => this.seeds.clearSeed(),
        callValue: (f) => this.callValue(f),
        clearInfoTimer: () => this.updates.clearInfoTimer(),
        cancelPending: (by, err, includeAsync) => this.cancelPending(by, err, includeAsync),
        settle: () => this.settle(),
        resetAfterTruncate: (mark, first) => {
          this.flow.resetAfterTruncate(mark, first);
          this.dedup.resetAfterTruncate();
        },
        save: () => this.save(),
        notify: () => this.notify(),
        setManaged: (m) => this.setManaged(m),
        pushControl: (line) => this.flow.pushControl(line),
        prompt: (c) => this.prompt(c),
        emit: (ev) => void this.emit(ev),
        logf: (l) => this.logf(l),
      },
      cmd,
    );
  }

  private sink(gen: number): Sink {
    return {
      event: (ev) => handleAgentEvent(this.runtimeHost, gen, ev),
      update: (fn) => this.updates.applyUpdate(gen, fn),
      permission: (r, signal) => this.pendingTracker.askPermission(gen, r, signal),
      question: (r, signal) => this.pendingTracker.askQuestion(gen, r, signal),
      allowFull: () => !!this.h.settings().allowFull,
    };
  }
}
