// Composer status/error banners (waiting prompt, failed/handed-off/closed state, unsure send, action failure).
import { Clock, GitFork, TriangleAlert, X } from 'lucide-react';
import { t } from '@workspace/session-i18n';
import { Badge } from '@workspace/ui/Badge';
import type { ChatError } from '@workspace/conversation/model';
import { errorText } from '../parts';
import type { FailureAction } from '@workspace/conversation/source';
import { IconButton, IconButtonSize } from '@workspace/ui/IconButton';
import { Tooltip } from '@workspace/ui/Tooltip';

/** What the composer says of a failure, and what it offers beside it. */
export interface Failure {
  text: string;
  action?: FailureAction;
}

const isFailureAction = (v: unknown): v is FailureAction =>
  typeof v === 'object' && v !== null && typeof (v as FailureAction).label === 'string' && typeof (v as FailureAction).run === 'function';

/** What a refused message says: the source's own words and action when its
 * error carries them (ChatSource.send), else the text of its code. */
export function sendFailure(e: unknown, agent: string): Failure {
  const own = typeof e === 'object' && e !== null ? (e as { text?: unknown; action?: unknown }) : undefined;
  if (typeof own?.text === 'string' && own.text) return { text: own.text, action: isFailureAction(own.action) ? own.action : undefined };
  return { text: errorText(e, agent, 'conversation.sendFailed') };
}

/** Whether a command's refusal leaves its outcome unknown: it was sent,
 * and the connection or the subscription ended before the answer came
 * (the source's error says unsure). */
export const unsureOf = (e: unknown): boolean => typeof e === 'object' && e !== null && (e as { unsure?: unknown }).unsure === true;

export function ComposerBanners({
  agent,
  viewOnly,
  waiting,
  state,
  stateError,
  handedOff,
  unsure,
  failed,
  onShowWaiting,
  onDismissFailed,
  sideDraft = false,
}: {
  agent: string;
  viewOnly: boolean;
  waiting: boolean;
  state?: string;
  stateError?: ChatError;
  handedOff: boolean;
  unsure: boolean;
  failed: Failure | undefined;
  onShowWaiting?: () => void;
  onDismissFailed: () => void;
  /** The draft is a side chat's question (`/btw`): the pill says where it goes. */
  sideDraft?: boolean;
}) {
  return (
    <>
      {sideDraft && !viewOnly && (
        <div className="conv-side-pill" role="status">
          <Badge tone="accent">
            <GitFork aria-hidden />
            {t('conversation.side.pill')}
          </Badge>
          <span>{t('conversation.side.pillHint')}</span>
        </div>
      )}
      {waiting && !viewOnly && (
        <div className="conv-banner" role="status">
          <span>{t('conversation.waiting', { agent })}</span>
          <button type="button" className="conv-link" onClick={onShowWaiting}>
            {t('conversation.showWaiting')}
          </button>
        </div>
      )}
      {state === 'failed' && (
        <div className="conv-banner error" role="alert">
          <TriangleAlert aria-hidden />
          <Tooltip content={stateError?.stderr || stateError?.message || undefined}>
            <span>
              {/* A chat fails as not_found when its agent's program or its
                  resumed session is missing, not as an answer elsewhere. */}
              {stateError?.code === 'not_found'
                ? t('conversation.error.start_not_found', { agent })
                : stateError?.code && stateError.code !== 'failed'
                  ? errorText(stateError, agent, 'conversation.failed')
                  : t('conversation.failed', { agent })}{' '}
              {!viewOnly && t('conversation.failedResume')}
            </span>
          </Tooltip>
        </div>
      )}
      {handedOff && state !== 'failed' && (
        <div className="conv-banner" role="status">
          <span>{t('conversation.handedOff', { agent })}</span>
        </div>
      )}
      {state === 'closed' && !handedOff && (
        <div className="conv-banner" role="status">
          <span>{t('conversation.closed')}</span>
        </div>
      )}
      {unsure && failed === undefined && (
        <div className="conv-banner" role="status" data-unsure="">
          <Clock aria-hidden />
          <span>{t('conversation.sendUnsure', { agent })}</span>
        </div>
      )}
      {failed !== undefined && (
        <div className="conv-banner error" role="alert">
          <TriangleAlert aria-hidden />
          <span>{failed.text}</span>
          {failed.action && (
            <button type="button" className="conv-link" data-failure-action="" onClick={failed.action.run}>
              {failed.action.label}
            </button>
          )}
          <IconButtonSize.Provider value="sm">
            <IconButton icon={X} label={t('conversation.dismiss')} onPress={onDismissFailed} />
          </IconButtonSize.Provider>
        </div>
      )}
    </>
  );
}
