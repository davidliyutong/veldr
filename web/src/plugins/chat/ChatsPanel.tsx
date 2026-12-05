// The right sidebar's Chats panel: the chats of the machine shown, those
// that need the user first (blocked, then done), then those working, then
// the others, the latest first; a click shows the chat (its pane, else a
// new tab), and each can be closed or archived. Archived chats are listed
// apart, folded, below them: each can be restored (also by showing it) or
// deleted. A new chat starts from the panel's header (ChatsActions). Below the chats, the agents'
// earlier sessions of the focused pane's directory, which open as chats
// (Sessions.tsx).
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Archive, ArchiveRestore, ChevronDown, ChevronRight, CirclePower, MessagesSquare, MonitorOff, Trash2 } from 'lucide-react';
import { relativeTime } from '../../conversation/format';
import { locale, t } from '../../i18n';
import { shortPath, statusRank, type AgentStatus } from '../../lib/machine';
import { useStore } from '../../state/store';
import { EmptyState, List, ListRow, StatusBadge } from '../../ui';
import { agentName, archiveChat, closeChat, deleteChat, kindIcon, openChat, restartHost, restoreChat } from './ops';
import { CHAT_STATUSES, type ChatState } from './protocol';
import { PastSessions } from './Sessions';
import { follow, hostBusy, loadAgents, useChats } from './state';
import { watchHosts } from './hostReminder';
import { stateLabel, stateStatus } from './ChatHeader';

/** How many chats the panel lists at first, and how many more each
 * "Show more" adds. */
export const SHOWN_CHATS = 50;

const rank = (st: ChatState): number =>
  (CHAT_STATUSES as readonly string[]).includes(st.status) ? statusRank[st.status as AgentStatus] : 0;

/** A machine's chats in the panel's order: blocked, done, working, then
 * the rest; the latest first within each. */
export function panelOrder(list: readonly ChatState[]): ChatState[] {
  const attention = (st: ChatState) => (st.status === 'blocked' || st.status === 'done' || st.status === 'working' ? rank(st) : 0);
  return [...list].sort((a, b) => attention(b) - attention(a) || b.updated.localeCompare(a.updated));
}

const EMPTY: Record<string, ChatState> = {};

export function ChatsPanel() {
  const m = useStore((s) => s.machineId);
  const ready = useStore((s) => (m ? s.machines[m]?.status === 'ready' : false));
  const viewOnly = useStore((s) => s.viewOnly);
  const home = useStore((s) => (m ? s.machines[m]?.info?.home : undefined));
  const states = useChats((s) => (m ? (s.states[m] ?? EMPTY) : EMPTY));
  const known = useChats((s) => (m ? !!s.full[m] : false));
  useChats((s) => (m ? s.agents[m] : undefined));
  const host = useChats((s) => (m ? s.hosts?.[m] : undefined));
  const busy = useChats((s) => (m ? hostBusy(s, m) : false));
  const [shown, setShown] = useState(SHOWN_CHATS);
  const [showArchived, setShowArchived] = useState(false);
  const [shownArchived, setShownArchived] = useState(SHOWN_CHATS);
  useEffect(() => {
    watchHosts();
    return follow();
  }, []);
  useEffect(() => {
    setShown(SHOWN_CHATS);
    setShownArchived(SHOWN_CHATS);
    if (m && ready) void loadAgents(m);
  }, [m, ready]);
  const list = useMemo(() => panelOrder(Object.values(states).filter((st) => !st.archived)), [states]);
  const archived = useMemo(
    () =>
      Object.values(states)
        .filter((st) => st.archived)
        .sort((a, b) => b.updated.localeCompare(a.updated)),
    [states],
  );
  if (!m) return <EmptyState icon={<MessagesSquare />}>{t('chat.panel.noMachine')}</EmptyState>;

  const now = Date.now();

  return (
    <div className="chat-panel">
      {!ready && <EmptyState icon={<MonitorOff />}>{t('chat.panel.offline')}</EmptyState>}
      {ready && host?.outdated && (
        <div className="chat-host-outdated small" role="status">
          <span>{t('chat.host.outdatedBanner', { version: host.version })}</span>
          {!viewOnly && (
            <button
              type="button"
              className="sm"
              disabled={busy}
              title={busy ? t('chat.host.busyHint') : undefined}
              onClick={() => void restartHost(m)}
            >
              {t('chat.host.restart')}
            </button>
          )}
        </div>
      )}
      {ready && known && !list.length && !archived.length && <EmptyState icon={<MessagesSquare />}>{t('chat.panel.none')}</EmptyState>}
      {list.length > 0 && (
        <>
          <List flush label={t('chat.panel.chats')} className="chat-rows">
            {list.slice(0, shown).map((st) => (
              <ChatRow key={st.id} m={m} st={st} home={home} now={now} viewOnly={viewOnly} />
            ))}
          </List>
          {list.length > shown && (
            <button type="button" className="ghost sm chat-more" onClick={() => setShown((n) => n + SHOWN_CHATS)}>
              {t('chat.panel.more', { n: list.length - shown })}
            </button>
          )}
        </>
      )}
      {archived.length > 0 && (
        <div className="chat-archived">
          <button
            type="button"
            className="ghost sm chat-archived-toggle"
            aria-expanded={showArchived}
            onClick={() => setShowArchived((v) => !v)}
          >
            {showArchived ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}
            <span>{t('chat.panel.archived', { n: archived.length })}</span>
          </button>
          {showArchived && (
            <>
              <List flush label={t('chat.panel.archivedList')} className="chat-rows">
                {archived.slice(0, shownArchived).map((st) => (
                  <ChatRow key={st.id} m={m} st={st} home={home} now={now} viewOnly={viewOnly} />
                ))}
              </List>
              {archived.length > shownArchived && (
                <button type="button" className="ghost sm chat-more" onClick={() => setShownArchived((n) => n + SHOWN_CHATS)}>
                  {t('chat.panel.more', { n: archived.length - shownArchived })}
                </button>
              )}
            </>
          )}
        </div>
      )}
      {ready && <PastSessions m={m} />}
    </div>
  );
}

function ChatRow({ m, st, home, now, viewOnly }: { m: string; st: ChatState; home?: string; now: number; viewOnly: boolean }) {
  const agent = agentName(st.kind);
  const Icon = kindIcon(st.kind);
  const updated = Date.parse(st.updated);
  const when = Number.isFinite(updated) ? relativeTime(updated / 1000, now, locale) : '';
  const status = (CHAT_STATUSES as readonly string[]).includes(st.status) ? st.status : 'idle';
  const label = stateLabel(st.state);
  const title = st.title || agent;
  const action = (label: string, named: string, icon: ReactNode, run: () => void, danger = false) => (
    <button type="button" className={danger ? 'icon sm danger' : 'icon sm'} aria-label={named} title={label} onClick={run}>
      {icon}
    </button>
  );
  return (
    <ListRow
      data-chat={st.id}
      data-status={status}
      data-state={st.state}
      hoverActions
      icon={<span className={`dot dot-${status}`} aria-hidden />}
      title={title}
      meta={
        <>
          <Icon className="chat-row-icon" aria-hidden />
          {[agent, shortPath(st.cwd, home), when].filter(Boolean).join(' · ')}
        </>
      }
      badge={
        label && st.state !== 'idle' && st.state !== 'working' ? (
          <StatusBadge status={stateStatus(st.state)}>{label}</StatusBadge>
        ) : undefined
      }
      onOpen={() => void openChat(m, st.id, st.kind)}
      openProps={{ title: [title, st.cwd, label].filter(Boolean).join(' · ') }}
      actions={
        viewOnly ? undefined : st.archived ? (
          <>
            {action(t('chat.restore'), t('chat.restoreNamed', { title }), <ArchiveRestore />, () => void restoreChat(m, st.id))}
            {action(t('chat.delete'), t('chat.deleteNamed', { title }), <Trash2 />, () => void deleteChat(m, st.id), true)}
          </>
        ) : (
          <>
            {st.state !== 'closed' &&
              action(t('chat.close'), t('chat.closeNamed', { title }), <CirclePower />, () => void closeChat(m, st.id))}
            {action(t('chat.archive'), t('chat.archiveNamed', { title }), <Archive />, () => void archiveChat(m, st.id))}
          </>
        )
      }
    />
  );
}
