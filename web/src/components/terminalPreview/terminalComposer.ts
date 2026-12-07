// The terminal preview's Send to Terminal bar is the chat composer
// (conversation/Composer.tsx) with a source of its own: a ChatSource that
// takes the user's text and types it into the terminal's agent
// (sendToTerminal.ts: bracketed paste, then Enter, the terminal's state
// checked before each), and nothing else. It shares the chat composer's
// interaction, not a chat's semantics: it states no chat (ChatInfo), so the
// composer has no turn, queue, steering or Stop and offers no images,
// mentions or commands (and with textOnly no files or Markdown preview
// either); each message goes to the terminal at once, whatever the agent is
// doing, and the agent takes it as it takes what is typed (Claude Code, for
// one, holds a message typed while it works in its own queue). A refusal,
// or a write that failed, keeps the draft and carries
// its own words and, where the terminal shows why (a confirmation, a list
// on its screen), Show Terminal (ChatSource.send). Its id names the
// terminal: the composer keeps the draft by it, and the input history the
// bar has always had is the terminal's (terminalComposerId).
import type { ContentBlock } from '../../conversation/model';
import type { ChatSource, FailureAction } from '../../conversation/source';
import { t } from '../../i18n';
import { scopedKey } from '../../lib/clientScope';
import { sendToTerminal, type SendRejectReason } from './sendToTerminal';

/** The id of a terminal's composer source, by which the composer keeps its
 * draft and the input history its sent prompts (in the client's scope,
 * lib/clientScope.ts). */
export const terminalComposerId = (m: string, terminal: string): string => scopedKey(`terminal:${m}\n${terminal}`);

/** What a refusal of a message says. */
export function sendErrorText(reason: SendRejectReason, agent: string): string {
  switch (reason) {
    case 'blocked':
      return t('agents.preview.sendBlocked');
    case 'menu':
      return t('agents.preview.sendMenu', { agent });
    case 'view_only':
      return t('agents.preview.sendViewOnly');
    case 'not_live':
    case 'no_handle':
      return t('agents.preview.sendNotLive');
    default:
      return t('agents.preview.sendFailed');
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
      const ac = new AbortController();
      sending = ac;
      try {
        let res: Awaited<ReturnType<typeof sendToTerminal>>;
        try {
          res = await sendToTerminal(m, terminal, textOf(content), { signal: ac.signal, enterDelayMs: opts.enterDelayMs?.() });
        } catch {
          // The write itself failed: said as such, the draft kept.
          throw new TerminalSendError('failed', sendErrorText('failed', opts.agent()));
        }
        if (res.ok) return;
        const reason = res.reason ?? 'not_live';
        const inTerminal = reason === 'blocked' || reason === 'menu';
        throw new TerminalSendError(
          reason,
          sendErrorText(reason, opts.agent()),
          inTerminal ? { label: t('agents.preview.showTerminal'), run: () => opts.showTerminal() } : undefined,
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
