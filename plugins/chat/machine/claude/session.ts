// One chat's Claude Code session: a run of the user's claude through the
// Agent SDK's query() (run.ts; another one replaces it when the chat goes
// into full access or rewinds), its messages as the chat's events
// (messages.ts), live tasks (tasks.ts), the user's prompts as turns or queued
// messages (prompts.ts), and configuration controls (controls.ts).
//
// Everything runs on the host's one thread: the SDK hands the program's
// messages on in their order, and messages.take() maps each one synchronously
// to the sink. A request of the program's (canUseTool) is asked of the sink
// once the messages before it were taken, so that the host has a tool
// call's event before the permission asked for it.
import { randomUUID } from 'node:crypto';
import type { PermissionResult, Query } from '../../../../backend/machine/claudeTypes.ts';
import type { Logger } from '../../../../backend/shared/lib/log.ts';
import { Notice, noticeMethod } from '../../../../backend/shared/proto/agentproto/index.ts';
import * as chat from '../../../../backend/shared/proto/chatproto/index.ts';
import {
  ChatProtoError,
  Code,
  EventType,
  TurnState,
  type ChatError,
  type Event,
} from '../../../../backend/shared/proto/chatproto/index.ts';
import { Resolver } from '../../../../backend/machine/agents/sessions.ts';
import type { PromptParams, RewindParams, RewindResult, Session, Sink, StartParams } from '../adapter.ts';
import { SessionLifecycle } from '../session-lifecycle.ts';
import { firstOf, slashCommands } from './config.ts';
import { badRequest } from './content.ts';
import { SessionControls } from './controls.ts';
import { titleOf } from './history.ts';
import { isObj, str } from './items.ts';
import { ClaudeTurnLifecycle } from './lifecycle.ts';
import type { SdkModule } from './load.ts';
import { MessageHandler } from './messages.ts';
import { DENY_UNASKED, decide, permissionKind } from './permissions.ts';
import { PromptManager } from './prompts.ts';
import {
  CLAUDE_TIMING,
  MAX_UNKNOWN,
  Run,
  asError,
  buildRunOptions,
  busy,
  claudeEnv,
  exitError,
  gone,
  messageOf,
  nextTurn,
  orAbort,
  perr,
  probeModels,
  startError,
  startQuery,
  within,
  type ClaudeTiming,
  type Init,
} from './run.ts';
import { TaskTracker } from './tasks.ts';
import { trustedByClaude } from './trust.ts';

export { CLAUDE_TIMING, claudeEnv, probeModels, type ClaudeTiming };

/** A chat's Claude Code session. */
export class ClaudeSession implements Session {
  private _id: string;
  readonly done: Promise<ChatError | undefined>;
  /** Lines of the program's output passed over and frames not known
   * (tests). */
  unknown = 0;
  /** Control requests that wait for their answers (tests). */
  calls = 0;
  private resolveDone!: (e: ChatError | undefined) => void;
  private readonly p: StartParams;
  private readonly sink: Sink;
  private readonly t: ClaudeTiming;
  private readonly log: Logger;
  private readonly resolver: Resolver;
  /** The pids of the programs the adapter runs (its inTerminal passes over
   * their records). */
  private readonly own: Set<number>;
  /** The Agent SDK, loaded at run time (load.ts). */
  private readonly sdk: SdkModule;

  /** The run now. */
  private run: Run | null = null;
  /** Authoritative session lifecycle (live / restarting / closing / ended). */
  private readonly session = new SessionLifecycle();
  /** Authoritative single-turn lifecycle + interrupt handoff guard. */
  private readonly turn = new ClaudeTurnLifecycle();
  /** The program loads the project's own settings. */
  private trusted = false;
  /** The session's title stated last (readTitle). */
  private title = '';
  private titleTimers = new Set<ReturnType<typeof setTimeout>>();

  private turnEndWaiters: Array<() => void> = [];
  /** This session was resumed or a turn has started: initialize alone
   * makes no conversation for --resume to load. */
  private hasConversation: boolean;
  /** The program's requests that wait for the user. */
  private waiting = 0;
  /** The run was started allowed to skip permissions. */
  private launchedFull = false;
  private readonly seen = new Set<string>();

  private readonly controls: SessionControls;
  private readonly tasks: TaskTracker;
  private readonly prompts: PromptManager;
  private readonly messages: MessageHandler;

  constructor(p: StartParams, sink: Sink, id: string, t: ClaudeTiming, own: Set<number>, sdk: SdkModule) {
    this.p = p;
    this.sdk = sdk;
    this.own = own;
    this.sink = sink;
    this._id = id;
    this.t = t;
    this.log = p.logger;
    this.resolver = new Resolver({ home: p.env.HOME ?? '', getenv: (k) => p.env[k] });
    this.hasConversation = p.resume !== '';
    this.done = new Promise((r) => (this.resolveDone = r));

    this.controls = new SessionControls(
      {
        session: this.session,
        startOptions: p.options,
        defaultMode: p.settings.defaultModes?.[p.kind] ?? p.settings.defaultMode,
        contextWindowTokens: p.settings.contextWindowTokens,
        effectiveModel: p.claudeHarness?.effectiveModel,
        log: this.log,
        launchedFull: () => this.launchedFull,
        allowFull: () => this.allowFull(),
        isBusy: () => this.isBusy(),
        current: () => this.current(),
        call: (run, what, f, signal) => this.call(run, what, f, signal),
        update: (fn) => this.sink.update(fn),
        restartFull: (signal) => this.restartFull(signal),
      },
      p.options,
    );
    this.tasks = new TaskTracker({
      turn: this.turn,
      emit: (ev) => this.emit(ev),
      update: (fn) => this.sink.update(fn),
    });
    this.prompts = new PromptManager({
      cwd: p.cwd,
      session: this.session,
      turn: this.turn,
      sessionId: () => this._id,
      activeRun: () => this.run,
      current: () => this.current(),
      call: (run, what, f, signal) => this.call(run, what, f, signal),
      emit: (ev) => this.emit(ev),
      notice: (name, params, entryUuid) => this.notice(name, params, entryUuid),
      startTurn: () => this.startTurn(),
      ensureTurn: () => this.ensureTurn(),
      endTurn: (ev) => this.endTurn(ev),
      waitTurnEnd: (signal) => this.waitTurnEnd(signal),
      markUsageStale: () => this.messages.markUsageStale(),
    });
    this.messages = new MessageHandler({
      turn: this.turn,
      tasks: this.tasks,
      emit: (ev) => this.emit(ev),
      update: (fn) => this.sink.update(fn),
      notice: (name, params, entryUuid) => this.notice(name, params, entryUuid),
      pass: (kind) => this.pass(kind),
      addUnknown: (n) => {
        this.unknown += n;
      },
      ensureTurn: () => this.ensureTurn(),
      endTurn: (ev) => this.endTurn(ev),
      takeMode: (mode) => this.controls.takeMode(mode),
      applyDefaultModel: (model) => this.controls.applyDefaultModel(model),
      markPromptTaken: (uuid) => this.prompts.taken(uuid),
      completePrompt: (uuid) => this.prompts.complete(uuid),
      cancelPrompt: (uuid) => this.prompts.cancelByUuid(uuid),
      call: (run, what, f, signal) => this.call(run, what, f, signal),
    });
  }

  get id(): string {
    return this._id;
  }

  /** Whether this session has an active query that can answer control requests. */
  canQuery(): boolean {
    return this.session.isLive && !!this.run && !this.run.silent;
  }

  /** Fetches supported models from the live query and refreshes config options. */
  supportedModels(signal: AbortSignal): Promise<chat.ModelOption[]> {
    return this.controls.supportedModels(signal);
  }

  /** Applies a refreshed model list from another session or probe so setModel
   * accepts newly discovered models without restarting this session. */
  updateModels(models: readonly chat.ModelOption[]): void {
    this.controls.updateModels(models);
  }

  get pid(): number {
    if (this.session.isEnded || !this.run?.spawn) return 0;
    return this.run.spawn.pid;
  }

  /** Lines of the run's output handed to the SDK (tests). */
  get linesRead(): number {
    return this.run?.spawn?.lines ?? 0;
  }

  /** A turn runs (tests). */
  get turnRuns(): boolean {
    return this.turn.isActive;
  }

  private isBusy(): boolean {
    return this.turn.isBusy || this.waiting > 0;
  }

  /** Counts what is passed over, and logs its kind once. */
  private pass(kind: string): void {
    this.unknown++;
    if (this.seen.has(kind) || this.seen.size >= MAX_UNKNOWN) return;
    this.seen.add(kind);
    this.log(`claude: passing over ${kind}`);
  }

  private emit(ev: Event): void {
    this.sink.event(ev);
  }

  private notice(name: string, params?: unknown, entryUuid = ''): void {
    const ev: Event = { t: EventType.Notice, method: noticeMethod(name) };
    if (params !== undefined) ev.params = params;
    if (entryUuid !== '') ev.entryUuid = entryUuid;
    this.emit(ev);
  }

  // ---- runs ----

  /** Whether the machine currently permits full access. */
  private allowFull(): boolean {
    return this.sink.allowFull ? this.sink.allowFull() : !!this.p.settings.allowFull;
  }

  /** Starts the program, initializes it and applies the chat's options; on
   * an error the program is ended. In a folder nobody trusted the program
   * starts without the project's own settings, which a notice tells. */
  async begin(signal: AbortSignal): Promise<void> {
    const wantFull = this.controls.mode === chat.Mode.Full;
    const allowBypass = wantFull || this.allowFull();
    this.trusted = this.p.trusted || (await trustedByClaude(this.p.env, this.p.cwd, this.log));
    const { run, init } = await this.launch(this.p.resume !== '', allowBypass, this.controls.mode, signal);
    try {
      await this.setup(run, init, wantFull, signal);
    } catch (e) {
      this.session.beginClose();
      await run.spawn?.stop();
      await this.done;
      throw e;
    }
    if (!this.trusted) this.emit({ t: EventType.Notice, method: noticeMethod(Notice.UntrustedFolder), params: { cwd: this.p.cwd } });
  }

  /** Starts a run of the program and initializes it; the run is the
   * session's from its start unless the session is restarting. */
  private async launch(
    resume: boolean,
    allowBypass: boolean,
    mode: string,
    signal: AbortSignal,
    extra?: { resumeSessionAt?: string },
  ): Promise<{ run: Run; init: Init }> {
    const run = new Run();
    const options = buildRunOptions({
      p: this.p,
      t: this.t,
      own: this.own,
      run,
      sessionId: this._id,
      trusted: this.trusted,
      resume,
      allowBypass,
      mode,
      launchModel: this.controls.prepareLaunchModel(),
      resumeSessionAt: extra?.resumeSessionAt,
      onSkippedLine: () => this.pass('a line longer than chatproto.MAX_LINE'),
      canUseTool: (r, req, sig) => this.canUseTool(r, req, sig),
    });
    run.q = startQuery(this.sdk, { prompt: run.prompts, options });
    if (!this.session.isRestarting) this.run = run;
    this.launchedFull = allowBypass;
    void this.consume(run);
    try {
      await run.spawn!.started;
    } catch (e) {
      await run.done;
      throw perr(Code.StartFailed, 'claude: ' + messageOf(e));
    }
    try {
      const init = await within(run.q.initializationResult() as Promise<unknown>, this.t.initialize, signal, () =>
        perr(Code.Failed, `claude: no answer to initialize within ${this.t.initialize / 1000}s`),
      );
      return { run, init: isObj(init) ? init : {} };
    } catch (e) {
      await run.spawn?.stop();
      await run.done;
      const err = startError(run, resume);
      err.message = 'claude: initialize: ' + messageOf(e) + '; ' + err.message;
      throw new ChatProtoError(err);
    }
  }

  /** Takes a run's messages until they end, then ends the session unless
   * the run was replaced. */
  private async consume(run: Run): Promise<void> {
    try {
      for await (const m of run.q)
        try {
          this.messages.take(run, m);
        } catch (e) {
          this.log(`claude: a message not taken: ${messageOf(e)}`);
        }
    } catch {
      // The run's end tells why (exitError).
    }
    run.prompts.end(gone());
    if (run.spawn) {
      void run.spawn.stop();
      await run.spawn.ended;
    }
    run.finish(exitError(run, Code.Ended));
    this.finish(run, run.err);
  }

  /** Takes what initialize said and applies the chat's options: the model
   * (pinned to the id an alias resolves to, which plan mode would otherwise
   * map to another model) and the effort; then the context's usage. */
  private async setup(run: Run, init: Init, full: boolean, signal: AbortSignal): Promise<void> {
    await this.controls.applyInitModelAndEffort(run, init, signal);
    try {
      this.messages.takeContextUsage(await this.call(run, 'get_context_usage', (q) => q.getContextUsage({ detail: 'summary' }), signal));
    } catch {
      // without it
    }
    this.controls.applyInitMode(init.current_permission_mode, full);
    const version = str(init.claude_code_version);
    const commands = slashCommands(init.commands);
    const id = this.id;
    this.sink.update((c) => {
      c.sessionId = id;
      if (version) c.agentVersion = version;
      if (commands.length > 0) c.commands = commands;
      else delete c.commands;
    });
    this.controls.configChanged();
  }

  /** Sends a control request of the run's through f: its answer, within
   * the request timeout and signal; ended once the program's output ended. */
  private async call<T>(run: Run, what: string, f: (q: Query) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (run.silent) throw gone();
    this.calls++;
    try {
      return await within(f(run.q), this.t.request, signal, () =>
        perr(Code.Failed, `claude: no answer to ${what} within ${this.t.request / 1000}s`),
      );
    } catch (e) {
      if (e instanceof ChatProtoError) throw e;
      if (run.silent) throw gone();
      if (signal?.aborted) throw e;
      throw perr(Code.Failed, 'claude: ' + messageOf(e));
    } finally {
      this.calls--;
    }
  }

  /** The run now; an error when the session ended or is being restarted. */
  private current(): Run {
    if (this.session.isEnded || !this.run) throw gone();
    if (this.session.isRestarting) throw perr(Code.Busy, 'claude: the agent is being restarted');
    // Its output ended: it is about to end the session.
    if (this.run.silent) throw gone();
    return this.run;
  }

  /** Ends the session after its run ended: err is why, none after close().
   * A turn that ran fails, the queued messages are withdrawn. */
  private finish(run: Run, err: ChatError | undefined): void {
    if (this.session.isEnded || run !== this.run || this.session.isRestarting) return;
    const res = this.session.finish(err);
    if (!res.changed) return;
    const finalErr = res.error;
    this.prompts.cancelAllOnFinish();
    this.tasks.clearTasks();
    const e = finalErr ?? gone().error;
    const error: ChatError = { code: Code.Ended, message: e.message };
    if (e.stderr) error.stderr = e.stderr;
    this.endTurn({ t: EventType.Turn, state: TurnState.Error, error });
    for (const w of this.turnEndWaiters.splice(0)) w();
    for (const t of this.titleTimers) clearTimeout(t);
    this.titleTimers.clear();
    this.resolveDone(finalErr);
  }

  /** Ends a run that is the session's and is over already (its messages
   * ended before it was the session's). */
  private finishOver(run: Run): void {
    if (run.over) this.finish(run, run.err);
  }

  // ---- turns & title ----

  private startTurn(): void {
    this.turn.begin();
    this.messages.onTurnStart();
    this.hasConversation = true;
    this.emit({ t: EventType.Turn, state: TurnState.Start });
  }

  /** Starts a turn unless one runs: the program works (a message it took, a
   * background task's notification). */
  private ensureTurn(): void {
    if (this.turn.confirm()) {
      this.messages.onTurnStart();
      this.hasConversation = true;
      this.emit({ t: EventType.Turn, state: TurnState.Start });
    }
  }

  private endTurn(ev: Event): void {
    if (!this.turn.end()) return;
    this.prompts.clearCompletedOnTurnEnd();
    this.messages.resetStream();
    this.tasks.endForeground();
    this.emit(ev);
    for (const w of this.turnEndWaiters.splice(0)) w();
    this.titleSoon();
    this.prompts.scheduleDrain();
  }

  /** Waits until the running turn ends (or returns immediately if idle). */
  private waitTurnEnd(signal: AbortSignal): Promise<void> {
    if (!this.turn.isActive) return Promise.resolve();
    return orAbort(
      new Promise<void>((resolve) => {
        this.turnEndWaiters.push(resolve);
      }),
      signal,
    );
  }

  /** Reads the session's title after a turn's end (ClaudeTiming.titles). */
  private titleSoon(): void {
    for (const d of this.t.titles) {
      const t = setTimeout(() => {
        this.titleTimers.delete(t);
        void this.readTitle();
      }, d);
      this.titleTimers.add(t);
    }
  }

  /** States the session's title its transcript has (the user's own before
   * the one Claude Code made) when it is another than the one stated last. */
  async readTitle(): Promise<void> {
    if (this.session.isStopping) return;
    let title: string;
    try {
      title = await titleOf(this.resolver, this.id);
    } catch {
      return;
    }
    if (title === '' || this.session.isEnded) return;
    const changed = title !== this.title;
    this.title = title;
    if (changed) this.sink.update((c) => (c.title = title));
  }

  // ---- prompts & controls ----

  prompt(p: PromptParams, signal: AbortSignal): Promise<void> {
    return this.prompts.prompt(p, signal);
  }

  cancel(signal: AbortSignal, opts?: { keepQueue?: boolean }): Promise<void> {
    return this.prompts.cancel(signal, opts);
  }

  cancelQueued(message: string, signal: AbortSignal): Promise<void> {
    return this.prompts.cancelQueued(message, signal);
  }

  steerQueued(message: string, delivery: 'steer' | 'interrupt', signal: AbortSignal): Promise<void> {
    return this.prompts.steerQueued(message, delivery, signal);
  }

  compact(signal: AbortSignal, instructions?: string): Promise<void> {
    return this.prompts.compact(signal, instructions);
  }

  setConfig(id: string, value: string, signal: AbortSignal): Promise<void> {
    return this.controls.setConfig(id, value, signal);
  }

  /** Starts the program again, keeping the session id, allowed to skip
   * permissions: Claude Code takes bypassPermissions only from a program
   * started with --allow-dangerously-skip-permissions. Refused while a turn
   * runs or the program waits for the user. An existing conversation is
   * resumed; a new session before its first turn has none to resume.
   * close() calls it off: no program it started outlives the session. */
  private async restartFull(signal: AbortSignal): Promise<void> {
    await this.restartRun(
      {
        allowBypass: true,
        forceFull: true,
        resume: this.hasConversation,
        notice: { name: Notice.Restarted, params: { mode: chat.Mode.Full } },
      },
      signal,
    );
  }

  /** Replaces the current Claude Code process with a new Run (used for
   * upgrading to full access and for rewinding conversation state). */
  private async restartRun(
    opts: {
      allowBypass: boolean;
      forceFull: boolean;
      resume: boolean;
      resumeSessionAt?: string;
      newSessionId?: string;
      notice?: { name: string; params?: unknown };
    },
    signal: AbortSignal,
  ): Promise<void> {
    if (this.session.isStopping || !this.run) throw gone();
    if (this.session.isRestarting || this.isBusy()) throw busy();
    const started = this.session.beginRestart();
    if (!started.ok) throw started.reason === 'restarting' ? busy() : gone();
    const sig = AbortSignal.any([signal, started.abort.signal]);
    const old = this.run;
    if (opts.notice) this.notice(opts.notice.name, opts.notice.params);

    void old.spawn?.stop();
    if (!sig.aborted) await Promise.race([old.done, new Promise((r) => sig.addEventListener('abort', r, { once: true }))]);
    if (!old.over) {
      old.spawn?.killNow();
      await old.done;
    }
    if (opts.newSessionId) {
      this._id = opts.newSessionId;
      this.hasConversation = false;
    }
    this.tasks.clearTasks();
    this.tasks.clearToolParents();
    this.messages.clearBlocks();
    this.prompts.reset();

    let launched: { run: Run; init: Init } | null = null;
    let err: unknown = sig.aborted ? gone() : null;
    if (!err)
      try {
        if (opts.newSessionId) await this.p.procs.bindSession(this.p.kind, opts.newSessionId);
        launched = await this.launch(
          opts.resume,
          opts.allowBypass,
          opts.forceFull ? chat.Mode.Full : this.controls.mode,
          sig,
          opts.resumeSessionAt ? { resumeSessionAt: opts.resumeSessionAt } : undefined,
        );
      } catch (e) {
        err = e;
      }
    if (launched && this.session.isClosing) {
      // Closed meanwhile: the new program goes too, and with it the session.
      this.run = launched.run;
      this.session.completeRestart();
      void launched.run.spawn?.stop();
      this.finishOver(launched.run);
      throw gone();
    }
    if (!launched) {
      // No program: the session ends.
      const closing = this.session.isClosing;
      this.session.completeRestart();
      if (closing) err = gone();
      this.finish(old, asError(err, Code.Ended));
      throw err;
    }
    this.run = launched.run;
    this.session.completeRestart();
    this.finishOver(launched.run);
    try {
      await this.setup(launched.run, launched.init, opts.forceFull, sig);
    } catch (e) {
      await launched.run.spawn?.stop();
      await launched.run.done;
      throw e;
    }
    // Closed while it was set up: the session ends with its program.
    if (this.session.isClosing) throw gone();
  }

  /** Rewinds an idle session to just before the named message/turn boundary,
   * optionally restoring file checkpoints via Query.rewindFiles(). */
  async rewind(p: RewindParams, signal: AbortSignal): Promise<RewindResult> {
    const run = this.current();
    signal.throwIfAborted();
    if (this.isBusy()) throw busy();
    if (p.restoreFiles) {
      if (!p.userMessageId) throw badRequest('rewindFiles requires userMessageId');
      const rw = await this.call(run, 'rewind_files', (q) => q.rewindFiles(p.userMessageId!), signal);
      if (rw && rw.canRewind === false) throw perr(Code.Failed, 'claude: ' + firstOf(rw.error ?? '', 'cannot rewind files'));
    }
    if (p.resumeBeforeId && this.hasConversation) {
      await this.restartRun(
        {
          allowBypass: this.launchedFull || this.allowFull(),
          forceFull: this.controls.mode === chat.Mode.Full,
          resume: true,
          resumeSessionAt: p.resumeBeforeId,
        },
        signal,
      );
      this.messages.markUsageStale();
      return {};
    }
    const newId = randomUUID();
    await this.restartRun(
      {
        allowBypass: this.launchedFull || this.allowFull(),
        forceFull: this.controls.mode === chat.Mode.Full,
        resume: false,
        newSessionId: newId,
      },
      signal,
    );
    this.messages.markUsageStale();
    return { sessionId: newId, fresh: true };
  }

  /** Terminates a running background task or subagent by its task_id. */
  async stopTask(taskId: string, signal: AbortSignal): Promise<void> {
    if (!taskId || Buffer.byteLength(taskId) > 128) throw badRequest('no such task');
    const run = this.current();
    signal.throwIfAborted();
    // The program refuses to stop a task it does not have running (its
    // StopTaskError: not_found, or not_running once it ended); the ids asked
    // for are those it gave, so a refusal means the task tracked is over and
    // its end was not heard (a dropped bookend). No answer in time, an abort
    // or the program's end are errors as for any call.
    let refused: unknown;
    await this.call(run, 'stop_task', (q) => q.stopTask(taskId).catch((e: unknown) => void (refused = e)), signal);
    if (refused === undefined) return;
    if (run.silent || this.session.isEnded) throw gone();
    this.log(`claude: stop_task ${JSON.stringify(taskId)} refused (${messageOf(refused)}); the task is no longer running`);
    this.tasks.taskEnded(taskId);
  }

  /** Ends the program gracefully: its input is closed, then its group gets
   * SIGTERM and SIGKILL if it takes too long. When signal ends first, the
   * group is killed at once. */
  async close(signal: AbortSignal): Promise<void> {
    this.session.beginClose();
    const run = this.run;
    if (!run) return;
    void run.spawn?.stop();
    if (!signal.aborted) await Promise.race([this.done, new Promise((r) => signal.addEventListener('abort', r, { once: true }))]);
    if (!this.session.isEnded) {
      run.spawn?.killNow();
      if (this.run !== run) this.run?.spawn?.killNow();
    }
  }

  // ---- the program's requests ----

  /** Answers a request to use a tool (can_use_tool) once the messages
   * before it were taken. An approved plan's mode is set once the answer
   * was sent. */
  private async canUseTool(
    run: Run,
    r: { tool: string; input: unknown; toolUseId: string; suggestions: unknown; agentId: string },
    signal: AbortSignal,
  ): Promise<PermissionResult> {
    this.waiting++;
    try {
      await nextTurn();
      // A request the program cancelled (an interrupt) or that outlived its
      // run is no one's to answer; the SDK sends this one, which the program
      // passes over.
      if (signal.aborted) return { behavior: 'deny', message: DENY_UNASKED };
      const input = isObj(r.input) ? r.input : {};
      if (r.tool !== 'AskUserQuestion' && r.tool !== 'ExitPlanMode') {
        if ((this.controls.isSoftFull || this.controls.effectiveMode === chat.Mode.Full) && this.allowFull())
          return { behavior: 'allow', updatedInput: input };
        if (this.controls.pendingMode === chat.Mode.AcceptEdits && permissionKind(r.tool) === chat.PermissionKind.File)
          return { behavior: 'allow', updatedInput: input };
      }
      const parent = this.tasks.parentOfAgent(r.agentId);
      const d = await decide(this.sink, { tool: r.tool, input, toolUseId: r.toolUseId, suggestions: r.suggestions, parent }, signal, {
        allowFull: this.allowFull(),
        preferredPlanMode: this.controls.prePlanMode,
      });
      const mode = d.mode;
      if (mode) {
        if (mode === chat.Mode.Full && !this.launchedFull) {
          if (this.allowFull()) this.controls.enableSoftFull();
        } else {
          this.controls.notePendingPlanMode(mode);
          setImmediate(() => {
            this.controls.applyMode(run, mode).catch((e: unknown) => {
              this.controls.clearPendingPlanMode();
              this.log(`claude: the mode after the plan: ${messageOf(e)}`);
            });
          });
        }
      }
      return d.result ?? { behavior: 'deny', message: DENY_UNASKED };
    } finally {
      this.waiting--;
    }
  }
}
