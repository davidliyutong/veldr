// Configuration controls (model, effort, permission mode) and model catalog
// synchronization for a Claude session.
import type { Query } from '@anthropic-ai/claude-agent-sdk';
import type { Logger } from '#shared/lib/log.ts';
import * as chat from '#shared/proto/chatproto/index.ts';
import {
  Config,
  EFFORT_DEFAULT,
  OPTION_EFFORT,
  OPTION_MODE,
  OPTION_MODEL,
  chatMode,
  claudeMode,
  firstOf,
  modelOptionsOf,
  modelsOf,
} from './config.ts';
import { badRequest } from './content.ts';
import { resolveClaudeModel } from '../harness/models.ts';
import { patchAppliedReport } from '../harness/types.ts';
import type { Init, Run } from './run.ts';

/** Narrow session seam needed by SessionControls. */
export interface ControlsHost {
  readonly startOptions: chat.Options;
  readonly contextWindowTokens?: number;
  readonly effectiveModel?: string;
  readonly log: Logger;
  isClosed(): boolean;
  launchedFull(): boolean;
  current(): Run;
  call<T>(run: Run, what: string, f: (q: Query) => Promise<T>, signal?: AbortSignal): Promise<T>;
  update(fn: (c: chat.Chat) => void): void;
  restartFull(signal: AbortSignal): Promise<void>;
}

/** Manages a Claude session's live Config (model, effort, mode) and the SDK
 * control requests that mutate it. */
export class SessionControls {
  private readonly host: ControlsHost;
  private readonly cfg: Config;
  /** What the program is started with, and was started with last. */
  private modelArg: string;
  private launchModel = '';

  constructor(host: ControlsHost, options: chat.Options) {
    this.host = host;
    this.cfg = new Config(options.effort || EFFORT_DEFAULT, options.mode || chat.Mode.Default);
    this.modelArg = host.effectiveModel || options.model || '';
  }

  get mode(): string {
    return this.cfg.mode;
  }

  /** Captures and returns the --model flag value for a new process launch. */
  prepareLaunchModel(): string {
    this.launchModel = this.modelArg;
    return this.launchModel;
  }

  /** Publishes the current config options and capabilities to the chat state. */
  configChanged(): void {
    const { config, capabilities } = this.cfg.state();
    this.host.update((c) => {
      c.config = config;
      c.capabilities = capabilities;
    });
  }

  /** Updates the chat's appliedReport context_window entry after model resolution/switch. */
  private updateContextWindowReport(model: string): void {
    if (!this.host.contextWindowTokens || this.host.contextWindowTokens <= 0) return;
    const res = resolveClaudeModel(model, this.host.contextWindowTokens);
    this.host.update((c) => {
      c.appliedReport = patchAppliedReport(c.appliedReport, 'context_window', res.status, res.detail);
    });
  }

  /** Applies initialize's model catalog, pins the chosen model (or clears a
   * rejected launch --model), and applies the initial effort level. */
  async applyInitModelAndEffort(run: Run, init: Init, signal: AbortSignal): Promise<void> {
    this.cfg.models = modelsOf(init.models);
    // The model set last, else the first of the chat's the program lists; a
    // model it no longer lists is passed over, and with none of them the
    // program's own default stays (the launch's --model undone).
    const wants = this.cfg.model ? [this.cfg.model] : chat.startModels(this.host.startOptions);
    const m = wants.map((w) => this.cfg.find(w)).find((x) => x !== undefined);
    if (wants.length > 0 && !this.cfg.find(wants[0]!))
      this.host.log(
        `claude: the model ${JSON.stringify(wants[0])} is not offered; ${m ? JSON.stringify(m.value) : "the program's own"} is used`,
      );
    if (m) {
      this.cfg.model = m.value;
      const baseArg = firstOf(m.resolved, m.value);
      const arg = resolveClaudeModel(baseArg, this.host.contextWindowTokens).effectiveModel || baseArg;
      if (arg !== this.launchModel) await this.host.call(run, 'set_model', (q) => q.setModel(arg), signal);
      this.modelArg = arg;
      this.updateContextWindowReport(baseArg);
    } else {
      const def = wants.length === 0 ? this.cfg.find('default') : undefined;
      const defResolved = def?.resolved?.trim() ?? '';
      const def1m = defResolved ? resolveClaudeModel(defResolved, this.host.contextWindowTokens) : undefined;
      if (def1m?.applied1m && def1m.effectiveModel) {
        if (def1m.effectiveModel !== this.launchModel) {
          await this.host.call(run, 'set_model', (q) => q.setModel(def1m.effectiveModel!), signal);
        }
        this.modelArg = def1m.effectiveModel;
        this.updateContextWindowReport(defResolved);
      } else if (this.launchModel !== '') {
        this.cfg.model = '';
        await this.host.call(run, 'set_model', (q) => q.setModel(undefined), signal);
        this.modelArg = '';
      }
    }
    const effort = this.cfg.effort;
    if (effort !== EFFORT_DEFAULT) {
      if (!this.cfg.levels().includes(effort)) throw badRequest('the model has no effort ' + effort);
      await this.host.call(run, 'apply_flag_settings', (q) => q.applyFlagSettings({ effortLevel: effort as 'low' }), signal);
    }
  }

  /** Applies initialize's reported permission mode (forcing Full when launched
   * in full access). */
  applyInitMode(currentPermissionMode: unknown, full: boolean): void {
    const mode = chatMode(currentPermissionMode);
    if (mode !== '') this.cfg.mode = mode;
    if (full) this.cfg.mode = chat.Mode.Full;
  }

  /** Adopts the program's reported default model when no explicit model is set. */
  applyDefaultModel(model: string): void {
    if (model !== '' && this.cfg.model === '') {
      // The program's own default model: the list's value of it, the model
      // itself, else the default that resolves to it.
      this.cfg.model = this.cfg.valueOf(model);
      if (this.cfg.model !== '') this.configChanged();
    }
  }

  /** States the program's permission mode when reported by system frames. */
  takeMode(mode: unknown): void {
    const m = chatMode(mode);
    if (m !== '' && m !== this.cfg.mode) {
      this.cfg.mode = m;
      this.configChanged();
    }
  }

  /** Fetches supported models from the live query and refreshes config options. */
  async supportedModels(signal: AbortSignal): Promise<chat.ModelOption[]> {
    const run = this.host.current();
    const raw = await this.host.call(run, 'supported_models', (q) => q.supportedModels(), signal);
    const parsed = modelsOf(raw);
    if (parsed.length > 0) {
      this.cfg.models = parsed;
      this.configChanged();
    }
    return modelOptionsOf(raw);
  }

  /** Applies a refreshed model list from another session or probe so setModel
   * accepts newly discovered models without restarting this session. */
  updateModels(models: readonly chat.ModelOption[]): void {
    if (this.host.isClosed() || models.length === 0) return;
    this.cfg.mergeModels(models);
    this.configChanged();
  }

  /** Sets the model, the effort or the mode. */
  async setConfig(id: string, value: string, signal: AbortSignal): Promise<void> {
    switch (id) {
      case OPTION_MODEL:
        return this.setModel(value, signal);
      case OPTION_EFFORT:
        return this.setEffort(value, signal);
      case OPTION_MODE:
        return this.setMode(value, signal);
    }
    throw badRequest('no option ' + id);
  }

  /** Sets the program's permission mode. */
  async applyMode(run: Run, mode: string, signal?: AbortSignal): Promise<void> {
    await this.host.call(run, 'set_permission_mode', (q) => q.setPermissionMode(claudeMode(mode)), signal);
    this.cfg.mode = mode;
    this.configChanged();
  }

  private async setModel(value: string, signal: AbortSignal): Promise<void> {
    const m = this.cfg.find(value);
    if (!m || m.value !== value) throw badRequest('unknown model ' + value);
    const run = this.host.current();
    const baseArg = firstOf(m.resolved, m.value);
    const arg = resolveClaudeModel(baseArg, this.host.contextWindowTokens).effectiveModel || baseArg;
    await this.host.call(run, 'set_model', (q) => q.setModel(arg), signal);
    this.cfg.model = m.value;
    this.modelArg = arg;
    let reset = false;
    if (this.cfg.effort !== EFFORT_DEFAULT && !this.cfg.levels().includes(this.cfg.effort)) {
      this.cfg.effort = EFFORT_DEFAULT;
      reset = true;
    }
    this.configChanged();
    this.updateContextWindowReport(baseArg);
    // The new model has no such effort: its default.
    if (reset) await this.host.call(run, 'apply_flag_settings', (q) => q.applyFlagSettings({ effortLevel: null }), signal);
  }

  private async setEffort(value: string, signal: AbortSignal): Promise<void> {
    if (!this.cfg.levels().includes(value)) throw badRequest('the model has no effort ' + value);
    const run = this.host.current();
    const level = value === EFFORT_DEFAULT ? null : (value as 'low');
    await this.host.call(run, 'apply_flag_settings', (q) => q.applyFlagSettings({ effortLevel: level }), signal);
    this.cfg.effort = value;
    this.configChanged();
  }

  private async setMode(value: string, signal: AbortSignal): Promise<void> {
    if (!(chat.MODES as readonly string[]).includes(value)) throw badRequest('unknown mode ' + value);
    if (value === chat.Mode.Full && !this.host.launchedFull()) return this.host.restartFull(signal);
    await this.applyMode(this.host.current(), value, signal);
  }
}
