// The sessions a terminal's coding agent may run, to choose from when the
// machine cannot tell which one it is (docs/features/35-agent-native-view.md,
// "Choosing a session"): inside the preview curtain, never as a dialog, so
// typing in the terminal goes on. The machine offers them ranked (the
// process holds it open, made as the process started, active since, earlier),
// each with its title or first prompt, directory, last write and short id;
// a row chooses its session, None of These says none is it, and the
// machine keeps the choice for the agent's process (sessionChoice.ts).
//
// Its rows are buttons out of the Tab order (tabIndex -1), as the curtain's
// other controls, so typing goes on to the terminal; the kit's List was
// rejected for it, since it is one Tab stop with selection keys, and a
// choice here is one press. A row or None of These that cannot act now
// (a choice under way) says why in its tooltip;
// a title or a line cut short is whole in its tooltip.
import { AlertTriangle, ListChecks } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import { relativeTime } from '../conversation/format';
import { locale, t, lookupFailure, type MessageKey } from '@workspace/session-i18n';
import { Badge } from '@workspace/ui/Badge';
import { disabledTriggerProps, type DisabledReason } from '@workspace/ui/disabled';
import { Tooltip } from '@workspace/ui/Tooltip';
import { Truncate } from '@workspace/ui/Truncate';
import { ApiError } from '@workspace/client-core/apiError';
import { terminalPreviewHost, type PreviewRoutes } from './host';
import { shortSessionId, type CandidateReason, type SessionCandidate } from './sessionChoice';

const REASONS: Readonly<Record<CandidateReason, MessageKey>> = {
  open: 'terminalPreview.session.reason.open',
  start: 'terminalPreview.session.reason.start',
  active: 'terminalPreview.session.reason.active',
  recent: 'terminalPreview.session.reason.recent',
};

/** The text of a machine's code for a choice that failed. */
const choiceCodeText = (code: string) => lookupFailure(code, 'terminalPreview.session.code') ?? t('failure.unexpected', { code });
const choiceError = (e: unknown) => (e instanceof ApiError ? choiceCodeText(e.code) : e instanceof Error ? e.message || e.name : String(e));

export interface SessionPickerProps {
  m: string;
  terminal: string;
  agentTitle: string;
  /** The session the terminal's record names, marked as current. */
  current?: string;
  suggested?: string;
  textMatch?: boolean;
  /** Why it is shown: the machine could not tell the session (ambiguous),
   * or the user asked to change it (change, which can be cancelled). */
  intro: 'ambiguous' | 'change';
  onCancel?: () => void;
  /** After the machine took a choice. */
  onChosen?: () => void;
  routes?: Pick<PreviewRoutes, 'candidates' | 'choose'>;
}

export function SessionPicker({
  m,
  terminal,
  agentTitle,
  current,
  suggested,
  textMatch,
  intro,
  onCancel,
  onChosen,
  routes = terminalPreviewHost,
}: SessionPickerProps) {
  const [candidates, setCandidates] = useState<SessionCandidate[] | undefined>(undefined);
  const [failure, setFailure] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);

  // A submitted choice can outlive its picker. Its outcome still belongs
  // to the caller's operation queue, but cannot dismiss a reopened picker.
  const visit = useRef<{ signal: AbortSignal; generation?: string; choosing: boolean } | null>(null);
  useLayoutEffect(() => {
    const ac = new AbortController();
    visit.current = { signal: ac.signal, choosing: false };
    setBusy(false);
    setCandidates(undefined);
    setFailure(undefined);
    routes.candidates(m, terminal, ac.signal).then(
      (a) => {
        if (ac.signal.aborted) return;
        if (visit.current) visit.current.generation = a.generation;
        if (a.code) setFailure(choiceCodeText(a.code));
        setCandidates(Array.isArray(a.candidates) ? a.candidates : []);
      },
      (e: unknown) => {
        if (ac.signal.aborted) return;
        setFailure(choiceError(e));
        setCandidates([]);
      },
    );
    return () => ac.abort();
  }, [m, terminal, routes]);

  const pick = async (session: string) => {
    const owner = visit.current;
    if (!owner || owner.signal.aborted || owner.choosing) return;
    if (!owner.generation) return setFailure(choiceCodeText('gone'));
    owner.choosing = true;
    setBusy(true);
    setFailure(undefined);
    try {
      const answer = await routes.choose(m, terminal, session, owner.generation);
      if (owner.signal.aborted) return;
      if (answer.ok) onChosen?.();
      else setFailure(choiceCodeText(answer.code ?? 'unexpected'));
    } catch (e) {
      if (!owner.signal.aborted) setFailure(choiceError(e));
    } finally {
      owner.choosing = false;
      if (!owner.signal.aborted) setBusy(false);
    }
  };

  const now = Date.now();
  const why: DisabledReason | undefined = busy ? 'running' : undefined;
  return (
    <div
      className="tp-picker"
      role="group"
      aria-label={t('terminalPreview.session.pickTitle', { agent: agentTitle })}
      data-preview-state={intro === 'ambiguous' ? 'ambiguous' : 'choosing'}
    >
      <div className="tp-picker-head">
        {intro === 'ambiguous' ? <AlertTriangle aria-hidden /> : <ListChecks aria-hidden />}
        <div className="tp-notice-title">{t('terminalPreview.session.pickTitle', { agent: agentTitle })}</div>
        <div className="tp-notice-body">
          {t(intro === 'ambiguous' ? 'terminalPreview.session.pickBody' : 'terminalPreview.session.changeBody', { agent: agentTitle })}
        </div>
      </div>
      {candidates === undefined ? (
        <div className="tp-picker-status" role="status">
          {t('terminalPreview.session.loading')}
        </div>
      ) : candidates.length === 0 && !failure ? (
        <div className="tp-picker-status" role="status">
          {t('terminalPreview.session.empty', { agent: agentTitle })}
        </div>
      ) : (
        <ul className="tp-picker-list">
          {candidates.map((c) => {
            const meta = [
              t(
                c.id === suggested && textMatch
                  ? 'terminalPreview.session.textMatch'
                  : (REASONS[c.reason] ?? 'terminalPreview.session.reason.recent'),
              ),
              c.cwd,
              c.modified ? relativeTime(c.modified / 1000, now, locale) : undefined,
              shortSessionId(c.id),
            ].filter(Boolean);
            return (
              <li key={c.id}>
                <Tooltip disabledReason={why}>
                  <button
                    type="button"
                    className="tp-picker-row"
                    data-session={c.id}
                    aria-current={c.id === current ? 'true' : undefined}
                    tabIndex={-1}
                    onClick={() => pick(c.id)}
                    {...disabledTriggerProps(why)}
                  >
                    <Truncate
                      className="tp-picker-title"
                      text={c.title || t('terminalPreview.session.untitled', { id: shortSessionId(c.id) })}
                    />
                    <Truncate className="tp-picker-meta" text={meta.join(' · ')} />
                    {(c.id === current || c.id === suggested) && (
                      <Badge tone="accent" className="tp-picker-badge">
                        {t(c.id === suggested ? 'terminalPreview.session.suggested' : 'terminalPreview.session.current')}
                      </Badge>
                    )}
                  </button>
                </Tooltip>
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
      <div className="tp-picker-actions">
        <Tooltip disabledReason={why}>
          <button
            type="button"
            className="tp-action-btn"
            data-choice="none"
            tabIndex={-1}
            onClick={() => pick('')}
            {...disabledTriggerProps(why)}
          >
            {t('terminalPreview.session.none')}
          </button>
        </Tooltip>
        {onCancel && (
          <button type="button" className="tp-action-btn" tabIndex={-1} onClick={onCancel}>
            {t('terminalPreview.session.cancel')}
          </button>
        )}
      </div>
    </div>
  );
}
