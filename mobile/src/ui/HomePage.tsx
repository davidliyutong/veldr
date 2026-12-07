// The home list: what needs the user first (a permission to answer, a
// question, actions of unknown outcome), then each workspace with the chats,
// agents and terminals open in its panes, as the desktop app's sidebar lists
// them. Chats in no pane are the menu's (Chats not open). The bar names the
// Hub, its connection a dot beside it (the Hub switcher), and the menu.
import { useEffect, useMemo, useState } from 'react';
import { ChevronDown, CircleHelp, QrCode, Server } from 'lucide-react';
import { AgentIcon } from '../../../web/src/components/AgentIcon.tsx';
import { StatusDot } from '../../../web/src/ui/Badge.tsx';
import { ListRow } from '../../../web/src/ui/ListRow.tsx';
import { EmptyState, LoadingState } from '../../../web/src/ui/States.tsx';
import { APP_NAME } from '../brand.ts';
import { useApp } from '../app/context.ts';
import { navigate } from '../app/navigation.ts';
import { t } from '../i18n/index.ts';
import { approvalLine } from '../model/approvals.ts';
import { CONNECTION_STATUS, machineStatus } from '../model/status.ts';
import type { HubMachineState, MobileWorkspace, WorkspaceAgentItem } from '../model/workspaces.ts';
import { useMobileStore, type AttentionInboxItem } from '../state/mobileStore.ts';
import { AppBar, MoreButton } from './AppBar.tsx';
import { Notices } from './Notices.tsx';
import { Group, Page, Rows } from './Page.tsx';
import { AgentDot, AgentRow, MutedMark, TerminalRow, Time } from './rows.tsx';
import './home.css';

/** How often the rows' times are told again. */
const CLOCK_MS = 30_000;

/** The time now, told again every CLOCK_MS. */
export function useNow(every = CLOCK_MS): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), every);
    return () => clearInterval(timer);
  }, [every]);
  return now;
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

export interface HomePageProps {
  readonly workspaces: readonly MobileWorkspace[];
  readonly machines: readonly HubMachineState[];
  /** What waits for the user: permissions and questions. */
  readonly attention: readonly AttentionInboxItem[];
}

export function HomePage({ workspaces, machines, attention }: HomePageProps) {
  const { hub, session } = useApp();
  const now = useNow();
  const pairings = useMobileStore((s) => s.pairings);
  const activeHubId = useMobileStore((s) => s.activeHubId);
  const status = useMobileStore((s) => s.connectionStatus);
  const syncing = useMobileStore((s) => s.syncing);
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

  const bar = (
    <AppBar
      leading={
        <button
          type="button"
          className="m-hub-button"
          aria-label={pairing ? t('home.hubs', { hub: pairing.hubName }) : t('home.hubsNone')}
          onClick={() => navigate({ page: 'hubSwitcher' })}
        >
          {pairing && <StatusDot status={CONNECTION_STATUS[status]} title={t(`status.${status}`)} />}
          <span className="ellipsis">{pairing?.hubName ?? APP_NAME}</span>
          <ChevronDown aria-hidden />
        </button>
      }
      actions={<MoreButton label={t('menu.title')} onOpen={() => navigate({ page: 'menu', menu: 'root' })} />}
      below={<Notices />}
    />
  );

  if (pairings.length === 0 && !connected) {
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
    <Page bar={bar} className="m-home">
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
                title={t('uncertain.row', { count: uncertain.length })}
                meta={t('uncertain.rowHint')}
                onOpen={() => navigate({ page: 'uncertain' })}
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
                <ListRow
                  key={item.id}
                  className={approval ? 'm-row-wrap' : undefined}
                  icon={
                    <span className="m-lead">
                      <AgentDot status="blocked" />
                      <AgentIcon kind={item.agent} />
                    </span>
                  }
                  title={item.title}
                  badge={<Time at={item.timestamp} now={now} />}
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
                  data-row={`attention:${item.id}`}
                  actions={
                    approval ? (
                      <>
                        <button type="button" disabled={!connected} onClick={() => session.handleQuickApproval(item, 'approve')}>
                          {t('chat.approve')}
                        </button>
                        <button type="button" disabled={!connected} onClick={() => session.handleQuickApproval(item, 'deny')}>
                          {t('chat.deny')}
                        </button>
                      </>
                    ) : undefined
                  }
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
          <Rows label={ws.title}>
            {agents.map((agent) => (
              <AgentRow
                key={agent.key}
                agent={agent}
                showMachine={false}
                now={now}
                onOpen={() =>
                  agent.chatId
                    ? hub.openChatSession(agent.machineId, agent.chatId)
                    : agent.terminal && hub.openTerminalSession(agent.machineId, agent.terminal)
                }
              />
            ))}
            {terminals.map((term) => (
              <TerminalRow
                key={term.key}
                term={term}
                showMachine={false}
                onOpen={() => hub.openTerminalSession(term.machineId, term.terminal)}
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
        ) : status === 'connecting' || status === 'reconnecting' || syncing ? (
          <LoadingState>{pairing ? t('home.loading', { hub: pairing.hubName }) : undefined}</LoadingState>
        ) : (
          <EmptyState>
            <div>{t('home.notConnected')}</div>
          </EmptyState>
        ))}
    </Page>
  );
}
