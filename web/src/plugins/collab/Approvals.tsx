// Live approval requests, ask_user prompts, notify_user notifications, and
// the browser views the user took over from agents (to give back) for
// Agent Collaboration: request cards of the kit (RequestCard) in the
// window's notification area, above its toasts, with the vault's requests.
// Mounted as a plugin overlay on every page.
import { useEffect, useState } from 'react';
import { Bell, Eye, Hand, MessageCircleQuestion, ShieldAlert } from 'lucide-react';
import { actions } from '../../actions';
import { AgentIcon } from '../../components/AgentIcon';
import { hasMessage, t } from '../../i18n';
import { useStore } from '../../state/store';
import { terms, useTerms } from '../../state/terms';
import * as L from '../../workbench/layout';
import { IconButton, RequestCard, RequestStack, Truncate, undoToast, type RequestTone } from '../../ui';
import {
  answerApproval,
  answerQuestion,
  collabErrorText,
  dismissAllNotifications,
  dismissNotification,
  giveBackView,
  keepView,
  loadCollab,
  restoreNotifications,
  useCollab,
  type CollabApproval,
  type CollabNotification,
  type CollabQuestion,
  type CollabSession,
  type CollabTakeover,
} from './api';
import { agentName, agentTitle, hasWorkspace, Link, shownChat, showAgent, showWorkspace, viewPane, Where } from './agents';
import { BROWSER_ACT, Decision } from './constants';
import './collab.css';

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

/** The agent session a prompt comes from, as this page knows it. */
const useSession = (id: string): CollabSession | undefined => useCollab((s) => s.sessions.find((x) => x.sessionId === id));

/** Who asks and from where: the agent by its name and kind (its chat shown
 * when pressed), and its machine and workspace by their names (the
 * workspace shown when pressed). */
function FromAgent({ sessionId, node, workspace }: { sessionId: string; node: string; workspace: string }) {
  const s = useSession(sessionId);
  // Followed, so that a workspace this page reads later becomes a link.
  useTerms((st) => st.machines[node]?.layout);
  return (
    <div>
      <span className="collab-prompt-agent" data-prompt-agent={sessionId}>
        {s && <AgentIcon kind={s.agentKind} className="collab-agent-icon" title={agentTitle(s.agentKind)} />}
        <Link onShow={s && shownChat(s) ? () => void showAgent(s) : undefined} title={sessionId} data-link="agent">
          {s ? agentName(s) : sessionId}
        </Link>
      </span>
      {' · '}
      <Link onShow={hasWorkspace(node, workspace) ? () => showWorkspace(node, workspace) : undefined} data-link="workspace">
        <Where node={node} workspace={workspace} />
      </Link>
    </div>
  );
}

/** Shows the chat of the agent a prompt comes from, when it has one. */
function ShowAgentButton({ sessionId }: { sessionId: string }) {
  const s = useSession(sessionId);
  if (!s || !shownChat(s)) return null;
  return <IconButton icon={Eye} label={t('collab.agents.show')} onPress={() => void showAgent(s)} data-action="show-agent" />;
}

/** Why this page cannot answer: a viewer is told so instead. */
const useNoAnswer = (): string | undefined => (useStore((s) => s.viewOnly) ? t('collab.viewOnly') : undefined);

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

  // A view kept on this page has no card: the panel offers to give it back.
  const takeoverList = Object.values(takeovers)
    .filter((v) => !v.kept)
    .sort((a, b) => a.at - b.at);

  if (approvalList.length === 0 && questionList.length === 0 && notifications.length === 0 && takeoverList.length === 0) return null;

  return (
    <RequestStack label={t('collab.approval.region')} data-requests="collab">
      {approvalList.map((a) => (
        <ApprovalCard key={a.id} approval={a} />
      ))}
      {questionList.map((q) => (
        <QuestionCard key={q.id} question={q} />
      ))}
      {notifications.length > 1 && (
        <div className="collab-overlays-bar">
          <button
            type="button"
            className="sm ghost"
            data-action="dismiss-all"
            onClick={() => {
              // Put back from the toast: nothing is lost.
              const gone = dismissAllNotifications();
              undoToast(t('collab.notify.dismissedAll', { n: gone.length }), () => restoreNotifications(gone));
            }}
          >
            {t('collab.notify.dismissAll', { n: notifications.length })}
          </button>
        </div>
      )}
      {notifications.map((n) => (
        <NotificationCard key={n.id} notification={n} />
      ))}
      {takeoverList.map((v) => (
        <TakeoverCard key={v.viewId} takeover={v} />
      ))}
    </RequestStack>
  );
}

function ApprovalCard({ approval }: { approval: CollabApproval }) {
  const { busy, err, send } = useAnswer();
  const decide = (decision: Decision) => void send(() => answerApproval(approval.id, decision));
  return (
    <RequestCard
      icon={ShieldAlert}
      title={t('collab.approval.title')}
      head={<ShowAgentButton sessionId={approval.agentSessionId} />}
      deadline={approval.expiresAt}
      source={
        <>
          <FromAgent sessionId={approval.agentSessionId} node={approval.nodeId} workspace={approval.workspaceId} />
          <div>{t('collab.approval.binding', { object: approval.objectId, action: actionText(approval.action) })}</div>
        </>
      }
      deny={{ label: t('collab.approval.deny'), onPress: () => decide(Decision.Deny), 'data-decision': Decision.Deny }}
      allow={{ label: t('collab.approval.approve'), onPress: () => decide(Decision.Approve), 'data-decision': Decision.Approve }}
      noAnswer={useNoAnswer()}
      busy={busy}
      error={err}
      history={{ key: `collab:${approval.id}`, text: reasonText(approval.reason) }}
      data-approval={approval.id}
    >
      {reasonText(approval.reason)}
    </RequestCard>
  );
}

function QuestionCard({ question }: { question: CollabQuestion }) {
  const [text, setText] = useState('');
  const { busy, err, send } = useAnswer();
  const submit = (input: { answer?: string; cancelled?: boolean }) => void send(() => answerQuestion(question.id, input));
  const options = question.options ?? [];
  return (
    <RequestCard
      role="dialog"
      icon={MessageCircleQuestion}
      title={t('collab.question.title')}
      head={<ShowAgentButton sessionId={question.agentSessionId} />}
      deadline={question.expiresAt}
      source={<FromAgent sessionId={question.agentSessionId} node={question.nodeId} workspace={question.workspaceId} />}
      field={
        <>
          {/* One under another, never wrapped: a long one is cut, whole in its hint. */}
          {options.length > 0 && (
            <div className="collab-prompt-options">
              {options.map((opt) => (
                <button key={opt} type="button" className="sm" disabled={busy} onClick={() => submit({ answer: opt })}>
                  <Truncate text={opt} />
                </button>
              ))}
            </div>
          )}
          <input
            className="input"
            type="text"
            value={text}
            placeholder={t('collab.question.placeholder')}
            aria-label={t('collab.question.placeholder')}
            onChange={(e) => setText(e.target.value)}
          />
        </>
      }
      deny={{ label: t('collab.question.dismiss'), onPress: () => submit({ cancelled: true }) }}
      allow={{ label: t('collab.question.submit'), onPress: () => submit({ answer: text.trim() }), disabled: !text.trim() }}
      noAnswer={useNoAnswer()}
      busy={busy}
      error={err}
      history={{ key: `collab:${question.id}`, text: question.question }}
      data-question={question.id}
    >
      {question.question}
    </RequestCard>
  );
}

/** A notification's level, as a card's tone. */
const LEVEL_TONE: Record<string, RequestTone> = { info: 'neutral', warn: 'warning', error: 'danger' };

function NotificationCard({ notification }: { notification: CollabNotification }) {
  const s = useSession(notification.sessionId);
  return (
    <RequestCard
      role="status"
      tone={LEVEL_TONE[notification.level] ?? 'neutral'}
      icon={Bell}
      title={notification.title || (s ? agentName(s) : notification.sessionId)}
      head={<ShowAgentButton sessionId={notification.sessionId} />}
      onDismiss={() => dismissNotification(notification.id)}
      dismissLabel={t('collab.notify.dismiss')}
      source={<FromAgent sessionId={notification.sessionId} node={notification.nodeId} workspace={notification.workspaceId} />}
      data-notification={notification.id}
    >
      {notification.body || undefined}
    </RequestCard>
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

/** The page of a browser view, shown in its pane when pressed (a view of
 * no pane of this page's layout is its address only). */
export function PageLink({ viewId }: { viewId: string }) {
  const at = viewPane(viewId);
  // Followed, so that the pane this page places later becomes a link.
  const layout = useTerms((s) => (at ? s.machines[at.node]?.layout : undefined));
  const shown = !!at && !!layout && !!L.findLeaf(layout, at.pane);
  return (
    <Link onShow={shown ? () => actions.focusPane(at!.node, at!.pane) : undefined} data-link="page">
      <code>{pageOf(viewId)}</code>
    </Link>
  );
}

/** A browser view the user took over: agents drive it no more until the
 * user gives it back (or keeps it, and the card goes: the panel still
 * offers to give it back). */
function TakeoverCard({ takeover }: { takeover: CollabTakeover }) {
  const { busy, err, send } = useAnswer();
  return (
    <RequestCard
      role="status"
      icon={Hand}
      title={t('collab.takeover.title')}
      source={
        <div>
          <PageLink viewId={takeover.viewId} />
        </div>
      }
      deny={{ label: t('collab.takeover.keep'), onPress: () => keepView(takeover.viewId), 'data-action': 'keep' }}
      allow={{
        label: t('collab.takeover.giveBack'),
        onPress: () => void send(() => giveBackView(takeover.viewId)),
        'data-action': 'give-back',
      }}
      noAnswer={useNoAnswer()}
      busy={busy}
      error={err}
      data-takeover={takeover.viewId}
    >
      {t('collab.takeover.text')}
    </RequestCard>
  );
}
