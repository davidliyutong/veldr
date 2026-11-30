// Live approval dialogs, ask_user prompts, and notify_user toasts for Agent Collaboration.
// Mounted as a status item portal overlay on every page.
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Bell, HelpCircle, ShieldAlert, X } from 'lucide-react';
import { t, type MessageKey } from '../../i18n';
import { useStore } from '../../state/store';
import {
  answerApproval,
  answerQuestion,
  collabErrorText,
  dismissNotification,
  loadCollab,
  useCollab,
  type CollabApproval,
  type CollabNotification,
  type CollabQuestion,
} from './api';
import './collab.css';

function useSecondsLeft(expiresAt: number): number {
  const [left, setLeft] = useState(() => Math.max(0, Math.round((expiresAt - Date.now()) / 1000)));
  useEffect(() => {
    const id = setInterval(() => setLeft(Math.max(0, Math.round((expiresAt - Date.now()) / 1000))), 1000);
    return () => clearInterval(id);
  }, [expiresAt]);
  return left;
}

export function CollabOverlays() {
  const approvals = useCollab((s) => s.approvals);
  const questions = useCollab((s) => s.questions);
  const notifications = useCollab((s) => s.notifications);
  const connected = useStore((s) => s.connected);

  useEffect(() => {
    if (connected) void loadCollab();
  }, [connected]);

  const approvalList = Object.values(approvals).sort((a, b) => a.createdAt - b.createdAt);
  const questionList = Object.values(questions).sort((a, b) => a.createdAt - b.createdAt);

  if (approvalList.length === 0 && questionList.length === 0 && notifications.length === 0) return null;

  return createPortal(
    <div className="collab-overlays" data-float="" role="region" aria-label={t('collab.approval.region')}>
      {approvalList.map((a) => (
        <ApprovalCard key={a.id} approval={a} />
      ))}
      {questionList.map((q) => (
        <QuestionCard key={q.id} question={q} />
      ))}
      {notifications.map((n) => (
        <NotificationCard key={n.id} notification={n} />
      ))}
    </div>,
    document.body,
  );
}

function ApprovalCard({ approval }: { approval: CollabApproval }) {
  const viewOnly = useStore((s) => s.viewOnly);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const left = useSecondsLeft(approval.expiresAt);
  const reasonKey = `collab.approval.reason.${approval.reason}` as MessageKey;

  const decide = async (decision: 'approve' | 'deny') => {
    setBusy(true);
    setErr('');
    try {
      await answerApproval(approval.id, decision);
    } catch (e) {
      setErr(collabErrorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="collab-card collab-approval-card"
      role="alertdialog"
      aria-label={t('collab.approval.title')}
      data-approval={approval.id}
    >
      <div className="collab-card-head">
        <ShieldAlert />
        <strong>{t('collab.approval.title')}</strong>
        <span className="collab-badge">{t(reasonKey)}</span>
        <span className="collab-left">{left}s</span>
      </div>
      <div className="collab-card-meta">
        {t('collab.approval.binding', {
          session: approval.agentSessionId,
          object: approval.objectId,
          action: approval.action,
        })}
      </div>
      <div className="collab-card-meta">
        <code>
          {approval.nodeId}/{approval.workspaceId}
        </code>
      </div>
      {viewOnly ? (
        <div className="collab-card-meta">{t('collab.viewOnly')}</div>
      ) : (
        <div className="collab-card-actions">
          <button type="button" className="ghost" data-decision="deny" disabled={busy} onClick={() => void decide('deny')}>
            {t('collab.approval.deny')}
          </button>
          <button type="button" className="primary" data-decision="approve" disabled={busy} onClick={() => void decide('approve')}>
            {t('collab.approval.approve')}
          </button>
        </div>
      )}
      {err && <div className="callout error">{err}</div>}
    </div>
  );
}

function QuestionCard({ question }: { question: CollabQuestion }) {
  const viewOnly = useStore((s) => s.viewOnly);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const left = useSecondsLeft(question.expiresAt);

  const submit = async (answer?: string, cancelled = false) => {
    setBusy(true);
    setErr('');
    try {
      await answerQuestion(question.id, cancelled ? { cancelled: true } : { answer });
    } catch (e) {
      setErr(collabErrorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="collab-card collab-question-card" role="dialog" aria-label={t('collab.question.title')} data-question={question.id}>
      <div className="collab-card-head">
        <HelpCircle />
        <strong>{t('collab.question.title')}</strong>
        <span className="collab-left">{left}s</span>
      </div>
      <div className="collab-question-body">{question.question}</div>
      <div className="collab-card-meta">
        <code>{question.agentSessionId}</code> · {question.nodeId}/{question.workspaceId}
      </div>
      {viewOnly ? (
        <div className="collab-card-meta">{t('collab.viewOnly')}</div>
      ) : (
        <>
          {question.options && question.options.length > 0 && (
            <div className="collab-options">
              {question.options.map((opt) => (
                <button key={opt} type="button" disabled={busy} onClick={() => void submit(opt)}>
                  {opt}
                </button>
              ))}
            </div>
          )}
          <form
            className="collab-question-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (text.trim()) void submit(text.trim());
            }}
          >
            <input
              className="input"
              type="text"
              value={text}
              placeholder={t('collab.question.placeholder')}
              aria-label={t('collab.question.placeholder')}
              onChange={(e) => setText(e.target.value)}
            />
            <button type="button" className="ghost" disabled={busy} onClick={() => void submit(undefined, true)}>
              {t('collab.question.dismiss')}
            </button>
            <button type="submit" className="primary" disabled={busy || !text.trim()}>
              {t('collab.question.submit')}
            </button>
          </form>
        </>
      )}
      {err && <div className="callout error">{err}</div>}
    </div>
  );
}

function NotificationCard({ notification }: { notification: CollabNotification }) {
  return (
    <div className={`collab-card collab-notify collab-notify-${notification.level}`} role="status" data-notification={notification.id}>
      <div className="collab-card-head">
        <Bell />
        <strong>{notification.title || notification.sessionId}</strong>
        <button
          type="button"
          className="ghost sm collab-dismiss"
          aria-label={t('collab.notify.dismiss')}
          onClick={() => dismissNotification(notification.id)}
        >
          <X />
        </button>
      </div>
      {notification.body && <div className="collab-notify-body">{notification.body}</div>}
    </div>
  );
}
