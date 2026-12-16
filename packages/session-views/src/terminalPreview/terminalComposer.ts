// @state terminal-submission | Client, terminal and mounted composer | New foreground program, blocked prompt or unmount | Retain the draft on refusal | Cancel the delayed Enter when leaving | Live terminal and current composer draft
// @state-input pane-registration | A replacement pane cannot accept a pending Enter
// The CLI owns its queue. Never overlap two paste-and-Enter sequences.
import type { ContentBlock } from '@workspace/conversation/model';
import type { ChatSource, FailureAction } from '@workspace/conversation/source';
import { t } from '@workspace/session-i18n';
import { scopedKey } from '@workspace/client-core/clientScope';
import { sendToTerminal, type SendRejectReason } from './sendToTerminal';

/** The id of a terminal's composer source, by which the composer keeps its
 * draft and the input history its sent prompts (in the client's scope,
 * lib/clientScope.ts). */
export const terminalComposerId = (m: string, terminal: string): string => scopedKey(`terminal:${m}\n${terminal}`);

/** What a refusal of a message says. */
export function sendErrorText(reason: SendRejectReason, agent: string): string {
  switch (reason) {
    case 'blocked':
      return t('terminalPreview.sendBlocked');
    case 'menu':
      return t('terminalPreview.sendMenu', { agent });
    case 'not_live':
    case 'no_handle':
      return t('terminalPreview.sendNotLive');
    default:
      return t('terminalPreview.sendFailed');
  }
}

/** A message the terminal did not take: why (its code), what the composer
 * says of it and what it offers beside it. */
export class TerminalSendError extends Error {
  readonly code: SendRejectReason;
  readonly text: string;
  readonly action?: FailureAction;
  constructor(code: SendRejectReason, text: string, action?: FailureAction) {
    super(text);
    this.name = 'TerminalSendError';
    this.code = code;
    this.text = text;
    if (action) this.action = action;
  }
}

export interface TerminalComposerOptions {
  /** The agent's name, which refusals say. */
  agent(): string;
  /** Folds the curtain onto the terminal: a refusal's action where the
   * terminal shows why. */
  showTerminal(): void;
  /** How long Enter waits after the paste (tests). */
  enterDelayMs?(): number | undefined;
}

export interface TerminalComposerSource extends ChatSource {
  readonly id: string;
  /** Abandons a message being sent (before its Enter): the curtain goes. */
  dispose(): void;
}

/** Commands of a chat, which a terminal has none of: the composer offers
 * none of them without the capabilities. */
const unsupported = (): Promise<never> => Promise.reject(Object.assign(new Error('unsupported'), { code: 'unsupported' }));

/** The text of a message's blocks. */
const textOf = (content: readonly ContentBlock[]): string =>
  content.map((b) => (b.type === 'text' && typeof b.text === 'string' ? b.text : '')).join('');

/** The composer source of terminal on machine m. */
export function createTerminalComposerSource(m: string, terminal: string, opts: TerminalComposerOptions): TerminalComposerSource {
  let sending: AbortController | undefined;
  return {
    id: terminalComposerId(m, terminal),
    subscribe: () => () => {},
    async send(content) {
      // Two interleaved pastes would submit each other's text.
      if (sending) throw new TerminalSendError('failed', sendErrorText('failed', opts.agent()));
      const ac = new AbortController();
      sending = ac;
      try {
        const res = await sendToTerminal(m, terminal, textOf(content), { signal: ac.signal, enterDelayMs: opts.enterDelayMs?.() }).catch(
          () => ({ ok: false, reason: 'failed' }) as const,
        );
        if (res.ok) return;
        const { reason } = res;
        const inTerminal = reason === 'blocked' || reason === 'menu';
        throw new TerminalSendError(
          reason,
          sendErrorText(reason, opts.agent()),
          inTerminal ? { label: t('terminalPreview.showTerminal'), run: () => opts.showTerminal() } : undefined,
        );
      } finally {
        if (sending === ac) sending = undefined;
      }
    },
    cancel: unsupported,
    respond: unsupported,
    answer: unsupported,
    setConfig: unsupported,
    cancelQueued: unsupported,
    compact: unsupported,
    dispose() {
      sending?.abort();
      sending = undefined;
    },
  };
}
