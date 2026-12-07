// Whether a chat's agent has its collaboration MCP server, in the chat
// pane's header (the chat plugin draws it through CollabLinkService), and,
// from it, what the agent reaches through the server: the other agents and
// the terminals of the chat's workspace, kept current by the hub's events
// and the page's terminals, each shown in its pane when pressed. Nothing is
// drawn for a chat collaboration has nothing to say of (reach.ts).
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Hand, Handshake, Plug, RefreshCw, SquareTerminal } from 'lucide-react';
import { actions, paneTitle } from '../../actions';
import { AgentIcon } from '../../components/AgentIcon';
import { useAnchoredFloat, shownRect, workspaceRect, type FloatSpot } from '../../components/anchoredFloat';
import { togglePanel } from '../../components/RightBar';
import { confirmDialog } from '../../dialog';
import { t } from '../../i18n';
import { useStore } from '../../state/store';
import { useTerms } from '../../state/terms';
import * as L from '../../term/layout';
import { showToast, Spinner, StatusBadge, useAsyncAction } from '../../ui';
import type { CollabChatIndicatorProps } from '../platform';
import { usePluginOn } from '../registry';
import { collabErrorText, enableChatCollab, giveBackView, loadCollab, useCollab, type CollabSession } from './api';
import { agentName, agentTitle, showAgent, STATE_STATUS, stateText } from './agents';
import { COLLAB_PLUGIN } from './constants';
import { linkText, MCP_STATUS, reachableAgents, reasonText, shownLink, workspaceOfPane, workspaceTerminals, type ShownLink } from './reach';

export function ChatMcpIndicator({ m, chat, pane }: CollabChatIndicatorProps) {
  const on = usePluginOn(COLLAB_PLUGIN);
  const sessions = useCollab((s) => s.sessions);
  const workspaces = useCollab((s) => s.workspaces);
  const layout = useTerms((s) => s.machines[m]?.layout);
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);

  const session = sessions.find((x) => x.sessionId === chat && x.nodeId === m);
  const workspace = session?.workspaceId ?? workspaceOfPane(layout, pane);
  const link = on ? shownLink(sessions, workspaces, m, chat, workspaceOfPane(layout, pane)) : undefined;
  if (!link) return null;

  const label = linkText(link.status);
  const why = reasonText(link);
  return (
    <>
      <button
        ref={button}
        type="button"
        className="collab-mcp"
        data-collab-mcp={link.status}
        tabIndex={-1}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={why ? `${label} — ${why}` : label}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setOpen((v) => !v)}
      >
        <StatusBadge status={MCP_STATUS[link.status]}>
          <Handshake aria-hidden />
          <span className="collab-mcp-label">{label}</span>
        </StatusBadge>
      </button>
      {open && (
        <ReachPopover
          anchor={button}
          m={m}
          chat={chat}
          pane={pane}
          link={link}
          session={session}
          workspace={workspace}
          sessions={sessions}
          layout={layout}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

/** The link in full, and what the agent reaches: closed by Escape, a press
 * outside it, or showing one of its rows. */
function ReachPopover({
  anchor,
  m,
  chat,
  pane,
  link,
  session,
  workspace,
  sessions,
  layout,
  onClose,
}: {
  anchor: React.RefObject<HTMLButtonElement | null>;
  m: string;
  chat: string;
  pane: string;
  link: ShownLink;
  session: CollabSession | undefined;
  workspace: string | undefined;
  sessions: readonly CollabSession[];
  layout: L.Layout | undefined;
  onClose(): void;
}) {
  const records = useTerms((s) => s.machines[m]?.terminals);
  const loading = useCollab((s) => s.loading);
  const box = useRef<HTMLDivElement | null>(null);
  const float = useAnchoredFloat((): FloatSpot => {
    const rect = shownRect(anchor.current);
    return rect ? { rect, side: 'below', align: 'end' } : { rect: workspaceRect(), side: 'inside-bottom', align: 'end' };
  });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing) return;
      e.stopPropagation();
      onClose();
    };
    const onDown = (e: PointerEvent) => {
      const at = e.target as Node | null;
      if (at && (box.current?.contains(at) || anchor.current?.contains(at))) return;
      onClose();
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('pointerdown', onDown, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('pointerdown', onDown, true);
    };
  }, [anchor, onClose]);

  const why = reasonText(link);
  const reaches = link.status === 'injected' || link.status === 'pending';
  const agents = workspace ? reachableAgents(sessions, m, workspace, session?.sessionId) : [];
  const terminals = workspace ? workspaceTerminals(layout, workspace) : [];
  const cross = session?.effectivePermissions.crossWorkspace;
  const title = t('collab.mcp.title');

  return createPortal(
    <div
      ref={(el) => {
        box.current = el;
        float.ref(el);
      }}
      className="collab-reach"
      data-float=""
      data-collab-reach=""
      style={float.style}
      role="dialog"
      aria-modal="false"
      aria-label={title}
      onContextMenu={(e) => e.stopPropagation()}
    >
      <div className="collab-reach-head">
        <span className="collab-reach-title">{title}</span>
        <StatusBadge status={MCP_STATUS[link.status]}>{linkText(link.status)}</StatusBadge>
        <button
          type="button"
          className="icon sm"
          data-action="recheck"
          title={t('collab.mcp.recheck')}
          aria-label={t('collab.mcp.recheck')}
          aria-busy={loading}
          disabled={loading}
          onClick={() => void loadCollab()}
        >
          {loading ? <Spinner /> : <RefreshCw />}
        </button>
      </div>
      {why && <p className="collab-reach-why">{why}</p>}
      {link.status === 'none' && workspace && (
        <EnableCollab m={m} chat={chat} pane={pane} workspace={workspace} layout={layout} records={records} onDone={onClose} />
      )}
      {reaches && (
        <>
          <p className="collab-reach-hint">{t(link.status === 'injected' ? 'collab.mcp.reachHint' : 'collab.mcp.reachPendingHint')}</p>
          <div className="collab-reach-group">{t('collab.mcp.agents', { n: agents.length })}</div>
          {agents.length === 0 ? (
            <p className="collab-reach-empty">{t('collab.mcp.noAgents')}</p>
          ) : (
            <ul className="collab-reach-list">
              {agents.map((a) => {
                const state = a.state ?? 'unknown';
                return (
                  <li key={a.sessionId}>
                    <button
                      type="button"
                      data-reach-agent={a.sessionId}
                      disabled={!a.chat || state === 'gone'}
                      onClick={() => {
                        onClose();
                        void showAgent(a);
                      }}
                    >
                      <AgentIcon kind={a.agentKind} className="collab-agent-icon" />
                      <span className="ellipsis">{agentName(a)}</span>
                      <StatusBadge status={STATE_STATUS[state] ?? 'unavailable'}>{stateText(state)}</StatusBadge>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          <div className="collab-reach-group">{t('collab.mcp.terminals', { n: terminals.length })}</div>
          {terminals.length === 0 ? (
            <p className="collab-reach-empty">{t('collab.mcp.noTerminals')}</p>
          ) : (
            <ul className="collab-reach-list">
              {terminals.map((key) => (
                <li key={key}>
                  <button
                    type="button"
                    data-reach-terminal={key}
                    onClick={() => {
                      onClose();
                      actions.focusPane(m, key);
                    }}
                  >
                    <SquareTerminal aria-hidden />
                    <span className="ellipsis">{paneTitle(m, layout ? L.findLeaf(layout, key) : null, key, records)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {cross && <p className="collab-reach-hint">{t(`collab.mcp.cross.${cross}`)}</p>}
        </>
      )}
      <div className="collab-reach-foot">
        <button
          type="button"
          className="sm"
          data-action="panel"
          onClick={() => {
            onClose();
            if (useStore.getState().panel !== COLLAB_PLUGIN) togglePanel(COLLAB_PLUGIN);
          }}
        >
          {t('collab.mcp.openPanel')}
        </button>
      </div>
    </div>,
    document.body,
  );
}

/** Lets a chat made before its workspace's Collaboration MCP was on
 * collaborate (docs/features/47-agent-collab.md): its agent starts again
 * with the collaboration server, its conversation taken up again, after a
 * question that names the chat and says that a turn it runs stops; a
 * closed chat gets the server at its next start. A viewer is told who may.
 * The question's dialog closes the popover: what came of it is a toast. */
function EnableCollab({
  m,
  chat,
  pane,
  workspace,
  layout,
  records,
  onDone,
}: {
  m: string;
  chat: string;
  pane: string;
  workspace: string;
  layout: L.Layout | undefined;
  records: Parameters<typeof paneTitle>[3];
  onDone(): void;
}) {
  const viewOnly = useStore((s) => s.viewOnly);
  const leaf = layout ? L.findLeaf(layout, pane) : null;
  const view = leaf && L.isPluginLeaf(leaf) ? leaf.view : undefined;
  const kind = typeof view?.agent === 'string' ? view.agent : '';
  const agent = kind ? agentTitle(kind) : t('collab.mcp.enableAgent');
  const title = paneTitle(m, leaf, pane, records);
  const [enable, state] = useAsyncAction(async () => {
    const ok = await confirmDialog({
      title: t('collab.mcp.enableTitle', { name: title }),
      message: t('collab.mcp.enableMessage', { agent }),
      confirm: t('collab.mcp.enableConfirm'),
      danger: true,
    });
    if (!ok) return;
    try {
      const { restarted } = await enableChatCollab(m, chat, workspace);
      showToast(t(restarted ? 'collab.mcp.enabledRestarted' : 'collab.mcp.enabledNextStart', { name: title, agent }));
      onDone();
      void loadCollab();
    } catch (e) {
      showToast(collabErrorText(e), 'error');
    }
  }, collabErrorText);
  if (viewOnly) return <p className="collab-reach-hint">{t('collab.mcp.enableViewOnly')}</p>;
  return (
    <div className="collab-reach-foot">
      <button type="button" className="sm primary" data-action="enable-collab" disabled={state.busy} onClick={() => void enable()}>
        {state.busy ? <Spinner /> : <Plug aria-hidden />} {t('collab.mcp.enable')}
      </button>
    </div>
  );
}

/** Toolbar button rendered in a browser pane whose page the user took over,
 * handing control back to agents without switching to the Collaboration panel. */
export function BrowserTakeoverButton({ viewId }: { viewId: string }) {
  const on = usePluginOn(COLLAB_PLUGIN);
  const taken = useCollab((s) => Boolean(s.takeovers[viewId]));
  const viewOnly = useStore((s) => s.viewOnly);
  const [giveBack, state] = useAsyncAction(async () => {
    try {
      await giveBackView(viewId);
    } catch (e) {
      showToast(collabErrorText(e), 'error');
    }
  }, collabErrorText);
  if (!on || !taken || viewOnly) return null;
  return (
    <button
      type="button"
      className="sm collab-takeover-btn"
      data-collab-give-back={viewId}
      title={t('collab.takeover.giveBack')}
      aria-label={t('collab.takeover.giveBack')}
      disabled={state.busy}
      onClick={() => void giveBack()}
    >
      {state.busy ? <Spinner /> : <Hand aria-hidden />}
      <span>{t('collab.takeover.giveBackShort')}</span>
    </button>
  );
}
