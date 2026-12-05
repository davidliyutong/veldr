// Right-sidebar panel for Agent Collaboration, laid out as the other panels
// are: the tabs (with icons; only the shown tab keeps its label) and Refresh
// in the panel's header (PanelActions), then the tab's lists in boxes,
// switches for on/off settings and cards for the forms:
//   - Workspaces tab: per-workspace Collaboration MCP & Managed Config switches (default OFF),
//     a workspace configured by choosing its machine and one of its workspaces
//   - Agents tab: active sessions, per-recipient auto-wake opt-in & cross-workspace access
//   - Mailbox tab: session inbox viewer (16 KiB / 500 / 7d)
//   - Managed Config tab: Git-backed skills/agents/rules/mcp publisher with executable MCP confirmation (a dialog) & node activation,
//     the repository's and the nodes' folders shown in the system's file manager or the file explorer
import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type FormEvent,
  type ReactNode,
} from 'react';
import {
  Bot,
  FileCog,
  FileText,
  FolderCog,
  FolderGit2,
  FolderOpen,
  FolderTree,
  Inbox,
  Lock,
  Mail,
  MailOpen,
  Plus,
  RefreshCw,
  Server,
  ShieldAlert,
  X,
  type LucideIcon,
} from 'lucide-react';
import { locale, t, type MessageKey } from '../../i18n';
import { useCanAdmin } from '../../access';
import { workspaceTitle } from '../../actions';
import { useStore } from '../../state/store';
import { useTerms } from '../../state/terms';
import type { MachineState } from '../../lib/machine';
import type { Layout } from '../../term/layout';
import { AgentIcon } from '../../components/AgentIcon';
import { Picker, type PickerItem } from '../../components/Picker';
import { agentKind } from '../../conversation/kinds';
import { FileExplorerService, useService } from '../platform';
import { usePluginOn } from '../registry';
import {
  Badge,
  Dialog,
  EmptyState,
  ErrorState,
  PanelActions,
  Segmented,
  Select,
  Spinner,
  Switch as KitSwitch,
  TabPanel,
  Tabs,
} from '../../ui';
import {
  activateManagedConfig,
  clearPendingConfirmation,
  collabErrorText,
  loadCollab,
  loadMailbox,
  publishManagedConfig,
  setSessionPermissions,
  setSessionWake,
  setWorkspaceToggles,
  useCollab,
  type CollabConfigFile,
  type CollabSession,
  type CollabWorkspace,
} from './api';
import { COLLAB_PLUGIN, CrossWorkspace, Tier, type CrossWorkspaceMode, type PermissionTier } from './constants';
import './collab.css';

/** The panel's tabs. */
const Tab = {
  Workspaces: 'workspaces',
  Agents: 'agents',
  Mailbox: 'mailbox',
  Config: 'config',
} as const;
type TabId = (typeof Tab)[keyof typeof Tab];

const TABS: ReadonlyArray<readonly [TabId, LucideIcon]> = [
  [Tab.Workspaces, FolderCog],
  [Tab.Agents, Bot],
  [Tab.Mailbox, Inbox],
  [Tab.Config, FileCog],
];

/** The cross-workspace modes as the choices offer them. */
const CROSS_MODES: ReadonlyArray<readonly [CrossWorkspaceMode, MessageKey]> = [
  [CrossWorkspace.AlwaysAsk, 'collab.workspaces.crossAlwaysAsk'],
  [CrossWorkspace.FullAccess, 'collab.workspaces.crossFullAccess'],
];

/** The tiers, from the least to the most a session may do. */
const TIERS: readonly PermissionTier[] = [Tier.Restricted, Tier.Standard, Tier.FullAccess];

/** An agent kind's name for people (the registry's), else its id. */
const agentTitle = (kind: string): string => agentKind(kind)?.title ?? kind;

/** Items as a list in the user's language ("a, b, and c"). */
const listText = (items: readonly string[]): string => new Intl.ListFormat(locale).format(items);

export function CollabPanel() {
  const [tab, setTab] = useState<TabId>(Tab.Workspaces);
  const loading = useCollab((s) => s.loading);
  const error = useCollab((s) => s.error);
  const viewOnly = useStore((s) => s.viewOnly);

  useEffect(() => {
    void loadCollab();
  }, []);

  const refreshLabel = loading ? t('collab.loading') : t('collab.refresh');
  return (
    <div className="collab-panel" data-panel={COLLAB_PLUGIN}>
      <PanelActions>
        <Tabs<TabId>
          idBase="collab"
          size="sm"
          aria-label={t('plugins.collab.title')}
          value={tab}
          onChange={setTab}
          tabs={TABS.map(([id, Icon]) => {
            const label = t(`collab.tab.${id}`);
            return {
              value: id,
              label: (
                <span className="collab-tab" title={label}>
                  <Icon aria-hidden />
                  <span className="collab-tab-label">{label}</span>
                </span>
              ),
            };
          })}
        />
        <button
          type="button"
          className="icon"
          data-action="refresh"
          title={refreshLabel}
          aria-label={refreshLabel}
          aria-busy={loading}
          disabled={loading}
          onClick={() => void loadCollab()}
        >
          {loading ? <Spinner /> : <RefreshCw />}
        </button>
      </PanelActions>
      <div className="collab-body">
        {viewOnly && (
          <div className="callout">
            <Lock />
            <span>{t('collab.viewOnly')}</span>
          </div>
        )}
        {error && <ErrorState onRetry={() => void loadCollab()}>{error}</ErrorState>}
        <TabPanel idBase="collab" value={tab}>
          {tab === Tab.Workspaces && <WorkspacesTab viewOnly={viewOnly} />}
          {tab === Tab.Agents && <AgentsTab viewOnly={viewOnly} />}
          {tab === Tab.Mailbox && <MailboxTab />}
          {tab === Tab.Config && <ManagedConfigTab viewOnly={viewOnly} />}
        </TabPanel>
      </div>
    </div>
  );
}

/** What a tab or a box says it is for, in the dim text. */
const Hint = ({ children }: { children: ReactNode }) => <p className="collab-hint">{children}</p>;

/** A tab's content: its hint, why its last change failed, then its own. */
function TabSection({ hint, error, children }: { hint: string; error?: string; children: ReactNode }) {
  return (
    <div className="collab-section">
      <Hint>{hint}</Hint>
      {error && <ErrorState>{error}</ErrorState>}
      {children}
    </div>
  );
}

/** What an empty list says, under its icon. */
function EmptyNote({ icon: Icon, text }: { icon: LucideIcon; text: string }) {
  return <EmptyState icon={<Icon />}>{text}</EmptyState>;
}

/** A box of Rows. */
const List = ({ children }: { children: ReactNode }) => <ul className="collab-list">{children}</ul>;

/** A row of a List: its head, then its lines and settings. */
const Row = ({ className, ...p }: ComponentProps<'li'>) => <li {...p} className={className ? `collab-row ${className}` : 'collab-row'} />;

/** A row's first line: its icon, title, tags and actions. */
const RowHead = (p: Omit<ComponentProps<'div'>, 'className'>) => <div {...p} className="collab-row-head" />;

/** A row's icon. */
const RowIcon = ({ icon: Icon }: { icon: LucideIcon }) => <Icon className="collab-row-icon" aria-hidden />;

/** A row's title (mono: an id). */
const RowTitle = ({ mono, children }: { mono?: boolean; children: ReactNode }) => (
  <span className={mono ? 'collab-row-title mono ellipsis' : 'collab-row-title ellipsis'}>{children}</span>
);

/** A line of a row in the dim text: one line cut short (ellipsis, the
 * whole in title), or a path (code). */
function RowSub({ ellipsis, code, title, children }: { ellipsis?: boolean; code?: boolean; title?: string; children: ReactNode }) {
  const className = ['collab-row-sub', code && 'collab-path', (ellipsis || code) && 'ellipsis'].filter(Boolean).join(' ');
  return code ? (
    <code className={className} title={title}>
      {children}
    </code>
  ) : (
    <div className={className} title={title}>
      {children}
    </div>
  );
}

/** A card: its title, then its fields; a form when it submits. */
function Card({
  title,
  onSubmit,
  children,
  ...p
}: {
  title: string;
  onSubmit?: (e: FormEvent<HTMLFormElement>) => void;
  children: ReactNode;
}) {
  const body = (
    <>
      <div className="collab-card-title">{title}</div>
      {children}
    </>
  );
  return onSubmit ? (
    <form {...p} className="collab-card" onSubmit={onSubmit}>
      {body}
    </form>
  ) : (
    <div {...p} className="collab-card">
      {body}
    </div>
  );
}

/** A field of a card: its name above its control, which a press on the
 * name focuses (a picker's, a button, is beside it instead: picker). */
function Field({ label, picker, children, ...p }: { label: string; picker?: boolean; children: ReactNode }) {
  const El = picker ? 'div' : 'label';
  return (
    <El {...p} className="collab-field">
      <span>{label}</span>
      {children}
    </El>
  );
}

/** A card's or a confirmation's buttons, at the end. */
const Actions = ({ children }: { children: ReactNode }) => <div className="collab-actions">{children}</div>;

/** A heading of a tab's lists. */
const Heading = ({ children }: { children: ReactNode }) => <h4 className="collab-heading">{children}</h4>;

/** A setting of a row or form: its name, and its control at the end. */
function Setting({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="collab-setting">
      <span className="collab-setting-label">{label}</span>
      {children}
    </div>
  );
}

/** An on/off switch, as the settings have (toggle: what it is, for its
 * row's hooks). */
function Switch({
  checked,
  label,
  disabled,
  toggle,
  onChange,
}: {
  checked: boolean;
  label: string;
  disabled?: boolean;
  toggle?: string;
  onChange: (next: boolean) => void;
}) {
  return (
    <span className="collab-switch" data-toggle={toggle}>
      <KitSwitch checked={checked} aria-label={label} disabled={disabled} onChange={onChange} />
    </span>
  );
}

/** How a session may reach other workspaces: one of two. */
function CrossModeChoice({
  value,
  disabled,
  onChange,
}: {
  value: CrossWorkspaceMode;
  disabled?: boolean;
  onChange: (mode: CrossWorkspaceMode) => void;
}) {
  return (
    <Segmented
      size="sm"
      aria-label={t('collab.workspaces.crossMode')}
      options={CROSS_MODES.map(([mode, label]) => ({ value: mode, label: t(label) }))}
      value={value}
      disabled={disabled}
      onChange={onChange}
    />
  );
}

/** The machines a workspace is configured on: every machine of the hub, in
 * the sidebar's order, by name (a collaboration node is a machine of this
 * hub, by its id). */
function nodeItems(order: readonly string[], machines: Record<string, MachineState>): PickerItem[] {
  return order.flatMap((id) => {
    const m = machines[id];
    if (!m) return [];
    return [
      {
        value: id,
        label: m.label,
        description: m.kind === 'local' ? (m.info?.hostname ?? t('settings.scope.thisComputer')) : (m.target ?? m.platform),
        icon: <span className={`mstatus ms-${m.status}`} aria-hidden />,
        keywords: [id, m.platform, m.target].filter(Boolean).join(' '),
      },
    ];
  });
}

/** The workspaces of machine node to choose from: those of its layout (once
 * this page has read it: a machine's is read when it is first shown) by the
 * names the sidebar gives them, then those collaboration knows there (one
 * configured, one with a session) by id. A workspace is chosen by its id. */
function workspaceItems(
  node: string,
  layout: Layout | undefined,
  workspaces: readonly CollabWorkspace[],
  sessions: readonly CollabSession[],
): PickerItem[] {
  const items: PickerItem[] = (layout?.workspaces ?? []).map((w) => ({
    value: w.id,
    label: workspaceTitle(node, w),
    description: w.cwd || undefined,
    keywords: w.id,
  }));
  const listed = new Set(items.map((i) => i.value));
  for (const x of [...workspaces, ...sessions]) {
    if (x.nodeId !== node || listed.has(x.workspaceId)) continue;
    listed.add(x.workspaceId);
    items.push({ value: x.workspaceId, label: x.workspaceId });
  }
  return items;
}

/** A workspace's name as the sidebar shows it, once this page has read its
 * machine's layout; its id until then. */
function WorkspaceName({ node, id }: { node: string; id: string }) {
  const layout = useTerms((s) => s.machines[node]?.layout);
  const w = layout?.workspaces.find((x) => x.id === id);
  return <>{w ? workspaceTitle(node, w) : id}</>;
}

function WorkspacesTab({ viewOnly }: { viewOnly: boolean }) {
  const workspaces = useCollab((s) => s.workspaces);
  const sessions = useCollab((s) => s.sessions);
  const machines = useStore((s) => s.machines);
  const order = useStore((s) => s.order);
  const shownMachine = useStore((s) => s.machineId);
  const shownWorkspace = useStore((s) => s.workspaceId);
  // The machine and workspace chosen, else the ones shown (or the first).
  const [pickedNode, setPickedNode] = useState<string>();
  const [pickedWorkspace, setPickedWorkspace] = useState<string>();
  const nodes = useMemo(() => nodeItems(order, machines), [order, machines]);
  const isNode = (id: string | undefined): id is string => !!id && nodes.some((n) => n.value === id);
  const nodeId = isNode(pickedNode) ? pickedNode : isNode(shownMachine) ? shownMachine : nodes[0]?.value;
  const layout = useTerms((s) => (nodeId ? s.machines[nodeId]?.layout : undefined));
  const choices = useMemo(
    () => (nodeId ? workspaceItems(nodeId, layout, workspaces, sessions) : []),
    [nodeId, layout, workspaces, sessions],
  );
  const shownHere = nodeId === shownMachine && choices.some((w) => w.value === shownWorkspace) ? shownWorkspace : undefined;
  const workspaceId = pickedWorkspace ?? shownHere ?? choices[0]?.value;
  const [mcpEnabled, setMcpEnabled] = useState(false);
  const [managedConfigEnabled, setManagedConfigEnabled] = useState(false);
  const [crossMode, setCrossMode] = useState<CrossWorkspaceMode>(CrossWorkspace.AlwaysAsk);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  const apply = async (
    n: string,
    w: string,
    patch: { mcpEnabled?: boolean; managedConfigEnabled?: boolean; crossWorkspaceMode?: CrossWorkspaceMode },
  ) => {
    setBusy(true);
    setErr('');
    try {
      await setWorkspaceToggles(n, w, patch);
    } catch (e) {
      setErr(collabErrorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <TabSection hint={t('collab.workspaces.hint')} error={err}>
      {workspaces.length === 0 ? (
        <EmptyNote icon={FolderCog} text={t('collab.workspaces.empty')} />
      ) : (
        <List>
          {workspaces.map((ws) => (
            <Row key={ws.workspaceKey} data-workspace={ws.workspaceKey}>
              <RowHead title={`${ws.nodeId}/${ws.workspaceId}`}>
                <RowTitle>
                  <WorkspaceName node={ws.nodeId} id={ws.workspaceId} />
                </RowTitle>
                <RowSub ellipsis>{machines[ws.nodeId]?.label ?? ws.nodeId}</RowSub>
              </RowHead>
              <Setting label={t('collab.workspaces.mcp')}>
                <Switch
                  checked={ws.mcpEnabled}
                  label={t('collab.workspaces.mcp')}
                  disabled={viewOnly || busy}
                  toggle="mcp"
                  onChange={(on) => void apply(ws.nodeId, ws.workspaceId, { mcpEnabled: on })}
                />
              </Setting>
              <Setting label={t('collab.workspaces.managedConfig')}>
                <Switch
                  checked={ws.managedConfigEnabled}
                  label={t('collab.workspaces.managedConfig')}
                  disabled={viewOnly || busy}
                  toggle="managedConfig"
                  onChange={(on) => void apply(ws.nodeId, ws.workspaceId, { managedConfigEnabled: on })}
                />
              </Setting>
              <Setting label={t('collab.workspaces.crossMode')}>
                <CrossModeChoice
                  value={ws.crossWorkspaceMode}
                  disabled={viewOnly || busy}
                  onChange={(mode) => void apply(ws.nodeId, ws.workspaceId, { crossWorkspaceMode: mode })}
                />
              </Setting>
            </Row>
          ))}
        </List>
      )}
      {!viewOnly && (
        <Card
          title={t('collab.workspaces.addTitle')}
          data-configure-workspace=""
          onSubmit={(e) => {
            e.preventDefault();
            if (!nodeId || !workspaceId) return;
            void apply(nodeId, workspaceId, {
              mcpEnabled,
              managedConfigEnabled,
              crossWorkspaceMode: crossMode,
            });
          }}
        >
          <div className="collab-fields">
            <Field label={t('collab.workspaces.node')} picker data-field="node">
              <Picker
                items={nodes}
                value={nodeId}
                keepOrder
                noneLabel={t('collab.workspaces.noNode')}
                placeholder={t('collab.workspaces.findNode')}
                label={t('collab.workspaces.node')}
                aria-label={t('collab.workspaces.node')}
                onChange={(id) => {
                  setPickedNode(id);
                  setPickedWorkspace(undefined);
                }}
              />
            </Field>
            <Field label={t('collab.workspaces.workspace')} picker data-field="workspace">
              <Picker
                items={choices}
                value={workspaceId}
                keepOrder
                disabled={!nodeId}
                noneLabel={t('collab.workspaces.noWorkspace')}
                placeholder={t('collab.workspaces.findWorkspace')}
                emptyText={t('collab.workspaces.noWorkspaces')}
                label={t('collab.workspaces.workspace')}
                aria-label={t('collab.workspaces.workspace')}
                // A workspace this page cannot list (its machine not shown
                // yet) is chosen by its id.
                create={(id) => t('collab.workspaces.useId', { id })}
                onCreate={setPickedWorkspace}
                onChange={setPickedWorkspace}
              />
            </Field>
          </div>
          <Setting label={t('collab.workspaces.mcp')}>
            <Switch checked={mcpEnabled} label={t('collab.workspaces.mcp')} onChange={setMcpEnabled} />
          </Setting>
          <Setting label={t('collab.workspaces.managedConfig')}>
            <Switch checked={managedConfigEnabled} label={t('collab.workspaces.managedConfig')} onChange={setManagedConfigEnabled} />
          </Setting>
          <Setting label={t('collab.workspaces.crossMode')}>
            <CrossModeChoice value={crossMode} onChange={setCrossMode} />
          </Setting>
          <Actions>
            <button type="submit" className="primary" disabled={busy || !nodeId || !workspaceId}>
              {t('collab.workspaces.save')}
            </button>
          </Actions>
        </Card>
      )}
    </TabSection>
  );
}

function AgentsTab({ viewOnly }: { viewOnly: boolean }) {
  const sessions = useCollab((s) => s.sessions);
  const machines = useStore((s) => s.machines);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  const toggleWake = async (sessionId: string, enabled: boolean) => {
    setBusy(true);
    setErr('');
    try {
      await setSessionWake(sessionId, enabled);
    } catch (e) {
      setErr(collabErrorText(e));
    } finally {
      setBusy(false);
    }
  };

  const updatePerm = async (sessionId: string, patch: { tier?: PermissionTier; crossWorkspace?: CrossWorkspaceMode }) => {
    setBusy(true);
    setErr('');
    try {
      await setSessionPermissions(sessionId, patch);
    } catch (e) {
      setErr(collabErrorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <TabSection hint={t('collab.agents.hint')} error={err}>
      {sessions.length === 0 ? (
        <EmptyNote icon={Bot} text={t('collab.agents.empty')} />
      ) : (
        <List>
          {sessions.map((s) => {
            const kind = agentTitle(s.agentKind);
            const machine = machines[s.nodeId]?.label ?? s.nodeId;
            const where = `${machine}/${s.workspaceId}`;
            return (
              <Row key={s.sessionId} data-session={s.sessionId}>
                <RowHead>
                  <AgentIcon kind={s.agentKind} className="collab-agent-icon" title={kind} />
                  <RowTitle mono>{s.sessionId}</RowTitle>
                  <Badge className="collab-kind">{kind}</Badge>
                </RowHead>
                <RowSub ellipsis title={`${where} · ${s.cwd}`}>
                  {machine}/<WorkspaceName node={s.nodeId} id={s.workspaceId} /> · {s.cwd}
                </RowSub>
                <Setting label={t('collab.agents.wake')}>
                  <Switch
                    checked={s.wakeEnabled}
                    label={t('collab.agents.wake')}
                    disabled={viewOnly || busy}
                    toggle="wake"
                    onChange={(on) => void toggleWake(s.sessionId, on)}
                  />
                </Setting>
                <Setting label={t('collab.agents.tier')}>
                  <Segmented
                    size="sm"
                    aria-label={t('collab.agents.tier')}
                    options={TIERS.map((tier) => ({ value: tier, label: t(`collab.agents.tier.${tier}`) }))}
                    value={s.permissions.tier}
                    disabled={viewOnly || busy}
                    onChange={(tier) => void updatePerm(s.sessionId, { tier })}
                  />
                </Setting>
                <Setting label={t('collab.workspaces.crossMode')}>
                  <CrossModeChoice
                    value={s.permissions.crossWorkspace}
                    disabled={viewOnly || busy}
                    onChange={(mode) => void updatePerm(s.sessionId, { crossWorkspace: mode })}
                  />
                </Setting>
              </Row>
            );
          })}
        </List>
      )}
    </TabSection>
  );
}

function MailboxTab() {
  const sessions = useCollab((s) => s.sessions);
  const mailboxBySession = useCollab((s) => s.mailboxBySession);
  const [selected, setSelected] = useState(() => sessions[0]?.sessionId ?? '');
  const [err, setErr] = useState('');

  useEffect(() => {
    if (!selected && sessions.length > 0) setSelected(sessions[0]!.sessionId);
  }, [selected, sessions]);

  useEffect(() => {
    if (!selected) return;
    setErr('');
    void loadMailbox(selected).catch((e) => setErr(collabErrorText(e)));
  }, [selected]);

  const messages = selected ? (mailboxBySession[selected] ?? []) : [];

  return (
    <TabSection hint={t('collab.mailbox.hint')}>
      <Field label={t('collab.mailbox.selectSession')} picker data-field="session">
        <Select
          aria-label={t('collab.mailbox.selectSession')}
          items={sessions.map((s) => ({
            value: s.sessionId,
            label: t('collab.mailbox.session', { session: s.sessionId, agent: agentTitle(s.agentKind) }),
            keywords: s.agentKind,
          }))}
          value={selected || undefined}
          onChange={setSelected}
        />
      </Field>
      {err && <ErrorState>{err}</ErrorState>}
      {messages.length === 0 ? (
        <EmptyNote icon={Inbox} text={t('collab.mailbox.empty')} />
      ) : (
        <List>
          {messages.map((m) => (
            <Row key={m.id} className={m.readAt ? 'collab-message' : 'collab-message unread'} data-message={m.id}>
              <RowHead>
                <RowIcon icon={m.readAt ? MailOpen : Mail} />
                <RowTitle>{m.subject || m.id}</RowTitle>
                <Badge tone={m.readAt ? 'neutral' : 'accent'}>{m.readAt ? t('collab.mailbox.read') : t('collab.mailbox.unread')}</Badge>
              </RowHead>
              <RowSub ellipsis>
                {t('collab.mailbox.from', { from: m.fromSessionId })} · {t('collab.mailbox.chain', { chain: m.chainId })}
              </RowSub>
              <pre className="collab-message-body">{m.body}</pre>
            </Row>
          ))}
        </List>
      )}
    </TabSection>
  );
}

/** Shows a folder of the managed config, on machine node, with the file
 * explorer's own actions: in the system's file manager (Reveal in Finder;
 * Reveal in File Manager elsewhere), which the hub offers only for its own
 * machine to a page on its computer, and never to a view-only page, as it
 * runs a program there; and in the app's file explorer while it is on and
 * the machine connected. The hub's own machine's folders (the hub's state
 * and data directories) are its administrators'. */
function FolderActions({ node, path, viewOnly }: { node: string; path: string; viewOnly: boolean }) {
  const machine = useStore((s) => s.machines[node]);
  const explorerSvc = useService(FileExplorerService);
  const revealable = useSyncExternalStore(
    useCallback((onChange) => explorerSvc?.useRevealable.subscribe(onChange) ?? (() => {}), [explorerSvc]),
    () => explorerSvc?.useRevealable.getState()[node] === true,
    () => false,
  );
  const explorer = usePluginOn('files');
  const admin = useCanAdmin();
  useEffect(() => {
    explorerSvc?.loadRevealable(node);
  }, [explorerSvc, node]);
  const reachable = machine?.kind !== 'local' || admin;
  const system = t(machine?.info?.os === 'darwin' ? 'files.revealInFinder' : 'files.revealInFileManager');
  const inApp = t('files.revealInExplorer');
  return (
    <span className="collab-folder-actions">
      {revealable && reachable && !viewOnly && explorerSvc && (
        <button
          type="button"
          className="icon sm"
          data-reveal="system"
          title={system}
          aria-label={system}
          onClick={() => void explorerSvc.revealInSystem(node, path)}
        >
          <FolderOpen />
        </button>
      )}
      {explorer && reachable && machine?.status === 'ready' && explorerSvc && (
        <button
          type="button"
          className="icon sm"
          data-reveal="explorer"
          title={inApp}
          aria-label={inApp}
          onClick={() => explorerSvc.revealInExplorer(node, path)}
        >
          <FolderTree />
        </button>
      )}
    </span>
  );
}

function ManagedConfigTab({ viewOnly }: { viewOnly: boolean }) {
  const initialFiles = useCollab((s) => s.configFiles);
  const releases = useCollab((s) => s.configReleases);
  const activations = useCollab((s) => s.nodeActivations);
  const repository = useCollab((s) => s.configRepository);
  const pendingConfirmation = useCollab((s) => s.pendingConfirmation);
  const machines = useStore((s) => s.machines);

  const [draftFiles, setDraftFiles] = useState<CollabConfigFile[]>(() => initialFiles);
  const [newPath, setNewPath] = useState('rules/safety.md');
  const [newContent, setNewContent] = useState('');
  const [summary, setSummary] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (draftFiles.length === 0 && initialFiles.length > 0) setDraftFiles(initialFiles);
  }, [draftFiles.length, initialFiles]);

  const addFile = () => {
    const p = newPath.trim();
    if (!p) return;
    setDraftFiles((prev) => [...prev.filter((f) => f.path !== p), { path: p, content: newContent }]);
    setNewContent('');
  };

  const removeFile = (path: string) => {
    setDraftFiles((prev) => prev.filter((f) => f.path !== path));
  };

  const doPublish = async (confirm = false) => {
    setBusy(true);
    setErr('');
    try {
      await publishManagedConfig({
        files: draftFiles.map((f) => ({ path: f.path, content: f.content })),
        summary: summary.trim() || undefined,
        ...(confirm && pendingConfirmation ? { confirmExecutableMcp: true, confirmationToken: pendingConfirmation.confirmationToken } : {}),
      });
    } catch (e) {
      setErr(collabErrorText(e));
    } finally {
      setBusy(false);
    }
  };

  const doActivate = async (version?: string) => {
    const nodeIds = Object.keys(machines);
    if (nodeIds.length === 0) return;
    setBusy(true);
    setErr('');
    try {
      await activateManagedConfig(nodeIds, version);
    } catch (e) {
      setErr(collabErrorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <TabSection hint={t('collab.config.hint')} error={err}>
      {repository && (
        <List>
          <Row data-config-repository="">
            <RowHead>
              <RowIcon icon={FolderGit2} />
              <RowTitle>{t('collab.config.repository')}</RowTitle>
              {repository.node && <FolderActions node={repository.node} path={repository.path} viewOnly={viewOnly} />}
            </RowHead>
            <RowSub code title={repository.path}>
              {repository.path}
            </RowSub>
            <RowSub>{t('collab.config.repositoryHint')}</RowSub>
          </Row>
        </List>
      )}
      {pendingConfirmation && (
        <Dialog
          title={t('collab.config.confirmTitle')}
          className="collab-confirm"
          data-exec-mcp-confirm=""
          onCancel={() => clearPendingConfirmation()}
        >
          <div className="dialog-body collab-confirm-body">
            <div className="callout warning">
              <ShieldAlert />
              <span>{t('collab.config.confirmHint')}</span>
            </div>
            <ul className="collab-exec-list">
              {pendingConfirmation.executableMcp.map((entry) => (
                <li key={`${entry.path}:${entry.serverName}`}>
                  <div className="collab-exec-name">
                    <strong>{entry.serverName}</strong>
                    <span className="muted ellipsis">{entry.path}</span>
                  </div>
                  <code>
                    {entry.command} {entry.args.join(' ')}
                  </code>
                </li>
              ))}
            </ul>
          </div>
          <div className="dialog-actions">
            <button type="button" disabled={busy} onClick={() => clearPendingConfirmation()}>
              {t('collab.config.cancelConfirm')}
            </button>
            <button type="button" className="primary" data-confirm-exec-mcp="" disabled={busy} onClick={() => void doPublish(true)}>
              {t('collab.config.confirmPublish')}
            </button>
          </div>
        </Dialog>
      )}
      {!viewOnly && (
        <Card title={t('collab.config.publishTitle')}>
          <Field label={t('collab.config.path')}>
            <input
              className="input mono"
              value={newPath}
              placeholder={t('collab.config.pathPlaceholder')}
              onChange={(e) => setNewPath(e.target.value)}
            />
          </Field>
          <Field label={t('collab.config.content')}>
            <textarea className="input collab-textarea" rows={4} value={newContent} onChange={(e) => setNewContent(e.target.value)} />
          </Field>
          <Actions>
            <button type="button" className="sm" disabled={busy || !newPath.trim()} onClick={addFile}>
              <Plus /> {t('collab.config.addFile')}
            </button>
          </Actions>
          {draftFiles.length > 0 && (
            <ul className="collab-files">
              {draftFiles.map((f) => (
                <li key={f.path} className="collab-file">
                  <FileText aria-hidden />
                  <code className="ellipsis" title={f.path}>
                    {f.path}
                  </code>
                  <button
                    type="button"
                    className="icon sm danger"
                    title={t('collab.config.removeFile')}
                    aria-label={t('collab.config.removeFileNamed', { path: f.path })}
                    onClick={() => removeFile(f.path)}
                  >
                    <X />
                  </button>
                </li>
              ))}
            </ul>
          )}
          <Field label={t('collab.config.summary')}>
            <input
              className="input"
              value={summary}
              placeholder={t('collab.config.summaryPlaceholder')}
              onChange={(e) => setSummary(e.target.value)}
            />
          </Field>
          <Actions>
            <button type="button" className="primary" data-publish-config="" disabled={busy} onClick={() => void doPublish(false)}>
              {t('collab.config.publish')}
            </button>
          </Actions>
        </Card>
      )}
      <Heading>{t('collab.config.releases')}</Heading>
      {releases.length === 0 ? (
        <Hint>{t('collab.config.noReleases')}</Hint>
      ) : (
        <List>
          {releases.map((r) => (
            <Row key={r.version} data-release={r.version}>
              <RowHead>
                <RowTitle mono>{r.version}</RowTitle>
                <Badge title={t('collab.config.fileCount', { n: r.fileCount })}>
                  <FileText aria-hidden />
                  {r.fileCount}
                </Badge>
                {!viewOnly && (
                  <button type="button" className="sm collab-row-action" disabled={busy} onClick={() => void doActivate(r.version)}>
                    {t('collab.config.activate')}
                  </button>
                )}
              </RowHead>
              {/* The publisher's summary, which the hub keeps as given (none
                  when none was). */}
              <RowSub>{r.summary || t('collab.config.noSummary')}</RowSub>
            </Row>
          ))}
        </List>
      )}
      {activations.length > 0 && (
        <>
          <Heading>{t('collab.config.activations')}</Heading>
          <List>
            {activations.map((a) => {
              const node = machines[a.nodeId]?.label ?? a.nodeId;
              return (
                <Row key={a.nodeId} data-activation={a.nodeId}>
                  <RowHead>
                    <RowIcon icon={Server} />
                    <span className="ellipsis" title={a.activePath ?? undefined}>
                      {a.activeVersion
                        ? t('collab.config.activeOn', { node, version: a.activeVersion })
                        : t('collab.config.noneActiveOn', { node })}
                    </span>
                    {a.activePath && <FolderActions node={a.nodeId} path={a.activePath} viewOnly={viewOnly} />}
                  </RowHead>
                  {a.retainedVersions.length > 0 && (
                    <RowSub>{t('collab.config.retained', { versions: listText(a.retainedVersions) })}</RowSub>
                  )}
                </Row>
              );
            })}
          </List>
        </>
      )}
    </TabSection>
  );
}
