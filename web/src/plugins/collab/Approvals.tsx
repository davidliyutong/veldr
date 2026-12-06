// Live approval dialogs, ask_user prompts, notify_user toasts, and the
// browser views the user took over from agents (to give back) for Agent
// Collaboration.
// Mounted as a status item portal overlay on every page, drawn as the
// vault's approval prompts are: a card with a bar of the accent (of the
// level, for a notification).
import { useEffect, useState, type ComponentProps, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Bell, Hand, MessageCircleQuestion, ShieldAlert, X } from 'lucide-react';
import { duration } from '../../components/TransferPanel';
import { hasMessage, t } from '../../i18n';
import { useSecondTick } from '../../lib/scheduler';
import { useStore } from '../../state/store';
import { terms } from '../../state/terms';
import * as L from '../../term/layout';
import {
  answerApproval,
  answerQuestion,
  collabErrorText,
  dismissNotification,
  giveBackView,
  keepView,
  loadCollab,
  useCollab,
  type CollabApproval,
  type CollabNotification,
  type CollabQuestion,
  type CollabTakeover,
} from './api';
import { BROWSER_ACT, Decision } from './constants';
import './collab.css';

/** The seconds until expiresAt, counted down. */
function useSecondsLeft(expiresAt: number): number {
  const now = useSecondTick(Number.isFinite(expiresAt));
  return Number.isFinite(expiresAt) ? Math.max(0, Math.round((expiresAt - now) / 1000)) : 0;
}

/** Why an agent asks: its reason's text (the reasons the hub gives,
 * ApprovalReason), or one naming a reason of a newer hub. */
export function reasonText(reason: string): string {
  const k = `collab.approval.reason.${reason}`;
  return hasMessage(k) ? t(k) : t('collab.approval.reason.other', { reason });
}

/** What an agent asks to do: its action's text (an MCP tool of
 * backend/features/collab/mcp.ts, a browser automation's as
 * browser_act:<action>), or one naming an action of a newer hub. */
export function actionText(action: string): string {
  const [tool, sub] = action.split(':', 2) as [string, string | undefined];
  if (tool === BROWSER_ACT && sub) {
    const k = `collab.approval.browser.${sub}`;
    return t('collab.approval.action.browser_act', { action: hasMessage(k) ? t(k) : sub });
  }
  const k = `collab.approval.action.${action}`;
  return hasMessage(k) ? t(k) : t('collab.approval.action.other', { action });
}

/** A prompt's card; className: its level's, for a notification. */
const Prompt = ({ className, ...p }: ComponentProps<'div'>) => (
  <div {...p} className={className ? `collab-prompt ${className}` : 'collab-prompt'} />
);

/** A prompt's head: its icon and title, then what ends it (the time it has
 * left, a dismiss button). */
function PromptHead({ icon, title, children }: { icon: ReactNode; title: string; children?: ReactNode }) {
  return (
    <div className="collab-prompt-head">
      {icon}
      <strong className="collab-prompt-title">{title}</strong>
      {children}
    </div>
  );
}

/** The time a prompt has left, counted down. */
function TimeLeft({ expiresAt }: { expiresAt: number }) {
  const left = duration(useSecondsLeft(expiresAt) * 1000);
  return (
    <span className="collab-prompt-left" title={t('collab.prompt.left', { time: left })}>
      {left}
    </span>
  );
}

/** What a prompt asks or says. */
const PromptText = ({ children }: { children: ReactNode }) => <div className="collab-prompt-text">{children}</div>;

/** A line of a prompt about where it comes from, in the dim text. */
const PromptMeta = ({ children }: { children: ReactNode }) => <div className="collab-prompt-meta">{children}</div>;

/** The workspace a prompt comes from: its machine's id and its own. */
const Where = ({ node, workspace }: { node: string; workspace: string }) => (
  <code>
    {node}/{workspace}
  </code>
);

/** A prompt's answers; a viewer, who cannot answer, is told so instead. */
function PromptAnswers({ children }: { children: ReactNode }) {
  const viewOnly = useStore((s) => s.viewOnly);
  return viewOnly ? <PromptMeta>{t('collab.viewOnly')}</PromptMeta> : <>{children}</>;
}

/** A prompt's buttons, at the end. */
const PromptActions = ({ children }: { children: ReactNode }) => <div className="collab-prompt-actions">{children}</div>;

/** Why the last answer failed. */
const PromptError = ({ text }: { text: string }) => (text ? <div className="callout error">{text}</div> : null);

/** Sends an answer: busy while it is sent, the failure's text after. */
function useAnswer() {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const send = async (fn: () => Promise<void>) => {
    setBusy(true);
    setErr('');
    try {
      await fn();
    } catch (e) {
      setErr(collabErrorText(e));
    } finally {
      setBusy(false);
    }
  };
  return { busy, err, send };
}

export function CollabOverlays() {
  const approvals = useCollab((s) => s.approvals);
  const questions = useCollab((s) => s.questions);
  const notifications = useCollab((s) => s.notifications);
  const takeovers = useCollab((s) => s.takeovers);
  const connected = useStore((s) => s.connected);

  useEffect(() => {
    if (connected) void loadCollab();
  }, [connected]);

  const approvalList = Object.values(approvals).sort((a, b) => a.createdAt - b.createdAt);
  const questionList = Object.values(questions).sort((a, b) => a.createdAt - b.createdAt);

  const takeoverList = Object.values(takeovers).sort((a, b) => a.at - b.at);

  if (approvalList.length === 0 && questionList.length === 0 && notifications.length === 0 && takeoverList.length === 0) return null;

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
      {takeoverList.map((v) => (
        <TakeoverCard key={v.viewId} takeover={v} />
      ))}
    </div>,
    document.body,
  );
}

function ApprovalCard({ approval }: { approval: CollabApproval }) {
  const { busy, err, send } = useAnswer();
  const decide = (decision: Decision) => void send(() => answerApproval(approval.id, decision));

  return (
    <Prompt role="alertdialog" aria-label={t('collab.approval.title')} data-approval={approval.id}>
      <PromptHead icon={<ShieldAlert />} title={t('collab.approval.title')}>
        <TimeLeft expiresAt={approval.expiresAt} />
      </PromptHead>
      <PromptText>{reasonText(approval.reason)}</PromptText>
      <PromptMeta>
        {t('collab.approval.binding', {
          session: approval.agentSessionId,
          object: approval.objectId,
          action: actionText(approval.action),
        })}
      </PromptMeta>
      <PromptMeta>
        <Where node={approval.nodeId} workspace={approval.workspaceId} />
      </PromptMeta>
      <PromptAnswers>
        <PromptActions>
          <button type="button" className="ghost" data-decision={Decision.Deny} disabled={busy} onClick={() => decide(Decision.Deny)}>
            {t('collab.approval.deny')}
          </button>
          <button
            type="button"
            className="primary"
            data-decision={Decision.Approve}
            disabled={busy}
            onClick={() => decide(Decision.Approve)}
          >
            {t('collab.approval.approve')}
          </button>
        </PromptActions>
      </PromptAnswers>
      <PromptError text={err} />
    </Prompt>
  );
}

function QuestionCard({ question }: { question: CollabQuestion }) {
  const [text, setText] = useState('');
  const { busy, err, send } = useAnswer();
  const submit = (input: { answer?: string; cancelled?: boolean }) => void send(() => answerQuestion(question.id, input));

  return (
    <Prompt role="dialog" aria-label={t('collab.question.title')} data-question={question.id}>
      <PromptHead icon={<MessageCircleQuestion />} title={t('collab.question.title')}>
        <TimeLeft expiresAt={question.expiresAt} />
      </PromptHead>
      <PromptText>{question.question}</PromptText>
      <PromptMeta>
        <code>{question.agentSessionId}</code> · <Where node={question.nodeId} workspace={question.workspaceId} />
      </PromptMeta>
      <PromptAnswers>
        {question.options && question.options.length > 0 && (
          <div className="collab-prompt-options">
            {question.options.map((opt) => (
              <button key={opt} type="button" className="sm" disabled={busy} onClick={() => submit({ answer: opt })}>
                {opt}
              </button>
            ))}
          </div>
        )}
        <form
          className="collab-prompt-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (text.trim()) submit({ answer: text.trim() });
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
          <PromptActions>
            <button type="button" className="ghost" disabled={busy} onClick={() => submit({ cancelled: true })}>
              {t('collab.question.dismiss')}
            </button>
            <button type="submit" className="primary" disabled={busy || !text.trim()}>
              {t('collab.question.submit')}
            </button>
          </PromptActions>
        </form>
      </PromptAnswers>
      <PromptError text={err} />
    </Prompt>
  );
}

function NotificationCard({ notification }: { notification: CollabNotification }) {
  return (
    <Prompt className={`collab-notify-${notification.level}`} role="status" data-notification={notification.id}>
      <PromptHead icon={<Bell />} title={notification.title || notification.sessionId}>
        <button
          type="button"
          className="icon sm collab-dismiss"
          title={t('collab.notify.dismiss')}
          aria-label={t('collab.notify.dismiss')}
          onClick={() => dismissNotification(notification.id)}
        >
          <X />
        </button>
      </PromptHead>
      {notification.body && <PromptText>{notification.body}</PromptText>}
    </Prompt>
  );
}

/** What names a browser view: its page's address as its pane (`view:<pane
 * id>` of machine m's layout, a view `<m>|<pane id>`) shows it, else its id. */
function pageOf(viewId: string): string {
  const [m, pane] = viewId.split('|', 2);
  const layout = m && pane ? terms.layout(m) : undefined;
  const leaf = layout ? L.findLeaf(layout, L.viewKey(pane!)) : null;
  const view = leaf && 'view' in leaf ? (leaf.view as Record<string, unknown>) : undefined;
  return typeof view?.url === 'string' && view.url ? view.url : viewId;
}

/** A browser view the user took over: agents drive it no more until the
 * user gives it back (or keeps it, and the card goes). */
function TakeoverCard({ takeover }: { takeover: CollabTakeover }) {
  const { busy, err, send } = useAnswer();
  return (
    <Prompt role="status" aria-label={t('collab.takeover.title')} data-takeover={takeover.viewId}>
      <PromptHead icon={<Hand />} title={t('collab.takeover.title')} />
      <PromptText>{t('collab.takeover.text')}</PromptText>
      <PromptMeta>
        <code>{pageOf(takeover.viewId)}</code>
      </PromptMeta>
      <PromptAnswers>
        <PromptActions>
          <button type="button" className="ghost" data-action="keep" disabled={busy} onClick={() => keepView(takeover.viewId)}>
            {t('collab.takeover.keep')}
          </button>
          <button
            type="button"
            className="primary"
            data-action="give-back"
            disabled={busy}
            onClick={() => void send(() => giveBackView(takeover.viewId))}
          >
            {t('collab.takeover.giveBack')}
          </button>
        </PromptActions>
      </PromptAnswers>
      <PromptError text={err} />
    </Prompt>
  );
}
