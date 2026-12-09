// The right sidebar's Chats panel: the chats of the machine shown, those
// that need the user first (blocked, then done), then those working, then
// the others, the latest first; a click shows the chat (its pane, else a
// new tab), and each can be closed or archived. Archived chats are listed
// apart, folded, below them: each can be restored (also by showing it) or
// deleted. Chats of a list are selected together with ⌘/Ctrl- and
// Shift-clicks, which show none of them (ui/useSelection.ts): the bar above
// the list, a row's menu and Delete then act on all of them, asking once
// before deleting. A double click on a chat's title, F2 or its menu renames
// it in place. A new chat starts from the panel's header (ChatsActions). Below the chats, the agents'
// earlier sessions of the focused pane's directory, which open as chats
// (Sessions.tsx).
import { useEffect, useMemo, useState, type MouseEvent, type ReactNode } from 'react';
import {
  Archive,
  ArchiveRestore,
  ChevronDown,
  ChevronRight,
  CirclePower,
  CornerUpLeft,
  Download,
  ExternalLink,
  MessagesSquare,
  MonitorOff,
  Pencil,
  Trash2,
} from 'lucide-react';
import { openMenu, type MenuEntry } from '../../contextMenu';
import { relativeTime } from '../../conversation/format';
import { locale, t } from '../../i18n';
import { shortPath, statusRank, type AgentStatus } from '../../lib/machine';
import { useStore } from '../../state/store';
import {
  Badge,
  EmptyState,
  InlineRename,
  List,
  ListRow,
  LoadingState,
  SelectionBar,
  StatusBadge,
  renameClick,
  useSelection,
  type RowSelection,
} from '../../ui';
import {
  agentName,
  archiveChat,
  archiveChats,
  closeChat,
  closeChats,
  deleteChat,
  deleteChats,
  exportChatMenu,
  exportChatsMenu,
  kindIcon,
  openChat,
  renameChat,
  restartHost,
  restoreChat,
  restoreChats,
} from './ops';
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
      {ready && !known && !list.length && !archived.length && <LoadingState />}
      {ready && known && !list.length && !archived.length && <EmptyState icon={<MessagesSquare />}>{t('chat.panel.none')}</EmptyState>}
      {list.length > 0 && (
        <>
          <ChatList
            m={m}
            label={t('chat.panel.chats')}
            chats={list.slice(0, shown)}
            states={states}
            home={home}
            now={now}
            viewOnly={viewOnly}
          />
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
              <ChatList
                m={m}
                label={t('chat.panel.archivedList')}
                chats={archived.slice(0, shownArchived)}
                states={states}
                home={home}
                now={now}
                viewOnly={viewOnly}
                archived
              />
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

/** One list of chats (those in use, or the archived ones) with its own
 * selection: the rows shown, so "Show more" is what ⌘/Ctrl+A takes. */
function ChatList({
  m,
  label,
  chats,
  states,
  home,
  now,
  viewOnly,
  archived,
}: {
  m: string;
  label: string;
  chats: ChatState[];
  states: Readonly<Record<string, ChatState>>;
  home?: string;
  now: number;
  viewOnly: boolean;
  archived?: boolean;
}) {
  const key = chats.map((c) => c.id).join(' ');
  const ids = useMemo(() => chats.map((c) => c.id), [key]); // eslint-disable-line react-hooks/exhaustive-deps
  const [renaming, setRenaming] = useState<string>();
  const byId = (id: string) => chats.find((c) => c.id === id);
  // Delete on chats in use archives them (it can be taken back); on
  // archived chats it deletes them, after asking.
  const remove = (picked: string[]) => void (archived ? deleteChats(m, picked) : archiveChats(m, picked));
  // A read-only page selects too, to export several.
  const sel = useSelection({
    ids,
    ...(viewOnly ? {} : { onDelete: remove, onRename: (id: string) => setRenaming(id) }),
  });
  const open = (picked: string[]) => {
    for (const id of picked) {
      const st = byId(id);
      if (st) void openChat(m, id, st.kind);
    }
  };
  // Closing applies to the chats whose agent still runs: the count says so.
  const closable = (picked: string[]) => picked.filter((id) => byId(id)?.state !== 'closed');

  const menuOf = (st: ChatState): MenuEntry[] => {
    const picked = sel.menu(st.id);
    const n = picked.length;
    if (n > 1) {
      const out: MenuEntry[] = [
        { label: t('chat.openN', { n }), icon: <ExternalLink />, run: () => open(picked) },
        { label: t('chat.exportN', { n }), icon: <Download />, submenu: exportChatsMenu(m, picked) },
      ];
      if (viewOnly) return out;
      if (archived) out.push({ label: t('chat.restoreN', { n }), icon: <ArchiveRestore />, run: () => void restoreChats(m, picked) });
      else {
        const running = closable(picked);
        if (running.length)
          out.push({ label: t('chat.closeN', { n: running.length }), icon: <CirclePower />, run: () => void closeChats(m, running) });
        out.push({ label: t('chat.archiveN', { n }), icon: <Archive />, run: () => void archiveChats(m, picked) });
      }
      out.push('sep', { label: t('chat.deleteN', { n }), icon: <Trash2 />, danger: true, run: () => void deleteChats(m, picked) });
      return out;
    }
    const out: MenuEntry[] = [
      { label: t('chat.open'), icon: <ExternalLink />, run: () => void openChat(m, st.id, st.kind) },
      { label: t('chat.export'), icon: <Download />, submenu: exportChatMenu(m, st.id, { kind: st.kind }) },
    ];
    if (viewOnly) return out;
    out.splice(1, 0, { label: t('chat.rename'), icon: <Pencil />, hint: 'F2', run: () => setRenaming(st.id) });
    if (st.archived) out.push({ label: t('chat.restore'), icon: <ArchiveRestore />, run: () => void restoreChat(m, st.id) });
    else {
      if (st.state !== 'closed') out.push({ label: t('chat.close'), icon: <CirclePower />, run: () => void closeChat(m, st.id) });
      out.push({ label: t('chat.archive'), icon: <Archive />, run: () => void archiveChat(m, st.id) });
    }
    out.push('sep', { label: t('chat.delete'), icon: <Trash2 />, danger: true, run: () => void deleteChat(m, st.id) });
    return out;
  };

  const n = sel.count;
  const running = closable(sel.selected);
  const batch = (label: string, icon: ReactNode, run: (e: MouseEvent) => void, danger = false) => (
    <button type="button" className={danger ? 'sm danger' : 'sm'} onClick={run}>
      {icon}
      <span>{label}</span>
    </button>
  );
  return (
    <>
      {n > 1 && (
        <SelectionBar count={n} onClear={sel.clear} className="chat-selection">
          {batch(t('chat.exportN', { n }), <Download />, (e) => openMenu(e, exportChatsMenu(m, sel.selected)))}
          {viewOnly ? null : archived ? (
            <>
              {batch(t('chat.restoreN', { n }), <ArchiveRestore />, () => void restoreChats(m, sel.selected))}
              {batch(t('chat.deleteN', { n }), <Trash2 />, () => void deleteChats(m, sel.selected), true)}
            </>
          ) : (
            <>
              {running.length > 0 && batch(t('chat.closeN', { n: running.length }), <CirclePower />, () => void closeChats(m, running))}
              {batch(t('chat.archiveN', { n }), <Archive />, () => void archiveChats(m, sel.selected))}
              {batch(t('chat.deleteN', { n }), <Trash2 />, () => void deleteChats(m, sel.selected), true)}
            </>
          )}
        </SelectionBar>
      )}
      <List flush multiselectable label={label} className="chat-rows" {...sel.listProps}>
        {chats.map((st) => (
          <ChatRow
            key={st.id}
            m={m}
            st={st}
            originTitle={st.sideOf ? states[st.sideOf]?.title : undefined}
            home={home}
            now={now}
            viewOnly={viewOnly}
            selection={sel.rowProps(st.id)}
            many={sel.targets(st.id).length > 1}
            renaming={renaming === st.id}
            onRename={(on) => setRenaming(on ? st.id : undefined)}
            onMenu={(e) => openMenu(e, menuOf(st))}
          />
        ))}
      </List>
    </>
  );
}

function ChatRow({
  m,
  st,
  originTitle,
  home,
  now,
  viewOnly,
  selection,
  many,
  renaming,
  onRename,
  onMenu,
}: {
  m: string;
  st: ChatState;
  originTitle?: string;
  home?: string;
  now: number;
  viewOnly: boolean;
  selection: RowSelection;
  /** One of several chats selected: its buttons are the bar's. */
  many: boolean;
  renaming: boolean;
  onRename(on: boolean): void;
  onMenu(e: React.MouseEvent): void;
}) {
  const agent = agentName(st.kind);
  const Icon = kindIcon(st.kind);
  const updated = Date.parse(st.updated);
  const when = Number.isFinite(updated) ? relativeTime(updated / 1000, now, locale) : '';
  const status = (CHAT_STATUSES as readonly string[]).includes(st.status) ? st.status : 'idle';
  const label = stateLabel(st.state);
  const title = st.title || agent;
  const sideBadge = st.sideOf ? (
    <Badge tone="accent" title={originTitle ? t('chat.sideOfHint', { title: originTitle }) : t('chat.side')} data-chat-side="">
      <CornerUpLeft aria-hidden />
      {t('chat.side')}
    </Badge>
  ) : undefined;
  const stateBadge =
    label && st.state !== 'idle' && st.state !== 'working' ? <StatusBadge status={stateStatus(st.state)}>{label}</StatusBadge> : undefined;
  const action = (label: string, named: string, icon: ReactNode, run: () => void, danger = false) => (
    <button type="button" className={danger ? 'icon sm danger' : 'icon sm'} aria-label={named} title={label} onClick={run}>
      {icon}
    </button>
  );
  return (
    <ListRow
      {...selection}
      data-chat={st.id}
      data-status={status}
      data-state={st.state}
      hoverActions
      onContextMenu={onMenu}
      // The title's text renames; the click before it has shown the chat.
      onTitleDoubleClick={(e) => {
        if (viewOnly || !renameClick(e)) return;
        e.stopPropagation();
        onRename(true);
      }}
      editor={
        renaming ? (
          <InlineRename
            value={st.title}
            label={t('chat.renameField')}
            empty="cancel"
            unchanged="cancel"
            onDone={(v) => {
              onRename(false);
              if (v) void renameChat(m, st.id, v);
            }}
          />
        ) : undefined
      }
      icon={<span className={`dot dot-${status}`} aria-hidden />}
      title={title}
      meta={
        <>
          <Icon className="chat-row-icon" aria-hidden />
          {[agent, shortPath(st.cwd, home), when].filter(Boolean).join(' · ')}
        </>
      }
      badge={
        sideBadge || stateBadge ? (
          <>
            {sideBadge}
            {stateBadge}
          </>
        ) : undefined
      }
      onOpen={() => void openChat(m, st.id, st.kind)}
      openProps={{ title: [title, st.cwd, label].filter(Boolean).join(' · ') }}
      actions={
        viewOnly || many || renaming ? undefined : st.archived ? (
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
