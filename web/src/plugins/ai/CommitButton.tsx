// Git commit message generator rendered inside GitPanel's commit row.
// Disabled when nothing is staged. Tracks a snapshot of (machine, repo,
// stagedFingerprint, draft, amend) while generating; if any changed mid-flight,
// presents the result in a separate copy/replace card instead of overwriting
// the user's draft. Which provider and model wrote the last message is in
// the button's tooltip and the card's head.
import { useEffect, useRef, useState } from 'react';
import { Check, Copy, Sparkles, Square, X } from 'lucide-react';
import { locale, t } from '../../i18n';
import { selectScope } from '../../selectionScope';
import type { GitCommitActionProps } from '../git/aiHooks';
import { aiApi, aiErrorText, fixedInSettings, notReadyTitle, openTaskSettings, sourceLabel } from './api';
import { useAi } from './state';

interface Snapshot {
  machine: string;
  repo: string;
  stagedFingerprint: string;
  draft: string;
  amend: boolean;
}

export function CommitButton(props: GitCommitActionProps) {
  const { machine, repo, stagedCount, stagedFingerprint, draft, amend, busy, onApplyDraft } = props;
  const commitTask = useAi((s) => s.status?.tasks.commit);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [staleResult, setStaleResult] = useState<string>();
  const [truncated, setTruncated] = useState(false);
  const [copied, setCopied] = useState(false);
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
      setSource(sourceLabel(res.provider, res.model));
      if (unchanged) {
        onApplyDraft(res.text);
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

  const copyStale = () => {
    if (!staleResult) return;
    void navigator.clipboard?.writeText(staleResult).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <>
      <button
        type="button"
        className={`btn ai-commit-btn${loading ? ' is-loading' : ''}`}
        disabled={disabled && !loading}
        title={tooltip}
        aria-label={title}
        onClick={() => void trigger()}
      >
        {loading ? <Square size={12} /> : <Sparkles size={13} />}
        <span>{t(loading ? 'ai.cancel' : 'ai.commit.button')}</span>
      </button>
      {error && (
        <div className="ai-commit-banner is-error small" role="alert">
          {/* Two lines: what the provider said (a usage limit's reset) follows the code's text. */}
          <span className="ellipsis2" title={error}>
            {error}
          </span>
          <button type="button" className="icon" aria-label={t('ai.close')} onClick={() => setError(undefined)}>
            <X size={12} />
          </button>
        </div>
      )}
      {truncated && !error && (
        <div className="ai-commit-banner is-info small" role="status">
          <span>{t('ai.commit.truncated')}</span>
          <button type="button" className="icon" aria-label={t('ai.close')} onClick={() => setTruncated(false)}>
            <X size={12} />
          </button>
        </div>
      )}
      {staleResult && (
        <div className="ai-commit-stale" role="region" aria-label={t('ai.commit.staleTitle')}>
          <div className="ai-commit-stale-head small">
            <span>{t('ai.commit.staleNotice')}</span>
            <span className="spacer" />
            {source && (
              <span className="ai-review-source muted ellipsis" title={t('ai.generatedBy', { source })}>
                {source}
              </span>
            )}
            <button type="button" className="btn sm" onClick={copyStale}>
              {copied ? <Check size={12} /> : <Copy size={12} />} {t(copied ? 'ai.copied' : 'ai.copy')}
            </button>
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
            <button type="button" className="icon" aria-label={t('ai.close')} onClick={() => setStaleResult(undefined)}>
              <X size={12} />
            </button>
          </div>
          <pre className="ai-commit-stale-text" {...selectScope}>
            {staleResult}
          </pre>
        </div>
      )}
    </>
  );
}
