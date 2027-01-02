// Git commit message generator rendered inside GitPanel's commit row, its
// notes (an error, a notice, a result kept apart) below the row. Disabled
// when nothing is staged. The message belongs to the repository
// (commitRuns.ts): it is written also while the panel is away. If the staged
// changes, the draft or Amend changed since it was asked for, it is presented
// in a separate copy/replace card instead of overwriting the user's draft. Which provider and model wrote the last message is in
// the button's tooltip and the card's head; why it cannot generate now is
// in its tooltip too (it stays focusable).
import { useEffect } from 'react';
import { Sparkles, Square, X } from 'lucide-react';
import { t } from '@host/i18n';
import { selectScope } from '@workspace/session-views/selectionScope';
import { disabledTriggerProps, IconButton, Tooltip } from '@workspace/ui';
import { CopyButton } from '@workspace/ui/CopyButton';
import type { GitCommitActionProps } from '@host/services';
import { fixedInSettings, notReadyTitle, openTaskSettings } from './api';
import { dismissTruncated, endCommitRun, settleOffer, startCommitRun, takeWritten, useCommitRun } from './commitRuns';
import { useAi } from './state';
import { undoToast } from '@workspace/ui/toast';

export function CommitButton(props: GitCommitActionProps) {
  const { machine, repo, stagedCount, stagedFingerprint, draft, amend, busy, onApplyDraft, layout } = props;
  const commitTask = useAi((s) => s.status?.tasks.commit);
  const run = useCommitRun(machine, repo);
  const loading = run?.kind === 'running';
  const error = run?.kind === 'failed' ? run.error : undefined;
  const offered = run?.kind === 'offered' ? run.text : undefined;
  const truncated = run && 'truncated' in run && run.truncated;
  const source = run && 'source' in run ? run.source : '';

  // A message written, perhaps while no commit box was shown, is placed once.
  useEffect(() => {
    if (run?.kind !== 'written' || !takeWritten(machine, repo, { stagedFingerprint, draft, amend })) return;
    onApplyDraft(run.text);
    // A message the user had written is put back by Undo.
    if (draft.trim() && draft !== run.text) undoToast(t('ai.commit.replaced'), () => onApplyDraft(draft));
  }, [run, machine, repo, stagedFingerprint, draft, amend, onApplyDraft]);

  const ready = commitTask?.ready ?? false;
  // A task its settings would fix opens them instead of staying disabled.
  const setup = !loading && !ready && fixedInSettings(commitTask?.reason ?? 'not_configured');
  const disabled = busy || (!setup && stagedCount === 0) || (!loading && !ready && !setup);
  const title = loading
    ? t('ai.cancel')
    : !ready
      ? notReadyTitle('commit', commitTask?.reason)
      : stagedCount === 0
        ? t('ai.commit.nothingStaged')
        : t('ai.commit.generate');
  // The tooltip adds which provider and model wrote the last message.
  const tooltip = source && !loading ? `${title}\n${t('ai.generatedBy', { source })}` : title;
  // Why it cannot act now (the title says it too, as its name).
  const why = disabled && !loading ? (busy ? 'running' : { text: title }) : undefined;

  const trigger = () => {
    if (loading) return endCommitRun(machine, repo);
    if (setup) return openTaskSettings('commit');
    if (!disabled) void startCommitRun(machine, repo, { stagedFingerprint, draft, amend });
  };

  const button = (
    <Tooltip content={why && typeof why === 'object' ? undefined : tooltip} disabledReason={why}>
      <button
        type="button"
        className={`btn ai-commit-btn${loading ? ' is-loading' : ''}`}
        aria-label={title}
        onClick={trigger}
        {...disabledTriggerProps(why)}
      >
        {loading ? <Square size={12} /> : <Sparkles size={13} />}
        <span>{t(loading ? 'ai.cancel' : 'ai.commit.button')}</span>
      </button>
    </Tooltip>
  );
  const notes = (
    <>
      {error && (
        <div className="ai-commit-banner is-error small" role="alert">
          {/* Two lines: what the provider said (a usage limit's reset) follows the code's text. */}
          <Tooltip content={error}>
            <span className="ellipsis2">{error}</span>
          </Tooltip>
          <IconButton icon={X} label={t('ai.close')} onPress={() => endCommitRun(machine, repo)} />
        </div>
      )}
      {truncated && !error && (
        <div className="ai-commit-banner is-info small" role="status">
          <span>{t('ai.commit.truncated')}</span>
          <IconButton icon={X} label={t('ai.close')} onPress={() => dismissTruncated(machine, repo)} />
        </div>
      )}
      {offered && (
        <div className="ai-commit-stale" role="region" aria-label={t('ai.commit.staleTitle')}>
          <div className="ai-commit-stale-head small">
            <span className="ai-commit-stale-note">{t('ai.commit.staleNotice')}</span>
            {source && (
              <Tooltip content={t('ai.generatedBy', { source })}>
                <span className="ai-review-source muted ellipsis">{source}</span>
              </Tooltip>
            )}
            <CopyButton text={offered} />
            <button
              type="button"
              className="btn sm"
              onClick={() => {
                onApplyDraft(offered);
                settleOffer(machine, repo);
              }}
            >
              {t('ai.commit.replaceDraft')}
            </button>
            <IconButton icon={X} label={t('ai.close')} onPress={() => settleOffer(machine, repo)} />
          </div>
          <pre className="ai-commit-stale-text" {...selectScope}>
            {offered}
          </pre>
        </div>
      )}
    </>
  );
  return layout ? (
    layout(button, notes)
  ) : (
    <>
      {button}
      {notes}
    </>
  );
}
