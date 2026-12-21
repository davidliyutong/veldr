// SDK message/event translation for a Claude session: stream_event deltas to
// live increments, assistant and user messages to stored transcript events,
// system notices and task dispatch, turn results, command lifecycle, rate
// limits, and context usage tracking.
import type { Query } from '../../../../backend/machine/claudeTypes.ts';
import { Notice, Transcript } from '../../../../backend/shared/proto/agentproto/index.ts';
import * as chat from '../../../../backend/shared/proto/chatproto/index.ts';
import { Code, EventType, TurnState, type Event } from '../../../../backend/shared/proto/chatproto/index.ts';
import { markUsageStale } from '../runtime.ts';
import { MAX_LIMITS, MAX_TEXT, cut, firstOf, slashCommands } from './config.ts';
import { textBlock } from './content.ts';
import { eventOf, frameOf, headOf, isChunk, isObj, itemOf, live, num, ownMeta, str, toolCallUpdate, withMeta, type Obj } from './items.ts';
import type { ReadonlyClaudeTurnLifecycle } from './lifecycle.ts';
import { MAX_TRACKED, type Run } from './run.ts';
import type { TaskTracker } from './tasks.ts';

/** A response of the main agent being streamed. */
export interface Stream {
  message: string;
  /** The index of the content block being streamed, -1 for none; kind its
   * type, tool its tool call's id. */
  open: number;
  kind: string;
  tool: string;
  /** The thinking's estimated tokens. */
  estimated: number;
}

export const noStream = (): Stream => ({ message: '', open: -1, kind: '', tool: '', estimated: 0 });

/** Narrow session seam needed by MessageHandler. */
export interface MessageHost {
  readonly turn: ReadonlyClaudeTurnLifecycle;
  readonly tasks: TaskTracker;
  emit(ev: Event): void;
  update(fn: (c: chat.Chat) => void): void;
  notice(name: string, params?: unknown, entryUuid?: string): void;
  pass(kind: string): void;
  addUnknown(n: number): void;
  ensureTurn(): void;
  endTurn(ev: Event): void;
  takeMode(mode: unknown): void;
  applyDefaultModel(model: string): void;
  markPromptTaken(uuid: string): void;
  completePrompt(uuid: string): void;
  cancelPrompt(uuid: string): void;
  call<T>(run: Run, what: string, f: (q: Query) => Promise<T>, signal?: AbortSignal): Promise<T>;
}

/** Translates Claude Code SDK messages into chatproto events and state updates. */
export class MessageHandler {
  private readonly host: MessageHost;
  private stream = noStream();
  /** The content blocks seen of each assistant message, for the items of
   * messages without a stream (subagents'). */
  private blocks = new Map<string, number>();
  private authFailed = false;
  /** The model the program says it runs (system/init). */
  private running = '';
  private usage: chat.Usage = { used: 0, size: 0 };

  constructor(host: MessageHost) {
    this.host = host;
  }

  onTurnStart(): void {
    this.authFailed = false;
  }

  resetStream(): void {
    this.stream = noStream();
  }

  clearBlocks(): void {
    this.blocks.clear();
  }

  markUsageStale(): void {
    this.usage = markUsageStale(this.usage) ?? { used: 0, size: 0 };
  }

  usageChanged(): void {
    const u: chat.Usage = { used: this.usage.used, size: this.usage.size };
    if (this.usage.percentage) u.percentage = this.usage.percentage;
    if (this.usage.stale) u.stale = true;
    if (this.usage.cost) u.cost = { ...this.usage.cost };
    if (this.usage.limits && this.usage.limits.length > 0) u.limits = this.usage.limits.map((l) => ({ ...l }));
    this.host.update((c) => (c.usage = u));
  }

  /** States what get_context_usage answered. */
  takeContextUsage(cu: unknown): void {
    if (!isObj(cu)) return;
    const max = num(cu.maxTokens);
    const model = str(cu.model);
    if (max > 0) {
      this.usage.used = num(cu.totalTokens);
      this.usage.size = max;
      this.usage.percentage = num(cu.percentage);
      delete this.usage.stale;
    }
    if (model !== '' && this.running === '') this.running = model;
    this.host.applyDefaultModel(model);
    this.usageChanged();
  }

  /** Takes a message of a run's program. */
  take(run: Run, m: unknown): void {
    if (!isObj(m)) return;
    switch (m.type) {
      case 'stream_event':
        return this.streamEvent(m);
      case 'assistant':
        return this.assistant(m);
      case 'user':
        return this.user(m);
      case 'system':
        return this.system(m);
      case 'result':
        return this.result(run, m);
      case 'command_lifecycle':
        return this.lifecycle(m);
      case 'rate_limit_event':
        return this.rateLimit(m);
      case 'tool_progress':
      case 'tool_use_summary':
      case 'auth_status':
      case 'prompt_suggestion':
      case 'streamlined_text':
      case 'streamlined_tool_use_summary':
        // Known, and nothing the chat shows.
        return;
    }
    this.host.pass('frame ' + str(m.type));
  }

  private streamEvent(m: Obj): void {
    // Subagents do not stream; their messages come whole.
    if (str(m.parent_tool_use_id) !== '') return;
    this.host.markPromptTaken(str(m.user_message_uuid));
    const ev = m.event;
    if (!isObj(ev)) return this.host.pass('a stream_event of another shape');
    const st = this.stream;
    switch (ev.type) {
      case 'message_start':
        this.host.ensureTurn();
        if (isObj(ev.message)) this.stream = { ...noStream(), message: str(ev.message.id) };
        return;
      case 'content_block_start': {
        const b = ev.content_block;
        if (!isObj(b)) return;
        st.open = num(ev.index);
        st.kind = str(b.type);
        st.tool = '';
        st.estimated = 0;
        if ((b.type === 'tool_use' || b.type === 'server_tool_use') && str(b.id) !== '') {
          st.tool = str(b.id);
          const u = toolCallUpdate(st.tool, str(b.name), {});
          if (u) this.host.emit(live(st.tool, u));
        }
        return;
      }
      case 'content_block_delta': {
        const d = ev.delta;
        if (!isObj(d) || num(ev.index) !== st.open || st.message === '') return;
        const item = itemOf(st.message, st.open);
        if (d.type === 'text_delta') {
          if (str(d.text) !== '')
            this.host.emit(live(item, { sessionUpdate: 'agent_message_chunk', content: textBlock(str(d.text)), messageId: st.message }));
        } else if (d.type === 'thinking_delta') {
          const u: Obj = { sessionUpdate: 'agent_thought_chunk', content: textBlock(str(d.thinking)), messageId: st.message };
          if (typeof d.estimated_tokens === 'number') {
            // Claude Code keeps the thinking's text to itself: what is shown
            // is how much of it there is.
            st.estimated = d.estimated_tokens;
            u._meta = ownMeta({ estimatedTokens: st.estimated });
          } else if (str(d.thinking) === '') return;
          this.host.emit(live(item, u));
        }
        return;
      }
      case 'content_block_stop':
        if (num(ev.index) === st.open) st.open = -1;
        return;
      case 'message_delta':
      case 'message_stop':
        return;
    }
    this.host.pass('stream event ' + str(ev.type));
  }

  private assistant(m: Obj): void {
    const parent = str(m.parent_tool_use_id);
    const entryUuid = parent === '' ? str(m.uuid) : '';
    if (m.error === 'authentication_failed') this.authFailed = true;
    if (parent === '') {
      this.host.ensureTurn();
      this.host.markPromptTaken(str(m.user_message_uuid));
    }
    const fr = frameOf(m);
    this.host.addUnknown(fr.unknown);
    const st = this.stream;
    let base = this.blocks.get(fr.message) ?? 0;
    if (parent === '' && fr.message !== '' && fr.message === st.message && st.open >= 0 && fr.count === 1) base = st.open;
    else if (fr.first >= 0) base = fr.first;
    fr.events.forEach((ev, k) => {
      if (ev.t === Transcript.Notice) {
        const e = eventOf(ev, parent);
        if (entryUuid !== '') e.entryUuid = entryUuid;
        return this.host.emit(e);
      }
      if (ev.t !== Transcript.Update) return;
      const h = headOf(ev.update);
      if (h.sessionUpdate === 'usage_update') return;
      const e = eventOf(ev, parent);
      if (isChunk(h.sessionUpdate) && fr.message !== '') {
        const block = base + Math.max(fr.blocks[k] ?? -1, 0);
        e.item = itemOf(fr.message, block);
        if (h.sessionUpdate === 'agent_thought_chunk' && parent === '' && block === st.open && st.estimated > 0)
          e.update = withMeta(e.update, 'estimatedTokens', st.estimated);
      } else if (h.toolCallId !== '') {
        e.item = h.toolCallId;
        if (h.sessionUpdate === 'tool_call') this.host.tasks.trackTool(h.toolCallId, parent);
      }
      if (entryUuid !== '') e.entryUuid = entryUuid;
      this.host.emit(e);
    });
    if (fr.message !== '') {
      const n = Math.max(this.blocks.get(fr.message) ?? 0, base + fr.count);
      this.blocks.set(fr.message, n);
      if (this.blocks.size > MAX_TRACKED) this.blocks = new Map([[fr.message, n]]);
    }
  }

  private user(m: Obj): void {
    // Echoes of the user's messages, and the summary of a compaction.
    if (m.isSynthetic !== true) this.host.markPromptTaken(str(m.uuid));
    if (m.isReplay === true || m.isSynthetic === true) return;
    const parent = str(m.parent_tool_use_id);
    const entryUuid = parent === '' ? str(m.uuid) : '';
    const fr = frameOf(m);
    this.host.addUnknown(fr.unknown);
    for (const ev of fr.events) {
      // The prompt a subagent was given, the record of an interrupt: the
      // turn's own events say those.
      if (ev.t !== Transcript.Update) continue;
      const h = headOf(ev.update);
      if (h.sessionUpdate !== 'tool_call_update' && h.sessionUpdate !== 'plan') continue;
      const e = eventOf(ev, parent);
      if (h.toolCallId !== '') e.item = h.toolCallId;
      if (entryUuid !== '') e.entryUuid = entryUuid;
      this.host.emit(e);
      const status = isObj(ev.update) ? str(ev.update.status) : '';
      if (h.toolCallId !== '' && (status === 'completed' || status === 'failed')) this.host.tasks.toolReturned(h.toolCallId);
    }
  }

  private system(m: Obj): void {
    const usage = isObj(m.usage) ? m.usage : null;
    switch (m.subtype) {
      case 'init':
        this.host.ensureTurn();
        if (str(m.model) !== '') this.running = str(m.model);
        this.host.takeMode(m.permissionMode);
        return;
      case 'status': {
        this.host.takeMode(m.permissionMode);
        if (m.status === 'compacting') this.host.notice(Notice.Compacting);
        const r = str(m.compact_result);
        if (r !== '' && r !== 'success')
          this.host.notice(Notice.Error, { message: cut(firstOf(str(m.compact_error), 'compact: ' + r), MAX_TEXT) });
        return;
      }
      case 'api_retry': {
        // A request failed and is tried again.
        let msg = firstOf(str(m.error), 'the API request failed');
        if (typeof m.error_status === 'number' && m.error_status > 0) msg = `${m.error_status} ${msg}`;
        this.host.notice(Notice.Error, { message: cut(msg, MAX_TEXT), willRetry: true });
        return;
      }
      case 'compact_boundary': {
        const params: Obj = {};
        const md = m.compact_metadata;
        if (isObj(md)) {
          if (str(md.trigger) !== '') params.trigger = md.trigger;
          if (num(md.pre_tokens) > 0) params.preTokens = md.pre_tokens;
          if (num(md.post_tokens) > 0) params.postTokens = md.post_tokens;
        }
        this.host.notice(Notice.Compacted, params, str(m.uuid));
        return;
      }
      case 'session_state_changed':
        if (m.state === 'running') this.host.ensureTurn();
        // After the turn's result; a turn that had none ends here. Guarded by
        // turn.isConfirmed so a stale idle from the previous turn never closes
        // a newly drained turn before the program enters running.
        else if (m.state === 'idle' && this.host.turn.isConfirmed)
          this.host.endTurn({ t: EventType.Turn, state: TurnState.End, stopReason: 'end_turn' });
        return;
      case 'commands_changed':
        if (Array.isArray(m.commands)) {
          const commands = slashCommands(m.commands);
          this.host.update((c) => {
            if (commands.length > 0) c.commands = commands;
            else delete c.commands;
          });
        }
        return;
      case 'task_started':
        return this.host.tasks.taskStarted(m);
      case 'task_progress':
        return this.host.tasks.taskProgress(m, usage);
      case 'task_updated':
        return this.host.tasks.taskUpdated(m);
      case 'task_notification':
        return this.host.tasks.taskNotification(m, usage);
      case 'background_tasks_changed':
        return this.host.tasks.backgroundTasksChanged(m);
      case 'local_command_output':
        if (str(m.content).trim() !== '') this.host.notice(Notice.Command, { output: cut(str(m.content), MAX_TEXT) });
        return;
      case 'thinking_tokens':
      case 'hook_started':
      case 'hook_progress':
      case 'hook_response':
      case 'files_persisted':
      case 'notification':
      case 'informational':
      case 'plugin_install':
      case 'memory_recall':
      case 'permission_denied':
      case 'elicitation_complete':
      case 'model_refusal_fallback':
      case 'model_refusal_no_fallback':
      case 'mirror_error':
      case 'session_writes_lost':
      case 'conversation_reset':
      case 'worker_shutting_down':
      case 'control_request_progress':
        // Known, and nothing the chat shows.
        return;
    }
    this.host.pass('system/' + str(m.subtype));
  }

  /** Ends the turn: its stop reason, or its error; the chat's cost and
   * context are what the result and then get_context_usage say. */
  private result(run: Run, r: Obj): void {
    if (Array.isArray(r.user_message_uuids)) {
      for (const uuid of r.user_message_uuids.slice(0, 64)) this.host.markPromptTaken(str(uuid));
    }
    this.host.markPromptTaken(str(r.user_message_uuid));
    const subtype = str(r.subtype);
    let ev: Event;
    if (str(r.terminal_reason).startsWith('aborted')) {
      // interrupt: aborted_streaming, aborted_tools.
      ev = { t: EventType.Turn, state: TurnState.End, stopReason: 'cancelled' };
    } else if (subtype === 'error_max_turns') {
      ev = { t: EventType.Turn, state: TurnState.End, stopReason: 'max_turn_requests' };
    } else if (r.is_error === true || subtype.startsWith('error')) {
      const errors = Array.isArray(r.errors) ? r.errors.filter((x): x is string => typeof x === 'string') : [];
      const msg = firstOf(str(r.result), errors.join('; '), subtype);
      ev = {
        t: EventType.Turn,
        state: TurnState.Error,
        error: { code: this.authFailed ? Code.AuthRequired : Code.Failed, message: cut(msg, MAX_TEXT) },
      };
    } else {
      let stop = 'end_turn';
      if (r.stop_reason === 'max_tokens' || r.stop_reason === 'model_context_window_exceeded') stop = 'max_tokens';
      else if (r.stop_reason === 'refusal') stop = 'refusal';
      ev = { t: EventType.Turn, state: TurnState.End, stopReason: stop };
    }
    this.host.endTurn(ev);

    // The session's cost, from its start (it survives a resume).
    if (typeof r.total_cost_usd === 'number') this.usage.cost = { amount: r.total_cost_usd, currency: 'USD' };
    const its = isObj(r.usage) && Array.isArray(r.usage.iterations) ? r.usage.iterations : [];
    const it = its.length > 0 && isObj(its[its.length - 1]) ? (its[its.length - 1] as Obj) : null;
    if (it) {
      const used = num(it.input_tokens) + num(it.cache_read_input_tokens) + num(it.cache_creation_input_tokens) + num(it.output_tokens);
      if (used > 0) {
        this.usage.used = used;
        this.usage.percentage = 0;
        delete this.usage.stale;
        const mu = isObj(r.modelUsage) ? r.modelUsage[this.running] : undefined;
        if (isObj(mu) && num(mu.contextWindow) > 0) this.usage.size = num(mu.contextWindow);
      }
    }
    this.usageChanged();
    // The context's share in use, as Claude Code counts it.
    void this.host
      .call(run, 'get_context_usage', (q) => q.getContextUsage({ detail: 'summary' }))
      .then(
        (cu) => this.takeContextUsage(cu),
        () => {},
      );
  }

  /** Follows the user's messages: a queued one the program took (into the
   * running turn after a tool's result, or as the next turn), one
   * withdrawn, one done. */
  private lifecycle(f: Obj): void {
    const uuid = str(f.command_uuid);
    switch (f.state) {
      case 'queued':
        return;
      case 'started':
        this.host.ensureTurn();
        return this.host.markPromptTaken(uuid);
      case 'completed':
        return this.host.completePrompt(uuid);
      case 'cancelled':
        return this.host.cancelPrompt(uuid);
    }
    this.host.pass('command_lifecycle ' + str(f.state));
  }

  /** States the subscription's windows. */
  private rateLimit(f: Obj): void {
    const info = isObj(f.rate_limit_info) ? f.rate_limit_info : {};
    const windows = isObj(info.unifiedWindows) ? info.unifiedWindows : {};
    const ids = Object.keys(windows).sort();
    if (ids.length === 0) return;
    this.usage.limits = ids.slice(0, MAX_LIMITS).map((id) => {
      const w = isObj(windows[id]) ? (windows[id] as Obj) : {};
      const l: chat.Limit = { id: cut(id, 64), usedPercent: Math.round(Math.min(Math.max(num(w.utilization) * 100, 0), 100) * 1e4) / 1e4 };
      if (num(w.resetsAt) !== 0) l.resetsAt = Math.trunc(num(w.resetsAt));
      const wm = windowMinutes(id);
      if (wm !== 0) l.windowMinutes = wm;
      return l;
    });
    this.usageChanged();
  }
}

/** The length of a rate limit window Claude Code names, in minutes. */
export function windowMinutes(id: string): number {
  if (id === 'five_hour') return 5 * 60;
  if (id.startsWith('seven_day')) return 7 * 24 * 60;
  return 0;
}
