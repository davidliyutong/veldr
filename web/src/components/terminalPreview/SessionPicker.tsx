// The sessions a terminal's coding agent may run, to choose from when the
// machine cannot tell which one it is (docs/features/35-agent-native-view.md,
// "Choosing a session"): inside the preview curtain, never as a dialog, so
// typing in the terminal goes on. The machine offers them ranked (the
// process holds it open, made as the process started, active since, earlier),
// each with its title or first prompt, directory, last write and short id;
// a row chooses its session, None of These says none is it, and the
// machine keeps the choice for the agent's process (sessionChoice.ts).
import { AlertTriangle, ListChecks } from 'lucide-react';
import { useEffect, useState } from 'react';
import { relativeTime } from '../../conversation/format';
import { locale, t, type MessageKey } from '../../i18n';
import { Badge } from '../../ui/Badge';
import { ApiError, codeText, errorText } from '../../lib/api';
import {
  chooseSession as chooseOnMachine,
  fetchCandidates as fetchFromMachine,
  shortSessionId,
  type CandidateReason,
  type SessionCandidate,
} from './sessionChoice';

const REASONS: Readonly<Record<CandidateReason, MessageKey>> = {
  open: 'agents.session.reason.open',
  start: 'agents.session.reason.start',
  active: 'agents.session.reason.active',
  recent: 'agents.session.reason.recent',
};

/** The text of a machine's code for a choice that failed. */
const choiceCodeText = (code: string) => codeText(code, 'agents.session.code');

export interface SessionPickerProps {
  m: string;
  terminal: string;
  agentTitle: string;
  /** The session the terminal's record names, marked as current. */
  current?: string;
  /** Why it is shown: the machine could not tell the session (ambiguous),
   * or the user asked to change it (change, which can be cancelled). */
  intro: 'ambiguous' | 'change';
  viewOnly: boolean;
  onCancel?: () => void;
  /** After the machine took a choice. */
  onChosen?: () => void;
  /** The machine's answers (tests). */
  fetchCandidates?: typeof fetchFromMachine;
  chooseSession?: typeof chooseOnMachine;
}

export function SessionPicker({
  m,
  terminal,
  agentTitle,
  current,
  intro,
  viewOnly,
  onCancel,
  onChosen,
  fetchCandidates = fetchFromMachine,
  chooseSession = chooseOnMachine,
}: SessionPickerProps) {
  const [candidates, setCandidates] = useState<SessionCandidate[] | undefined>(undefined);
  const [failure, setFailure] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const ac = new AbortController();
    setCandidates(undefined);
    setFailure(undefined);
    fetchCandidates(m, terminal, ac.signal).then(
      (a) => {
        if (ac.signal.aborted) return;
        if (a.code) setFailure(choiceCodeText(a.code));
        setCandidates(a.candidates);
      },
      (e: unknown) => {
        if (ac.signal.aborted) return;
        setFailure(e instanceof ApiError ? choiceCodeText(e.code) : errorText(e));
        setCandidates([]);
      },
    );
    return () => ac.abort();
  }, [m, terminal, fetchCandidates]);

  const pick = (session: string) => {
    if (busy || viewOnly) return;
    setBusy(true);
    setFailure(undefined);
    chooseSession(m, terminal, session).then(
      (a) => {
        setBusy(false);
        if (a.ok) onChosen?.();
        else setFailure(choiceCodeText(a.code ?? 'unexpected'));
      },
      (e: unknown) => {
        setBusy(false);
        setFailure(e instanceof ApiError ? choiceCodeText(e.code) : errorText(e));
      },
    );
  };

  const now = Date.now();
  return (
    <div
      className="tp-picker"
      role="group"
      aria-label={t('agents.session.pickTitle', { agent: agentTitle })}
      data-preview-state={intro === 'ambiguous' ? 'ambiguous' : 'choosing'}
    >
      <div className="tp-picker-head">
        {intro === 'ambiguous' ? <AlertTriangle aria-hidden /> : <ListChecks aria-hidden />}
        <div className="tp-notice-title">{t('agents.session.pickTitle', { agent: agentTitle })}</div>
        <div className="tp-notice-body">
          {t(intro === 'ambiguous' ? 'agents.session.pickBody' : 'agents.session.changeBody', { agent: agentTitle })}
        </div>
      </div>
      {candidates === undefined ? (
        <div className="tp-picker-status" role="status">
          {t('agents.session.loading')}
        </div>
      ) : candidates.length === 0 && !failure ? (
        <div className="tp-picker-status" role="status">
          {t('agents.session.empty', { agent: agentTitle })}
        </div>
      ) : (
        <ul className="tp-picker-list">
          {candidates.map((c) => {
            const meta = [
              t(REASONS[c.reason] ?? 'agents.session.reason.recent'),
              c.cwd,
              c.modified ? relativeTime(c.modified / 1000, now, locale) : undefined,
              shortSessionId(c.id),
            ].filter(Boolean);
            return (
              <li key={c.id}>
                <button
                  type="button"
                  className="tp-picker-row"
                  data-session={c.id}
                  aria-current={c.id === current ? 'true' : undefined}
                  disabled={busy || viewOnly}
                  tabIndex={-1}
                  onClick={() => pick(c.id)}
                >
                  <span className="tp-picker-title ellipsis">{c.title || t('agents.session.untitled', { id: shortSessionId(c.id) })}</span>
                  <span className="tp-picker-meta ellipsis">{meta.join(' · ')}</span>
                  {c.id === current && (
                    <Badge tone="accent" className="tp-picker-badge">
                      {t('agents.session.current')}
                    </Badge>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {failure && (
        <div className="tp-picker-failure" role="alert">
          {failure}
        </div>
      )}
      {viewOnly && <div className="tp-picker-status">{t('agents.session.viewOnly')}</div>}
      <div className="tp-picker-actions">
        <button
          type="button"
          className="tp-action-btn"
          data-choice="none"
          disabled={busy || viewOnly}
          tabIndex={-1}
          onClick={() => pick('')}
        >
          {t('agents.session.none')}
        </button>
        {onCancel && (
          <button type="button" className="tp-action-btn" tabIndex={-1} onClick={onCancel}>
            {t('agents.session.cancel')}
          </button>
        )}
      </div>
    </div>
  );
}
