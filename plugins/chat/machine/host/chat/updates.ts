// Adapter metadata updates (Sink.update), info-event coalescing, watcher
// notification deduplication, and full-access permission mode enforcement.
import { Notice, noticeMethod } from '../../../../../backend/shared/proto/agentproto/index.ts';
import * as chat from '../../../../../backend/shared/proto/chatproto/index.ts';
import type { Session } from '../../adapter.ts';
import { AGENT_TITLE_RUNES, clip } from '../events.ts';
import type { Row } from '../journal.ts';
import type { ChatLifecycle, Start } from './lifecycle.ts';
import { SESSION_ID, fullMode, modeOption, perr, safeMode, takes, validOption } from './policy.ts';

/** Host callbacks required by ChatUpdates. */
export interface UpdatesHost {
  readonly row: Row;
  readonly lifecycle: ChatLifecycle;
  readonly hostStopping: () => boolean;
  readonly allowFull: () => boolean;
  readonly infoDelay: number;
  snapshot(): chat.Chat;
  emit(ev: chat.Event): void;
  save(): void;
  broadcast(st: chat.ChatState): void;
  track(p: Promise<unknown>): void;
  call(f: (signal: AbortSignal) => Promise<void>): Promise<chat.ChatError | undefined>;
  stopAgent(rest: string, e?: chat.ChatError, turnErr?: chat.ChatError): Session | null;
  endSession(sess: Session | null, wait: boolean): Promise<void>;
  beginStart(): Start;
  launch(st: Start, resume: string): Promise<void>;
  logf(line: string): void;
}

/** Manages chat state broadcasting, debounced Info events, model refreshes,
 * adapter Sink.update application, and full-access mode revocation/denial. */
export class ChatUpdates {
  infoDirty = false;
  infoTimer: ReturnType<typeof setTimeout> | null = null;
  private lastState: chat.ChatState | null = null;

  /** The value of the chat's mode option its agent stated last, the agent
   * (gen) that stated it; denying: an agent of gen being taken out of a
   * full access it took by itself. */
  private mode = '';
  private modeGen = 0;
  private denying = 0;
  private readonly host: UpdatesHost;

  constructor(host: UpdatesHost) {
    this.host = host;
  }

  /** Cancels any pending debounced Info timer and clears dirty state. */
  clearInfoTimer(): void {
    this.infoDirty = false;
    if (this.infoTimer) clearTimeout(this.infoTimer);
    this.infoTimer = null;
  }

  /** The state the watchers were told last (load sets it). */
  setLastState(st: chat.ChatState): void {
    this.lastState = st;
  }

  /** Tells the watchers the chat's state when it changed. */
  notify(): void {
    if (this.host.lifecycle.deleted) return;
    const st = chat.stateOf(this.host.snapshot());
    const last = this.lastState;
    if (last && JSON.stringify({ ...last, seq: st.seq, updated: st.updated }) === JSON.stringify(st)) return;
    this.lastState = st;
    this.host.broadcast(st);
  }

  /** Stores the chat as it is now (an info event) and its row. */
  emitInfo(): void {
    this.clearInfoTimer();
    this.host.emit({ t: chat.EventType.Info });
    this.host.save();
    this.notify();
  }

  /** Replaces the chat's Model ConfigOption values when models are refreshed. */
  updateModels(models: readonly chat.ModelOption[]): void {
    const h = this.host;
    if (h.lifecycle.deleted || h.lifecycle.stopped || !h.row.chat.config || models.length === 0) return;
    let changed = false;
    h.row.chat.config = h.row.chat.config.map((opt) => {
      if (opt.category !== chat.Category.Model) return opt;
      changed = true;
      const values: chat.ConfigValue[] = models.map((m) => ({
        value: m.value,
        name: m.name,
        ...(m.description ? { description: m.description } : {}),
      }));
      if (opt.currentValue && !values.some((v) => v.value === opt.currentValue)) {
        const cur = opt.options.find((v) => v.value === opt.currentValue);
        values.unshift(cur ?? { value: opt.currentValue, name: opt.currentValue });
      }
      return { ...opt, options: values };
    });
    if (changed) this.emitInfo();
  }

  /** Takes full access from a chat whose agent starts while the settings no
   * longer allow it: its mode is the default from now on, which a notice
   * tells. */
  fullAccessOff(st: Start, mode: string): void {
    const h = this.host;
    if (h.lifecycle.gen !== st.gen || h.lifecycle.deleted) return;
    h.logf('full access is not allowed: it starts in the default mode');
    h.row.options.mode = chat.Mode.Default;
    h.emit({ t: chat.EventType.Notice, method: noticeMethod(Notice.FullAccessOff), params: { mode } });
    h.save();
  }

  /** Ends the agent of a chat that runs or starts in a mode of full access
   * the settings no longer allow, and starts it again, its session resumed,
   * in the default mode, which the notice full_access_off tells. Returns the
   * session for the caller to end. */
  revokeFull(canRestart: boolean): Session | null {
    const h = this.host;
    if (h.lifecycle.deleted || h.lifecycle.stopped || (!h.lifecycle.sess && !h.lifecycle.starting)) return null;
    let full = h.row.options.mode ?? '';
    if (!fullMode(h.row.chat.config, full)) {
      full = '';
      const o = modeOption(h.row.chat.config);
      if (o && fullMode(h.row.chat.config, o.currentValue)) full = o.currentValue;
    }
    if (full === '') return null;
    h.logf(
      canRestart
        ? 'full access was turned off: its agent starts again in the default mode'
        : 'full access was turned off: its agent stays asleep',
    );
    const sess = h.stopAgent(chat.State.Sleeping, undefined, perr(chat.Code.NotAllowed, 'full access was turned off'));
    if (canRestart) h.row.options.mode = chat.Mode.Default;
    h.emit({ t: chat.EventType.Notice, method: noticeMethod(Notice.FullAccessOff), params: { mode: full } });
    h.save();
    if (canRestart && !h.hostStopping()) {
      const st = h.beginStart();
      const session = h.row.fresh ? '' : h.row.chat.sessionId;
      h.track(h.launch(st, session));
    }
    this.notify();
    return sess;
  }

  /** Takes what the chat's adapter states of the chat: its title (the
   * agent's own title of the session, unless the user named the chat),
   * session id, configuration options, slash commands, usage, capabilities
   * and agent version; the other members are the host's. A member whose
   * JSON is longer than STATE_BYTES is left as it was; one the adapter took
   * away is gone. The clients are told soon, the changes of a moment together.
   *
   * A mode the agent changes to by itself after the first one it stated is
   * the chat's mode from then on: its agent starts again in it. A mode of
   * full access the agent takes while the settings do not allow it is taken
   * back (denyFull). */
  applyUpdate(gen: number, fn: (c: chat.Chat) => void): void {
    const h = this.host;
    if (h.lifecycle.gen !== gen || h.lifecycle.deleted || h.lifecycle.stopped) return;
    const cp = h.snapshot();
    try {
      fn(cp);
    } catch (e) {
      h.logf(`an update of its adapter failed: ${(e as Error).message}`);
      return;
    }
    const title = clip(typeof cp.title === 'string' ? cp.title : '', AGENT_TITLE_RUNES).trim();
    if (title !== '' && !h.row.renamed) h.row.chat.title = title;
    // Startup publishes the id only after the process ledger has it.
    if (!h.lifecycle.starting && cp.sessionId !== h.row.chat.sessionId && typeof cp.sessionId === 'string' && SESSION_ID.test(cp.sessionId))
      h.row.chat.sessionId = cp.sessionId;
    if (takes(cp.config)) {
      if (cp.config) h.row.chat.config = cp.config;
      else delete h.row.chat.config;
      const o = modeOption(h.row.chat.config);
      if (o && o.currentValue) {
        const { id, currentValue: value } = o;
        if (this.modeGen === gen && value !== this.mode && validOption(value)) {
          // Stored with the info event of this change.
          h.logf(`its agent changed its mode to ${JSON.stringify(clip(value, 64))}`);
          h.row.options.mode = value;
        }
        const prev = this.mode;
        this.mode = value;
        this.modeGen = gen;
        if (fullMode(h.row.chat.config, value) && !h.allowFull() && this.denying !== gen) {
          this.denying = gen;
          const back = safeMode(o, prev, h.row.options.mode ?? '');
          h.track(this.denyFull(gen, id, value, back));
        }
      }
    }
    if (takes(cp.commands)) {
      if (cp.commands) h.row.chat.commands = cp.commands;
      else delete h.row.chat.commands;
    }
    if (takes(cp.usage)) {
      if (cp.usage) h.row.chat.usage = cp.usage;
      else delete h.row.chat.usage;
    }
    if (takes(cp.tasks)) {
      if (cp.tasks && cp.tasks.length > 0) h.row.chat.tasks = cp.tasks;
      else delete h.row.chat.tasks;
    }
    if (takes(cp.appliedReport)) {
      if (Array.isArray(cp.appliedReport) && cp.appliedReport.length > 0) h.row.chat.appliedReport = cp.appliedReport;
      else delete h.row.chat.appliedReport;
    }
    if (cp.capabilities && typeof cp.capabilities === 'object') h.row.chat.capabilities = { ...cp.capabilities };
    const v = typeof cp.agentVersion === 'string' ? cp.agentVersion : '';
    if (Buffer.byteLength(v) <= 256) {
      if (v) h.row.chat.agentVersion = clip(v, 256);
      else delete h.row.chat.agentVersion;
    }
    this.infoDirty = true;
    if (!this.infoTimer) {
      this.infoTimer = setTimeout(() => {
        this.infoTimer = null;
        if (this.infoDirty && !h.lifecycle.deleted && !h.lifecycle.stopped) this.emitInfo();
      }, h.infoDelay);
    }
    this.notify();
  }

  /** Takes an agent (gen) out of a mode of full access it took by itself
   * while the settings do not allow it: its mode option id is set back to
   * back; when that cannot be, the agent is ended and the chat fails
   * (not_allowed). The chat's mode is back's (or the default) from then on,
   * which the notice full_access_off tells. */
  private async denyFull(gen: number, id: string, value: string, back: string): Promise<void> {
    const h = this.host;
    const st = h.lifecycle.start;
    if (!h.lifecycle.sess && st && st.gen === gen)
      // Stated while it starts: once it runs, unless the start set another mode.
      await st.done;
    const sess = h.lifecycle.sess;
    const o = modeOption(h.row.chat.config);
    if (h.lifecycle.gen !== gen || !sess || h.lifecycle.deleted) return;
    if (!o || !fullMode(h.row.chat.config, o.currentValue)) {
      this.denying = 0;
      return;
    }
    value = o.currentValue;
    h.logf(`its agent took the mode ${JSON.stringify(clip(value, 64))} of full access, which this machine does not allow`);
    const e =
      back === ''
        ? perr(chat.Code.NotAllowed, 'the agent has no mode without full access')
        : await h.call((s) => sess.setConfig(id, back, s));
    if (h.lifecycle.gen !== gen || h.lifecycle.deleted) return;
    h.row.options.mode = back || chat.Mode.Default;
    h.emit({ t: chat.EventType.Notice, method: noticeMethod(Notice.FullAccessOff), params: { mode: value } });
    if (!e) {
      const m = modeOption(h.row.chat.config);
      if (m && m.id === id) {
        h.row.chat.config = (h.row.chat.config ?? []).map((x) => (x.id === id ? { ...x, currentValue: back } : x));
        this.mode = back;
      }
      this.denying = 0;
      this.emitInfo();
      return;
    }
    h.logf(`its agent stays in full access (${chat.errorText(e)}): it is ended`);
    const fail = perr(chat.Code.NotAllowed, 'the agent took full access, which this machine does not allow');
    const ended = h.stopAgent(chat.State.Failed, fail, fail);
    h.save();
    this.notify();
    void h.endSession(ended, false);
  }
}
