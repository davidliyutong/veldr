// Composer status/error banners (waiting prompt, failed/handed-off/closed state, unsure send, draft conflict/unsaved recovery, action failure).
import { useEffect, useState } from 'react';
import { Clock, GitCompare, GitFork, TriangleAlert, X } from 'lucide-react';
import { t, type MessageKey } from '@workspace/session-i18n';
import { Badge } from '@workspace/ui/Badge';
import { CopyButton } from '@workspace/ui/CopyButton';
import { Dialog } from '@workspace/ui/Dialog';
import { IconButton, IconButtonSize } from '@workspace/ui/IconButton';
import { NoticeBar, type NoticeAction } from '@workspace/ui/NoticeBar';
import { showToast } from '@workspace/ui/toast';
import { Tooltip } from '@workspace/ui/Tooltip';
import type { ComposerDraft, DraftSyncState, DraftUnsavedReason } from '@workspace/conversation/drafts';
import type { ChatError } from '@workspace/conversation/model';
import type { FailureAction } from '@workspace/conversation/source';
import { selectScope } from '../../selectionScope';
import { errorText } from '../parts';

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

const UNSAVED_MESSAGE: Record<DraftUnsavedReason, MessageKey> = {
  quotaExceeded: 'conversation.draft.unsavedQuota',
  storageUnavailable: 'conversation.draft.unsavedUnavailable',
  corruptedStorage: 'conversation.draft.unsavedCorrupted',
  tooLarge: 'conversation.draft.unsavedTooLarge',
};

function copyableDraftText(draft: ComposerDraft): string {
  if (draft.text) return draft.text;
  return draft.attachedFiles.map((f) => f.path).join('\n');
}

function copyDraftToClipboard(draft: ComposerDraft) {
  const value = copyableDraftText(draft);
  const clip = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
  if (!clip?.writeText) {
    showToast(t('ui.copyFailed'), 'error');
    return;
  }
  void clip.writeText(value).then(
    () => showToast(t('conversation.draft.copied')),
    () => showToast(t('ui.copyFailed'), 'error'),
  );
}

function DraftCompareSection({
  heading,
  copyLabel,
  draft,
  showLocalImages = false,
}: {
  heading: string;
  copyLabel: string;
  draft: ComposerDraft;
  showLocalImages?: boolean;
}) {
  const copyText = copyableDraftText(draft);
  return (
    <section className="conv-draft-pane">
      <div className="conv-draft-pane-head">
        <span className="conv-draft-pane-title">{heading}</span>
        {copyText && <CopyButton text={copyText} label={copyLabel} withText />}
      </div>
      <pre className="conv-draft-preview" {...selectScope}>
        {draft.text || <span className="conv-draft-empty">{t('conversation.draft.emptyText')}</span>}
      </pre>
      {(draft.attachedFiles.length > 0 || (showLocalImages && draft.attachments.length > 0)) && (
        <div className="conv-draft-meta">
          {draft.attachedFiles.length > 0 && (
            <span>
              {t('conversation.draft.filesCount', { n: draft.attachedFiles.length })}: {draft.attachedFiles.map((f) => f.label).join(', ')}
            </span>
          )}
          {showLocalImages && draft.attachments.length > 0 && (
            <span>{t('conversation.draft.imagesCount', { n: draft.attachments.length })}</span>
          )}
        </div>
      )}
    </section>
  );
}

export function ComposerBanners({
  agent,
  viewOnly,
  waiting,
  state,
  stateError,
  handedOff,
  unsure,
  draftSync,
  draft,
  onRetryDraftSave,
  onResolveDraftConflict,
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
  draftSync?: DraftSyncState;
  draft?: ComposerDraft;
  onRetryDraftSave?: () => void;
  onResolveDraftConflict?: (choice: 'mine' | 'theirs') => void;
  failed: Failure | undefined;
  onShowWaiting?: () => void;
  onDismissFailed: () => void;
  /** The draft is a side chat's question (`/btw`): the pill says where it goes. */
  sideDraft?: boolean;
}) {
  const [comparing, setComparing] = useState(false);
  const conflict = draftSync?.kind === 'conflict' ? draftSync : undefined;

  useEffect(() => {
    if (!conflict && comparing) setComparing(false);
  }, [conflict, comparing]);

  const conflictActions: NoticeAction[] =
    conflict && onResolveDraftConflict
      ? [
          { label: t('conversation.draft.compare'), onPress: () => setComparing(true), 'data-action': 'compare' },
          { label: t('conversation.draft.keepMine'), onPress: () => onResolveDraftConflict('mine'), 'data-action': 'mine' },
          { label: t('conversation.draft.loadTheirs'), onPress: () => onResolveDraftConflict('theirs'), 'data-action': 'theirs' },
        ]
      : [];

  const unsaved = draftSync?.kind === 'unsaved' ? draftSync : undefined;
  const unsavedActions: NoticeAction[] = [];
  if (unsaved) {
    if (unsaved.reason !== 'tooLarge' && onRetryDraftSave) {
      unsavedActions.push({
        label: t('conversation.draft.retrySave'),
        onPress: onRetryDraftSave,
        primary: true,
        'data-action': 'retry-save',
      });
    }
    if (draft && copyableDraftText(draft)) {
      unsavedActions.push({
        label: t('conversation.draft.copy'),
        onPress: () => copyDraftToClipboard(draft),
        'data-action': 'copy-draft',
      });
    }
  }

  return (
    <>
      {conflict && !viewOnly && (
        <NoticeBar
          tone="warning"
          icon={GitCompare}
          text={t(conflict.storageRemoved ? 'conversation.draft.conflictStorageRemoved' : 'conversation.draft.conflict')}
          actions={conflictActions}
          data-draft-sync="conflict"
          data-draft-storage-removed={conflict.storageRemoved ? '' : undefined}
        />
      )}
      {unsaved && !viewOnly && (
        <NoticeBar
          tone="warning"
          text={t(UNSAVED_MESSAGE[unsaved.reason])}
          actions={unsavedActions}
          data-draft-sync="unsaved"
          data-draft-reason={unsaved.reason}
        />
      )}
      {comparing && conflict && draft && onResolveDraftConflict && (
        <Dialog title={t('conversation.draft.conflictTitle')} onCancel={() => setComparing(false)} data-draft-conflict-dialog="">
          <div className="dialog-body conv-draft-compare">
            <p className="conv-draft-compare-desc">{t('conversation.draft.conflictDesc')}</p>
            <DraftCompareSection
              heading={t('conversation.draft.mineHeading')}
              copyLabel={t('conversation.draft.copyMine')}
              draft={draft}
              showLocalImages
            />
            <DraftCompareSection
              heading={t('conversation.draft.theirsHeading')}
              copyLabel={t('conversation.draft.copyTheirs')}
              draft={conflict.remote.draft}
            />
          </div>
          <div className="dialog-actions">
            <button type="button" autoFocus onClick={() => setComparing(false)}>
              {t('dialog.cancel')}
            </button>
            <button
              type="button"
              data-action="theirs"
              onClick={() => {
                setComparing(false);
                onResolveDraftConflict('theirs');
              }}
            >
              {t('conversation.draft.loadTheirs')}
            </button>
            <button
              type="button"
              data-action="mine"
              onClick={() => {
                setComparing(false);
                onResolveDraftConflict('mine');
              }}
            >
              {t('conversation.draft.keepMine')}
            </button>
          </div>
        </Dialog>
      )}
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
