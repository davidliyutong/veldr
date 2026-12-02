import { ArrowLeft, Bot, ChevronRight, FolderGit2, MessageSquare, RefreshCw, Server, Terminal as TerminalIcon } from 'lucide-react';
import { t } from '../i18n/index.ts';
import type { AgentStatus, HubMachineState, MobileWorkspace, WorkspaceAgentItem, WorkspaceTerminalItem } from '../model/workspaces.ts';
import type { ConnectionStatus } from '../state/mobileStore.ts';

export interface WorkspacesViewProps {
  readonly connected: boolean;
  readonly connectionStatus: ConnectionStatus;
  readonly activeHubName: string | null;
  readonly hasPairings: boolean;
  readonly syncing: boolean;
  readonly machines: readonly HubMachineState[];
  readonly workspaces: readonly MobileWorkspace[];
  readonly selectedWorkspaceKey: string | null;
  readonly onSelectWorkspace: (key: string | null) => void;
  readonly onOpenChat: (agent: WorkspaceAgentItem) => void;
  readonly onOpenTerminal: (target: { readonly machineId: string; readonly terminal: string; readonly workspaceKey?: string }) => void;
  readonly onRefresh: () => void;
  readonly onGoHubs: () => void;
}

function agentStatusPillClass(status: AgentStatus): string {
  if (status === 'blocked') return 'pill danger';
  if (status === 'working') return 'pill warn';
  if (status === 'done') return 'pill ok';
  return 'pill';
}

function agentStatusLabel(status: AgentStatus): string {
  switch (status) {
    case 'blocked':
      return t('workspaces.agentStatus.blocked');
    case 'working':
      return t('workspaces.agentStatus.working');
    case 'done':
      return t('workspaces.agentStatus.done');
    default:
      return t('workspaces.agentStatus.idle');
  }
}

export function WorkspacesView({
  connected,
  connectionStatus,
  activeHubName,
  hasPairings,
  syncing,
  machines,
  workspaces,
  selectedWorkspaceKey,
  onSelectWorkspace,
  onOpenChat,
  onOpenTerminal,
  onRefresh,
  onGoHubs,
}: WorkspacesViewProps) {
  const showMachineTag = machines.length > 1;
  const selectedWorkspace = selectedWorkspaceKey ? (workspaces.find((w) => w.key === selectedWorkspaceKey) ?? null) : null;

  if (!connected) {
    const busy = connectionStatus === 'connecting' || connectionStatus === 'reconnecting';
    return (
      <div className="main-scroll">
        <div className="section-header">
          <h2 className="section-title">{t('workspaces.title')}</h2>
        </div>
        <div className="card">
          <div className="card-title">
            <Server size={16} />
            <span>
              {busy
                ? t('workspaces.connectingHub', { hub: activeHubName ?? '' })
                : hasPairings
                  ? t('workspaces.disconnectedTitle')
                  : t('workspaces.noHubsTitle')}
            </span>
          </div>
          <div className="card-subtitle">
            {busy ? t('workspaces.connectingHint') : hasPairings ? t('workspaces.disconnectedHint') : t('workspaces.noHubsHint')}
          </div>
          <div className="btn-row">
            <button type="button" className="btn primary sm" onClick={onGoHubs}>
              <Server size={13} />
              {hasPairings ? t('workspaces.manageHubs') : t('hubs.pairNew')}
            </button>
          </div>
        </div>
      </div>
    );
  }

  // Level 2: Inside a selected workspace -> Agents (Chat + Terminal) and Terminals.
  if (selectedWorkspace) {
    const { agents, terminals } = selectedWorkspace;
    const isEmpty = agents.length === 0 && terminals.length === 0;

    return (
      <div className="main-scroll">
        <div className="subview-bar">
          <button type="button" className="btn sm" onClick={() => onSelectWorkspace(null)}>
            <ArrowLeft size={14} />
            {t('workspaces.back')}
          </button>
          <button type="button" className="icon-btn" aria-label={t('hubs.refresh')} onClick={onRefresh} disabled={syncing}>
            <RefreshCw size={14} className={syncing ? 'spin' : ''} />
          </button>
        </div>

        <div className="workspace-hero">
          <div className="workspace-hero-title">
            <FolderGit2 size={17} />
            <h2>{selectedWorkspace.title}</h2>
          </div>
          <div className="card-subtitle mono">
            {selectedWorkspace.displayCwd || selectedWorkspace.machineLabel}
            {showMachineTag && selectedWorkspace.displayCwd ? ` · ${selectedWorkspace.machineLabel}` : ''}
          </div>
        </div>

        {isEmpty && <div className="empty-state">{t('workspaces.emptyInside')}</div>}

        {agents.length > 0 && (
          <section className="list-section" aria-label={t('workspaces.agentsHeading')}>
            <div className="list-section-title">
              <Bot size={14} />
              <span>{t('workspaces.agentsHeading')}</span>
              <span className="pill">{agents.length}</span>
            </div>
            {agents.map((agent) => {
              const urgent = agent.status === 'blocked';
              const isChat = agent.source === 'chat';
              return (
                <button
                  key={agent.key}
                  type="button"
                  className={`card card-interactive ${urgent ? 'urgent' : ''}`}
                  onClick={() => {
                    if (isChat) onOpenChat(agent);
                    else if (agent.terminal) {
                      onOpenTerminal({
                        machineId: agent.machineId,
                        terminal: agent.terminal,
                        workspaceKey: selectedWorkspace.key,
                      });
                    }
                  }}
                >
                  <div className="card-head">
                    <div className="card-title">
                      <span className={`status-dot ${agent.status}`} />
                      <span>{agent.displayAgent}</span>
                      <span className="pill source-pill">
                        {isChat ? <MessageSquare size={10} /> : <TerminalIcon size={10} />}
                        {isChat ? t('workspaces.sourceChat') : t('workspaces.sourceTerminal')}
                      </span>
                    </div>
                    <div className="card-head-right">
                      <span className={agentStatusPillClass(agent.status)}>{agentStatusLabel(agent.status)}</span>
                      <ChevronRight size={15} className="muted-icon" />
                    </div>
                  </div>
                  <div className="card-subtitle clamp-2">{agent.title}</div>
                </button>
              );
            })}
          </section>
        )}

        {terminals.length > 0 && (
          <section className="list-section" aria-label={t('workspaces.terminalsHeading')}>
            <div className="list-section-title">
              <TerminalIcon size={14} />
              <span>{t('workspaces.terminalsHeading')}</span>
              <span className="pill">{terminals.length}</span>
            </div>
            {terminals.map((term: WorkspaceTerminalItem) => (
              <button
                key={term.key}
                type="button"
                className="card card-interactive"
                onClick={() =>
                  onOpenTerminal({
                    machineId: term.machineId,
                    terminal: term.terminal,
                    workspaceKey: selectedWorkspace.key,
                  })
                }
              >
                <div className="card-head">
                  <div className="card-title">
                    <TerminalIcon size={14} />
                    <span>{term.title}</span>
                  </div>
                  <div className="card-head-right">
                    <span className="pill mono">{term.terminal}</span>
                    <ChevronRight size={15} className="muted-icon" />
                  </div>
                </div>
                {term.cwd && <div className="card-subtitle mono clamp-1">{term.cwd}</div>}
              </button>
            ))}
          </section>
        )}
      </div>
    );
  }

  // Level 1: All workspaces across online machines.
  const offlineMachines = machines.filter((m) => m.status !== 'ready');

  return (
    <div className="main-scroll">
      <div className="section-header">
        <h2 className="section-title">{t('workspaces.title')}</h2>
        <button type="button" className="btn sm" onClick={onRefresh} disabled={syncing}>
          <RefreshCw size={13} className={syncing ? 'spin' : ''} />
          {t('hubs.refresh')}
        </button>
      </div>

      {syncing && workspaces.length === 0 ? (
        <div className="empty-state">{t('workspaces.loading')}</div>
      ) : workspaces.length === 0 ? (
        <div className="empty-state">{t('workspaces.empty')}</div>
      ) : (
        workspaces.map((ws) => {
          const urgent = ws.blockedCount > 0;
          return (
            <button
              key={ws.key}
              type="button"
              className={`card card-interactive ${urgent ? 'urgent' : ''}`}
              onClick={() => onSelectWorkspace(ws.key)}
            >
              <div className="card-head">
                <div className="card-title">
                  <FolderGit2 size={15} />
                  <span>{ws.title}</span>
                </div>
                <div className="card-head-right">
                  {ws.blockedCount > 0 && <span className="pill danger">{t('workspaces.badgeBlocked', { count: ws.blockedCount })}</span>}
                  {ws.workingCount > 0 && <span className="pill warn">{t('workspaces.badgeWorking', { count: ws.workingCount })}</span>}
                  {ws.doneCount > 0 && ws.blockedCount === 0 && (
                    <span className="pill ok">{t('workspaces.badgeDone', { count: ws.doneCount })}</span>
                  )}
                  <ChevronRight size={15} className="muted-icon" />
                </div>
              </div>
              <div className="card-subtitle mono clamp-1">
                {showMachineTag ? `${ws.machineLabel}${ws.displayCwd ? ` · ${ws.displayCwd}` : ''}` : ws.displayCwd || ws.machineLabel}
              </div>
              <div className="badge-row">
                <span className="pill">
                  <Bot size={11} />
                  {t('workspaces.countAgents', { count: ws.agents.length })}
                </span>
                <span className="pill">
                  <TerminalIcon size={11} />
                  {t('workspaces.countTerminals', { count: ws.terminals.length })}
                </span>
              </div>
            </button>
          );
        })
      )}

      {offlineMachines.length > 0 && (
        <div className="card-subtitle">{offlineMachines.map((m) => `${m.label || m.id}: ${m.status}`).join(' · ')}</div>
      )}
    </div>
  );
}
