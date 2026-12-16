// Git commit message generator rendered inside GitPanel's commit row, its
// notes (an error, a notice, a result kept apart) below the row. Disabled
// when nothing is staged. Tracks a snapshot of (machine, repo,
// stagedFingerprint, draft, amend) while generating; if any changed mid-flight,
// presents the result in a separate copy/replace card instead of overwriting
// the user's draft. Which provider and model wrote the last message is in
// the button's tooltip and the card's head; why it cannot generate now is
// in its tooltip too (it stays focusable).
import { useEffect, useRef, useState } from 'react';
import { Sparkles, Square, X } from 'lucide-react';
import { locale, t } from '@host/i18n';
import { selectScope } from '@workspace/session-views/selectionScope';
import { disabledTriggerProps, IconButton, Tooltip } from '@workspace/ui';
import { CopyButton } from '@workspace/ui/CopyButton';
import type { GitCommitActionProps } from '@host/services';
import { aiApi, aiErrorText, fixedInSettings, notReadyTitle, openTaskSettings, sourceLabel } from './api';
import { useAi } from './state';
import { undoToast } from '@workspace/ui/toast';

interface Snapshot {
  machine: string;
  repo: string;
  stagedFingerprint: string;
  draft: string;
  amend: boolean;
}

export function CommitButton(props: GitCommitActionProps) {
  const { machine, repo, stagedCount, stagedFingerprint, draft, amend, busy, onApplyDraft, layout } = props;
  const commitTask = useAi((s) => s.status?.tasks.commit);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [staleResult, setStaleResult] = useState<string>();
  const [truncated, setTruncated] = useState(false);
  /** Which provider and model wrote the last message ("OpenAI · gpt-4.1-mini"). */
  const [source, setSource] = useState('');

  const abortRef = useRef<AbortController | undefined>(undefined);
  const latestRef = useRef<Snapshot>({ machine, repo, stagedFingerprint, draft, amend });
  latestRef.current = { machine, repo, stagedFingerprint, draft, amend };

  useEffect(
    () => () => {
      abortRef.current?.abort();
    },
    [],
  );

  // Abort any in-flight generation and clear stale card / error when switching repository or machine.
  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = undefined;
    setLoading(false);
    setError(undefined);
    setStaleResult(undefined);
    setTruncated(false);
    setSource('');
  }, [machine, repo]);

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

  const trigger = async () => {
    if (loading) {
      abortRef.current?.abort();
      abortRef.current = undefined;
      setLoading(false);
      return;
    }
    if (setup) return openTaskSettings('commit');
    if (disabled) return;
    setError(undefined);
    setStaleResult(undefined);
    setTruncated(false);
    const snap: Snapshot = { machine, repo, stagedFingerprint, draft, amend };
    const ac = new AbortController();
    abortRef.current = ac;
    setLoading(true);
    try {
      const lang = locale.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';
      const res = await aiApi.runCommit({ machine, repo, language: lang }, ac.signal);
      if (ac.signal.aborted) return;
      const cur = latestRef.current;
      const unchanged =
        cur.machine === snap.machine &&
        cur.repo === snap.repo &&
        cur.stagedFingerprint === snap.stagedFingerprint &&
        cur.draft === snap.draft &&
        cur.amend === snap.amend;
      setTruncated(Boolean(res.truncated));
      setSource(sourceLabel(res.provider, res.model, !!res.fallbackFrom));
      if (unchanged) {
        onApplyDraft(res.text);
        // A message the user had written is put back by Undo.
        const before = snap.draft;
        if (before.trim() && before !== res.text) undoToast(t('ai.commit.replaced'), () => onApplyDraft(before));
      } else {
        setStaleResult(res.text);
      }
    } catch (e) {
      if (ac.signal.aborted) return;
      setError(aiErrorText(e));
    } finally {
      if (abortRef.current === ac) {
        abortRef.current = undefined;
        setLoading(false);
      }
    }
  };

  const button = (
    <Tooltip content={why && typeof why === 'object' ? undefined : tooltip} disabledReason={why}>
      <button
        type="button"
        className={`btn ai-commit-btn${loading ? ' is-loading' : ''}`}
        aria-label={title}
        onClick={() => void trigger()}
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
          <IconButton icon={X} label={t('ai.close')} onPress={() => setError(undefined)} />
        </div>
      )}
      {truncated && !error && (
        <div className="ai-commit-banner is-info small" role="status">
          <span>{t('ai.commit.truncated')}</span>
          <IconButton icon={X} label={t('ai.close')} onPress={() => setTruncated(false)} />
        </div>
      )}
      {staleResult && (
        <div className="ai-commit-stale" role="region" aria-label={t('ai.commit.staleTitle')}>
          <div className="ai-commit-stale-head small">
            <span className="ai-commit-stale-note">{t('ai.commit.staleNotice')}</span>
            {source && (
              <Tooltip content={t('ai.generatedBy', { source })}>
                <span className="ai-review-source muted ellipsis">{source}</span>
              </Tooltip>
            )}
            <CopyButton text={staleResult} />
            <button
              type="button"
              className="btn sm"
              onClick={() => {
                onApplyDraft(staleResult);
                setStaleResult(undefined);
              }}
            >
              {t('ai.commit.replaceDraft')}
            </button>
            <IconButton icon={X} label={t('ai.close')} onPress={() => setStaleResult(undefined)} />
          </div>
          <pre className="ai-commit-stale-text" {...selectScope}>
            {staleResult}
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
