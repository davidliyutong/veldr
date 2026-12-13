// The right sidebar's Chats panel: the chats of the machine it acts on (its
// scope, the header's third row: the pane's machine, the machine shown for
// the sidebar's, or the one it is pinned to), those that need the user
// first (blocked, then done), then those working, then the others, the
// latest first; each row says what its agent waits for. A
// click shows the chat (its pane, else a new tab), and each can be closed or
// archived. Archived chats are listed apart, folded, below them: each can be
// restored (also by showing it) or deleted. The header's filter narrows
// them all by title, agent or folder. Chats of a list are selected
// together in the selection mode (the header's Select, or a row's menu) or
// with ⌘/Ctrl- and Shift-clicks, which show none of them (the kit's List):
// the bar above the list, a row's menu and Delete then act on all of them,
// with the guards of docs/features/52-ui-components.md (Undo for archiving,
// a hold while agents work, one question before deleting). A double click
// on a chat's title, F2 or its menu renames it in place. A new chat starts
// from the header's "+" (a menu of the agents the machine offers); the
// empty space's menu and the header's "⋯" have New Chat, Show Archived and
// the chat hosts' settings. Below the chats, the agents' earlier sessions
// of the machine's focused pane's directory, which open as chats
// (Sessions.tsx).
import { useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import {
  Archive,
  ArchiveRestore,
  ChevronDown,
  ChevronRight,
  CirclePower,
  CornerUpLeft,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  MessagesSquare,
  MonitorOff,
  Pencil,
  Plus,
  SearchX,
  Settings,
  Trash2,
} from 'lucide-react';
import { openMenu, openMenuAt, type MenuEntry } from '../../contextMenu';
import { commandItem, commandsFor } from '../../commands/commandItem';
import { confirmDialog } from '../../dialog';
import { relativeTime } from '../../conversation/format';
import { locale, t } from '../../i18n';
import { shortPath, statusRank, type AgentStatus } from '../../lib/machine';
import type { ObjectRef } from '../../objects';
import { MachineScope } from '../../components/MachineScope';
import { usePanelScope } from '../../state/panelScope';
import { useStore } from '../../state/store';
import {
  Badge,
  EmptyState,
  HoldButton,
  IconButton,
  InlineRename,
  List,
  LoadingState,
  NoticeBar,
  RowContent,
  StatusBadge,
  Tooltip,
  renameClick,
  usePanelHeader,
  useSelectionMode,
  type CollectionTargets,
  type SelectionModeControl,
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
  kindsMenu,
  machineLabel,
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
import { CHAT_PLUGIN } from './view';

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

/** What a chat's agent waits for, as its row says it: the user's answer
 * (an approval or a question), its own turn, the user's reading of its
 * reply, the user's next message; undefined where its state's badge says
 * what there is (closed, stopped). */
export function waitText(st: ChatState): string | undefined {
  if (st.state === 'waiting' || st.status === 'blocked') return t('chat.panel.wait.answer');
  if (st.state === 'starting') return t('chat.panel.wait.starting');
  if (st.state === 'working') return t('chat.panel.wait.working');
  if (st.state === 'sleeping') return t('chat.panel.wait.sleeping');
  if (st.status === 'done') return t('chat.panel.wait.reply');
  if (st.state === 'idle') return t('chat.panel.wait.message');
  return undefined;
}

/** A turn runs: ending the agent now loses it. */
const atWork = (st: ChatState) => st.state === 'working' || st.state === 'waiting' || st.state === 'starting';

const chatKey = (st: ChatState) => st.id;

const EMPTY: Record<string, ChatState> = {};

/** The header's New button of the panel whose body holds el, to open what
 * it asks for under it (wherever the header is drawn: the sidebar, a pane,
 * the dock). */
function headerNew(el: Element | null): HTMLElement | null {
  for (let a = el?.parentElement; a; a = a.parentElement) {
    const b = a.querySelector<HTMLElement>('[data-action="panel.new"]:not([data-folded])');
    if (b) return b;
  }
  return null;
}

/** The menu items of the commands that act on these objects, after a line. */
function objectCommands(refs: readonly ObjectRef[]): MenuEntry[] {
  const ids = refs.length ? commandsFor(refs) : [];
  return ids.length ? ['sep', ...ids.map((id) => commandItem(id, refs))] : [];
}

export function ChatsPanel() {
  const scope = usePanelScope(CHAT_PLUGIN);
  const m = scope.m;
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
  const [query, setQuery] = useState('');
  const mode = useSelectionMode();
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    watchHosts();
    return follow();
  }, []);
  useEffect(() => {
    setShown(SHOWN_CHATS);
    setShownArchived(SHOWN_CHATS);
    if (m && ready) void loadAgents(m);
  }, [m, ready]);
  const needle = query.trim().toLocaleLowerCase();
  const matches = useMemo(
    () => (st: ChatState) => !needle || [st.title, agentName(st.kind), st.cwd].some((s) => !!s && s.toLocaleLowerCase().includes(needle)),
    [needle],
  );
  const all = useMemo(() => Object.values(states), [states]);
  const list = useMemo(() => panelOrder(all.filter((st) => !st.archived && matches(st))), [all, matches]);
  const archived = useMemo(
    () => all.filter((st) => st.archived && matches(st)).sort((a, b) => b.updated.localeCompare(a.updated)),
    [all, matches],
  );
  const archivedCount = useMemo(() => all.filter((st) => st.archived).length, [all]);

  const canNew = !!m && !viewOnly;
  /** New: a menu of the agents the machine offers, under the "+" (or the
   * empty state's button that asked). */
  const newMenu = (from?: Element | null) => {
    if (!m) return;
    // No agent to offer still answers: it says so (an empty menu would do
    // nothing at all).
    const empty = t('chat.noAgents', { machine: machineLabel(m) });
    const button = from ?? headerNew(root.current);
    if (button) return openMenuAt(button, kindsMenu(m), empty);
    const r = root.current?.getBoundingClientRect();
    openMenu(
      { clientX: r?.right ?? 0, clientY: r?.top ?? 0, type: 'click', preventDefault() {}, stopPropagation() {} },
      kindsMenu(m),
      empty,
    );
  };
  const openSettings = () => useStore.getState().openSettings({ page: 'chat', ...(m ? { machine: m } : {}) });

  /** The empty space's menu (and the header's "⋯"): a new chat, the
   * archived chats shown or not, the chat hosts' settings. */
  const blankMenu = (): MenuEntry[] => {
    const out: MenuEntry[] = [];
    if (canNew) {
      const kinds = ready ? kindsMenu(m!) : [];
      out.push(
        kinds.length
          ? { label: t('chat.new'), icon: <Plus />, submenu: kinds }
          : {
              label: t('chat.new'),
              icon: <Plus />,
              disabled: true,
              disabledReason: ready ? { text: t('chat.noAgents', { machine: machineLabel(m!) }) } : 'offline',
            },
      );
    }
    if (archivedCount)
      out.push({
        label: t(showArchived ? 'chat.panel.hideArchived' : 'chat.panel.showArchived'),
        icon: showArchived ? <EyeOff /> : <Eye />,
        run: () => setShowArchived((v) => !v),
      });
    // The machine it acts on: its chat host and trusted folders are in its scope.
    out.push('sep', { label: t('chat.manage.open'), icon: <Settings />, run: openSettings });
    return out;
  };

  usePanelHeader({
    onNew: canNew ? () => newMenu() : undefined,
    newLabel: t('chat.new'),
    newDisabledReason: ready ? undefined : 'offline',
    selection: m && all.length ? mode : undefined,
    menu: blankMenu,
    scope: <MachineScope scope={scope} />,
    filter: { value: query, onChange: setQuery, label: t('chat.panel.filter') },
  });
  if (!m) return <EmptyState icon={<MessagesSquare />}>{t('chat.panel.noMachine')}</EmptyState>;

  const now = Date.now();
  const total = all.length;
  return (
    <div
      className="chat-panel"
      ref={root}
      // The panel's empty space, beside and below the lists, has their
      // empty space's menu (what a row or a list opens stops here).
      onContextMenu={(e) => {
        if (!(e.target as Element).closest('input, textarea, [contenteditable="true"]')) openMenu(e, blankMenu());
      }}
    >
      {!ready && <EmptyState icon={<MonitorOff />}>{t('chat.panel.offline')}</EmptyState>}
      {ready && host?.outdated && (
        <NoticeBar
          tone="warning"
          data-chat-host-outdated=""
          text={t('chat.host.outdatedBanner', { version: host.version })}
          actions={
            viewOnly
              ? []
              : [
                  {
                    label: t('chat.host.restart'),
                    onPress: () => void restartHost(m),
                    disabledReason: busy ? { text: t('chat.host.busyHint') } : undefined,
                  },
                ]
          }
        />
      )}
      {ready && !known && !total && <LoadingState />}
      {ready && known && !total && (
        <EmptyState
          icon={<MessagesSquare />}
          action={
            canNew
              ? {
                  label: t('chat.new'),
                  onPress: () => newMenu(root.current?.querySelector('[data-action="new-chat"]')),
                  'data-action': 'new-chat',
                }
              : undefined
          }
        >
          {t('chat.panel.none')}
        </EmptyState>
      )}
      {total > 0 && needle && !list.length && !archived.length && <EmptyState icon={<SearchX />}>{t('chat.panel.noMatch')}</EmptyState>}
      {list.length > 0 && (
        <div className="chat-list">
          <ChatList
            m={m}
            label={t('chat.panel.chats')}
            chats={list.slice(0, shown)}
            states={states}
            home={home}
            now={now}
            viewOnly={viewOnly}
            mode={mode}
            blankMenu={blankMenu}
          />
          {list.length > shown && (
            <button type="button" className="ghost sm chat-more" onClick={() => setShown((n) => n + SHOWN_CHATS)}>
              {t('chat.panel.more', { n: list.length - shown })}
            </button>
          )}
        </div>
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
            <div className="chat-list">
              <ChatList
                m={m}
                label={t('chat.panel.archivedList')}
                chats={archived.slice(0, shownArchived)}
                states={states}
                home={home}
                now={now}
                viewOnly={viewOnly}
                mode={mode}
                blankMenu={blankMenu}
                archived
              />
              {archived.length > shownArchived && (
                <button type="button" className="ghost sm chat-more" onClick={() => setShownArchived((n) => n + SHOWN_CHATS)}>
                  {t('chat.panel.more', { n: archived.length - shownArchived })}
                </button>
              )}
            </div>
          )}
        </div>
      )}
      {ready && <PastSessions m={m} filter={needle} />}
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
  mode,
  blankMenu,
  archived,
}: {
  m: string;
  label: string;
  chats: ChatState[];
  states: Readonly<Record<string, ChatState>>;
  home?: string;
  now: number;
  viewOnly: boolean;
  mode: SelectionModeControl;
  blankMenu(): MenuEntry[];
  archived?: boolean;
}) {
  const [renaming, setRenaming] = useState<string>();
  // Delete on chats in use archives them (it can be taken back); on
  // archived chats it deletes them, after asking.
  const remove = (picked: string[]) => void (archived ? deleteChats(m, picked) : archiveChats(m, picked));
  const open = (picked: readonly ChatState[]) => {
    for (const st of picked) void openChat(m, st.id, st.kind);
  };
  // Closing applies to the chats whose agent still runs: the count says so.
  const closable = (picked: readonly ChatState[]) => picked.filter((st) => st.state !== 'closed').map((st) => st.id);
  /** What a hold on ending the agents of these chats says it ends; none
   * while none works (archiving is undone from its toast, stopping an idle
   * agent loses nothing). */
  const holdFor = (picked: readonly ChatState[]): string | undefined => {
    const working = picked.filter(atWork);
    if (!working.length) return undefined;
    return working.length === 1 ? t('chat.stopHold', { agent: agentName(working[0]!.kind) }) : t('chat.stopHoldN', { n: working.length });
  };

  const rowMenu = ({ items, refs }: CollectionTargets<ChatState>): MenuEntry[] => {
    const n = items.length;
    const ids = items.map((st) => st.id);
    if (n > 1) {
      const out: MenuEntry[] = [
        { label: t('chat.openN', { n }), icon: <ExternalLink />, run: () => open(items) },
        { label: t('chat.exportN', { n }), icon: <Download />, submenu: exportChatsMenu(m, ids) },
      ];
      if (!viewOnly) {
        const ends = holdFor(items);
        if (archived) out.push({ label: t('chat.restoreN', { n }), icon: <ArchiveRestore />, run: () => void restoreChats(m, ids) });
        else {
          const running = closable(items);
          if (running.length)
            out.push({
              label: t('chat.closeN', { n: running.length }),
              icon: <CirclePower />,
              hold: ends,
              run: () => void closeChats(m, running),
            });
          out.push({ label: t('chat.archiveN', { n }), icon: <Archive />, hold: ends, run: () => void archiveChats(m, ids) });
        }
        out.push('sep', { label: t('chat.deleteN', { n }), icon: <Trash2 />, danger: true, run: () => void deleteChats(m, ids) });
      }
      return [...out, ...objectCommands(refs)];
    }
    const st = items[0]!;
    const out: MenuEntry[] = [
      { label: t('chat.open'), icon: <ExternalLink />, run: () => void openChat(m, st.id, st.kind) },
      { label: t('chat.export'), icon: <Download />, submenu: exportChatMenu(m, st.id, { kind: st.kind }) },
    ];
    if (!viewOnly) {
      out.splice(1, 0, { label: t('chat.rename'), icon: <Pencil />, hint: 'F2', run: () => setRenaming(st.id) });
      if (st.archived) out.push({ label: t('chat.restore'), icon: <ArchiveRestore />, run: () => void restoreChat(m, st.id) });
      else {
        if (st.state !== 'closed') out.push({ label: t('chat.close'), icon: <CirclePower />, run: () => void closeChat(m, st.id) });
        out.push({ label: t('chat.archive'), icon: <Archive />, run: () => void archiveChat(m, st.id) });
      }
      out.push('sep', { label: t('chat.delete'), icon: <Trash2 />, danger: true, run: () => void deleteChat(m, st.id) });
    }
    return [...out, ...objectCommands(refs)];
  };

  /** The bar's actions on the chats selected: Export (a read-only page
   * too), then Restore, or Stop and Archive (held while agents work), and
   * Delete (asked). */
  const batch = ({ items }: CollectionTargets<ChatState>): ReactNode => {
    const n = items.length;
    const ids = items.map((st) => st.id);
    const button = (key: string, label: string, icon: ReactNode, run: (e: MouseEvent<HTMLButtonElement>) => void, danger = false) => (
      <button key={key} type="button" className={danger ? 'sm danger' : 'sm'} data-batch={key} onClick={run}>
        {icon}
        <span>{label}</span>
      </button>
    );
    /** An action that ends agents: held while one of them works (a click
     * that cannot be held asks). */
    const ending = (key: string, label: string, icon: ReactNode, run: () => void) => {
      const ends = holdFor(items);
      const ask = async () => {
        if (await confirmDialog({ title: label, message: ends!, confirm: label, danger: true })) run();
      };
      return ends ? (
        <HoldButton
          key={key}
          className="sm"
          data-batch={key}
          hint={t('chat.holdTo', { what: ends })}
          onConfirm={run}
          onFallback={() => void ask()}
        >
          {icon}
          <span>{label}</span>
        </HoldButton>
      ) : (
        button(key, label, icon, run)
      );
    };
    const running = closable(items);
    return (
      <>
        {button('export', t('chat.exportN', { n }), <Download />, (e) => openMenuAt(e.currentTarget, exportChatsMenu(m, ids)))}
        {viewOnly ? null : archived ? (
          <>
            {button('restore', t('chat.restoreN', { n }), <ArchiveRestore />, () => void restoreChats(m, ids))}
            {button('delete', t('chat.deleteN', { n }), <Trash2 />, () => void deleteChats(m, ids), true)}
          </>
        ) : (
          <>
            {running.length > 0 &&
              ending('close', t('chat.closeN', { n: running.length }), <CirclePower />, () => void closeChats(m, running))}
            {ending('archive', t('chat.archiveN', { n }), <Archive />, () => void archiveChats(m, ids))}
            {button('delete', t('chat.deleteN', { n }), <Trash2 />, () => void deleteChats(m, ids), true)}
          </>
        )}
      </>
    );
  };

  return (
    <List<ChatState>
      label={label}
      className={archived ? 'chat-rows-archived' : undefined}
      items={chats}
      getKey={chatKey}
      textValue={(st) => st.title || agentName(st.kind)}
      refOf={(st): ObjectRef => ({ kind: 'chat', m, chat: st.id })}
      onAction={(_key, st) => void openChat(m, st.id, st.kind)}
      // A read-only page selects too, to export several.
      multiple
      selectionMode={mode}
      batchActions={batch}
      onRename={viewOnly ? undefined : (key) => setRenaming(key)}
      onDelete={viewOnly ? undefined : ({ keys }) => remove(keys)}
      rowMenu={rowMenu}
      blankMenu={blankMenu}
      renderRow={(st) => (
        <ChatRow
          m={m}
          st={st}
          originTitle={st.sideOf ? states[st.sideOf]?.title : undefined}
          home={home}
          now={now}
          viewOnly={viewOnly}
          renaming={renaming === st.id}
          onRename={(on) => setRenaming(on ? st.id : undefined)}
        />
      )}
      rowActions={(st, row) => {
        // Selected, its buttons are the bar's.
        if (viewOnly || row.selecting || row.selected || renaming === st.id) return null;
        const title = st.title || agentName(st.kind);
        return (
          <span className="chat-row-actions">
            {st.archived ? (
              <>
                <IconButton
                  icon={ArchiveRestore}
                  label={t('chat.restoreNamed', { title })}
                  tabIndex={-1}
                  onPress={() => void restoreChat(m, st.id)}
                />
                <IconButton
                  icon={Trash2}
                  danger
                  label={t('chat.deleteNamed', { title })}
                  tabIndex={-1}
                  onPress={() => void deleteChat(m, st.id)}
                />
              </>
            ) : (
              <>
                {st.state !== 'closed' && (
                  <IconButton
                    icon={CirclePower}
                    label={t('chat.closeNamed', { title })}
                    tabIndex={-1}
                    onPress={() => void closeChat(m, st.id)}
                  />
                )}
                <IconButton
                  icon={Archive}
                  label={t('chat.archiveNamed', { title })}
                  tabIndex={-1}
                  onPress={() => void archiveChat(m, st.id)}
                />
              </>
            )}
          </span>
        );
      }}
    />
  );
}

function ChatRow({
  m,
  st,
  originTitle,
  home,
  now,
  viewOnly,
  renaming,
  onRename,
}: {
  m: string;
  st: ChatState;
  originTitle?: string;
  home?: string;
  now: number;
  viewOnly: boolean;
  renaming: boolean;
  onRename(on: boolean): void;
}) {
  const agent = agentName(st.kind);
  const Icon = kindIcon(st.kind);
  const updated = Date.parse(st.updated);
  const when = Number.isFinite(updated) ? relativeTime(updated / 1000, now, locale) : '';
  const status = (CHAT_STATUSES as readonly string[]).includes(st.status) ? st.status : 'idle';
  const label = stateLabel(st.state);
  const wait = waitText(st);
  const title = st.title || agent;
  const sideBadge = st.sideOf ? (
    <Badge tone="accent" title={originTitle ? t('chat.sideOfHint', { title: originTitle }) : t('chat.side')} data-chat-side="">
      <CornerUpLeft aria-hidden />
      {t('chat.side')}
    </Badge>
  ) : undefined;
  // The states the wait line does not say (closed, stopped, in a terminal).
  const stateBadge = label && !wait && st.state !== 'idle' ? <StatusBadge status={stateStatus(st.state)}>{label}</StatusBadge> : undefined;
  const data = { 'data-chat': st.id, 'data-status': status, 'data-state': st.state };
  if (renaming)
    return (
      <span className="chat-row" {...data}>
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
      </span>
    );
  return (
    <span className="chat-row" {...data}>
      <RowContent
        icon={<span className={`dot dot-${status}`} aria-hidden />}
        title={
          <Tooltip content={[title, st.cwd, wait ?? label].filter(Boolean).join(' · ')}>
            <span>{title}</span>
          </Tooltip>
        }
        // The title's text renames; the click before it has shown the chat.
        onTitleDoubleClick={(e) => {
          if (viewOnly || !renameClick(e)) return;
          e.stopPropagation();
          onRename(true);
        }}
        meta={
          <>
            {wait && (
              <span className="chat-row-wait" data-wait={status === 'blocked' || st.state === 'waiting' ? 'answer' : ''}>
                {wait}
                {' · '}
              </span>
            )}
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
      />
    </span>
  );
}
