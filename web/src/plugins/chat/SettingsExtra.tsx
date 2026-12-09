// The chat plugin's section at the end of its Settings page.
//
// In the user's scope: the machines whose chat host runs, each with its
// sessions (open one, stop one, stop the host); the machines where none
// runs are one folded line, since a host starts with the first chat.
// In a machine's scope: that machine's host, and the folders trusted there
// (each can be revoked, with Undo): what lives on one machine is managed on
// its page. A session's or a folder's row has the menu of what it names (its
// folder copied or revealed, the chat opened or its id copied).
import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';
import { Copy, ExternalLink, FolderCheck, FolderTree, Server, ShieldOff, Square } from 'lucide-react';
import { openMenu, type MenuEntry } from '../../contextMenu';
import { confirmDialog } from '../../dialog';
import { t } from '../../i18n';
import { formatSize } from '../../lib/files';
import { useStore } from '../../state/store';
import {
  Card,
  copyWithFeedback,
  EmptyState,
  ErrorState,
  HoldButton,
  List,
  ListRow,
  LoadingState,
  RefreshButton,
  Section,
  StatusBadge,
  since,
  undoToast,
  useAsyncAction,
  type Status,
} from '../../ui';
import type { PluginSettingsProps } from '../api';
import { FileExplorerService, serviceRegistry } from '../platform';
import { isPluginOn } from '../registry';
import { ChatFailure, chatApi, reasonText } from './api';
import { stateLabel } from './ChatHeader';
import { agentName, kindIcon, openChat } from './ops';
import type { ChatHostOverview, TrustedFolder } from './protocol';

/** A failure's words: the chat host's code, else the message. */
const errorText = (e: unknown) => (e instanceof ChatFailure ? reasonText(e) : e instanceof Error ? e.message : reasonText(e));

/** The entries of a folder on machine m: Copy Path, and Reveal in Explorer
 * while the File Explorer is on. */
function folderEntries(m: string, cwd: string): MenuEntry[] {
  const out: MenuEntry[] = [{ label: t('chat.manage.copyFolder'), icon: <Copy />, run: () => void copyWithFeedback(cwd) }];
  const explorer = isPluginOn('files') ? serviceRegistry.peek(FileExplorerService) : undefined;
  if (explorer)
    out.push({
      label: t('chat.manage.revealFolder'),
      icon: <FolderTree />,
      run: () => {
        useStore.getState().showSettingsTab(false);
        explorer.revealInExplorer(m, cwd);
      },
    });
  return out;
}

/** A session's state in which stopping it ends a turn. */
const busyState = (state: string) => state === 'working' || state === 'waiting' || state === 'starting';

const HOST_STATUS: Record<ChatHostOverview['status'], Status> = {
  running: 'running',
  stopped: 'stopped',
  offline: 'offline',
  error: 'error',
};

function HostBadge({ h }: { h: ChatHostOverview }) {
  return <StatusBadge status={HOST_STATUS[h.status]}>{t(`chat.manage.hostStatus.${h.status}`)}</StatusBadge>;
}

export function ChatSettingsExtra({ viewOnly, machine }: PluginSettingsProps) {
  return (
    <div className="chat-manage" data-chat-manage>
      {/* Each machine's own: another machine starts over, and what was
          asked of the one before cannot land. */}
      <Hosts key={`hosts:${machine ?? ''}`} viewOnly={viewOnly} machine={machine} />
      {machine ? <Trusted key={`trusted:${machine}`} viewOnly={viewOnly} machine={machine} /> : <TrustedElsewhere />}
    </div>
  );
}

function Hosts({ viewOnly, machine }: { viewOnly: boolean; machine?: string }) {
  const [hosts, setHosts] = useState<ChatHostOverview[]>();
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    const all = await chatApi.hosts();
    setHosts(machine ? all.filter((h) => h.machine === machine) : all);
  }, [machine]);
  const [refresh, refreshing] = useAsyncAction(load, errorText);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const act = async (key: string, run: () => Promise<unknown>) => {
    if (viewOnly || busy) return;
    setBusy(key);
    setError('');
    try {
      await run();
      await load();
    } catch (e) {
      setError(reasonText(e));
    } finally {
      setBusy(undefined);
    }
  };
  const stopHost = async (h: ChatHostOverview) => {
    const live = h.sessions.filter((s) => s.state !== 'closed').length;
    if (
      live > 0 &&
      !(await confirmDialog({
        title: t('chat.manage.stopHostTitle', { machine: h.label }),
        message: t('chat.manage.stopHostMessage', { n: live }),
        confirm: t('chat.manage.stopHost'),
        danger: true,
      }))
    )
      return;
    await act(`host:${h.machine}`, () => chatApi.stopHost(h.machine));
  };

  const shown = hosts?.filter((h) => machine || h.running || h.status === 'error') ?? [];
  const idle = machine ? [] : (hosts ?? []).filter((h) => !shown.includes(h));
  return (
    <Section
      title={t('chat.manage.hostsTitle')}
      description={t(machine ? 'chat.manage.hostDesc' : 'chat.manage.hostsDesc')}
      actions={<RefreshButton state={refreshing} onRefresh={() => void refresh()} />}
      data-chat-hosts=""
    >
      {error && <ErrorState>{error}</ErrorState>}
      {!hosts && refreshing.busy && <LoadingState />}
      {!hosts && refreshing.error && <ErrorState onRetry={() => void refresh()}>{refreshing.error}</ErrorState>}
      {hosts && !shown.length && !idle.length && <EmptyState>{t('chat.manage.noHosts')}</EmptyState>}
      {hosts && !machine && !shown.length && idle.length > 0 && <EmptyState>{t('chat.manage.noneRunning')}</EmptyState>}
      {shown.map((h) => (
        <HostCard key={h.machine} h={h} viewOnly={viewOnly} busy={busy} onStopHost={stopHost} onAct={act} />
      ))}
      {idle.length > 0 && (
        <details className="chat-idle-hosts">
          <summary className="muted small">{t('chat.manage.idleSummary', { n: idle.length })}</summary>
          <List label={t('chat.manage.idleSummary', { n: idle.length })}>
            {idle.map((h) => (
              <ListRow
                key={h.machine}
                icon={<Server />}
                title={h.label}
                badge={<HostBadge h={h} />}
                data-host={h.machine}
                data-status={h.status}
              />
            ))}
          </List>
        </details>
      )}
    </Section>
  );
}

function HostCard({
  h,
  viewOnly,
  busy,
  onStopHost,
  onAct,
}: {
  h: ChatHostOverview;
  viewOnly: boolean;
  busy?: string;
  onStopHost(h: ChatHostOverview): void;
  onAct(key: string, run: () => Promise<unknown>): void;
}) {
  const started = h.startedAt ? Date.parse(h.startedAt) : NaN;
  // A host that does not run has no numbers of its own to show.
  const stats = h.running
    ? [
        h.pid ? t('chat.manage.pid', { pid: h.pid }) : undefined,
        h.version ? t('chat.manage.version', { version: h.version }) : undefined,
        h.liveAgents !== undefined ? t('chat.manage.liveAgents', { n: h.liveAgents }) : undefined,
        t('chat.manage.totalChats', { n: h.totalChats }),
        h.totalBytes !== undefined ? formatSize(h.totalBytes) : undefined,
        h.conns !== undefined ? t('chat.manage.conns', { n: h.conns }) : undefined,
        Number.isFinite(started) ? t('chat.manage.started', { when: since(started) }) : undefined,
      ].filter(Boolean)
    : [];
  return (
    <Card data-host={h.machine} data-status={h.status}>
      <div className="chat-host-head">
        <Server className="chat-host-icon" aria-hidden />
        <span className="chat-host-name ellipsis">{h.label}</span>
        <HostBadge h={h} />
        {!viewOnly && h.running && (
          <button type="button" className="sm danger chat-host-stop" disabled={busy === `host:${h.machine}`} onClick={() => onStopHost(h)}>
            <Square aria-hidden /> {t('chat.manage.stopHost')}
          </button>
        )}
      </div>
      {stats.length > 0 && <div className="small muted chat-host-stats">{stats.join(' · ')}</div>}
      {h.error && <ErrorState>{reasonText(new ChatFailure(h.error, h.message ?? ''))}</ErrorState>}
      {!h.running && !h.error && <div className="small muted">{t('chat.manage.hostNotStarted')}</div>}
      {h.sessions.length > 0 ? (
        <List label={t('chat.manage.sessions')}>
          {h.sessions.map((s) => {
            const Icon = kindIcon(s.kind);
            const key = `session:${h.machine}\n${s.chat}`;
            const open = () => {
              // The chat's tab is shown; the settings tab stays open beside it.
              useStore.getState().showSettingsTab(false);
              void openChat(h.machine, s.chat, s.kind);
            };
            const stop = () => onAct(key, () => chatApi.close(h.machine, s.chat));
            const busyNow = busyState(s.state) || !!s.starting;
            const menu = (e: MouseEvent) =>
              openMenu(e, [
                { label: t('chat.manage.openChat'), icon: <ExternalLink />, run: open },
                'sep',
                ...(s.cwd ? folderEntries(h.machine, s.cwd) : []),
                { label: t('chat.copyId'), icon: <Copy />, run: () => void copyWithFeedback(s.chat) },
                ...(!viewOnly && s.state !== 'closed'
                  ? ([
                      'sep',
                      {
                        label: t('chat.close'),
                        danger: true,
                        hold: busyNow ? t('chat.stopHold', { agent: agentName(s.kind) }) : undefined,
                        run: stop,
                      },
                    ] as MenuEntry[])
                  : []),
              ]);
            return (
              <ListRow
                key={s.chat}
                data-chat={s.chat}
                onContextMenu={menu}
                icon={<Icon />}
                title={s.title || agentName(s.kind)}
                meta={[stateLabel(s.state) ?? s.state, s.pid ? t('chat.manage.pid', { pid: s.pid }) : '', s.cwd, formatSize(s.bytes)]
                  .filter(Boolean)
                  .join(' · ')}
                actions={
                  <>
                    <button
                      type="button"
                      className="icon sm"
                      title={t('chat.manage.openChat')}
                      aria-label={t('chat.manage.openChat')}
                      onClick={open}
                    >
                      <ExternalLink />
                    </button>
                    {!viewOnly && s.state !== 'closed' && busyNow && (
                      // Ending a turn that runs: held (docs/features/52-ui-components.md,
                      // the guards); a click that cannot be held asks.
                      <HoldButton
                        className="sm"
                        danger
                        disabled={busy === key}
                        hint={t('chat.manage.stopSessionHold', { agent: agentName(s.kind) })}
                        onConfirm={stop}
                        onFallback={() =>
                          void confirmDialog({
                            title: t('chat.manage.stopSession'),
                            message: t('chat.stopHold', { agent: agentName(s.kind) }),
                            confirm: t('chat.manage.stopSession'),
                            danger: true,
                          }).then((ok) => ok && stop())
                        }
                      >
                        {t('chat.manage.stopSession')}
                      </HoldButton>
                    )}
                    {!viewOnly && s.state !== 'closed' && !busyNow && (
                      <button type="button" className="sm danger" disabled={busy === key} onClick={stop}>
                        {t('chat.manage.stopSession')}
                      </button>
                    )}
                  </>
                }
              />
            );
          })}
        </List>
      ) : (
        h.running && <div className="small muted">{t('chat.manage.noSessions')}</div>
      )}
    </Card>
  );
}

/** The user's scope: trusted folders are each machine's, managed on its
 * page. */
function TrustedElsewhere() {
  const machine = useStore((s) => (s.machineId && s.machines[s.machineId] ? s.machines[s.machineId] : s.machines[s.order[0]]));
  if (!machine) return null;
  return (
    <Section title={t('chat.manage.trustedTitle')} description={t('chat.manage.trustedPerMachine')}>
      <div>
        <button type="button" className="sm" onClick={() => useStore.getState().openSettings({ machine: machine.id, page: 'chat' })}>
          {t('chat.manage.trustedOpen', { machine: machine.label })}
        </button>
      </div>
    </Section>
  );
}

function Trusted({ viewOnly, machine }: { viewOnly: boolean; machine: string }) {
  const ready = useStore((s) => s.machines[machine]?.status === 'ready');
  const [folders, setFolders] = useState<TrustedFolder[]>();
  const [revoking, setRevoking] = useState<string>();
  const [error, setError] = useState('');
  const req = useRef(0);
  const load = useCallback(async () => {
    const id = ++req.current;
    if (!ready) {
      setFolders(undefined);
      throw new Error(t('chat.manage.machineOffline'));
    }
    let list: TrustedFolder[];
    try {
      list = await chatApi.trusted(machine);
    } catch (e) {
      // A host that does not run yet: started to read them (not from a
      // read-only page, which says so instead).
      if (!(e instanceof ChatFailure && e.code === 'not_running')) throw e;
      if (viewOnly) throw new Error(t('chat.manage.hostNotRunning'));
      list = await chatApi.startTrusted(machine);
    }
    if (id === req.current) setFolders(list);
  }, [machine, ready, viewOnly]);
  const [refresh, state] = useAsyncAction(load, errorText);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  const revoke = async (cwd: string) => {
    if (viewOnly || revoking) return;
    setRevoking(cwd);
    setError('');
    try {
      await chatApi.untrust(machine, cwd);
      // Trusting it again puts it back (the host pins the folder anew).
      undoToast(t('chat.manage.revoked', { cwd }), async () => {
        await chatApi.trust(machine, cwd);
        await load();
      });
      await load();
    } catch (e) {
      setError(reasonText(e));
    } finally {
      setRevoking(undefined);
    }
  };
  return (
    <Section
      title={t('chat.manage.trustedTitle')}
      description={t('chat.manage.trustedDesc')}
      actions={<RefreshButton state={state} onRefresh={() => void refresh()} />}
      data-chat-trusted=""
    >
      {error && <ErrorState>{error}</ErrorState>}
      {!folders && state.busy && <LoadingState />}
      {!folders && state.error && <ErrorState onRetry={ready ? () => void refresh() : undefined}>{state.error}</ErrorState>}
      {folders && folders.length === 0 && <EmptyState icon={<FolderCheck />}>{t('chat.manage.noTrusted')}</EmptyState>}
      {folders && folders.length > 0 && (
        <List label={t('chat.manage.trustedTitle')}>
          {folders.map((f) => {
            const at = f.at ? Date.parse(f.at) : NaN;
            return (
              <ListRow
                key={f.cwd}
                data-cwd={f.cwd}
                onContextMenu={(e) =>
                  openMenu(e, [
                    ...folderEntries(machine, f.cwd),
                    ...(!viewOnly
                      ? (['sep', { label: t('chat.manage.revoke'), danger: true, run: () => void revoke(f.cwd) }] as MenuEntry[])
                      : []),
                  ])
                }
                icon={<FolderCheck />}
                title={
                  <span className="mono" title={f.cwd}>
                    {f.cwd}
                  </span>
                }
                meta={Number.isFinite(at) ? t('chat.manage.trustedAt', { when: since(at) }) : undefined}
                actions={
                  !viewOnly && (
                    <button type="button" className="sm danger" disabled={revoking === f.cwd} onClick={() => void revoke(f.cwd)}>
                      <ShieldOff aria-hidden /> {t('chat.manage.revoke')}
                    </button>
                  )
                }
              />
            );
          })}
        </List>
      )}
    </Section>
  );
}
