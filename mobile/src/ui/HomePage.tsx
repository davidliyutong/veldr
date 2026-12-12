// The home list: what needs the user first (a permission to answer, a
// question, actions of unknown outcome), then each workspace with the chats,
// agents and terminals open in its panes, as the desktop app's sidebar lists
// them. Chats in no pane are the menu's (Chats not open). The bar names the
// Hub, its connection a dot beside it (the Hub switcher), and the menu.
// The workspaces' rows are selected together (a row's sheet's Select): the
// bar then counts them, and the actions on them are at the foot.
import { useMemo, useState } from 'react';
import { ChevronDown, CircleHelp, QrCode, RefreshCw, Server, UserRound } from 'lucide-react';
import { AgentIcon } from '../../../web/src/components/AgentIcon.tsx';
import { useMinuteClock } from '../../../web/src/lib/scheduler.ts';
import { StatusDot } from '../../../web/src/ui/Badge.tsx';
import { Dialog } from '../../../web/src/ui/Dialog.tsx';
import { HoldButton } from '../../../web/src/ui/HoldButton.tsx';
import { IconButton } from '../../../web/src/ui/IconButton.tsx';
import { ListRow } from '../../../web/src/ui/ListRow.tsx';
import { Spinner } from '../../../web/src/ui/Spinner.tsx';
import { useAsyncAction } from '../../../web/src/ui/useAsyncAction.ts';
import { EmptyState, ErrorState, LoadingState } from '../../../web/src/ui/States.tsx';
import { APP_NAME } from '../brand.ts';
import { useApp } from '../app/context.ts';
import { navigate } from '../app/navigation.ts';
import { t } from '../i18n/index.ts';
import { approvalLine } from '../model/approvals.ts';
import { hubLabel } from '../model/hubName.ts';
import { CONNECTION_STATUS, machineStatus } from '../model/status.ts';
import type { HubMachineState, MobileWorkspace, WorkspaceAgentItem } from '../model/workspaces.ts';
import { useMobileStore, type AttentionInboxItem } from '../state/mobileStore.ts';
import { AppBar, MoreButton } from './AppBar.tsx';
import { Notices } from './Notices.tsx';
import { Group, Page, Rows } from './Page.tsx';
import { GestureHint } from './GestureHint.tsx';
import type { RowTarget } from '../app/nav.ts';
import type { SelectedRow } from '../app/batch.ts';
import { useListSelection } from '../app/selectMode.ts';
import { errorText } from './errorText.ts';
import { useLongPress } from './longPress.ts';
import { notConnected } from './reasons.ts';
import { AgentDot, AgentRow, MutedMark, RowMenuButton, TerminalRow, Time, type RowPick } from './rows.tsx';
import { RowBatchActions, SelectingBar } from './Selecting.tsx';
import './home.css';

/** How often the rows' times are told again. */
const CLOCK_MS = 30_000;

/** The time now, told again every CLOCK_MS while the page is visible. */
export function useNow(every = CLOCK_MS): number {
  return useMinuteClock(true, every);
}

const STATUS_RANK = { blocked: 0, working: 1, done: 2, idle: 3 } as const;

/** Where an agent goes in its workspace: a muted one's waiting or finished
 * turn asks for nothing (as the desktop app's muted tabs show no such
 * state), so it goes with the idle ones. */
const rankOf = (a: WorkspaceAgentItem): number =>
  a.muted && (a.status === 'blocked' || a.status === 'done') ? STATUS_RANK.idle : STATUS_RANK[a.status];

/** A workspace's agents in panes: those that wait first, then working,
 * finished, idle; the latest first within each. */
export function paneAgents(ws: MobileWorkspace): WorkspaceAgentItem[] {
  return ws.agents.filter((a) => a.inPane).sort((a, b) => rankOf(a) - rankOf(b) || b.updatedAt - a.updatedAt);
}

/** Opens the sheet of a row's actions. */
const openRowMenu = (target: RowTarget) => navigate({ page: 'sessionMenu', target });

/** A permission answered from the list: Approve is held (it cannot be
 * taken back, and a tap in passing must not grant it), Deny is a tap; both
 * wait for the Hub's answer, so a second tap sends nothing twice. A click
 * that cannot be held (a screen reader's) asks in a dialog. Deny comes
 * first and Approve last, as on every request card (the kit's RequestCard,
 * the chat's own included). */
function QuickAnswer({ item, connected, what }: { readonly item: AttentionInboxItem; readonly connected: boolean; readonly what: string }) {
  const { session } = useApp();
  const [answer, state] = useAsyncAction((decision: 'approve' | 'deny') => session.handleQuickApproval(item, decision), errorText);
  const [asking, setAsking] = useState(false);
  const off = !connected || state.busy;
  return (
    <>
      <button type="button" disabled={off} onClick={() => void answer('deny')} data-action="deny">
        {t('chat.deny')}
      </button>
      <HoldButton
        hint={t('home.holdApprove')}
        disabled={off}
        onConfirm={() => void answer('approve')}
        onFallback={() => setAsking(true)}
        data-action="approve"
      >
        {state.busy ? <Spinner /> : t('chat.approve')}
      </HoldButton>
      {asking && (
        <Dialog title={t('home.approveTitle', { what })} onCancel={() => setAsking(false)}>
          <div className="dialog-actions">
            <button type="button" autoFocus onClick={() => setAsking(false)}>
              {t('dialog.cancel')}
            </button>
            <button
              type="button"
              className="primary"
              onClick={() => {
                setAsking(false);
                void answer('approve');
              }}
            >
              {t('chat.approve')}
            </button>
          </div>
        </Dialog>
      )}
    </>
  );
}

/** What needs the user: a permission (answered from here), a question, a
 * terminal agent waiting. Held, or its "⋯", it shows every answer. */
function AttentionRow({
  item,
  meta,
  now,
  connected,
  onOpen,
  selecting,
}: {
  readonly item: AttentionInboxItem;
  readonly meta: string;
  readonly now: number;
  readonly connected: boolean;
  readonly onOpen: () => void;
  /** The workspaces' rows are being selected: this one is not among them,
   * and does nothing meanwhile. */
  readonly selecting?: boolean;
}) {
  const approval = item.kind === 'approval' && !!item.approvalId;
  const target: RowTarget = {
    machineId: item.machineId,
    ...(item.chatId ? { chatId: item.chatId } : {}),
    ...(item.terminal ? { terminal: item.terminal } : {}),
    attention: item.id,
  };
  const menu = () => openRowMenu(target);
  const hold = useLongPress(selecting ? undefined : menu);
  if (selecting) {
    return (
      <ListRow
        className="m-row-plain"
        icon={
          <span className="m-lead">
            <AgentDot status="blocked" />
            <AgentIcon kind={item.agent} />
          </span>
        }
        title={item.title}
        badge={<Time at={item.timestamp} now={now} />}
        meta={meta}
        data-row={`attention:${item.id}`}
      />
    );
  }
  return (
    <ListRow
      {...hold}
      className={approval ? 'm-row-wrap' : undefined}
      icon={
        <span className="m-lead">
          <AgentDot status="blocked" />
          <AgentIcon kind={item.agent} />
        </span>
      }
      title={item.title}
      badge={<Time at={item.timestamp} now={now} />}
      meta={meta}
      onOpen={onOpen}
      data-row={`attention:${item.id}`}
      actions={
        <>
          {approval && <QuickAnswer item={item} connected={connected} what={meta || item.title} />}
          <RowMenuButton title={item.title} onMenu={menu} />
        </>
      }
    />
  );
}

export interface HomePageProps {
  readonly workspaces: readonly MobileWorkspace[];
  readonly machines: readonly HubMachineState[];
  /** What waits for the user: permissions and questions. */
  readonly attention: readonly AttentionInboxItem[];
}

export function HomePage({ workspaces, machines, attention }: HomePageProps) {
  const { hub } = useApp();
  const now = useNow();
  const pairings = useMobileStore((s) => s.pairings);
  const activeHubId = useMobileStore((s) => s.activeHubId);
  const status = useMobileStore((s) => s.connectionStatus);
  const syncing = useMobileStore((s) => s.syncing);
  const syncError = useMobileStore((s) => s.syncError);
  const uncertain = useMobileStore((s) => s.uncertainActions);
  const pendingApprovals = useMobileStore((s) => s.pendingApprovals);
  const coreless = useMobileStore((s) => s.coreless);
  const pairing = pairings.find((p) => p.hubId === activeHubId) ?? null;
  const connected = status === 'connected';
  const showMachine = machines.length > 1;

  const offline = useMemo(() => new Set(machines.filter((m) => m.status !== 'ready').map((m) => m.id)), [machines]);
  // Ready machines where no terminal core runs (the Hub starts none for the
  // phone's reads): no session is open there.
  const idle = useMemo(() => machines.filter((m) => m.status === 'ready' && coreless[m.id]), [machines, coreless]);
  const groups = useMemo(
    () =>
      workspaces
        .filter((ws) => !offline.has(ws.machineId) && !coreless[ws.machineId])
        .map((ws) => ({ ws, agents: paneAgents(ws), terminals: ws.terminals.filter((term) => term.inPane) }))
        .filter((g) => g.agents.length > 0 || g.terminals.length > 0),
    [workspaces, offline, coreless],
  );
  // The workspaces' rows, selected together.
  const rows = useMemo(
    () => new Map<string, SelectedRow>(groups.flatMap((g) => [...g.agents, ...g.terminals].map((r) => [r.key, r]))),
    [groups],
  );
  const rowKeys = useMemo(() => [...rows.keys()], [rows]);
  const selection = useListSelection('home', rowKeys);
  const selecting = selection.active;
  const pickOf = (key: string): RowPick | undefined =>
    selecting ? { picked: selection.picked.has(key), onToggle: () => selection.toggle(key) } : undefined;

  const bar = selecting ? (
    <SelectingBar selection={selection} total={rowKeys.length} below={<Notices />} />
  ) : (
    <AppBar
      leading={
        <button
          type="button"
          className="m-hub-button"
          aria-label={pairing ? t('home.hubs', { hub: hubLabel(pairing) }) : t('home.hubsNone')}
          onClick={() => navigate({ page: 'hubSwitcher' })}
        >
          {pairing && <StatusDot status={CONNECTION_STATUS[status]} title={t(`status.${status}`)} />}
          <span className="ellipsis">{pairing ? hubLabel(pairing) : APP_NAME}</span>
          <ChevronDown aria-hidden />
        </button>
      }
      actions={
        <>
          {(connected || pairing) && (
            <IconButton
              icon={<RefreshCw className={syncing ? 'spin' : undefined} aria-hidden />}
              label={t('hubs.refresh')}
              busy={syncing}
              disabledReason={!connected ? notConnected() : syncing ? 'running' : undefined}
              onPress={() => void hub.syncAllHubData(true)}
            />
          )}
          <MoreButton label={t('menu.title')} onOpen={() => navigate({ page: 'menu', menu: 'root' })} />
        </>
      }
      below={<Notices />}
    />
  );

  if (pairings.length === 0 && !connected) {
    if (!hub.bootHydrated) {
      return (
        <Page bar={bar} className="m-home">
          <LoadingState />
        </Page>
      );
    }
    if (hub.hasStoredCloudPairings && hub.cloud) {
      if (hub.cloudAuthState === 'checking') {
        return (
          <Page bar={bar} className="m-home">
            <LoadingState />
          </Page>
        );
      }
      if (hub.cloudAuthState === 'unreachable') {
        return (
          <Page bar={bar} className="m-home">
            <ErrorState onRetry={() => void hub.retryCloudBoot()}>{t('home.cloudUnreachable')}</ErrorState>
          </Page>
        );
      }
      if (hub.cloudAuthState === 'signed_out') {
        return (
          <Page bar={bar} className="m-home">
            <EmptyState
              icon={<UserRound />}
              action={
                <button type="button" className="primary" onClick={() => navigate({ page: 'menu', menu: 'hubs' })}>
                  {t('auth.signIn')}
                </button>
              }
            >
              <div className="m-empty-title">{t('home.signInTitle')}</div>
              <div>{t('home.signInHint')}</div>
            </EmptyState>
          </Page>
        );
      }
    }
    return (
      <Page bar={bar} className="m-home">
        <EmptyState
          icon={<QrCode />}
          action={
            <button type="button" className="primary" onClick={() => navigate({ page: 'menu', menu: 'pair' })}>
              {t('home.pairAction')}
            </button>
          }
        >
          <div className="m-empty-title">{t('home.pairTitle')}</div>
          <div>{t('home.pairHint')}</div>
        </EmptyState>
      </Page>
    );
  }

  const hasRows = groups.length > 0 || attention.length > 0 || uncertain.length > 0 || offline.size > 0 || idle.length > 0;
  return (
    <Page
      bar={bar}
      className="m-home"
      keepScroll={`home:${activeHubId ?? ''}`}
      foot={
        selecting ? (
          <RowBatchActions rows={selection.keys.flatMap((k) => rows.get(k) ?? [])} archive={false} onDone={selection.stop} />
        ) : undefined
      }
    >
      {hasRows && !selecting && <GestureHint id="rowHold">{t('hint.rowHold')}</GestureHint>}
      {(attention.length > 0 || uncertain.length > 0) && (
        <Group title={t('home.needsYou')} className="m-attention">
          <Rows label={t('home.needsYou')}>
            {uncertain.length > 0 && (
              <ListRow
                icon={
                  <span className="m-lead">
                    <StatusDot status="attention" />
                    <CircleHelp />
                  </span>
                }
                className={selecting ? 'm-row-plain' : undefined}
                title={t('uncertain.row', { count: uncertain.length })}
                meta={t('uncertain.rowHint')}
                onOpen={selecting ? undefined : () => navigate({ page: 'uncertain' })}
                data-row="uncertain"
              />
            )}
            {attention.map((item) => {
              const hint = item.chatId ? pendingApprovals[`${item.machineId}:${item.chatId}`] : undefined;
              const approval = item.kind === 'approval' && item.approvalId;
              const open = () =>
                item.chatId
                  ? hub.openChatSession(item.machineId, item.chatId)
                  : item.terminal && hub.openTerminalSession(item.machineId, item.terminal);
              return (
                <AttentionRow
                  key={item.id}
                  item={item}
                  now={now}
                  connected={connected}
                  meta={
                    approval && hint
                      ? approvalLine(hint)
                      : [
                          item.displayAgent,
                          item.terminal ? t('home.waitsInTerminal') : t('home.waitsForAnswer'),
                          showMachine && item.machineLabel,
                        ]
                          .filter(Boolean)
                          .join(' · ')
                  }
                  onOpen={open}
                  selecting={selecting}
                />
              );
            })}
          </Rows>
          {hub.queueError && <p className="m-note error">{hub.queueError}</p>}
        </Group>
      )}

      {groups.map(({ ws, agents, terminals }) => (
        <Group
          key={ws.key}
          title={
            <>
              {ws.title}
              {showMachine && <span className="m-group-sub">{ws.machineLabel}</span>}
              {ws.muted && <MutedMark />}
            </>
          }
        >
          <Rows label={ws.title} multiselectable={selecting}>
            {agents.map((agent) => (
              <AgentRow
                key={agent.key}
                agent={agent}
                showMachine={false}
                now={now}
                pick={pickOf(agent.key)}
                onOpen={() =>
                  agent.chatId
                    ? hub.openChatSession(agent.machineId, agent.chatId)
                    : agent.terminal && hub.openTerminalSession(agent.machineId, agent.terminal)
                }
                onMenu={() =>
                  openRowMenu({
                    machineId: agent.machineId,
                    ...(agent.chatId ? { chatId: agent.chatId } : agent.terminal ? { terminal: agent.terminal } : {}),
                    list: 'home',
                  })
                }
              />
            ))}
            {terminals.map((term) => (
              <TerminalRow
                key={term.key}
                term={term}
                showMachine={false}
                pick={pickOf(term.key)}
                onOpen={() => hub.openTerminalSession(term.machineId, term.terminal)}
                onMenu={() => openRowMenu({ machineId: term.machineId, terminal: term.terminal, list: 'home' })}
              />
            ))}
          </Rows>
        </Group>
      ))}

      {idle.length > 0 && (
        <Group title={t('home.coreless')}>
          <Rows>
            {idle.map((m) => (
              <ListRow
                key={m.id}
                className="m-row-plain"
                icon={
                  <span className="m-lead">
                    <StatusDot status="stopped" title={t('machine.coreless')} />
                    <Server />
                  </span>
                }
                title={m.label || m.id}
                meta={t('home.corelessHint')}
                data-row={`machine:${m.id}`}
              />
            ))}
          </Rows>
        </Group>
      )}

      {offline.size > 0 && (
        <Group title={t('home.offlineMachines')}>
          <Rows>
            {machines
              .filter((m) => offline.has(m.id))
              .map((m) => (
                <ListRow
                  key={m.id}
                  className="m-row-plain"
                  icon={
                    <span className="m-lead">
                      <StatusDot status={machineStatus(m.status)} title={t('machine.offline')} />
                      <Server />
                    </span>
                  }
                  title={m.label || m.id}
                  meta={t('home.offlineHint')}
                  data-row={`machine:${m.id}`}
                />
              ))}
          </Rows>
        </Group>
      )}

      {!hasRows &&
        (connected && !syncing ? (
          syncError ? (
            <ErrorState onRetry={() => void hub.syncAllHubData(true)}>{syncError}</ErrorState>
          ) : (
            <EmptyState
              action={
                <button type="button" onClick={() => navigate({ page: 'menu', menu: 'notOpen' })}>
                  {t('menu.notOpen')}
                </button>
              }
            >
              <div className="m-empty-title">{t('home.emptyTitle')}</div>
              <div>{t('home.emptyHint')}</div>
            </EmptyState>
          )
        ) : status === 'connecting' || status === 'reconnecting' || syncing ? (
          <LoadingState>{pairing ? t('home.loading', { hub: hubLabel(pairing) }) : undefined}</LoadingState>
        ) : (
          <EmptyState>
            <div>{t('home.notConnected')}</div>
          </EmptyState>
        ))}
    </Page>
  );
}
