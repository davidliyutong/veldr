// Right-sidebar panel for Agent Collaboration, laid out as the other panels
// are: the tabs (with icons; only the shown tab keeps its label) and Refresh
// in the panel's header (PanelActions), then the tab's lists in boxes,
// switches for on/off settings and cards for the forms:
//   - Workspaces tab: per-workspace Collaboration MCP & Managed Config switches (default OFF),
//     a workspace configured by choosing its machine and one of its workspaces; each
//     with how many of its agents have their MCP server, Show / Stop / Delete, a
//     menu of the same, and its name changed in place (a double click)
//   - Agents tab: the agents as a tree of who started whom, each with its
//     nickname (changed in place), its chat's live state, whether it has its MCP
//     server, Show / Stop / Delete (a session whose chat is gone: End), a menu of
//     the same, and its auto-wake (on by default), tier & cross-workspace access
//   - Activity tab: what agents did through the tools, the latest first
//   - Messages tab: an agent's messages, received (still queued, or how they
//     reached it) and sent (what became of them)
//   - Managed Config tab: the Git-backed skills/agents/rules/mcp files, edited as files in
//     the app's editor (a save there makes a version; what is wrong with a file is said
//     beside it), executable MCP confirmation (a dialog) & node activation, the repository's
//     and the nodes' folders shown in the system's file manager or the file explorer
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type CSSProperties,
  type FormEvent,
  type MouseEvent,
  type ReactNode,
} from 'react';
import {
  Activity as ActivityIcon,
  Bot,
  ChevronDown,
  ChevronRight,
  CircleStop,
  Copy,
  Eye,
  FileCog,
  FilePen,
  FilePlus,
  FileText,
  Filter,
  FolderCog,
  FolderGit2,
  FolderOpen,
  FolderTree,
  Hand,
  Inbox,
  ListX,
  Lock,
  Mail,
  MailOpen,
  MailX,
  Pencil,
  Plug,
  RefreshCw,
  Rocket,
  Save,
  Server,
  ShieldAlert,
  Trash2,
  Unplug,
  type LucideIcon,
} from 'lucide-react';
import { hasMessage, locale, t, type MessageKey } from '../../i18n';
import { choiceDialog, confirmDialog } from '../../dialog';
import { openMenu, type MenuEntry, type MenuItem } from '../../contextMenu';
import { useCanAdmin } from '../../access';
import { actions, workspaceTitle } from '../../actions';
import { useStore } from '../../state/store';
import { useTerms } from '../../state/terms';
import type { MachineState } from '../../lib/machine';
import type { Layout } from '../../term/layout';
import { AgentIcon } from '../../components/AgentIcon';
import { useFollowFile } from '../../components/PluginPane';
import { Picker, type PickerItem } from '../../components/Picker';
import { selectScope } from '../../selectionScope';
import { FileExplorerService, serviceRegistry, useService } from '../platform';
import { ensurePluginLoaded, usePluginOn } from '../registry';
import {
  Badge,
  copyWithFeedback,
  Dialog,
  EmptyState,
  ErrorState,
  HoldButton,
  InlineRename,
  PanelActions,
  Segmented,
  Select,
  SelectionBar,
  showToast,
  Spinner,
  StatusBadge,
  Switch as KitSwitch,
  TabPanel,
  Tabs,
  runBatch,
  undoToast,
  usePersistentState,
  useSelection,
  type ListSelection,
} from '../../ui';
import { clickSelection } from '../../ui/selection';
import { quotedNames } from '../../actions/context';
import {
  activateManagedConfig,
  clearPendingConfirmation,
  CollabError,
  collabErrorText,
  createConfigFile,
  deactivateManagedConfig,
  removeConfigRelease,
  resumeAgent,
  deleteAgent,
  endSession,
  ensureConfigFolders,
  giveBackView,
  loadCollab,
  loadConfigWorking,
  loadMessages,
  removeWorkspace,
  saveManagedConfig,
  setSessionPermissions,
  setSessionWake,
  setWorkspaceToggles,
  stopAgent,
  stopWorkspace,
  useCollab,
  withdrawMessage,
  type CollabActivity,
  type CollabConfigProblem,
  type CollabConfigRelease,
  type CollabConfigWorking,
  type CollabMessage,
  type CollabSession,
  type CollabWorkspace,
  type WorkspaceStopped,
} from './api';
import {
  agentName,
  agentTitle,
  atWork,
  fileOf,
  folderEntries,
  hasPane,
  hasWorkspace,
  Link,
  openFile,
  sentenceWith,
  shownChat,
  showAgent,
  showWorkspace,
  STATE_STATUS,
  stateText,
  WorkspaceName,
} from './agents';
import { linkText, MCP_STATUS, reasonText } from './reach';
import { actionText, PageLink } from './Approvals';
import { COLLAB_PLUGIN, CrossWorkspace, Tier, type CrossWorkspaceMode, type PermissionTier } from './constants';
import type { Status } from '../../ui/status';
import './collab.css';

/** The panel's tabs. */
const Tab = {
  Workspaces: 'workspaces',
  Agents: 'agents',
  Activity: 'activity',
  Messages: 'messages',
  Config: 'config',
} as const;
type TabId = (typeof Tab)[keyof typeof Tab];

const TABS: ReadonlyArray<readonly [TabId, LucideIcon]> = [
  [Tab.Workspaces, FolderCog],
  [Tab.Agents, Bot],
  [Tab.Activity, ActivityIcon],
  [Tab.Messages, Inbox],
  [Tab.Config, FileCog],
];

/** The cross-workspace modes as the choices offer them. */
const CROSS_MODES: ReadonlyArray<readonly [CrossWorkspaceMode, MessageKey]> = [
  [CrossWorkspace.AlwaysAsk, 'collab.workspaces.crossAlwaysAsk'],
  [CrossWorkspace.FullAccess, 'collab.workspaces.crossFullAccess'],
];

/** The tiers, from the least to the most a session may do. */
const TIERS: readonly PermissionTier[] = [Tier.Restricted, Tier.Standard, Tier.FullAccess];

/** Items as a list in the user's language ("a, b, and c"). */
const listText = (items: readonly string[]): string => new Intl.ListFormat(locale).format(items);

/** Whether v is one of the panel's tabs (a value kept by an earlier build
 * may be none). */
const isTab = (v: unknown): v is TabId => TABS.some(([id]) => id === v);

export function CollabPanel() {
  // The tab chosen comes back when the panel is shown again.
  const [kept, setTab] = usePersistentState<TabId>('collab.tab', Tab.Workspaces);
  const tab = isTab(kept) ? kept : Tab.Workspaces;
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
          {tab === Tab.Agents && <AgentsTab viewOnly={viewOnly} onWorkspaces={() => setTab(Tab.Workspaces)} />}
          {tab === Tab.Activity && <ActivityTab />}
          {tab === Tab.Messages && <MessagesTab viewOnly={viewOnly} />}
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

/** Copies text, saying so (or that it could not). */
const copyText = (text: string) => void copyWithFeedback(text);

/** Shows a folder of machine node in the File Explorer (while it is on). */
const revealFolder = (node: string, path: string) => serviceRegistry.peek(FileExplorerService)?.revealInExplorer(node, path);

/** A row's menu at the pointer, or under the button that opens it. */
function menuAt(e: MouseEvent, entries: MenuEntry[]) {
  if (e.type === 'contextmenu') return openMenu(e, entries);
  const r = e.currentTarget.getBoundingClientRect();
  openMenu(
    { clientX: r.left, clientY: r.bottom + 2, preventDefault: () => e.preventDefault(), stopPropagation: () => e.stopPropagation() },
    entries,
  );
}

/** A row's click with ⌘/Ctrl or Shift selects it with others, as in every
 * list (ui/useSelection.ts); a plain click, and a click on one of the
 * row's controls, is not the selection's. */
const pickRow = (sel: ListSelection, id: string) => (e: MouseEvent) => {
  if (clickSelection(e) === 'only') return;
  if ((e.target as HTMLElement).closest('button, input, select, a, [role="switch"], [role="radio"], [role="combobox"]')) return;
  sel.click(e, id);
};

/** A Shift-click selects rows, not their text. */
const noTextRange = (e: MouseEvent) => {
  if (e.shiftKey && !(e.target as HTMLElement).closest('input, textarea')) e.preventDefault();
};

/** How many of a workspace's agents have their MCP server: nothing with no
 * agent there, else the count, drawn as the worst of their states. */
function McpCoverage({ sessions }: { sessions: readonly CollabSession[] }) {
  const links = sessions.flatMap((s) => (s.mcp ? [s.mcp] : []));
  if (links.length === 0) return null;
  const count = (st: string) => links.filter((l) => l.status === st).length;
  const failed = count('failed');
  const pending = count('pending');
  const status: Status = failed ? 'error' : pending ? 'busy' : count('injected') ? 'ready' : 'off';
  return (
    <StatusBadge
      status={status}
      data-coverage={`${count('injected')}/${links.length}`}
      title={t('collab.workspaces.coverageTitle', { injected: count('injected'), pending, failed, off: count('off') })}
    >
      {t('collab.workspaces.coverage', { injected: count('injected'), n: links.length })}
    </StatusBadge>
  );
}

/** A guard of stopping collaboration in workspaces (docs/features/52-ui-
 * components.md, the guards): ask when agents at work would end (or, from
 * the keyboard, whenever agents are there), hold when agents are there but
 * none at work, nothing when none is (an Undo then). */
type StopGuard = 'ask' | 'hold' | 'none';

/** The ids of the workspaces' keys, and what stopping them ends that this
 * page knows: their agent sessions, those of them other agents started that
 * run (which end), and those of these at work. */
function stopCount(list: readonly CollabWorkspace[], sessions: readonly CollabSession[]) {
  const keys = new Set(list.map((w) => w.workspaceKey));
  const there = sessions.filter((s) => keys.has(s.workspaceKey));
  const started = there.filter((s) => s.startedBy && s.chat && s.running);
  return { agents: there.length, started: started.length, working: started.filter(atWork).length };
}

const stopGuard = (c: ReturnType<typeof stopCount>): StopGuard => (c.working > 0 ? 'ask' : c.agents > 0 ? 'hold' : 'none');

/** What turning Collaboration MCP off in workspaces cancels or cuts off:
 * the prompts waiting for the user there, and the agents running there. */
function offCount(list: readonly CollabWorkspace[]) {
  const s = useCollab.getState();
  const keys = new Set(list.filter((w) => w.mcpEnabled).map((w) => w.workspaceKey));
  return {
    approvals: Object.values(s.approvals).filter((a) => keys.has(a.workspaceKey)).length,
    questions: Object.values(s.questions).filter((q) => keys.has(q.workspaceKey)).length,
    agents: s.sessions.filter((x) => keys.has(x.workspaceKey) && x.running).length,
  };
}

function WorkspacesTab({ viewOnly }: { viewOnly: boolean }) {
  const workspaces = useCollab((s) => s.workspaces);
  const sessions = useCollab((s) => s.sessions);
  const machines = useStore((s) => s.machines);
  const order = useStore((s) => s.order);
  const shownMachine = useStore((s) => s.machineId);
  const shownWorkspace = useStore((s) => s.workspaceId);
  // The machine and workspace chosen, else the ones shown (or the first);
  // what the card was set to comes back when the panel is shown again.
  const [pickedNode, setPickedNode] = usePersistentState<string | undefined>('collab.configure.node', undefined);
  const nodes = useMemo(() => nodeItems(order, machines), [order, machines]);
  const isNode = (id: string | undefined): id is string => !!id && nodes.some((n) => n.value === id);
  const nodeId = isNode(pickedNode) ? pickedNode : isNode(shownMachine) ? shownMachine : nodes[0]?.value;
  const [pickedWorkspace, setPickedWorkspace] = usePersistentState<string | undefined>('collab.configure.workspace', undefined, {
    scope: nodeId ?? '',
  });
  const layout = useTerms((s) => (nodeId ? s.machines[nodeId]?.layout : undefined));
  const choices = useMemo(
    () => (nodeId ? workspaceItems(nodeId, layout, workspaces, sessions) : []),
    [nodeId, layout, workspaces, sessions],
  );
  const shownHere = nodeId === shownMachine && choices.some((w) => w.value === shownWorkspace) ? shownWorkspace : undefined;
  const workspaceId = pickedWorkspace ?? shownHere ?? choices[0]?.value;
  const [mcpEnabled, setMcpEnabled] = usePersistentState('collab.configure.mcp', false);
  const [managedConfigEnabled, setManagedConfigEnabled] = usePersistentState('collab.configure.managedConfig', false);
  const [crossMode, setCrossMode] = usePersistentState<CrossWorkspaceMode>('collab.configure.cross', CrossWorkspace.AlwaysAsk);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [renaming, setRenaming] = useState<string>();
  const layouts = useTerms((s) => s.machines);

  const run = async (fn: () => Promise<unknown>) => {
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
  const apply = (
    n: string,
    w: string,
    patch: { mcpEnabled?: boolean; managedConfigEnabled?: boolean; crossWorkspaceMode?: CrossWorkspaceMode },
  ) => run(() => setWorkspaceToggles(n, w, patch));

  /** The workspace as the sidebar has it, once this page read its layout. */
  const inLayout = (ws: CollabWorkspace) => layouts[ws.nodeId]?.layout?.workspaces.find((w) => w.id === ws.workspaceId);
  const nameOf = (ws: CollabWorkspace): string => {
    const w = inLayout(ws);
    return w ? workspaceTitle(ws.nodeId, w) : ws.workspaceId;
  };
  const sessionsOf = (ws: CollabWorkspace) => sessions.filter((s) => s.nodeId === ws.nodeId && s.workspaceId === ws.workspaceId);
  const failed = (r: { failed: { error: unknown }[] }, n: number) => {
    if (r.failed.length) throw new Error(t('ui.batch.failed', { failed: r.failed.length, n, error: collabErrorText(r.failed[0].error) }));
  };

  /** Turns Collaboration MCP off in workspaces: it cancels the prompts
   * waiting for the user there and cuts the running agents off their
   * tools, which cannot be put back, so it asks first when there are any;
   * else it is done at once. Several are put back from the toast. */
  const turnOff = async (list: CollabWorkspace[]) => {
    const on = list.filter((w) => w.mcpEnabled);
    if (on.length === 0) return;
    const c = offCount(on);
    if (c.approvals + c.questions + c.agents > 0) {
      const ok = await confirmDialog({
        title:
          on.length === 1
            ? t('collab.workspaces.mcpOffTitle', { name: nameOf(on[0]!) })
            : t('collab.workspaces.mcpOffNTitle', { n: on.length }),
        message: [
          on.length > 1 ? t('collab.workspaces.named', { names: quotedNames(on.map(nameOf)) }) : '',
          t('collab.workspaces.mcpOffMessage', c),
        ]
          .filter(Boolean)
          .join(' '),
        confirm: t('collab.workspaces.mcpOff'),
        danger: true,
      });
      if (!ok) return;
    }
    await run(async () => {
      const r = await runBatch(on, (w) => setWorkspaceToggles(w.nodeId, w.workspaceId, { mcpEnabled: false }));
      failed(r, on.length);
      if (on.length > 1)
        undoToast(t('collab.workspaces.mcpOffDone', { n: on.length }), async () => {
          const back = await runBatch(on, (w) => setWorkspaceToggles(w.nodeId, w.workspaceId, { mcpEnabled: true }));
          failed(back, on.length);
        });
    });
  };
  const turnOn = (list: CollabWorkspace[]) =>
    run(async () => {
      const off = list.filter((w) => !w.mcpEnabled);
      const r = await runBatch(off, (w) => setWorkspaceToggles(w.nodeId, w.workspaceId, { mcpEnabled: true }));
      failed(r, off.length);
      if (off.length > 1)
        undoToast(t('collab.workspaces.mcpOnDone', { n: off.length }), async () => {
          const back = await runBatch(off, (w) => setWorkspaceToggles(w.nodeId, w.workspaceId, { mcpEnabled: false }));
          failed(back, off.length);
        });
    });

  /** What stopping ended, said once; put back from the toast (the switch on
   * again) only where nothing but the switch changed: an agent stopped or
   * a terminal closed is not brought back by it. */
  const stopped = (list: CollabWorkspace[], results: Array<WorkspaceStopped | undefined>) => {
    const agents = results.reduce((n, r) => n + (r?.stoppedAgents.length ?? 0), 0);
    const terminals = results.reduce((n, r) => n + (r?.closedTerminals.length ?? 0), 0);
    const msg =
      list.length === 1
        ? t('collab.workspaces.stopped', { name: nameOf(list[0]!), agents, terminals })
        : t('collab.workspaces.stoppedN', { n: list.length, agents, terminals });
    const back = list.filter((w, i) => w.mcpEnabled && results[i]);
    if (agents + terminals === 0 && back.length > 0)
      undoToast(msg, async () => {
        const r = await runBatch(back, (w) => setWorkspaceToggles(w.nodeId, w.workspaceId, { mcpEnabled: true }));
        failed(r, back.length);
      });
    else showToast(msg);
  };

  /** Stops collaboration in workspaces after the guard their agents call
   * for (held: the user held the control, which is the guard). */
  const stopMany = async (list: CollabWorkspace[], held = false) => {
    if (list.length === 0) return;
    const c = stopCount(list, sessions);
    if (!held && stopGuard(c) !== 'none') {
      const one = list.length === 1;
      const ok = await confirmDialog({
        title: one ? t('collab.workspaces.stopTitle', { name: nameOf(list[0]!) }) : t('collab.workspaces.stopNTitle', { n: list.length }),
        message: one
          ? t('collab.workspaces.stopMessage', { agents: c.agents, started: c.started })
          : t('collab.workspaces.stopNMessage', { names: quotedNames(list.map(nameOf)), agents: c.agents, started: c.started }),
        confirm: one ? t('collab.workspaces.stop') : t('collab.workspaces.stopN', { n: list.length }),
        danger: true,
      });
      if (!ok) return;
    }
    await run(async () => {
      const ended = new Map<CollabWorkspace, WorkspaceStopped>();
      const r = await runBatch(list, async (w) => void ended.set(w, await stopWorkspace(w.nodeId, w.workspaceId)));
      sel.clear();
      if (ended.size)
        stopped(
          list,
          list.map((w) => ended.get(w)),
        );
      failed(r, list.length);
    });
  };
  const stop = (ws: CollabWorkspace, held = false) => stopMany([ws], held);
  /** What a hold on Stop says it ends ("Ends 2 agents and the terminals
   * agents opened."). */
  const stopHold = (list: CollabWorkspace[]) => {
    const started = stopCount(list, sessions).started;
    return started > 0 ? t('collab.workspaces.stopHold', { agents: started }) : t('collab.workspaces.stopHoldTerminals');
  };

  /** Removes the collaboration setups of workspaces, which cannot be undone:
   * one question that names them and says what ends, with stopping instead
   * as the answer that keeps the sessions and settings. */
  const removeMany = async (list: CollabWorkspace[]) => {
    if (list.length === 0) return;
    const c = stopCount(list, sessions);
    const one = list.length === 1;
    const { answer } = await choiceDialog({
      title: one ? t('collab.workspaces.deleteTitle', { name: nameOf(list[0]!) }) : t('collab.workspaces.deleteNTitle', { n: list.length }),
      message: one
        ? t('collab.workspaces.deleteMessage', { agents: c.agents, started: c.started })
        : t('collab.workspaces.deleteNMessage', { names: quotedNames(list.map(nameOf)), agents: c.agents, started: c.started }),
      confirm: one ? t('collab.workspaces.delete') : t('collab.workspaces.deleteNConfirm', { n: list.length }),
      alt: t('collab.workspaces.stopInstead'),
      danger: true,
    });
    if (answer === 'alt') return stopMany(list, true);
    if (answer !== 'confirm') return;
    await run(async () => {
      const ended: WorkspaceStopped[] = [];
      const r = await runBatch(list, async (w) => void ended.push(await removeWorkspace(w.nodeId, w.workspaceId)));
      sel.clear();
      const done = ended;
      const agents = done.reduce((n, x) => n + x.stoppedAgents.length, 0);
      const terminals = done.reduce((n, x) => n + x.closedTerminals.length, 0);
      if (done.length)
        showToast(
          one
            ? t('collab.workspaces.deleted', { name: nameOf(list[0]!), agents, terminals })
            : t('collab.workspaces.deletedN', { n: done.length, agents, terminals }),
        );
      failed(r, list.length);
    });
  };

  const show = (ws: CollabWorkspace) => showWorkspace(ws.nodeId, ws.workspaceId);

  // Workspaces selected together: their menu, the bar and Delete act on all
  // of them, each item on those it applies to (and saying how many).
  const keys = useMemo(() => workspaces.map((w) => w.workspaceKey), [workspaces]);
  const picked = (ids: string[]) => workspaces.filter((w) => ids.includes(w.workspaceKey));
  const sel = useSelection({ ids: keys, enabled: !viewOnly, onDelete: (ids) => void removeMany(picked(ids)) });

  /** Stop as a menu item: held when that is its guard, asking otherwise
   * (from the keyboard the menu asks for a held item itself). */
  const stopItem = (list: CollabWorkspace[], label: string): MenuItem => {
    const guard = stopGuard(stopCount(list, sessions));
    return {
      label,
      icon: <CircleStop />,
      danger: true,
      disabled: busy,
      ...(guard === 'hold' ? { hold: stopHold(list), run: () => void stopMany(list, true) } : { run: () => void stopMany(list) }),
    };
  };
  const manyMenu = (list: CollabWorkspace[]): MenuEntry[] => {
    const off = list.filter((w) => !w.mcpEnabled);
    const on = list.filter((w) => w.mcpEnabled);
    return [
      ...(off.length
        ? [{ label: t('collab.workspaces.mcpOnN', { n: off.length }), icon: <Plug />, disabled: busy, run: () => void turnOn(off) }]
        : []),
      ...(on.length
        ? [{ label: t('collab.workspaces.mcpOffN', { n: on.length }), icon: <Unplug />, disabled: busy, run: () => void turnOff(on) }]
        : []),
      'sep',
      stopItem(list, t('collab.workspaces.stopN', { n: list.length })),
      {
        label: t('collab.workspaces.deleteN', { n: list.length }),
        icon: <Trash2 />,
        danger: true,
        disabled: busy,
        run: () => void removeMany(list),
      },
    ];
  };

  const menuOf = (ws: CollabWorkspace): MenuEntry[] => {
    const many = sel.menu(ws.workspaceKey);
    return many.length > 1 ? manyMenu(picked(many)) : oneMenu(ws);
  };
  const oneMenu = (ws: CollabWorkspace): MenuEntry[] => [
    { label: t('collab.workspaces.show'), icon: <Eye />, disabled: !inLayout(ws), run: () => show(ws) },
    { label: t('collab.copyId'), icon: <Copy />, run: () => copyText(`${ws.nodeId}/${ws.workspaceId}`) },
    'sep',
    ...(viewOnly
      ? []
      : [
          ws.mcpEnabled
            ? { label: t('collab.workspaces.mcpOffOne'), icon: <Unplug />, disabled: busy, run: () => void turnOff([ws]) }
            : { label: t('collab.workspaces.mcpOnOne'), icon: <Plug />, disabled: busy, run: () => void turnOn([ws]) },
          stopItem([ws], t('collab.workspaces.stop')),
          { label: t('collab.workspaces.delete'), icon: <Trash2 />, danger: true, disabled: busy, run: () => void removeMany([ws]) },
        ]),
    'sep',
    { label: t('collab.rename'), icon: <Pencil />, disabled: viewOnly || !inLayout(ws), run: () => setRenaming(ws.workspaceKey) },
  ];

  return (
    <TabSection hint={t('collab.workspaces.hint')} error={err}>
      {workspaces.length === 0 ? (
        <EmptyNote icon={FolderCog} text={t('collab.workspaces.empty')} />
      ) : (
        <div className="collab-select" {...sel.listProps}>
          {sel.count > 1 && (
            <SelectionBar count={sel.count} onClear={sel.clear}>
              <button type="button" className="sm" data-bulk="menu" onClick={(e) => menuAt(e, manyMenu(picked(sel.selected)))}>
                {t('collab.selection.actions')}
              </button>
            </SelectionBar>
          )}
          <List>
            {workspaces.map((ws) => {
              const guard = stopGuard(stopCount([ws], sessions));
              return (
                <Row
                  key={ws.workspaceKey}
                  data-workspace={ws.workspaceKey}
                  data-sel-id={ws.workspaceKey}
                  className={sel.isSelected(ws.workspaceKey) ? 'picked' : undefined}
                  onClick={pickRow(sel, ws.workspaceKey)}
                  onMouseDown={noTextRange}
                  onContextMenu={(e) => menuAt(e, menuOf(ws))}
                >
                  <RowHead title={`${ws.nodeId}/${ws.workspaceId}`}>
                    {renaming === ws.workspaceKey ? (
                      <InlineRename
                        value={inLayout(ws)?.name ?? ''}
                        className="collab-rename"
                        onDone={(value) => {
                          setRenaming(undefined);
                          // An empty name changes nothing.
                          if (value && value !== inLayout(ws)?.name) actions.renameWorkspace(ws.nodeId, ws.workspaceId, value);
                        }}
                      />
                    ) : (
                      <span
                        className="collab-row-title ellipsis"
                        data-rename=""
                        title={!viewOnly && inLayout(ws) ? t('collab.renameHint') : undefined}
                        onDoubleClick={() => !viewOnly && inLayout(ws) && setRenaming(ws.workspaceKey)}
                      >
                        <WorkspaceName node={ws.nodeId} id={ws.workspaceId} />
                      </span>
                    )}
                    <RowSub ellipsis>{machines[ws.nodeId]?.label ?? ws.nodeId}</RowSub>
                    <McpCoverage sessions={sessionsOf(ws)} />
                  </RowHead>
                  <Setting label={t('collab.workspaces.mcp')}>
                    <Switch
                      checked={ws.mcpEnabled}
                      label={t('collab.workspaces.mcp')}
                      disabled={viewOnly || busy}
                      toggle="mcp"
                      onChange={(on) => void (on ? apply(ws.nodeId, ws.workspaceId, { mcpEnabled: true }) : turnOff([ws]))}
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
                  <div className="collab-row-actions">
                    {inLayout(ws) && (
                      <button type="button" className="sm" data-action="show" onClick={() => show(ws)}>
                        {t('collab.workspaces.show')}
                      </button>
                    )}
                    {!viewOnly && (
                      <>
                        {guard === 'hold' ? (
                          // Agents are there, none at work: held (a click that
                          // cannot be held asks).
                          <HoldButton
                            className="sm"
                            danger
                            data-action="stop"
                            disabled={busy}
                            hint={t('collab.holdTo', { what: stopHold([ws]) })}
                            onConfirm={() => void stop(ws, true)}
                            onFallback={() => void stop(ws)}
                          >
                            {t('collab.workspaces.stop')}
                          </HoldButton>
                        ) : (
                          <button type="button" className="sm" data-action="stop" disabled={busy} onClick={() => void stop(ws)}>
                            {t('collab.workspaces.stop')}
                          </button>
                        )}
                        <button
                          type="button"
                          className="sm danger"
                          data-action="delete"
                          disabled={busy}
                          onClick={() => void removeMany([ws])}
                        >
                          {t('collab.workspaces.delete')}
                        </button>
                      </>
                    )}
                  </div>
                </Row>
              );
            })}
          </List>
        </div>
      )}
      {!viewOnly && (
        <Card
          title={t('collab.workspaces.addTitle')}
          data-configure-workspace=""
          onSubmit={(e) => {
            e.preventDefault();
            if (!nodeId || !workspaceId) return;
            const name = choices.find((w) => w.value === workspaceId)?.label ?? workspaceId;
            void run(async () => {
              await setWorkspaceToggles(nodeId, workspaceId, { mcpEnabled, managedConfigEnabled, crossWorkspaceMode: crossMode });
              // What came of it: the workspace's row shows the rest.
              showToast(t('collab.workspaces.applied', { name, machine: machines[nodeId]?.label ?? nodeId }));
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
                onChange={(id) => setPickedNode(id)}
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

/** The sessions in tree order: each after the agent that started it, with
 * its depth (an agent whose starter is gone is a root). */
function agentTree(sessions: readonly CollabSession[]): Array<{ s: CollabSession; depth: number }> {
  const ids = new Set(sessions.map((s) => s.sessionId));
  const children = new Map<string, CollabSession[]>();
  const roots: CollabSession[] = [];
  const byAge = [...sessions].sort((a, b) => a.createdAt - b.createdAt);
  for (const s of byAge) {
    if (s.startedBy && ids.has(s.startedBy) && s.startedBy !== s.sessionId) {
      const list = children.get(s.startedBy) ?? [];
      list.push(s);
      children.set(s.startedBy, list);
    } else roots.push(s);
  }
  const out: Array<{ s: CollabSession; depth: number }> = [];
  const seen = new Set<string>();
  const walk = (s: CollabSession, depth: number) => {
    if (seen.has(s.sessionId)) return;
    seen.add(s.sessionId);
    out.push({ s, depth });
    for (const c of children.get(s.sessionId) ?? []) walk(c, depth + 1);
  };
  for (const r of roots) walk(r, 0);
  // A cycle of starters (none a root) is listed flat.
  for (const s of byAge) walk(s, 0);
  return out;
}

/** The agents an agent started, and those they started, by session id:
 * what "stop with the agents it started" ends. */
function descendants(sessions: readonly CollabSession[], id: string): CollabSession[] {
  const out: CollabSession[] = [];
  const seen = new Set([id]);
  const walk = (parent: string) => {
    for (const s of sessions) {
      if (s.startedBy !== parent || seen.has(s.sessionId)) continue;
      seen.add(s.sessionId);
      out.push(s);
      walk(s.sessionId);
    }
  };
  walk(id);
  return out;
}

/** A session that may still run: another client's (its client keeps it),
 * or a chat's whose state the hub has not read. Removing one cuts it off
 * its collaboration, which cannot be undone, so it is asked first. */
const mayRun = (s: CollabSession): boolean =>
  (!s.chat && (s.state ?? s.status) !== 'closed') || (!!s.chat && (s.state ?? 'unknown') === 'unknown');

/** Whether a session is no more than a record: its chat gone or unknown, or
 * another client's; Remove ends it. */
const removable = (s: CollabSession): boolean => !shownChat(s) || (s.state ?? 'unknown') === 'unknown';

function AgentsTab({ viewOnly, onWorkspaces }: { viewOnly: boolean; onWorkspaces(): void }) {
  const sessions = useCollab((s) => s.sessions);
  const takeovers = useCollab((s) => s.takeovers);
  const machines = useStore((s) => s.machines);
  const filesOn = usePluginOn('files');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  // Which agents' permissions are unfolded comes back with the panel.
  const [open, setOpen] = usePersistentState<Record<string, boolean>>('collab.agents.permissions', {});
  const tree = useMemo(() => agentTree(sessions), [sessions]);
  const names = useMemo(() => new Map(sessions.map((s) => [s.sessionId, agentName(s)])), [sessions]);
  const byId = useMemo(() => new Map(sessions.map((s) => [s.sessionId, s])), [sessions]);
  // Followed, so that a workspace this page reads later becomes a link.
  useTerms((s) => s.machines);

  const run = async (fn: () => Promise<unknown>) => {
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
  const failed = (r: { failed: { error: unknown }[] }, n: number) => {
    if (r.failed.length) throw new Error(t('ui.batch.failed', { failed: r.failed.length, n, error: collabErrorText(r.failed[0].error) }));
  };
  const remove = async (s: CollabSession) => {
    const ok = await confirmDialog({
      title: t('collab.agents.deleteTitle', { name: agentName(s) }),
      message: t('collab.agents.deleteMessage'),
      confirm: t('collab.agents.delete'),
      danger: true,
    });
    if (ok) await run(() => deleteAgent(s.nodeId, s.sessionId));
  };

  const [renaming, setRenaming] = useState<string>();
  const rename = async (s: CollabSession, title: string) => {
    const chat = await ensurePluginLoaded('chat');
    await chat?.viewStatus?.renameTarget?.({ kind: 'chat', machine: s.nodeId, chat: s.sessionId, agent: s.agentKind }, title);
  };
  // Agents selected together: their menu, the bar and Delete act on all of
  // them, each item on those it applies to (and saying how many), after the
  // guard what they end calls for.
  const ids = useMemo(() => tree.map(({ s }) => s.sessionId), [tree]);
  const picked = (list: string[]) => tree.map(({ s }) => s).filter((s) => list.includes(s.sessionId));
  const askMany = (list: CollabSession[], what: 'stop' | 'delete') =>
    confirmDialog({
      title: t(`collab.agents.${what}NTitle`, { n: list.length }),
      message: t(`collab.agents.${what}NMessage`, { names: quotedNames(list.map(agentName)) }),
      confirm: t(`collab.agents.${what}NConfirm`, { n: list.length }),
      danger: true,
    });
  /** Stops agents: one at work asks first (its turn stops and does not
   * resume), unless held; what came of it is said once. Several stopped
   * while idle can be resumed from the toast: their messages go again,
   * the first starting the agent; a stopped turn has no Undo. */
  const stopMany = async (list: CollabSession[], held = false) => {
    if (list.length === 0) return;
    if (!held && list.some(atWork)) {
      const one = list.length === 1;
      const ok = one
        ? await confirmDialog({
            title: t('collab.agents.stopTitle', { name: agentName(list[0]!) }),
            message: t('collab.agents.stopWorking', { name: agentName(list[0]!) }),
            confirm: t('collab.agents.stop'),
            danger: true,
          })
        : await askMany(list, 'stop');
      if (!ok) return;
    }
    await run(async () => {
      const r = await runBatch(list, (s) => stopAgent(s.nodeId, s.sessionId));
      const idle = r.done.filter((s) => !atWork(s));
      if (list.length > 1 && idle.length)
        undoToast(
          t('collab.agents.stoppedN', { n: r.done.length }),
          async () => {
            const back = await runBatch(idle, (s) => resumeAgent(s.sessionId));
            if (back.failed.length) throw back.failed[0]!.error;
          },
          { label: t('collab.agents.resume') },
        );
      else if (list.length > 1 && r.done.length) showToast(t('collab.agents.stoppedN', { n: r.done.length }));
      failed(r, list.length);
    });
  };
  /** What a hold on Stop says it ends. */
  const stopHold = (list: CollabSession[]) =>
    list.length === 1 ? t('collab.agents.stopHold', { name: agentName(list[0]!) }) : t('collab.agents.stopHoldN', { n: list.length });
  /** Stop as a menu item: held while one of them works (the menu asks from
   * the keyboard), at once otherwise. */
  const stopItem = (list: CollabSession[], label: string): MenuItem => ({
    label,
    icon: <CircleStop />,
    danger: true,
    disabled: viewOnly || busy,
    ...(list.some(atWork) ? { hold: stopHold(list), run: () => void stopMany(list, true) } : { run: () => void stopMany(list) }),
  });
  const removeMany = async (list: CollabSession[]) => {
    if (list.length === 1) return remove(list[0]!);
    if (list.length && (await askMany(list, 'delete')))
      await run(async () => failed(await runBatch(list, (s) => deleteAgent(s.nodeId, s.sessionId)), list.length));
  };
  /** Removes sessions from collaboration; one that may still run is asked
   * about first. */
  const endMany = async (list: CollabSession[]) => {
    if (list.length === 0) return;
    const live = list.filter(mayRun);
    if (live.length > 0) {
      const ok = await confirmDialog({
        title:
          list.length === 1
            ? t('collab.agents.endOneTitle', { name: agentName(list[0]!) })
            : t('collab.agents.endNTitle', { n: list.length }),
        message: t('collab.agents.endLive', { names: quotedNames(live.map(agentName)) }),
        confirm: list.length === 1 ? t('collab.agents.end') : t('collab.agents.endN', { n: list.length }),
        danger: true,
      });
      if (!ok) return;
    }
    await run(async () => failed(await runBatch(list, (s) => endSession(s.sessionId)), list.length));
  };
  const sel = useSelection({
    ids,
    enabled: !viewOnly,
    onDelete: (list) => void removeMany(picked(list).filter(shownChat)),
    onRename: (id) => {
      const s = sessions.find((x) => x.sessionId === id);
      if (s && shownChat(s)) setRenaming(id);
    },
  });
  const manyMenu = (list: CollabSession[]): MenuEntry[] => {
    const running = list.filter((s) => s.chat && s.running);
    const shown = list.filter(shownChat);
    const ended = list.filter(removable);
    return [
      ...(running.length ? [stopItem(running, t('collab.agents.stopN', { n: running.length }))] : []),
      ...(shown.length
        ? [
            {
              label: t('collab.agents.deleteN', { n: shown.length }),
              icon: <Trash2 />,
              danger: true,
              disabled: busy,
              run: () => void removeMany(shown),
            },
          ]
        : []),
      ...(ended.length
        ? [{ label: t('collab.agents.endN', { n: ended.length }), icon: <Trash2 />, disabled: busy, run: () => void endMany(ended) }]
        : []),
    ];
  };
  const menuOf = (s: CollabSession): MenuEntry[] => {
    const many = sel.menu(s.sessionId);
    return many.length > 1 ? manyMenu(picked(many)) : oneMenu(s);
  };
  /** An agent's menu: what shows it and where it works, its ids, then what
   * ends it, then its name. */
  const oneMenu = (s: CollabSession): MenuEntry[] => {
    const shown = shownChat(s);
    const family = [...(s.chat && s.running ? [s] : []), ...descendants(sessions, s.sessionId).filter((d) => d.chat && d.running)];
    return [
      { label: t('collab.agents.show'), icon: <Eye />, disabled: !shown, run: () => void run(() => showAgent(s)) },
      {
        label: t('collab.agents.showWorkspace'),
        icon: <FolderCog />,
        disabled: !hasWorkspace(s.nodeId, s.workspaceId),
        run: () => showWorkspace(s.nodeId, s.workspaceId),
      },
      ...folderEntries(s.nodeId, s.workspaceId, s.cwd),
      { label: t('collab.copyId'), icon: <Copy />, run: () => copyText(s.sessionId) },
      'sep',
      ...(s.chat && s.running ? [stopItem([s], t('collab.agents.stop'))] : []),
      // The agent and those it started, ended together.
      ...(family.length > (s.chat && s.running ? 1 : 0) ? [stopItem(family, t('collab.agents.stopTree', { n: family.length }))] : []),
      ...(shown
        ? [{ label: t('collab.agents.delete'), icon: <Trash2 />, danger: true, disabled: viewOnly || busy, run: () => void remove(s) }]
        : []),
      ...(removable(s)
        ? [{ label: t('collab.agents.end'), icon: <Trash2 />, disabled: viewOnly || busy, run: () => void endMany([s]) }]
        : []),
      'sep',
      { label: t('collab.rename'), icon: <Pencil />, disabled: viewOnly || !shown, run: () => setRenaming(s.sessionId) },
    ];
  };
  const pages = Object.values(takeovers).sort((a, b) => a.at - b.at);

  return (
    <TabSection hint={t('collab.agents.hint')} error={err}>
      {sessions.length === 0 ? (
        <EmptyState
          icon={<Bot />}
          action={
            <button type="button" className="sm" data-action="workspaces" onClick={onWorkspaces}>
              {t('collab.agents.emptyAction')}
            </button>
          }
        >
          {t('collab.agents.empty')}
        </EmptyState>
      ) : (
        <div className="collab-select" {...sel.listProps}>
          {sel.count > 1 && (
            <SelectionBar count={sel.count} onClear={sel.clear}>
              <button type="button" className="sm" data-bulk="menu" onClick={(e) => menuAt(e, manyMenu(picked(sel.selected)))}>
                {t('collab.selection.actions')}
              </button>
            </SelectionBar>
          )}
          <List>
            {tree.map(({ s, depth }) => {
              const kind = agentTitle(s.agentKind);
              const machine = machines[s.nodeId]?.label ?? s.nodeId;
              const where = `${machine}/${s.workspaceId}`;
              const state = s.state ?? 'unknown';
              const shown = shownChat(s);
              const starter = s.startedBy ? byId.get(s.startedBy) : undefined;
              const by = s.startedBy ? (names.get(s.startedBy) ?? s.startedBy) : '';
              const settings = !!open[s.sessionId];
              return (
                <Row
                  key={s.sessionId}
                  data-session={s.sessionId}
                  data-sel-id={s.sessionId}
                  data-depth={depth}
                  style={{ '--collab-depth': depth } as CSSProperties}
                  className={sel.isSelected(s.sessionId) ? 'collab-agent picked' : 'collab-agent'}
                  onClick={pickRow(sel, s.sessionId)}
                  onMouseDown={noTextRange}
                  onContextMenu={(e) => menuAt(e, menuOf(s))}
                >
                  <RowHead>
                    <AgentIcon kind={s.agentKind} className="collab-agent-icon" title={kind} />
                    {renaming === s.sessionId ? (
                      <InlineRename
                        value={s.nickname ?? ''}
                        className="collab-rename"
                        onDone={(value) => {
                          setRenaming(undefined);
                          // An empty name changes nothing.
                          if (value && value !== s.nickname) void run(() => rename(s, value));
                        }}
                      />
                    ) : (
                      <span
                        className="collab-row-title ellipsis"
                        data-rename=""
                        title={!viewOnly && shown ? t('collab.renameHint') : undefined}
                        onDoubleClick={() => !viewOnly && shown && setRenaming(s.sessionId)}
                      >
                        {agentName(s)}
                      </span>
                    )}
                    <StatusBadge status={STATE_STATUS[state] ?? 'unavailable'} data-state={state}>
                      {stateText(state)}
                    </StatusBadge>
                    {s.mcp && (
                      <StatusBadge status={MCP_STATUS[s.mcp.status]} data-mcp={s.mcp.status} title={reasonText(s.mcp) || undefined}>
                        {linkText(s.mcp.status)}
                      </StatusBadge>
                    )}
                    {s.nickname && <Badge className="collab-kind">{kind}</Badge>}
                  </RowHead>
                  <RowSub ellipsis title={`${where} · ${s.cwd}`}>
                    {machine}/
                    <Link
                      onShow={hasWorkspace(s.nodeId, s.workspaceId) ? () => showWorkspace(s.nodeId, s.workspaceId) : undefined}
                      title={t('collab.workspaces.show')}
                      data-link="workspace"
                    >
                      <WorkspaceName node={s.nodeId} id={s.workspaceId} />
                    </Link>
                    {' · '}
                    <Link onShow={filesOn ? () => revealFolder(s.nodeId, s.cwd) : undefined} title={s.cwd} data-link="folder">
                      {s.cwd}
                    </Link>
                  </RowSub>
                  <RowSub ellipsis>
                    <span className="mono">{s.sessionId}</span>
                    {' · '}
                    {by
                      ? sentenceWith(
                          (name) => t('collab.agents.startedBy', { name }),
                          <Link onShow={starter && shownChat(starter) ? () => void showAgent(starter) : undefined} data-link="starter">
                            {by}
                          </Link>,
                        )
                      : t('collab.agents.startedByUser')}
                    {s.wakeEnabled ? '' : ` · ${t('collab.agents.wakeOff')}`}
                  </RowSub>
                  {s.mcp?.status === 'failed' && reasonText(s.mcp) && (
                    <div className="collab-problem" role="alert" data-mcp-failed="">
                      {reasonText(s.mcp)}
                    </div>
                  )}
                  <div className="collab-row-actions">
                    {shown && (
                      <button type="button" className="sm" data-action="show" onClick={() => void run(() => showAgent(s))}>
                        {t('collab.agents.show')}
                      </button>
                    )}
                    {s.chat &&
                      s.running &&
                      (atWork(s) ? (
                        // Ending a turn that runs: held (a click that cannot be
                        // held asks).
                        <HoldButton
                          className="sm"
                          danger
                          data-action="stop"
                          disabled={viewOnly || busy}
                          hint={t('collab.holdTo', { what: stopHold([s]) })}
                          onConfirm={() => void stopMany([s], true)}
                          onFallback={() => void stopMany([s])}
                        >
                          {t('collab.agents.stop')}
                        </HoldButton>
                      ) : (
                        <button
                          type="button"
                          className="sm"
                          data-action="stop"
                          disabled={viewOnly || busy}
                          onClick={() => void stopMany([s])}
                        >
                          {t('collab.agents.stop')}
                        </button>
                      ))}
                    {shown && (
                      <button
                        type="button"
                        className="sm danger"
                        data-action="delete"
                        disabled={viewOnly || busy}
                        onClick={() => void remove(s)}
                      >
                        {t('collab.agents.delete')}
                      </button>
                    )}
                    {removable(s) && (
                      <button
                        type="button"
                        className="sm"
                        data-action="end"
                        title={t('collab.agents.endTitle')}
                        disabled={viewOnly || busy}
                        onClick={() => void endMany([s])}
                      >
                        {t('collab.agents.end')}
                      </button>
                    )}
                    <button
                      type="button"
                      className="sm"
                      data-action="settings"
                      aria-expanded={settings}
                      onClick={() =>
                        setOpen((o) => {
                          // Only the agents there are now are kept.
                          const next = Object.fromEntries(Object.entries(o).filter(([id]) => byId.has(id)));
                          if (settings) delete next[s.sessionId];
                          else next[s.sessionId] = true;
                          return next;
                        })
                      }
                    >
                      {settings ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}
                      {t('collab.agents.settings')}
                    </button>
                  </div>
                  {settings && (
                    <>
                      <Setting label={t('collab.agents.wake')}>
                        <Switch
                          checked={s.wakeEnabled}
                          label={t('collab.agents.wake')}
                          disabled={viewOnly || busy}
                          toggle="wake"
                          onChange={(on) => void run(() => setSessionWake(s.sessionId, on))}
                        />
                      </Setting>
                      <Setting label={t('collab.agents.tier')}>
                        <Segmented
                          size="sm"
                          aria-label={t('collab.agents.tier')}
                          options={TIERS.map((tier) => ({ value: tier, label: t(`collab.agents.tier.${tier}`) }))}
                          value={s.permissions.tier}
                          disabled={viewOnly || busy}
                          onChange={(tier) => void run(() => setSessionPermissions(s.sessionId, { tier }))}
                        />
                      </Setting>
                      <Setting label={t('collab.workspaces.crossMode')}>
                        <CrossModeChoice
                          value={s.permissions.crossWorkspace}
                          disabled={viewOnly || busy}
                          onChange={(mode) => void run(() => setSessionPermissions(s.sessionId, { crossWorkspace: mode }))}
                        />
                      </Setting>
                    </>
                  )}
                </Row>
              );
            })}
          </List>
        </div>
      )}
      {pages.length > 0 && (
        <>
          <Heading>{t('collab.takeover.heading')}</Heading>
          <Hint>{t('collab.takeover.listHint')}</Hint>
          <List>
            {pages.map((v) => (
              <Row key={v.viewId} data-taken-over={v.viewId}>
                <RowHead>
                  <RowIcon icon={Hand} />
                  <span className="collab-row-title ellipsis">
                    <PageLink viewId={v.viewId} />
                  </span>
                  {!viewOnly && (
                    <button
                      type="button"
                      className="sm collab-row-action"
                      data-action="give-back"
                      disabled={busy}
                      onClick={() => void run(() => giveBackView(v.viewId))}
                    >
                      {t('collab.takeover.giveBack')}
                    </button>
                  )}
                </RowHead>
              </Row>
            ))}
          </List>
        </>
      )}
    </TabSection>
  );
}

/** What became of a message's delivery (the hub's delivery statuses), or
 * of a status of a newer hub. */
function deliveryText(status: string): string {
  const k = `collab.activity.delivery.${status}`;
  return hasMessage(k) ? t(k) : t('collab.activity.delivery.other', { status });
}

/** How a message reached its receiver, or '' for a way of a newer hub. */
function viaText(via: string | undefined): string {
  const k = `collab.messages.via.${via}`;
  return via && hasMessage(k) ? t(k) : '';
}

/** A tool call's subject as the user reads it: an agent by its name, a
 * terminal, a file. */
function activitySubject(e: CollabActivity, names: ReadonlyMap<string, string>): string {
  if (e.agent) return names.get(e.agent) ?? e.agent;
  if (e.terminal) return t('collab.activity.terminal', { id: e.terminal });
  return e.path ?? '';
}

/** What shows a tool call's subject: the agent's chat, the terminal's pane,
 * the file in the editor; undefined where nothing shows it. */
function subjectShow(e: CollabActivity, byId: ReadonlyMap<string, CollabSession>, filesOn: boolean): (() => void) | undefined {
  if (e.agent) {
    const s = byId.get(e.agent);
    return s && shownChat(s) ? () => void showAgent(s) : undefined;
  }
  if (e.terminal) return hasPane(e.nodeId, e.terminal) ? () => actions.focusPane(e.nodeId, e.terminal!) : undefined;
  if (e.path && filesOn) {
    const path = fileOf(e.path, byId.get(e.sessionId)?.cwd);
    return () => void openFile(e.nodeId, path);
  }
  return undefined;
}

/** What agents did through the collaboration tools, the latest first: who
 * called which tool about what, whether it was done, and what became of a
 * message's delivery; and each delivery of messages the hub ended (tool
 * `wake`: the agent woken, by whom, how). The agent filter comes back with
 * the panel; Clear hides what is listed now from this browser's view (the
 * hub keeps it), which Undo and Show Again bring back. */
function ActivityTab() {
  const activity = useCollab((s) => s.activity);
  const sessions = useCollab((s) => s.sessions);
  const filesOn = usePluginOn('files');
  const [agent, setAgent] = usePersistentState('collab.activity.agent', '');
  const [clearedAt, setClearedAt] = usePersistentState('collab.activity.clearedAt', 0);
  const names = useMemo(() => new Map(sessions.map((s) => [s.sessionId, agentName(s)])), [sessions]);
  const byId = useMemo(() => new Map(sessions.map((s) => [s.sessionId, s])), [sessions]);
  // Followed, so that a terminal this page places later becomes a link.
  useTerms((s) => s.machines);
  const mine = useMemo(() => activity.filter((e) => !agent || e.sessionId === agent || e.agent === agent), [activity, agent]);
  const shown = useMemo(
    () =>
      mine
        .filter((e) => e.at > clearedAt)
        .slice(-200)
        .reverse(),
    [mine, clearedAt],
  );
  const hidden = mine.length - mine.filter((e) => e.at > clearedAt).length;
  const time = useMemo(() => new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', second: '2-digit' }), []);
  const clear = () => {
    const before = clearedAt;
    setClearedAt(Math.max(...activity.map((e) => e.at), Date.now()));
    undoToast(t('collab.activity.cleared'), () => setClearedAt(before));
  };
  /** A row's text, as it reads. */
  const lineOf = (e: CollabActivity) => {
    const subject = activitySubject(e, names);
    return [
      `${time.format(e.at)} ${names.get(e.sessionId) ?? e.sessionId}`,
      actionText(e.tool),
      subject,
      e.delivery ? deliveryText(e.delivery) : '',
      viaText(e.via),
      e.ok
        ? t('collab.activity.done')
        : `${t('collab.activity.failed')}${e.error ? `: ${collabErrorText(new CollabError(e.error, e.error, 0))}` : ''}`,
    ]
      .filter(Boolean)
      .join(' · ');
  };
  const menuOf = (e: CollabActivity): MenuEntry[] => {
    const caller = byId.get(e.sessionId);
    const showSubject = subjectShow(e, byId, filesOn);
    return [
      {
        label: t('collab.activity.showCaller', { name: names.get(e.sessionId) ?? e.sessionId }),
        icon: <Eye />,
        disabled: !caller || !shownChat(caller),
        run: () => caller && void showAgent(caller),
      },
      ...(e.agent || e.terminal || e.path
        ? [
            {
              label: t('collab.activity.showSubject', { name: activitySubject(e, names) }),
              icon: <Eye />,
              disabled: !showSubject,
              run: () => showSubject?.(),
            },
          ]
        : []),
      { label: t('collab.activity.onlyAgent'), icon: <Filter />, disabled: agent === e.sessionId, run: () => setAgent(e.sessionId) },
      'sep',
      { label: t('collab.activity.copy'), icon: <Copy />, run: () => copyText(lineOf(e)) },
    ];
  };
  return (
    <TabSection hint={t('collab.activity.hint')}>
      <div className="collab-toolbar">
        <Field label={t('collab.activity.agent')} picker data-field="agent">
          <Select
            aria-label={t('collab.activity.agent')}
            items={[
              { value: '', label: t('collab.activity.allAgents') },
              ...sessions.map((s) => ({ value: s.sessionId, label: agentName(s), keywords: `${s.agentKind} ${s.sessionId}` })),
            ]}
            value={agent}
            onChange={setAgent}
          />
        </Field>
        <button type="button" className="sm" data-action="clear-activity" disabled={shown.length === 0} onClick={clear}>
          <ListX aria-hidden /> {t('collab.activity.clear')}
        </button>
      </div>
      {hidden > 0 && (
        <div className="collab-hint" data-activity-hidden={hidden}>
          {t('collab.activity.hidden', { n: hidden })}{' '}
          <button type="button" className="collab-link" data-action="show-cleared" onClick={() => setClearedAt(0)}>
            {t('collab.activity.showAgain')}
          </button>
        </div>
      )}
      {shown.length === 0 ? (
        <EmptyNote icon={ActivityIcon} text={t('collab.activity.empty')} />
      ) : (
        <List>
          {shown.map((e) => {
            const subject = activitySubject(e, names);
            const caller = byId.get(e.sessionId);
            const showSubject = subjectShow(e, byId, filesOn);
            return (
              <Row key={e.id} data-activity={e.id} onContextMenu={(ev) => menuAt(ev, menuOf(e))}>
                <RowHead>
                  <span className="collab-activity-time">{time.format(e.at)}</span>
                  <RowTitle>
                    <Link onShow={caller && shownChat(caller) ? () => void showAgent(caller) : undefined} data-link="caller">
                      {names.get(e.sessionId) ?? e.sessionId}
                    </Link>
                  </RowTitle>
                  <StatusBadge status={e.ok ? 'ready' : 'error'}>
                    {e.ok ? t('collab.activity.done') : t('collab.activity.failed')}
                  </StatusBadge>
                </RowHead>
                <RowSub ellipsis>
                  {actionText(e.tool)}
                  {subject ? (
                    <>
                      {' · '}
                      <Link onShow={showSubject} data-link="subject">
                        {subject}
                      </Link>
                    </>
                  ) : (
                    ''
                  )}
                  {e.delivery ? ` · ${deliveryText(e.delivery)}` : ''}
                  {viaText(e.via) ? ` · ${viaText(e.via)}` : ''}
                  {!e.ok && e.error ? ` · ${collabErrorText(new CollabError(e.error, e.error, 0))}` : ''}
                </RowSub>
              </Row>
            );
          })}
        </List>
      )}
    </TabSection>
  );
}

/** The status badge of a message. */
const MESSAGE_STATUS: Record<CollabMessage['status'], Status> = {
  queued: 'busy',
  delivered: 'ready',
  withdrawn: 'stopped',
  failed: 'error',
};

/** One message as the Messages tab shows it: whom it is from (received) or
 * to (sent), each shown when pressed, how urgent, what became of it and how
 * it reached its receiver; one still queued can be withdrawn. */
function MessageRow({
  m,
  sent,
  names,
  byId,
  viewOnly,
}: {
  m: CollabMessage;
  sent: boolean;
  names: ReadonlyMap<string, string>;
  byId: ReadonlyMap<string, CollabSession>;
  viewOnly: boolean;
}) {
  const [err, setErr] = useState('');
  const peer = sent ? m.toSessionId : m.fromSessionId;
  const name = names.get(peer) ?? peer;
  const icon = m.status === 'delivered' ? MailOpen : m.status === 'queued' ? Mail : MailX;
  const how = m.status === 'delivered' ? viaText(m.via) : '';
  const showOf = (id: string) => {
    const s = byId.get(id);
    return s && shownChat(s) ? () => void showAgent(s) : undefined;
  };
  /** Takes the message back, which cannot be undone: asked first. */
  const withdraw = async () => {
    const ok = await confirmDialog({
      title: t('collab.messages.withdrawTitle', { subject: m.subject || m.id }),
      message: t('collab.messages.withdrawMessage', {
        from: names.get(m.fromSessionId) ?? m.fromSessionId,
        to: names.get(m.toSessionId) ?? m.toSessionId,
      }),
      confirm: t('collab.messages.withdraw'),
      danger: true,
    });
    if (!ok) return;
    setErr('');
    try {
      await withdrawMessage(m.id);
      showToast(t('collab.messages.withdrawn'));
    } catch (e) {
      setErr(collabErrorText(e));
    }
  };
  const menu = (e: MouseEvent) =>
    menuAt(e, [
      {
        label: t('collab.messages.showFrom', { name: names.get(m.fromSessionId) ?? m.fromSessionId }),
        icon: <Eye />,
        disabled: !showOf(m.fromSessionId),
        run: () => showOf(m.fromSessionId)?.(),
      },
      {
        label: t('collab.messages.showTo', { name: names.get(m.toSessionId) ?? m.toSessionId }),
        icon: <Eye />,
        disabled: !showOf(m.toSessionId),
        run: () => showOf(m.toSessionId)?.(),
      },
      'sep',
      { label: t('collab.messages.copyText'), icon: <Copy />, run: () => copyText(m.subject ? `${m.subject}\n\n${m.body}` : m.body) },
      { label: t('collab.copyId'), icon: <Copy />, run: () => copyText(m.id) },
      ...(m.status === 'queued' && !viewOnly
        ? (['sep', { label: t('collab.messages.withdraw'), icon: <MailX />, danger: true, run: () => void withdraw() }] as MenuEntry[])
        : []),
    ]);
  return (
    <Row
      className={`collab-message${m.status === 'queued' ? ' unread' : ''}`}
      data-message={m.id}
      data-status={m.status}
      onContextMenu={menu}
    >
      <RowHead>
        <RowIcon icon={icon} />
        <RowTitle>{m.subject || m.id}</RowTitle>
        {m.priority !== 'normal' && (
          <Badge tone={m.priority === 'urgent' ? 'danger' : 'accent'} data-priority={m.priority}>
            {t(`collab.messages.priority.${m.priority}`)}
          </Badge>
        )}
        {m.awaitsReply && <Badge>{t('collab.messages.awaitsReply')}</Badge>}
        <StatusBadge status={MESSAGE_STATUS[m.status] ?? 'unavailable'}>{t(`collab.messages.status.${m.status}`)}</StatusBadge>
        {m.status === 'queued' && !viewOnly && (
          <button type="button" className="sm collab-row-action" data-action="withdraw" onClick={() => void withdraw()}>
            {t('collab.messages.withdraw')}
          </button>
        )}
      </RowHead>
      <RowSub ellipsis>
        {sentenceWith(
          (n) => (sent ? t('collab.messages.to', { name: n }) : t('collab.messages.from', { name: n })),
          <Link onShow={showOf(peer)} data-link="peer">
            {name}
          </Link>,
        )}
        {how ? ` · ${how}` : ''}
        {m.status === 'failed' && m.error ? ` · ${collabErrorText(new CollabError(m.error, m.error, 0))}` : ''}
        {m.replyTo ? ` · ${t('collab.messages.replyTo', { id: m.replyTo })}` : ''}
        {` · ${t('collab.messages.chain', { chain: m.chainId })}`}
      </RowSub>
      <pre className="collab-message-body" {...selectScope}>
        {m.body}
      </pre>
      {err && <ErrorState>{err}</ErrorState>}
    </Row>
  );
}

/** An agent's messages: what it received (those still queued for it, and
 * how the others reached it) and what it sent (its outbox), the latest
 * first, kept current by the hub's message events. The agent and the box
 * chosen come back with the panel. */
function MessagesTab({ viewOnly }: { viewOnly: boolean }) {
  const sessions = useCollab((s) => s.sessions);
  const messagesBySession = useCollab((s) => s.messagesBySession);
  const [kept, setSelected] = usePersistentState('collab.messages.agent', '');
  const [box, setBox] = usePersistentState<'received' | 'sent'>('collab.messages.box', 'received');
  const [err, setErr] = useState('');
  const names = useMemo(() => new Map(sessions.map((s) => [s.sessionId, agentName(s)])), [sessions]);
  const byId = useMemo(() => new Map(sessions.map((s) => [s.sessionId, s])), [sessions]);
  // The agent kept, while it is there; else the first.
  const selected = kept && byId.has(kept) ? kept : (sessions[0]?.sessionId ?? '');

  useEffect(() => {
    if (!selected) return;
    setErr('');
    void loadMessages(selected).catch((e) => setErr(collabErrorText(e)));
  }, [selected]);

  const messages = selected ? (messagesBySession[selected]?.[box === 'sent' ? 'sent' : 'received'] ?? []) : [];

  return (
    <TabSection hint={t('collab.messages.hint')}>
      <Field label={t('collab.messages.agent')} picker data-field="session">
        <Select
          aria-label={t('collab.messages.agent')}
          items={sessions.map((s) => ({ value: s.sessionId, label: agentName(s), keywords: `${s.agentKind} ${s.sessionId}` }))}
          value={selected || undefined}
          onChange={setSelected}
        />
      </Field>
      <Segmented
        size="sm"
        aria-label={t('collab.tab.messages')}
        options={[
          { value: 'received', label: t('collab.messages.received') },
          { value: 'sent', label: t('collab.messages.sent') },
        ]}
        value={box === 'sent' ? 'sent' : 'received'}
        onChange={(v) => setBox(v === 'sent' ? 'sent' : 'received')}
      />
      {err && <ErrorState>{err}</ErrorState>}
      {messages.length === 0 ? (
        <EmptyNote icon={Inbox} text={t(box === 'sent' ? 'collab.messages.emptySent' : 'collab.messages.emptyReceived')} />
      ) : (
        <List>
          {messages.map((m) => (
            <MessageRow key={m.id} m={m} sent={box === 'sent'} names={names} byId={byId} viewOnly={viewOnly} />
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
          onClick={() =>
            explorerSvc.openFolderInExplorer ? explorerSvc.openFolderInExplorer(node, path) : explorerSvc.revealInExplorer(node, path)
          }
        >
          <FolderTree />
        </button>
      )}
    </span>
  );
}

/** What is wrong with a file of the managed config, and what to do, in
 * words: its code's text, then why (its reason's, with the field or
 * variable named; a reason of a newer hub by its code). */
function problemText(p: CollabConfigProblem): string {
  const k = `collab.config.problem.${p.code}`;
  const what = hasMessage(k) ? t(k) : t('collab.config.problem.other', { code: p.code });
  if (!p.reason) return what;
  const r = `collab.config.reason.${p.reason}`;
  const why = hasMessage(r) ? t(r, { key: p.key ?? '' }) : t('collab.config.reason.other', { reason: p.reason });
  return `${what} ${why}`;
}

/** How long a change of the managed config's files must hold before a
 * version is made of them: an editor's save may write more than once. */
const CONFIG_SAVE_DELAY_MS = 400;

/** The most files of the managed config the tab follows for their saves. */
const MAX_FOLLOWED = 64;

/** The managed config as files: those of its folders on the hub's machine,
 * each opened in the app's editor, with what is wrong with it beside it. A
 * save there makes a version (the tab follows the files while it is shown,
 * and makes one of what was saved before when it opens); a file with a
 * problem makes none until it is fixed. Editing is the hub's
 * administrators', on a page that reaches the hub's own machine. */
function ConfigFiles({
  viewOnly,
  working,
  busy,
  save,
  run,
}: {
  viewOnly: boolean;
  working: CollabConfigWorking | null;
  busy: boolean;
  /** Makes a version; byHand: the user asked, who is told when none is made. */
  save(byHand?: boolean): Promise<void>;
  run(fn: () => Promise<unknown>): Promise<void>;
}) {
  const repository = useCollab((s) => s.configRepository);
  // The hub makes a version as a file is saved: the page need not follow
  // the files (one of an earlier hub does).
  const autoVersion = useCollab((s) => s.configAutoVersion);
  const confirmAsked = useCollab((s) => s.configConfirmAsked);
  const admin = useCanAdmin();
  const explorerSvc = useService(FileExplorerService);
  const filesOn = usePluginOn('files');
  const follow = useFollowFile();
  const node = repository?.node ?? null;
  const ready = useStore((s) => (node ? s.machines[node]?.status === 'ready' : false));
  const [adding, setAdding] = useState(false);
  const canEdit = !viewOnly && admin && working !== null && !!repository && !!node && ready && filesOn && !!explorerSvc;
  // A hub of an earlier release tells no folders' state and makes no version
  // of them: nothing is asked of it.
  const canSave = !viewOnly && admin && working !== null;
  const abs = (path: string) => `${repository!.path}/${path}`;
  const open = (path: string) => void explorerSvc?.openEditor(node!, abs(path));

  const files = working?.files ?? [];
  const problems = working?.problems ?? [];
  const problemsOf = (path: string) => problems.filter((p) => p.path === path);
  // Problems of no listed file (a path that is no file of the config, the
  // whole being too large).
  const others = problems.filter((p) => !files.some((f) => f.path === p.path));

  // A version of what was saved while the hub could not make one (an
  // earlier hub), and the confirmation a version waits for.
  const saveRef = useRef(save);
  saveRef.current = save;
  useEffect(() => {
    if (canSave) void saveRef.current();
    else if (working !== null) void loadConfigWorking().catch(() => {});
  }, [canSave]);
  // The hub's version of a save waits for an executable MCP server's
  // confirmation: this page's save asks for it (the dialog).
  const asked = useRef(confirmAsked);
  useEffect(() => {
    if (confirmAsked === asked.current) return;
    asked.current = confirmAsked;
    if (canSave) void saveRef.current();
  }, [confirmAsked, canSave]);

  // A save in the editor (or by any program) makes a version: the page
  // follows the files for a hub that does not.
  const followed = useMemo(
    () => (repository ? [repository.path, ...files.slice(0, MAX_FOLLOWED).map((f) => `${repository.path}/${f.path}`)] : []),
    [repository?.path, files.map((f) => f.path).join('\n')],
  );
  useEffect(() => {
    if (autoVersion || !canSave || !follow || !node || !ready || followed.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let first = true;
    const changed = () => {
      if (first) return;
      clearTimeout(timer);
      timer = setTimeout(() => void saveRef.current(), CONFIG_SAVE_DELAY_MS);
    };
    const offs = followed.map((path) => follow(node, path, changed));
    // What following a file says of it as it starts is no change.
    const armed = setTimeout(() => (first = false), CONFIG_SAVE_DELAY_MS);
    return () => {
      clearTimeout(timer);
      clearTimeout(armed);
      for (const off of offs) off();
    };
  }, [autoVersion, canSave, follow, node, ready, followed]);

  const edit = () =>
    run(async () => {
      if (!canEdit) return;
      await ensureConfigFolders();
      if (explorerSvc!.openFolderInExplorer) explorerSvc!.openFolderInExplorer(node!, repository!.path);
      else explorerSvc!.revealInExplorer(node!, repository!.path);
      const first = files.find((f) => problemsOf(f.path).length > 0) ?? files[0];
      if (first) open(first.path);
      else setAdding(true);
    });
  const create = (path: string) =>
    run(async () => {
      const file = await createConfigFile(path);
      await explorerSvc?.openEditor(node!, file);
    });

  const whyNot = viewOnly
    ? ''
    : !admin
      ? t('collab.config.editAdmin')
      : !node || !ready
        ? t('collab.config.editOffline')
        : !filesOn || !explorerSvc
          ? t('collab.config.editNoExplorer')
          : '';

  return (
    <>
      <div className="collab-config-head">
        <Heading>{t('collab.config.files')}</Heading>
        {canEdit && (
          <>
            <button type="button" className="sm primary" data-edit-config="" disabled={busy} onClick={() => void edit()}>
              <FilePen aria-hidden /> {t('collab.config.edit')}
            </button>
            <button type="button" className="sm" data-new-config-file="" disabled={busy || adding} onClick={() => setAdding(true)}>
              <FilePlus aria-hidden /> {t('collab.config.newFile')}
            </button>
          </>
        )}
      </div>
      {whyNot && <Hint>{whyNot}</Hint>}
      {files.length === 0 && !adding ? (
        <EmptyState
          icon={<FileText />}
          action={
            canEdit ? (
              <button type="button" className="sm" data-action="new-file" onClick={() => setAdding(true)}>
                {t('collab.config.newFile')}
              </button>
            ) : undefined
          }
        >
          {t('collab.config.noFiles')}
        </EmptyState>
      ) : (
        <List>
          {files.map((f) => {
            const wrong = problemsOf(f.path);
            return (
              <Row
                key={f.path}
                data-config-file={f.path}
                data-state={f.state}
                onContextMenu={(e) =>
                  menuAt(e, [
                    { label: t('collab.config.openFile'), icon: <FilePen />, disabled: !canEdit, run: () => open(f.path) },
                    { label: t('menu.copyPath'), icon: <Copy />, run: () => copyText(repository ? abs(f.path) : f.path) },
                  ])
                }
              >
                <RowHead>
                  <RowIcon icon={FileText} />
                  {canEdit ? (
                    <button
                      type="button"
                      className="collab-file-open mono ellipsis"
                      title={t('collab.config.openFile')}
                      onClick={() => open(f.path)}
                    >
                      {f.path}
                    </button>
                  ) : (
                    <RowTitle mono>{f.path}</RowTitle>
                  )}
                  {wrong.length > 0 ? (
                    <StatusBadge status="error">{t('collab.config.state.invalid')}</StatusBadge>
                  ) : (
                    f.state !== 'same' && <StatusBadge status="busy">{t(`collab.config.state.${f.state}`)}</StatusBadge>
                  )}
                </RowHead>
                {wrong.map((p) => (
                  <div
                    key={`${p.code}:${p.reason ?? ''}:${p.key ?? ''}`}
                    className="collab-problem"
                    role="alert"
                    data-config-problem={p.code}
                  >
                    {problemText(p)}
                  </div>
                ))}
              </Row>
            );
          })}
          {(working?.removed ?? []).map((path) => (
            <Row key={`-${path}`} data-config-file={path} data-state="removed">
              <RowHead>
                <RowIcon icon={FileText} />
                <span className="collab-row-title mono ellipsis collab-removed">{path}</span>
                <StatusBadge status="busy">{t('collab.config.state.removed')}</StatusBadge>
              </RowHead>
            </Row>
          ))}
          {adding && (
            <Row data-config-new="">
              <RowHead>
                <RowIcon icon={FilePlus} />
                <InlineRename
                  value="rules/"
                  className="collab-rename mono"
                  onDone={(value: string | undefined) => {
                    setAdding(false);
                    if (value && !value.endsWith('/')) void create(value);
                  }}
                />
              </RowHead>
              <RowSub>{t('collab.config.newFileHint')}</RowSub>
            </Row>
          )}
        </List>
      )}
      {others.map((p) => (
        <div
          key={`${p.path}:${p.code}:${p.reason ?? ''}:${p.key ?? ''}`}
          className="collab-problem"
          role="alert"
          data-config-problem={p.code}
        >
          {p.path ? `${p.path}: ` : ''}
          {problemText(p)}
        </div>
      ))}
      {working?.dirty && (
        <div className="callout" data-config-dirty="">
          <span>{t(problems.length > 0 ? 'collab.config.dirtyInvalid' : 'collab.config.dirty')}</span>
          {canSave && problems.length === 0 && (
            <button type="button" className="sm" data-save-config="" disabled={busy} onClick={() => void save(true)}>
              <Save aria-hidden /> {t('collab.config.saveNow')}
            </button>
          )}
        </div>
      )}
    </>
  );
}

function ManagedConfigTab({ viewOnly }: { viewOnly: boolean }) {
  const working = useCollab((s) => s.configWorking);
  const releases = useCollab((s) => s.configReleases);
  const activations = useCollab((s) => s.nodeActivations);
  const repository = useCollab((s) => s.configRepository);
  const pendingConfirmation = useCollab((s) => s.pendingConfirmation);
  const machines = useStore((s) => s.machines);
  const order = useStore((s) => s.order);

  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  // A version made while the tab is shown, by this page or by the hub as a
  // file was saved, is said once.
  const latest = releases[0]?.version;
  const toldVersion = useRef(latest);
  useEffect(() => {
    if (!latest || latest === toldVersion.current) return;
    toldVersion.current = latest;
    showToast(t('collab.config.saved', { version: latest }));
  }, [latest]);

  const run = async (fn: () => Promise<unknown>) => {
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

  /** Makes a version of the files as saved; with confirm, of the
   * executable MCP servers the dialog shows. byHand (Make Version) says
   * when none was made; the version made is said as it arrives. */
  const doSave = (confirm = false, byHand = false) =>
    run(async () => {
      const status = await saveManagedConfig(confirm && pendingConfirmation ? { confirm: pendingConfirmation } : {});
      if (!byHand) return;
      if (status === 'unchanged') showToast(t('collab.config.unchanged'));
      else if (status === 'invalid') showToast(t('collab.config.invalidSave'), 'error');
    });

  /** Activates a version on the machines connected now, which the question
   * names (and those it leaves out, not connected); each machine on its
   * own, so that one that fails stops none of the others. */
  // A version an administrator may take off the list: not the newest, nor
  // one a machine runs or keeps.
  const removable = (r: CollabConfigRelease) =>
    !!repository && r !== releases[0] && !activations.some((a) => a.activeVersion === r.version || a.retainedVersions.includes(r.version));
  const doRemove = async (r: CollabConfigRelease) => {
    const ok = await confirmDialog({
      title: t('collab.config.removeTitle', { version: r.version }),
      message: t('collab.config.removeMessage'),
      confirm: t('collab.config.remove'),
      danger: true,
    });
    if (ok) await run(() => removeConfigRelease(r.version));
  };

  const doActivate = async (r: CollabConfigRelease) => {
    const ready = order.filter((id) => machines[id]?.status === 'ready');
    const away = order.filter((id) => machines[id] && machines[id]!.status !== 'ready');
    const label = (id: string) => machines[id]?.label ?? id;
    if (ready.length === 0) {
      setErr(t('collab.config.activateNone'));
      return;
    }
    const ok = await confirmDialog({
      title: t('collab.config.activateTitle', { version: r.version }),
      message: [
        t('collab.config.activateMessage', { names: quotedNames(ready.map(label)), n: ready.length }),
        away.length ? t('collab.config.activateAway', { names: quotedNames(away.map(label)) }) : '',
        r.hasExecutableMcp ? t('collab.config.activateExec', { n: r.executableMcp.length }) : '',
      ]
        .filter(Boolean)
        .join(' '),
      confirm: t('collab.config.activateConfirm', { n: ready.length }),
    });
    if (!ok) return;
    await run(async () => {
      const res = await runBatch(ready, (id) => activateManagedConfig([id], r.version));
      if (res.done.length) showToast(t('collab.config.activated', { version: r.version, n: res.done.length }));
      if (res.failed.length)
        throw new Error(
          t('collab.config.activateFailed', {
            names: quotedNames(res.failed.map((f) => label(f.item))),
            error: collabErrorText(res.failed[0]!.error),
          }),
        );
    });
  };

  /** Stops a node injecting its active version, at once: activating that
   * version again (its toast's Undo) puts it back. */
  const doDeactivate = (nodeId: string, version: string) =>
    run(async () => {
      await deactivateManagedConfig([nodeId]);
      undoToast(t('collab.config.deactivated', { version, node: machines[nodeId]?.label ?? nodeId }), () =>
        activateManagedConfig([nodeId], version),
      );
    });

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
            <button type="button" className="primary" data-confirm-exec-mcp="" disabled={busy} onClick={() => void doSave(true)}>
              {t('collab.config.confirmPublish')}
            </button>
          </div>
        </Dialog>
      )}
      <ConfigFiles viewOnly={viewOnly} working={working} busy={busy} save={(byHand) => doSave(false, byHand)} run={run} />
      <Heading>{t('collab.config.releases')}</Heading>
      {releases.length === 0 ? (
        <Hint>{t('collab.config.noReleases')}</Hint>
      ) : (
        <List>
          {releases.map((r) => (
            <Row
              key={r.version}
              data-release={r.version}
              onContextMenu={(e) =>
                menuAt(e, [
                  ...(viewOnly
                    ? []
                    : ([
                        { label: t('collab.config.activate'), icon: <Rocket />, disabled: busy, run: () => void doActivate(r) },
                        'sep',
                      ] as MenuEntry[])),
                  { label: t('collab.config.copyVersion'), icon: <Copy />, run: () => copyText(r.version) },
                  { label: t('collab.config.copyCommit'), icon: <Copy />, run: () => copyText(r.commitSha) },
                  ...(!viewOnly && removable(r)
                    ? ([
                        'sep',
                        { label: t('collab.config.remove'), icon: <Trash2 />, danger: true, disabled: busy, run: () => void doRemove(r) },
                      ] as MenuEntry[])
                    : []),
                ])
              }
            >
              <RowHead>
                <RowTitle mono>{r.version}</RowTitle>
                <Badge title={t('collab.config.fileCount', { n: r.fileCount })}>
                  <FileText aria-hidden />
                  {r.fileCount}
                </Badge>
                {!viewOnly && (
                  <button
                    type="button"
                    className="sm collab-row-action"
                    data-action="activate"
                    disabled={busy}
                    onClick={() => void doActivate(r)}
                  >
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
                <Row
                  key={a.nodeId}
                  data-activation={a.nodeId}
                  onContextMenu={(e) =>
                    menuAt(e, [
                      ...(a.activeVersion
                        ? [{ label: t('collab.config.copyVersion'), icon: <Copy />, run: () => copyText(a.activeVersion!) }]
                        : []),
                      ...(a.activePath ? [{ label: t('menu.copyPath'), icon: <Copy />, run: () => copyText(a.activePath!) }] : []),
                      ...(a.activeVersion && !viewOnly
                        ? ([
                            'sep',
                            {
                              label: t('collab.config.deactivate'),
                              icon: <Unplug />,
                              disabled: busy,
                              run: () => void doDeactivate(a.nodeId, a.activeVersion!),
                            },
                          ] as MenuEntry[])
                        : []),
                    ])
                  }
                >
                  <RowHead>
                    <RowIcon icon={Server} />
                    <span className="ellipsis" title={a.activePath ?? undefined}>
                      {a.activeVersion
                        ? t('collab.config.activeOn', { node, version: a.activeVersion })
                        : t('collab.config.noneActiveOn', { node })}
                    </span>
                    {a.activePath && <FolderActions node={a.nodeId} path={a.activePath} viewOnly={viewOnly} />}
                    {a.activeVersion && !viewOnly && (
                      <button
                        type="button"
                        className="sm collab-row-action"
                        data-action="deactivate"
                        disabled={busy}
                        onClick={() => void doDeactivate(a.nodeId, a.activeVersion!)}
                      >
                        {t('collab.config.deactivate')}
                      </button>
                    )}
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
