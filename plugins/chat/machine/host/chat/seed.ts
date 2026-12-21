// Pending handoff seed lifecycle: loading/persisting `seed:<id>`, native
// history injection (Codex `thread/inject_items`), attributed prompt context
// compilation, and restoration if a turn fails before producing output.
import * as chat from '../../../../../backend/shared/proto/chatproto/index.ts';
import type { Session } from '../../adapter.ts';
import {
  estimatePromptTokens,
  formatHandoffPrefixBlock,
  parseHandoffSeed,
  renderAttributedContext,
  renderNativeHistoryMessages,
  selectHandoff,
  type HandoffSeed,
} from '../handoff.ts';
import type { Journal } from '../journal.ts';
import { errorOf, isBareCompact } from './policy.ts';

/** Host hooks required by HandoffSeedManager. */
export interface SeedHost {
  readonly id: string;
  readonly journal: Journal;
  readonly hostSignal: AbortSignal;
  readonly callTimeout: number;
  readonly targetContextTokens: () => number | undefined;
  isCurrentGen(gen: number): boolean;
  markNotFresh(): void;
  save(): void;
  logf(line: string): void;
}

/** Manages pending cross-agent / fallback-fork handoff seeds for a Chat. */
export class HandoffSeedManager {
  private seed: HandoffSeed | undefined;
  private seedLoaded: boolean;
  /** Remembered when the running agent rejected native injectHistory with Unsupported. */
  private nativeInjectUnsupported = false;
  /** Seed consumed by the currently running turn so async Turn(Error) with zero
   * agent output restores it (ACP / Claude resolve prompt() before API errors). */
  private turnSeed: HandoffSeed | undefined;
  /** Number of EventType.Update events received during the current turn. */
  private turnUpdates = 0;
  private readonly host: SeedHost;

  constructor(host: SeedHost, loadLazily: boolean) {
    this.host = host;
    this.seedLoaded = !loadLazily;
  }

  /** Sets pending handoff seed in memory (caller persists to journal). */
  setSeed(seed: HandoffSeed | undefined): void {
    this.seed = seed;
    this.seedLoaded = true;
  }

  /** Reads any pending handoff seed without consuming it. */
  async peekSeed(): Promise<HandoffSeed | undefined> {
    if (!this.seedLoaded) {
      this.seedLoaded = true;
      const raw = await this.host.journal.getSetting<unknown>(`seed:${this.host.id}`).catch(() => undefined);
      this.seed = parseHandoffSeed(raw);
    }
    return this.seed;
  }

  /** Consumes any pending handoff seed (removing it from memory and journal). */
  async takeSeed(): Promise<HandoffSeed | undefined> {
    const s = await this.peekSeed();
    if (!s) return undefined;
    this.seed = undefined;
    await this.host.journal.deleteSetting(`seed:${this.host.id}`).catch(() => {});
    return s;
  }

  /** Restores a consumed handoff seed when injection or the first turn fails before output. */
  async restoreSeed(seed: HandoffSeed): Promise<void> {
    this.setSeed(seed);
    await this.host.journal.putSetting(`seed:${this.host.id}`, seed).catch(() => {});
  }

  /** Clears any seed in memory and deletes `seed:<id>` from the journal. */
  async clearSeed(): Promise<void> {
    this.setSeed(undefined);
    await this.host.journal.deleteSetting(`seed:${this.host.id}`).catch(() => {});
  }

  /** Records the seed consumed by a starting turn so it can be restored if the
   * turn errors before producing any update events. */
  beginTurn(seed: HandoffSeed | undefined): void {
    this.turnUpdates = 0;
    this.turnSeed = seed;
  }

  /** Marks that the agent emitted an Update event during the active turn. */
  noteUpdate(): void {
    this.turnUpdates++;
    this.turnSeed = undefined;
  }

  /** Clears turn-scoped seed tracking on normal completion or agent detach. */
  clearTurnSeed(): void {
    this.turnSeed = undefined;
  }

  /** Pops the turn's seed if the turn errored with zero output updates. */
  takeTurnSeedOnZeroOutputError(): HandoffSeed | undefined {
    if (!this.turnSeed || this.turnUpdates > 0) {
      this.turnSeed = undefined;
      return undefined;
    }
    const s = this.turnSeed;
    this.turnSeed = undefined;
    return s;
  }

  /** Attempts native history injection (e.g. Codex `thread/inject_items`) on a
   * fresh session with a pending handoff seed. Marks the chat non-fresh on
   * success so sleep/restart resumes the persisted thread with its injected
   * history intact. Leaves the seed in place on Unsupported or transient error. */
  async tryNativeInject(sess: Session, gen: number, abort?: AbortSignal): Promise<boolean> {
    if (this.nativeInjectUnsupported || typeof sess.injectHistory !== 'function' || abort?.aborted) return false;
    const seed = await this.peekSeed();
    if (!seed || abort?.aborted) return false;
    const hasPayload =
      seed.turns.length > 0 ||
      !!seed.originalRequest ||
      !!seed.legacyMarkdown ||
      seed.modifiedFiles.length > 0 ||
      seed.latestPlan.length > 0;
    if (!hasPayload) {
      await this.takeSeed();
      return true;
    }
    const sel = selectHandoff(seed, { targetContextTokens: this.host.targetContextTokens() });
    const messages = renderNativeHistoryMessages(sel);
    if (messages.length === 0) {
      await this.takeSeed();
      return true;
    }
    const signals: AbortSignal[] = [this.host.hostSignal, AbortSignal.timeout(this.host.callTimeout)];
    if (abort) signals.push(abort);
    const signal = AbortSignal.any(signals);
    try {
      await sess.injectHistory(messages, signal);
    } catch (e) {
      const ce = errorOf(e, signal);
      if (ce.code === chat.Code.Unsupported) {
        this.nativeInjectUnsupported = true;
        this.host.logf('native history injection unsupported; falling back to attributed prompt context');
      } else {
        this.host.logf(`native history injection deferred: ${chat.errorText(ce)}`);
      }
      return false;
    }
    if (!this.host.isCurrentGen(gen)) return false;
    await this.takeSeed();
    // Codex materializes the thread rollout on inject_items: subsequent resumes
    // must take up this thread instead of creating an empty replacement.
    this.host.markNotFresh();
    this.host.logf(`injected handoff history natively (${messages.length} messages, ~${sel.estimatedTokens} tokens)`);
    return true;
  }

  /** Prepares handoff delivery for an outgoing user prompt: prefers native
   * history injection when available and idle, else compiles attributed
   * conversation context dynamically deducting the new prompt's token count so
   * the latest prompt is never truncated. Leaves bare `/compact` untouched. */
  async preparePromptHandoff(
    sess: Session,
    gen: number,
    content: readonly unknown[],
    allowNative: boolean,
  ): Promise<{ seed?: HandoffSeed; handoffContext?: string }> {
    if (isBareCompact(content)) return {};
    const pending = await this.peekSeed();
    if (!pending) return {};
    if (allowNative && (await this.tryNativeInject(sess, gen))) {
      this.host.save();
      return {};
    }
    const seed = await this.takeSeed();
    if (!seed) return {};
    const sel = selectHandoff(seed, {
      promptTokens: estimatePromptTokens(content),
      targetContextTokens: this.host.targetContextTokens(),
    });
    const ctx = renderAttributedContext(sel);
    if (!ctx) return {};
    return { seed, handoffContext: formatHandoffPrefixBlock(ctx) };
  }
}
