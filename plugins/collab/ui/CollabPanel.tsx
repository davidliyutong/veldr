// A Collaboration view can be a tab, a section, or a standalone pane.
// Keep its header, selection and actions scoped to that view.
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  Activity as ActivityIcon,
  Bot,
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
import { hasMessage, locale, t, type MessageKey } from '@host/i18n';
import { choiceDialog, confirmDialog } from '@workspace/ui/dialogState';
import { openMenu, openMenuAt, type MenuEntry, type MenuItem } from '@workspace/ui/contextMenu';
import { restoreBooleanMap, restoreOptionalString } from '@workspace/ui/persistentState';
import { commandItem, commandsFor } from '@host/commands';
import { actions, workspaceTitle } from '@host/workspace';
import type { ObjectRef } from '@workspace/ui/objects';
import { useStore } from '@host/windowState';
import { useTerms } from '@host/terminals';
import type { MachineState } from '@host/machine';
import { selectedWorkspace, type Layout } from '@host/layout';
import { AgentIcon } from '@workspace/session-views/components/AgentIcon';
import { agentKind } from '@workspace/client-core/agents';
import { useShallow } from 'zustand/react/shallow';
import { useFollowFile } from '@host/pluginPane';
import { selectScope } from '@workspace/session-views/selectionScope';
import { FileOpenerService, serviceRegistry, useService, useServiceValue } from '@host/services';
import { ensurePluginLoaded, usePluginOn } from '@host/registry';
import { captureWrite } from '@host/writeContext';
import { confirmWork, useWork } from '@host/workOwner';
import {
  ActionBar,
  Badge,
  Card,
  copyWithFeedback,
  Dialog,
  disabledTriggerProps,
  Dropdown,
  EmptyState,
  ErrorState,
  HoldButton,
  IconButton,
  InlineRename,
  List,
  PINNED,
  Popover,
  Segmented,
  Select,
  showToast,
  StatusBadge,
  Switch as KitSwitch,
  PanelHeaderSlot,
  PanelViews,
  TAB_AREA,
  Tooltip,
  runBatch,
  undoToast,
  usePanelHeader,
  usePersistentChoice,
  usePersistentState,
  useSelectionMode,
  type ActionBarItem,
  type CollectionTargets,
  type DropdownItem,
  type PanelView,
  type SelectionModeControl,
  type SelectionStore,
} from '@workspace/ui';
import { quotedNames } from '@host/actionContext';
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
  loadMessages,
  messageScope,
  removeWorkspace,
  queueConfigSave,
  saveManagedConfig,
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
  type CollabTakeover,
  type CollabNodeActivation as NodeActivation,
} from './api';
import { repositoryKey, visibleReview, type ConfigSave } from './configPublication';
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
import {
  COLLAB_WORK_AGENTS,
  COLLAB_WORK_CONFIG,
  COLLAB_WORK_WORKSPACES,
  collabMessageWorkKey,
  collabVisibility,
  collabWork,
  useCollabWork,
} from './work';
import { linkText, MCP_STATUS, reasonText } from './reach';
import { actionText, PageLink } from './Approvals';
import { COLLAB_PLUGIN } from './constants';
import type { Status } from '@workspace/ui/status';
import './collab.css';

/** The panel's tabs. */
const Tab = { Workspaces: 'workspaces', Agents: 'agents', Activity: 'activity', Messages: 'messages', Config: 'config' } as const;
type TabId = (typeof Tab)[keyof typeof Tab];

/** The tabs in their order: each with its name and an icon; those at the
 * end go into the header's "⋯" first as the panel narrows. */
const TABS: ReadonlyArray<readonly [TabId, LucideIcon]> = [
  [Tab.Workspaces, FolderCog],
  [Tab.Agents, Bot],
  [Tab.Activity, ActivityIcon],
  [Tab.Messages, Inbox],
  [Tab.Config, FileCog],
];
const TAB_IDS = TABS.map(([id]) => id);

/** Items as a list in the user's language ("a, b, and c"). */
const listText = (items: readonly string[]): string => new Intl.ListFormat(locale).format(items);

/** What a tab owns of its header (usePanelHeader): New, the selection mode
 * of its list, its view options (the "⋯" and the empty space's menu). */
interface TabHeader {
  onNew?(): void;
  newLabel?: string;
  selection?: SelectionModeControl;
  menu?(): MenuEntry[];
}

/** What the panel gives each of its views. */
interface ViewPlace {
  /** The view's options, kept for its empty space's menu. */
  setMenu(menu: (() => MenuEntry[]) | undefined): void;
  /** The empty space's menu: the view's options, then Refresh. */
  blankMenu(): MenuEntry[];
  /** The view's element, where its header's New is found from. */
  root: RefObject<HTMLDivElement | null>;
}

const Place = createContext<ViewPlace>({ setMenu() {}, blankMenu: () => [], root: { current: null } });

/** The view says what it owns of its header, wherever it is drawn (the
 * kit's PanelViews: the panel's header while it is the tab shown, its own
 * section's while it has one). */
function useTabHeader(part: TabHeader) {
  const { setMenu } = useContext(Place);
  usePanelHeader(part);
  useLayoutEffect(() => setMenu(part.menu));
}

/** The New of the header a view's element el is under, to anchor what it
 * opens: its section's, else the panel's (wherever the panel's header is
 * drawn: the sidebar, a pane, the dock), never another section's. */
function headerNew(el: Element | null): HTMLElement | null {
  const NEW = '[data-action="panel.new"]:not([data-folded])';
  const part = el?.closest<HTMLElement>('[data-view-block]');
  if (part && part.dataset.viewBlock !== TAB_AREA) return part.querySelector<HTMLElement>(`[data-view-head] ${NEW}`);
  for (let a = el?.parentElement; a; a = a.parentElement) {
    const b = [...a.querySelectorAll<HTMLElement>(NEW)].find((x) => !x.closest('[data-view-head]'));
    if (b) return b;
  }
  return null;
}

/** Refresh, last in each view's menus. */
function refreshItem(): MenuItem {
  const loading = useCollab.getState().loading;
  return {
    label: t('collab.refresh'),
    icon: <RefreshCw />,
    disabled: loading,
    disabledReason: loading ? 'running' : undefined,
    run: () => void loadCollab(),
  };
}

/** One of the panel's views: what it is given, and its empty space's menu
 * (what a row or a list opens stops before it). */
function CollabView({ children }: { children: ReactNode }) {
  const root = useRef<HTMLDivElement>(null);
  const menu = useRef<(() => MenuEntry[]) | undefined>(undefined);
  const place = useMemo<ViewPlace>(
    () => ({ setMenu: (m) => void (menu.current = m), blankMenu: () => [...(menu.current?.() ?? []), 'sep', refreshItem()], root }),
    [],
  );
  return (
    <Place.Provider value={place}>
      <div
        ref={root}
        className="collab-view-content"
        onContextMenu={(e) => {
          if (!(e.target as Element).closest('input, textarea, [contenteditable="true"]')) openMenu(e, place.blankMenu());
        }}
      >
        {children}
      </div>
    </Place.Provider>
  );
}

/** The menu items of the commands that act on these objects, after a line. */
function objectCommands(refs: readonly ObjectRef[]): MenuEntry[] {
  const ids = refs.length ? commandsFor(refs) : [];
  return ids.length ? ['sep', ...ids.map((id) => commandItem(id, refs))] : [];
}

/** A menu of a row's (its own, or the selection's when it is one of them). */
const rowMenuOf =
  <T,>(one: (item: T) => MenuEntry[], many?: (items: T[]) => MenuEntry[], refs?: (items: T[]) => ObjectRef[]) =>
  ({ items }: CollectionTargets<T>): MenuEntry[] => [
    ...(items.length > 1 && many ? many(items) : one(items[0]!)),
    ...objectCommands(refs?.(items) ?? []),
  ];

const configScopeOf = (s: ReturnType<typeof useCollab.getState>) => repositoryKey(s.hubId, s.configRepository);

export function CollabPanel() {
  // The tab chosen comes back when the panel is shown again.
  const [tab, setTab] = usePersistentChoice('collab.tab', Tab.Workspaces, TAB_IDS);
  const error = useCollab((s) => s.error);
  const configScope = useCollab(configScopeOf);
  // The Agents view's empty state shows the Workspaces view (its tab, or
  // its section) and has it open its form, once its New it is anchored to is
  // drawn.
  const [configureOnShow, setConfigureOnShow] = useState(false);
  // The header it is under: its "⋯" is the empty space's menu beside the
  // views (the tab shown's options, then Refresh).
  const headerStore = useContext(PanelHeaderSlot);

  useEffect(() => {
    void loadCollab();
  }, []);

  const content: Record<TabId, () => ReactNode> = {
    [Tab.Workspaces]: () => <WorkspacesTab configureOnShow={configureOnShow} onConfigureShown={() => setConfigureOnShow(false)} />,
    [Tab.Agents]: () => (
      <AgentsTab
        onWorkspaces={() => {
          setTab(Tab.Workspaces);
          setConfigureOnShow(true);
        }}
      />
    ),
    [Tab.Activity]: () => <ActivityTab />,
    [Tab.Messages]: () => <MessagesTab />,
    [Tab.Config]: () => <ManagedConfigTab key={configScope} />,
  };
  const views: PanelView<TabId>[] = TABS.map(([id, icon]) => ({
    id,
    label: t(`collab.tab.${id}`),
    icon,
    render: () => <CollabView>{content[id]()}</CollabView>,
  }));

  return (
    <div
      className="collab-panel"
      data-panel={COLLAB_PLUGIN}
      // The panel's empty space beside its views: its header's "⋯".
      onContextMenu={(e) => {
        if (!(e.target as Element).closest('input, textarea, [contenteditable="true"]'))
          openMenu(e, headerStore?.get().menu?.() ?? [refreshItem()]);
      }}
    >
      <div className="collab-body">
        {error && <ErrorState onRetry={() => void loadCollab()}>{error}</ErrorState>}
        <PanelViews
          id={COLLAB_PLUGIN}
          idBase="collab"
          className="collab-views"
          bodyClassName="collab-view"
          label={t('plugins.collab.title')}
          views={views}
          value={tab}
          onChange={setTab}
          header={{ menu: () => [refreshItem()] }}
        />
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

/** A row's first line: its icon, title, tags and actions. */
const ItemHead = ({ children }: { children: ReactNode }) => <div className="collab-item-head">{children}</div>;

/** A card's first line: its name (an icon, its title, what else names it)
 * and its badges beside it, or together on the next line where the line
 * has no room for both, so the name is cut only when it alone is longer
 * than the line. */
function FlowHead({ name, badges }: { name: ReactNode; badges?: ReactNode }) {
  return (
    <div className="ui-flow collab-item-head collab-flow-head">
      <span className="collab-item-name">{name}</span>
      {badges && <span className="ui-flow collab-badges">{badges}</span>}
    </div>
  );
}

/** A row's icon. */
const ItemIcon = ({ icon: Icon }: { icon: LucideIcon }) => <Icon className="collab-row-icon" aria-hidden />;

/** A row's title (mono: an id). */
const ItemTitle = ({ mono, children }: { mono?: boolean; children: ReactNode }) => (
  <span className={mono ? 'collab-row-title mono ellipsis' : 'collab-row-title ellipsis'}>{children}</span>
);

/** A line of a row in the dim text: one line cut short (ellipsis, the
 * whole in its hint), or a path (code). */
function ItemSub({ ellipsis, code, hint, children }: { ellipsis?: boolean; code?: boolean; hint?: string; children: ReactNode }) {
  const className = ['collab-item-sub', code && 'collab-path', (ellipsis || code) && 'ellipsis'].filter(Boolean).join(' ');
  return (
    <Tooltip content={hint}>{code ? <code className={className}>{children}</code> : <div className={className}>{children}</div>}</Tooltip>
  );
}

/** A field of a form: its name above its control, which a press on the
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

/** A heading of a tab's lists. */
const Heading = ({ children }: { children: ReactNode }) => <h4 className="collab-heading">{children}</h4>;

/** A setting of a row or form: its name, and its control at the end of
 * the line, or under the name where the line has no room for both. */
function Setting({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="ui-flow collab-setting">
      <span className="collab-setting-label ellipsis">{label}</span>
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

/** A row's buttons: one line, those that do not fit in its "⋯". The bar
 * asks its row for its width as its flex basis, so it has a row of its
 * own: in the row's column of lines that basis would be its height. */
function ItemActions({ label, items }: { label: string; items: ActionBarItem[] }) {
  if (!items.length) return null;
  return (
    <div className="collab-item-actions">
      <ActionBar label={label} items={items} />
    </div>
  );
}

function failed(result: { failed: { error: unknown }[] }, n: number) {
  if (result.failed.length)
    throw new Error(t('ui.batch.failed', { failed: result.failed.length, n, error: collabErrorText(result.failed[0].error) }));
}

// A hold authorizes only the captured targets. A click that cannot be held
// must still ask. The menu handles its own keyboard fallback.
type StopAction = { kind: 'press'; run(): void } | { kind: 'hold'; hint: string; run(): void; ask(): void };

function stopItem(action: StopAction, label: string, disabled: boolean): MenuItem {
  return { label, icon: <CircleStop />, danger: true, disabled, ...(action.kind === 'hold' ? { hold: action.hint } : {}), run: action.run };
}

function stopButton(action: StopAction, label: string, busy: boolean): ActionBarItem {
  if (action.kind === 'press')
    return { id: 'stop', kind: 'text', label, priority: 1, disabledReason: busy ? 'running' : undefined, onPress: action.run };
  return {
    id: 'stop-hold',
    kind: 'custom',
    label,
    priority: 1,
    render: () => (
      <HoldButton
        className="sm"
        danger
        data-action="stop"
        disabled={busy}
        hint={t('collab.holdTo', { what: action.hint })}
        onConfirm={action.run}
        onFallback={action.ask}
      >
        {label}
      </HoldButton>
    ),
  };
}

/** The machines a workspace is configured on: every machine of the hub, in
 * the sidebar's order, by name (a collaboration node is a machine of this
 * hub, by its id). */
function nodeItems(order: readonly string[], machines: Record<string, MachineState>): DropdownItem[] {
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
): DropdownItem[] {
  const items: DropdownItem[] = (layout?.workspaces ?? []).map((w) => ({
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
const revealFolder = (node: string, path: string) => serviceRegistry.peek(FileOpenerService)?.revealInExplorer(node, path);

/** How many of a workspace's agents have their MCP server: nothing with no
 * agent there, else the count, drawn as the worst of their states. */
function McpCoverage({ sessions }: { sessions: readonly CollabSession[] }) {
  const links = sessions.flatMap((s) => (s.mcp ? [s.mcp] : []));
  if (links.length === 0) return null;
  const count = (st: string) => links.filter((l) => l.status === st).length;
  const injected = count('injected');
  const failed = count('failed');
  const pending = count('pending');
  const status: Status = failed ? 'error' : pending ? 'busy' : injected ? 'ready' : 'off';
  return (
    <StatusBadge
      status={status}
      data-coverage={`${injected}/${links.length}`}
      title={t('collab.workspaces.coverageTitle', { injected, pending, failed, off: count('off') })}
    >
      {t('collab.workspaces.coverage', { injected, n: links.length })}
    </StatusBadge>
  );
}

/** The ids of the workspaces' keys, and what stopping them ends that this
 * page knows: their agent sessions, those of them other agents started that
 * run (which end), and those of these at work. */
function stopCount(list: readonly CollabWorkspace[], sessions: readonly CollabSession[]) {
  const keys = new Set(list.map((w) => w.workspaceKey));
  const there = sessions.filter((s) => keys.has(s.workspaceKey));
  const started = there.filter((s) => s.startedBy && s.chat && s.running);
  return { agents: there.length, started: started.length, working: started.filter(atWork).length };
}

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

const workspaceKeyOf = (w: CollabWorkspace) => w.workspaceKey;
/** The workspace of a machine's layout a collaboration setup is of. */
const workspaceRef = (w: CollabWorkspace): ObjectRef => ({ kind: 'workspace', m: w.nodeId, ws: w.workspaceId });

type WorkspaceEdit =
  { kind: 'configure'; from: Element | null } | { kind: 'rename'; key: string; before: string; save(name: string): void };

function WorkspacesTab({
  configureOnShow,
  onConfigureShown,
}: {
  /** Open the form as soon as the header's New is drawn. */
  configureOnShow: boolean;
  onConfigureShown(): void;
}) {
  const { root, blankMenu } = useContext(Place);
  const workspaces = useCollab((s) => s.workspaces);
  const sessions = useCollab((s) => s.sessions);
  const machines = useStore((s) => s.machines);
  const { run, busy, error } = useCollabWork(COLLAB_WORK_WORKSPACES);
  const [edit, setEdit] = useState<WorkspaceEdit>();
  const renaming = edit?.kind === 'rename' ? edit : undefined;
  const finishEdit = () => setEdit((current) => (current === edit ? undefined : current));
  const [selection, setSelection] = useState<SelectionStore['value']>({ selection: [] });
  const mode = useSelectionMode();
  const layouts = useTerms((s) => s.layouts);
  // What the popover is anchored to: the button that opened it while it is
  // there (the empty state's), else the header's New, else the panel.
  const opener = edit?.kind === 'configure' ? edit.from : null;
  const anchor = useMemo<RefObject<Element | null>>(
    () => ({
      get current() {
        return opener?.isConnected ? opener : (headerNew(root.current) ?? root.current);
      },
    }),
    [root, opener],
  );
  const configure = (from: Element | null) =>
    setEdit((current) => (current?.kind === 'configure' && !from ? undefined : { kind: 'configure', from }));
  // After the header drew the tab's New (its layout effects), not before:
  // the popover is placed by it as it opens.
  useEffect(() => {
    if (!configureOnShow) return;
    onConfigureShown();
    // In a section of its own, the section comes into view first.
    root.current?.closest('[data-view-block]')?.scrollIntoView?.({ block: 'nearest' });
    setEdit({ kind: 'configure', from: null });
    // Once, as asked.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [configureOnShow]);

  useTabHeader({
    onNew: () => configure(null),
    newLabel: t('collab.workspaces.addTitle'),
    selection: workspaces.length === 0 ? undefined : mode,
  });

  const apply = (n: string, w: string, patch: { mcpEnabled?: boolean; managedConfigEnabled?: boolean }) =>
    run(() => setWorkspaceToggles(n, w, patch));

  /** The workspace as the sidebar has it, once this page read its layout. */
  const inLayout = (ws: CollabWorkspace, snapshots = layouts) => snapshots[ws.nodeId]?.workspaces.find((w) => w.id === ws.workspaceId);
  const beginRename = (ws: CollabWorkspace) => {
    // A row can belong to a machine other than the one currently shown.
    const workspace = inLayout(ws, useTerms.getState().layouts);
    if (!workspace) return;
    const save = actions.captureWorkspaceRename(ws.nodeId, ws.workspaceId);
    if (save)
      setEdit((current) =>
        current?.kind === 'rename' && current.key === ws.workspaceKey
          ? current
          : { kind: 'rename', key: ws.workspaceKey, before: workspace.name, save },
      );
  };
  useEffect(() => {
    if (renaming && !workspaces.some((w) => w.workspaceKey === renaming.key && inLayout(w))) finishEdit();
  }, [renaming, workspaces, layouts]);
  const nameOf = (ws: CollabWorkspace): string => {
    const w = inLayout(ws);
    return w ? workspaceTitle(ws.nodeId, w) : ws.workspaceId;
  };
  const nameOfLive = (ws: CollabWorkspace): string => {
    const w = inLayout(ws, useTerms.getState().layouts);
    return w ? workspaceTitle(ws.nodeId, w) : ws.workspaceId;
  };
  const sessionsOf = (ws: CollabWorkspace) => sessions.filter((s) => s.nodeId === ws.nodeId && s.workspaceId === ws.workspaceId);

  const setMcp = async (list: CollabWorkspace[], mcpEnabled: boolean) => {
    const result = await runBatch(list, (w) => setWorkspaceToggles(w.nodeId, w.workspaceId, { mcpEnabled }));
    failed(result, list.length);
  };

  // Undo restores the switch. It cannot restore a lost prompt or a running tool.
  const changeMcp = async (list: CollabWorkspace[], enabled: boolean) => {
    const changed = list.filter((w) => w.mcpEnabled !== enabled);
    const n = changed.length;
    if (!n) return;
    const applyMcp = async () => {
      await setMcp(changed, enabled);
      if (n > 1)
        undoToast(t(enabled ? 'collab.workspaces.mcpOnDone' : 'collab.workspaces.mcpOffDone', { n }), () => setMcp(changed, !enabled));
    };
    if (!enabled) {
      const c = offCount(changed);
      if (c.approvals + c.questions + c.agents > 0) {
        await confirmWork(
          collabWork,
          COLLAB_WORK_WORKSPACES,
          (signal) =>
            confirmDialog(
              {
                title:
                  n === 1 ? t('collab.workspaces.mcpOffTitle', { name: nameOf(changed[0]!) }) : t('collab.workspaces.mcpOffNTitle', { n }),
                message: [
                  n > 1 ? t('collab.workspaces.named', { names: quotedNames(changed.map(nameOf)) }) : '',
                  t('collab.workspaces.mcpOffMessage', c),
                ]
                  .filter(Boolean)
                  .join(' '),
                confirm: t('collab.workspaces.mcpOff'),
                danger: true,
              },
              signal,
            ),
          applyMcp,
        );
        return;
      }
    }
    await run(applyMcp);
  };

  const performFinish = async (list: CollabWorkspace[], kind: 'stop' | 'delete') => {
    const change = kind === 'stop' ? stopWorkspace : removeWorkspace;
    let agents = 0;
    let terminals = 0;
    const result = await runBatch(list, async (w) => {
      const ended = await change(w.nodeId, w.workspaceId);
      if ('failed' in ended && ended.failed?.length) {
        // The switch changed even though some resources could not be stopped.
        // This workspace must stay out of the success count and Undo.
        const failedAgents = ended.failed.filter((f) => f.kind === 'agent').length;
        throw new Error(
          t('collab.workspaces.stopPartial', {
            name: nameOfLive(w),
            stopped: ended.stoppedAgents.length,
            closed: ended.closedTerminals.length,
            agents: failedAgents,
            terminals: ended.failed.length - failedAgents,
          }),
        );
      }
      agents += ended.stoppedAgents.length;
      terminals += ended.closedTerminals.length;
    });
    setSelection((current) => (current === selection ? { selection: [] } : current));
    const n = result.done.length;
    if (n) {
      const action = kind === 'stop' ? 'stopped' : 'deleted';
      const msg =
        list.length === 1
          ? t(`collab.workspaces.${action}`, { name: nameOfLive(list[0]!), agents, terminals })
          : t(`collab.workspaces.${action}N`, { n, agents, terminals });
      // Undo applies only to successful stops that changed nothing else.
      const back = result.done.filter((w) => w.mcpEnabled);
      if (kind === 'stop' && agents + terminals === 0 && back.length) undoToast(msg, () => setMcp(back, true));
      else showToast(msg);
    }
    failed(result, list.length);
  };

  const finish = (list: CollabWorkspace[], kind: 'stop' | 'delete') => run(() => performFinish(list, kind));

  // Delete always asks and offers a stop that leaves the setup in place.
  // Choosing it has already confirmed the same list and consequences.
  const ask = async (list: CollabWorkspace[], kind: 'stop' | 'delete') => {
    const n = list.length;
    if (!n) return;
    const { agents, started } = stopCount(list, sessions);
    const question = {
      title: n === 1 ? t(`collab.workspaces.${kind}Title`, { name: nameOf(list[0]!) }) : t(`collab.workspaces.${kind}NTitle`, { n }),
      message:
        n === 1
          ? t(`collab.workspaces.${kind}Message`, { agents, started })
          : t(`collab.workspaces.${kind}NMessage`, { names: quotedNames(list.map(nameOf)), agents, started }),
      danger: true,
    };
    if (kind === 'stop') {
      const confirm = n === 1 ? t('collab.workspaces.stop') : t('collab.workspaces.stopN', { n });
      await confirmWork(
        collabWork,
        COLLAB_WORK_WORKSPACES,
        (signal) => confirmDialog({ ...question, confirm }, signal),
        () => performFinish(list, 'stop'),
      );
      return;
    }
    let chosen: 'delete' | 'stop' | undefined;
    await confirmWork(
      collabWork,
      COLLAB_WORK_WORKSPACES,
      async (signal) => {
        const { answer } = await choiceDialog({
          ...question,
          confirm: n === 1 ? t('collab.workspaces.delete') : t('collab.workspaces.deleteNConfirm', { n }),
          alt: t('collab.workspaces.stopInstead'),
        });
        if (signal.aborted) return false;
        if (answer === 'confirm' || answer === 'alt') {
          chosen = answer === 'confirm' ? 'delete' : 'stop';
          return true;
        }
        return false;
      },
      () => performFinish(list, chosen!),
    );
  };

  const stop = (list: CollabWorkspace[]): StopAction => {
    const { agents, started, working } = stopCount(list, sessions);
    const run = () => void finish(list, 'stop');
    const confirm = () => void ask(list, 'stop');
    if (working) return { kind: 'press', run: confirm };
    if (!agents) return { kind: 'press', run };
    return {
      kind: 'hold',
      run,
      ask: confirm,
      hint: started ? t('collab.workspaces.stopHold', { agents: started }) : t('collab.workspaces.stopHoldTerminals'),
    };
  };
  const show = (ws: CollabWorkspace) => showWorkspace(ws.nodeId, ws.workspaceId);

  const manyMenu = (list: CollabWorkspace[]): MenuEntry[] => {
    const off = list.filter((w) => !w.mcpEnabled);
    const on = list.filter((w) => w.mcpEnabled);
    return [
      ...(off.length
        ? [
            {
              label: t('collab.workspaces.mcpOnN', { n: off.length }),
              icon: <Plug />,
              disabled: busy,
              run: () => void changeMcp(off, true),
            },
          ]
        : []),
      ...(on.length
        ? [
            {
              label: t('collab.workspaces.mcpOffN', { n: on.length }),
              icon: <Unplug />,
              disabled: busy,
              run: () => void changeMcp(on, false),
            },
          ]
        : []),
      'sep',
      stopItem(stop(list), t('collab.workspaces.stopN', { n: list.length }), busy),
      {
        label: t('collab.workspaces.deleteN', { n: list.length }),
        icon: <Trash2 />,
        danger: true,
        disabled: busy,
        run: () => void ask(list, 'delete'),
      },
    ];
  };
  const oneMenu = (ws: CollabWorkspace): MenuEntry[] => [
    { label: t('collab.workspaces.show'), icon: <Eye />, disabled: !inLayout(ws), run: () => show(ws) },
    { label: t('collab.copyId'), icon: <Copy />, run: () => copyText(`${ws.nodeId}/${ws.workspaceId}`) },
    'sep',
    ws.mcpEnabled
      ? { label: t('collab.workspaces.mcpOffOne'), icon: <Unplug />, disabled: busy, run: () => void changeMcp([ws], false) }
      : { label: t('collab.workspaces.mcpOnOne'), icon: <Plug />, disabled: busy, run: () => void changeMcp([ws], true) },
    stopItem(stop([ws]), t('collab.workspaces.stop'), busy),
    { label: t('collab.workspaces.delete'), icon: <Trash2 />, danger: true, disabled: busy, run: () => void ask([ws], 'delete') },
    'sep',
    { label: t('collab.rename'), icon: <Pencil />, disabled: !inLayout(ws), run: () => beginRename(ws) },
  ];
  /** A row's menu: of the workspaces selected when it is one of them, then
   * the commands that act on workspaces. */
  const rowMenu = rowMenuOf(oneMenu, manyMenu, (list) => list.map(workspaceRef));

  const rowActions = (ws: CollabWorkspace): ActionBarItem[] => {
    const items: ActionBarItem[] = [];
    if (inLayout(ws)) items.push({ id: 'show', kind: 'text', label: t('collab.workspaces.show'), priority: 2, onPress: () => show(ws) });
    const why = busy ? ('running' as const) : undefined;
    items.push(stopButton(stop([ws]), t('collab.workspaces.stop'), busy), {
      id: 'delete',
      kind: 'text',
      label: t('collab.workspaces.delete'),
      danger: true,
      disabledReason: why,
      onPress: () => void ask([ws], 'delete'),
    });
    return items;
  };

  return (
    <TabSection hint={t('collab.workspaces.hint')} error={error}>
      {workspaces.length === 0 ? (
        <EmptyState
          icon={<FolderCog />}
          action={{
            label: t('collab.workspaces.configure'),
            'data-action': 'configure',
            onPress: () => configure(root.current?.querySelector('[data-action="configure"]') ?? null),
          }}
        >
          {t('collab.workspaces.empty')}
        </EmptyState>
      ) : (
        <List<CollabWorkspace>
          label={t('collab.tab.workspaces')}
          className="collab-list"
          items={workspaces}
          getKey={workspaceKeyOf}
          textValue={nameOf}
          refOf={workspaceRef}
          multiple
          selection={{ value: selection, set: setSelection }}
          selectionMode={mode}
          batchActions={({ items }) => (
            <button
              type="button"
              className="sm"
              data-bulk="menu"
              onClick={(e) => openMenuAt(e.currentTarget, items.length > 1 ? manyMenu(items) : oneMenu(items[0]!))}
            >
              {t('collab.selection.actions')}
            </button>
          )}
          onDelete={({ items }) => void ask(items, 'delete')}
          onRename={(_key, ws) => beginRename(ws)}
          rowMenu={rowMenu}
          blankMenu={blankMenu}
          renderRow={(ws) => (
            <div className="collab-item" data-workspace={ws.workspaceKey}>
              <FlowHead
                name={
                  <>
                    {renaming?.key === ws.workspaceKey ? (
                      <InlineRename
                        value={renaming.before}
                        empty="cancel"
                        unchanged="cancel"
                        className="collab-rename"
                        onDone={(value) => {
                          finishEdit();
                          if (value) renaming.save(value);
                        }}
                      />
                    ) : (
                      <Tooltip content={inLayout(ws) ? t('collab.renameHint') : undefined}>
                        <span className="collab-row-title ellipsis" data-rename="" onDoubleClick={() => beginRename(ws)}>
                          <WorkspaceName node={ws.nodeId} id={ws.workspaceId} />
                        </span>
                      </Tooltip>
                    )}
                    <ItemSub ellipsis hint={`${ws.nodeId}/${ws.workspaceId}`}>
                      {machines[ws.nodeId]?.label ?? ws.nodeId}
                    </ItemSub>
                  </>
                }
                badges={sessionsOf(ws).some((s) => s.mcp) ? <McpCoverage sessions={sessionsOf(ws)} /> : undefined}
              />
              <Setting label={t('collab.workspaces.mcp')}>
                <Switch
                  checked={ws.mcpEnabled}
                  label={t('collab.workspaces.mcp')}
                  disabled={busy}
                  toggle="mcp"
                  onChange={(on) => void (on ? apply(ws.nodeId, ws.workspaceId, { mcpEnabled: true }) : changeMcp([ws], false))}
                />
              </Setting>
              <Setting label={t('collab.workspaces.managedConfig')}>
                <Switch
                  checked={ws.managedConfigEnabled}
                  label={t('collab.workspaces.managedConfig')}
                  disabled={busy}
                  toggle="managedConfig"
                  onChange={(on) => void apply(ws.nodeId, ws.workspaceId, { managedConfigEnabled: on })}
                />
              </Setting>
              <ItemActions label={nameOf(ws)} items={rowActions(ws)} />
            </div>
          )}
        />
      )}
      <ConfigureWorkspace open={edit?.kind === 'configure'} anchor={anchor} busy={busy} run={run} onClose={finishEdit} />
    </TabSection>
  );
}

/** Configuring a workspace, in a popover under the button that asked (the
 * header's New, or the empty state's): its machine and one of its
 * workspaces (the ones shown by default), its switches and its cross-
 * workspace access; applying says what came of it and closes it. What it
 * was set to comes back the next time. */
function ConfigureWorkspace({
  open,
  anchor,
  busy,
  run,
  onClose,
}: {
  open: boolean;
  anchor: RefObject<Element | null>;
  busy: boolean;
  run(fn: () => Promise<unknown>): Promise<unknown>;
  onClose(): void;
}) {
  const workspaces = useCollab((s) => s.workspaces);
  const sessions = useCollab((s) => s.sessions);
  const machines = useStore((s) => s.machines);
  const order = useStore((s) => s.order);
  const shownMachine = useStore((s) => s.machineId);
  // The machine and workspace chosen, else the ones shown (or the first).
  const [pickedNode, setPickedNode] = usePersistentState<string | undefined>('collab.configure.node', undefined, {
    restore: restoreOptionalString,
  });
  const nodes = useMemo(() => nodeItems(order, machines), [order, machines]);
  const isNode = (id: string | undefined): id is string => !!id && nodes.some((n) => n.value === id);
  const nodeId = isNode(pickedNode) ? pickedNode : isNode(shownMachine) ? shownMachine : nodes[0]?.value;
  const [pickedWorkspace, setPickedWorkspace] = usePersistentState<string | undefined>('collab.configure.workspace', undefined, {
    scope: nodeId ?? '',
    restore: restoreOptionalString,
  });
  const layout = useTerms((s) => (nodeId ? s.layouts[nodeId] : undefined));
  const choices = useMemo(
    () => (nodeId ? workspaceItems(nodeId, layout, workspaces, sessions) : []),
    [nodeId, layout, workspaces, sessions],
  );
  const shownWorkspace = layout && selectedWorkspace(layout)?.id;
  const shownHere = nodeId === shownMachine && choices.some((w) => w.value === shownWorkspace) ? shownWorkspace : undefined;
  const workspaceId = pickedWorkspace ?? shownHere ?? choices[0]?.value;
  const [mcpEnabled, setMcpEnabled] = usePersistentState('collab.configure.mcp', false);
  const [managedConfigEnabled, setManagedConfigEnabled] = usePersistentState('collab.configure.managedConfig', false);
  const blocked = busy
    ? ('running' as const)
    : !nodeId
      ? { text: t('collab.workspaces.noNode') }
      : !workspaceId
        ? { text: t('collab.workspaces.noWorkspace') }
        : undefined;

  return (
    <Popover
      open={open}
      anchor={anchor}
      placement="bottom end"
      label={t('collab.workspaces.addTitle')}
      className="collab-configure-popover"
      data-configure-workspace=""
      onClose={onClose}
    >
      <form
        className="collab-configure"
        onSubmit={(e) => {
          e.preventDefault();
          if (!nodeId || !workspaceId || busy) return;
          const name = choices.find((w) => w.value === workspaceId)?.label ?? workspaceId;
          void run(async () => {
            await setWorkspaceToggles(nodeId, workspaceId, { mcpEnabled, managedConfigEnabled });
            // What came of it: the workspace's row shows the rest.
            showToast(t('collab.workspaces.applied', { name, machine: machines[nodeId]?.label ?? nodeId }));
            onClose();
          });
        }}
      >
        <div className="collab-configure-title">{t('collab.workspaces.addTitle')}</div>
        <div className="collab-fields">
          <Field label={t('collab.workspaces.node')} picker data-field="node">
            <Dropdown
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
            <Dropdown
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
        <div className="collab-actions">
          <Tooltip disabledReason={blocked}>
            <button type="submit" className="primary" {...disabledTriggerProps(blocked)}>
              {t('collab.workspaces.save')}
            </button>
          </Tooltip>
        </div>
      </form>
    </Popover>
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

/** The chats of agents, for the commands that act on chats. */
const chatRefs = (list: readonly CollabSession[]): ObjectRef[] =>
  list.filter((s) => s.chat).map((s) => ({ kind: 'chat', m: s.nodeId, chat: s.sessionId }));

type AgentRow = { s: CollabSession; depth: number };
const agentKey = (r: AgentRow) => r.s.sessionId;
const takeoverKey = (v: CollabTakeover) => v.viewId;

function useSessionIndex(sessions: readonly CollabSession[]) {
  return useMemo(
    () => ({ names: new Map(sessions.map((s) => [s.sessionId, agentName(s)])), byId: new Map(sessions.map((s) => [s.sessionId, s])) }),
    [sessions],
  );
}

function AgentsTab({ onWorkspaces }: { onWorkspaces(): void }) {
  const { blankMenu } = useContext(Place);
  const sessions = useCollab((s) => s.sessions);
  const takeovers = useCollab((s) => s.takeovers);
  const machines = useStore((s) => s.machines);
  const filesOn = usePluginOn('files');
  const { run, busy, error } = useCollabWork(COLLAB_WORK_AGENTS);
  const mode = useSelectionMode();
  // Which agents' permissions are unfolded comes back with the panel.
  const [open, setOpen] = usePersistentState<Record<string, boolean>>('collab.agents.permissions', {}, { restore: restoreBooleanMap });
  const tree = useMemo(() => agentTree(sessions), [sessions]);
  const { names, byId } = useSessionIndex(sessions);
  // Followed, so that a workspace this page reads later becomes a link.
  const layouts = useTerms((s) => s.layouts);

  useTabHeader({ selection: sessions.length === 0 ? undefined : mode });

  const [renaming, setRenaming] = useState<string>();
  const rename = async (s: CollabSession, title: string) => {
    const chat = await ensurePluginLoaded('chat');
    await chat?.viewStatus?.renameTarget?.({ kind: 'chat', machine: s.nodeId, chat: s.sessionId, agent: s.agentKind }, title);
  };
  const ask = (list: CollabSession[], what: 'stop' | 'delete', signal?: AbortSignal) => {
    const n = list.length;
    if (n > 1)
      return confirmDialog(
        {
          title: t(`collab.agents.${what}NTitle`, { n }),
          message: t(`collab.agents.${what}NMessage`, { names: quotedNames(list.map(agentName)) }),
          confirm: t(`collab.agents.${what}NConfirm`, { n }),
          danger: true,
        },
        signal,
      );
    const name = agentName(list[0]!);
    return confirmDialog(
      {
        title: t(`collab.agents.${what}Title`, { name }),
        message: what === 'stop' ? t('collab.agents.stopWorking', { name }) : t('collab.agents.deleteMessage'),
        confirm: t(`collab.agents.${what}`),
        danger: true,
      },
      signal,
    );
  };

  const stop = (list: CollabSession[]): StopAction => {
    const performStop = async () => {
      const r = await runBatch(list, (s) => stopAgent(s.nodeId, s.sessionId));
      if (list.length > 1 && r.done.length) {
        // Messages may resume. An interrupted turn cannot be restored.
        const idle = r.done.filter((s) => !atWork(s));
        const msg = t('collab.agents.stoppedN', { n: r.done.length });
        if (idle.length)
          undoToast(
            msg,
            async () => {
              const back = await runBatch(idle, (s) => resumeAgent(s.sessionId));
              if (back.failed.length) throw back.failed[0]!.error;
            },
            { label: t('collab.agents.resume') },
          );
        else showToast(msg);
      }
      failed(r, list.length);
    };
    const execute = () => run(performStop);
    if (!list.some(atWork)) return { kind: 'press', run: () => void execute() };
    return {
      kind: 'hold',
      hint:
        list.length === 1 ? t('collab.agents.stopHold', { name: agentName(list[0]!) }) : t('collab.agents.stopHoldN', { n: list.length }),
      run: () => void execute(),
      ask: () => {
        void confirmWork(collabWork, COLLAB_WORK_AGENTS, (signal) => ask(list, 'stop', signal), performStop);
      },
    };
  };
  const removeMany = (list: CollabSession[]) => {
    if (!list.length) return;
    return confirmWork(
      collabWork,
      COLLAB_WORK_AGENTS,
      (signal) => ask(list, 'delete', signal),
      async () => {
        if (list.length === 1) await deleteAgent(list[0]!.nodeId, list[0]!.sessionId);
        else failed(await runBatch(list, (s) => deleteAgent(s.nodeId, s.sessionId)), list.length);
      },
    );
  };
  /** Removes sessions from collaboration; one that may still run is asked
   * about first. */
  const endMany = (list: CollabSession[]) => {
    if (list.length === 0) return;
    const live = list.filter(mayRun);
    const performEnd = async () => failed(await runBatch(list, (s) => endSession(s.sessionId)), list.length);
    if (live.length > 0) {
      return confirmWork(
        collabWork,
        COLLAB_WORK_AGENTS,
        (signal) =>
          confirmDialog(
            {
              title:
                list.length === 1
                  ? t('collab.agents.endOneTitle', { name: agentName(list[0]!) })
                  : t('collab.agents.endNTitle', { n: list.length }),
              message: t('collab.agents.endLive', { names: quotedNames(live.map(agentName)) }),
              confirm: list.length === 1 ? t('collab.agents.end') : t('collab.agents.endN', { n: list.length }),
              danger: true,
            },
            signal,
          ),
        performEnd,
      );
    }
    return run(performEnd);
  };
  const manyMenu = (list: CollabSession[]): MenuEntry[] => {
    const running = list.filter((s) => s.chat && s.running);
    const shown = list.filter(shownChat);
    const ended = list.filter(removable);
    return [
      ...(running.length ? [stopItem(stop(running), t('collab.agents.stopN', { n: running.length }), busy)] : []),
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
        disabled: !hasWorkspace(s.nodeId, s.workspaceId, layouts),
        run: () => showWorkspace(s.nodeId, s.workspaceId),
      },
      ...folderEntries(s.nodeId, s.workspaceId, s.cwd),
      { label: t('collab.copyId'), icon: <Copy />, run: () => copyText(s.sessionId) },
      'sep',
      ...(s.chat && s.running ? [stopItem(stop([s]), t('collab.agents.stop'), busy)] : []),
      // The agent and those it started, ended together.
      ...(family.length > (s.chat && s.running ? 1 : 0)
        ? [stopItem(stop(family), t('collab.agents.stopTree', { n: family.length }), busy)]
        : []),
      ...(shown
        ? [{ label: t('collab.agents.delete'), icon: <Trash2 />, danger: true, disabled: busy, run: () => void removeMany([s]) }]
        : []),
      ...(removable(s) ? [{ label: t('collab.agents.end'), icon: <Trash2 />, disabled: busy, run: () => void endMany([s]) }] : []),
      'sep',
      { label: t('collab.rename'), icon: <Pencil />, disabled: !shown, run: () => setRenaming(s.sessionId) },
    ];
  };
  const rowMenu = rowMenuOf<AgentRow>(
    (r) => oneMenu(r.s),
    (rows) => manyMenu(rows.map((r) => r.s)),
    (rows) => chatRefs(rows.map((r) => r.s)),
  );
  const toggleSettings = (id: string) =>
    setOpen((o) => {
      // Only the agents there are now are kept.
      const next = Object.fromEntries(Object.entries(o).filter(([k]) => byId.has(k)));
      if (next[id] !== true) return { ...next, [id]: true };
      delete next[id];
      return next;
    });

  const rowActions = (s: CollabSession): ActionBarItem[] => {
    const shown = shownChat(s);
    const why = busy ? ('running' as const) : undefined;
    const settings = open[s.sessionId] === true;
    const items: ActionBarItem[] = [];
    if (shown)
      items.push({ id: 'show', kind: 'text', label: t('collab.agents.show'), priority: 2, onPress: () => void run(() => showAgent(s)) });
    if (s.chat && s.running) items.push(stopButton(stop([s]), t('collab.agents.stop'), busy));
    if (shown)
      items.push({
        id: 'delete',
        kind: 'text',
        label: t('collab.agents.delete'),
        danger: true,
        disabledReason: why,
        onPress: () => void removeMany([s]),
      });
    if (removable(s))
      items.push({ id: 'end', kind: 'text', label: t('collab.agents.end'), disabledReason: why, onPress: () => void endMany([s]) });
    // Without an icon it keeps its text as the bar narrows (an icon alone
    // would say nothing of what it opens); the others fold before it.
    items.push({
      id: 'settings',
      kind: 'text',
      label: t('collab.agents.settings'),
      pressed: settings,
      priority: PINNED,
      onPress: () => toggleSettings(s.sessionId),
    });
    return items;
  };

  const pages = Object.values(takeovers).sort((a, b) => a.at - b.at);

  return (
    <TabSection hint={t('collab.agents.hint')} error={error}>
      {sessions.length === 0 ? (
        <EmptyState icon={<Bot />} action={{ label: t('collab.workspaces.configure'), 'data-action': 'workspaces', onPress: onWorkspaces }}>
          {t('collab.agents.empty')}
        </EmptyState>
      ) : (
        <List<AgentRow>
          label={t('collab.tab.agents')}
          className="collab-list"
          items={tree}
          getKey={agentKey}
          textValue={(r) => agentName(r.s)}
          multiple
          selectionMode={mode}
          batchActions={({ items }) => (
            <button
              type="button"
              className="sm"
              data-bulk="menu"
              onClick={(e) => openMenuAt(e.currentTarget, items.length > 1 ? manyMenu(items.map((r) => r.s)) : oneMenu(items[0]!.s))}
            >
              {t('collab.selection.actions')}
            </button>
          )}
          onDelete={({ items }) => void removeMany(items.map((r) => r.s).filter(shownChat))}
          onRename={(key, r) => {
            if (shownChat(r.s)) setRenaming(key);
          }}
          rowMenu={rowMenu}
          blankMenu={blankMenu}
          renderRow={({ s, depth }) => {
            const kind = agentTitle(s.agentKind);
            const machine = machines[s.nodeId]?.label ?? s.nodeId;
            const where = `${machine}/${s.workspaceId}`;
            const state = s.state ?? 'unknown';
            const shown = shownChat(s);
            const starter = s.startedBy ? byId.get(s.startedBy) : undefined;
            const by = s.startedBy ? (names.get(s.startedBy) ?? s.startedBy) : '';
            const settings = open[s.sessionId] === true;
            return (
              <div
                className="collab-item collab-agent"
                data-session={s.sessionId}
                data-depth={depth}
                style={{ '--collab-depth': depth } as CSSProperties}
              >
                <FlowHead
                  name={
                    <>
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
                        <Tooltip content={shown ? t('collab.renameHint') : undefined}>
                          <span
                            className="collab-row-title ellipsis"
                            data-rename=""
                            onDoubleClick={() => shown && setRenaming(s.sessionId)}
                          >
                            {agentName(s)}
                          </span>
                        </Tooltip>
                      )}
                    </>
                  }
                  badges={
                    <>
                      <StatusBadge
                        status={STATE_STATUS[state] ?? 'unavailable'}
                        data-state={state}
                        // What End does with a session that is no more than a record.
                        title={removable(s) ? t('collab.agents.endTitle') : undefined}
                      >
                        {stateText(state)}
                      </StatusBadge>
                      {s.mcp && (
                        <StatusBadge status={MCP_STATUS[s.mcp.status]} data-mcp={s.mcp.status} title={reasonText(s.mcp) || undefined}>
                          {linkText(s.mcp.status)}
                        </StatusBadge>
                      )}
                      {s.nickname && <Badge>{kind}</Badge>}
                    </>
                  }
                />
                <ItemSub ellipsis hint={`${where} · ${s.cwd}`}>
                  {machine}/
                  <Link
                    onShow={hasWorkspace(s.nodeId, s.workspaceId, layouts) ? () => showWorkspace(s.nodeId, s.workspaceId) : undefined}
                    title={t('collab.workspaces.show')}
                    data-link="workspace"
                  >
                    <WorkspaceName node={s.nodeId} id={s.workspaceId} />
                  </Link>
                  {' · '}
                  <Link onShow={filesOn ? () => revealFolder(s.nodeId, s.cwd) : undefined} title={s.cwd} data-link="folder">
                    {s.cwd}
                  </Link>
                </ItemSub>
                <ItemSub ellipsis>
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
                </ItemSub>
                {s.mcp?.status === 'failed' && reasonText(s.mcp) && (
                  <div className="collab-problem" role="alert" data-mcp-failed="">
                    {reasonText(s.mcp)}
                  </div>
                )}
                <ItemActions label={agentName(s)} items={rowActions(s)} />
                {settings && (
                  <Setting label={t('collab.agents.wake')}>
                    <Switch
                      checked={s.wakeEnabled}
                      label={t('collab.agents.wake')}
                      disabled={busy}
                      toggle="wake"
                      onChange={(on) => void run(() => setSessionWake(s.sessionId, on))}
                    />
                  </Setting>
                )}
              </div>
            );
          }}
        />
      )}
      {pages.length > 0 && (
        <>
          <Heading>{t('collab.takeover.heading')}</Heading>
          <Hint>{t('collab.takeover.listHint')}</Hint>
          <List<CollabTakeover>
            label={t('collab.takeover.heading')}
            className="collab-list"
            items={pages}
            getKey={takeoverKey}
            textValue={(v) => v.viewId}
            blankMenu={blankMenu}
            renderRow={(v) => (
              <div className="collab-item" data-taken-over={v.viewId}>
                <ItemHead>
                  <ItemIcon icon={Hand} />
                  <span className="collab-row-title ellipsis">
                    <PageLink viewId={v.viewId} />
                  </span>
                  {
                    <Tooltip disabledReason={busy ? 'running' : undefined}>
                      <button
                        type="button"
                        className="sm collab-row-action"
                        data-action="give-back"
                        {...disabledTriggerProps(busy ? 'running' : undefined)}
                        onClick={() => void run(() => giveBackView(v.viewId))}
                      >
                        {t('collab.takeover.giveBack')}
                      </button>
                    </Tooltip>
                  }
                </ItemHead>
              </div>
            )}
          />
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
function subjectShow(
  e: CollabActivity,
  byId: ReadonlyMap<string, CollabSession>,
  filesOn: boolean,
  layouts?: Readonly<Record<string, Layout | undefined>>,
): (() => void) | undefined {
  if (e.agent) {
    const s = byId.get(e.agent);
    return s && shownChat(s) ? () => void showAgent(s) : undefined;
  }
  if (e.terminal) return hasPane(e.nodeId, e.terminal, layouts) ? () => actions.focusPane(e.nodeId, e.terminal!) : undefined;
  if (e.path && filesOn) {
    const path = fileOf(e.path, byId.get(e.sessionId)?.cwd);
    return () => void openFile(e.nodeId, path);
  }
  return undefined;
}

const activityKey = (e: CollabActivity) => e.id;

/** What agents did through the collaboration tools, the latest first: who
 * called which tool about what, whether it was done, and what became of a
 * message's delivery; and each delivery of messages the hub ended (tool
 * `wake`: the agent woken, by whom, how). The agent filter comes back with
 * the panel; Clear hides what is listed now from this browser's view (the
 * hub keeps it), which Undo and Show Again bring back. */
function ActivityTab() {
  const { blankMenu } = useContext(Place);
  const activity = useCollab((s) => s.activity);
  const sessions = useCollab((s) => s.sessions);
  const filesOn = usePluginOn('files');
  const [agent, setAgent] = usePersistentState('collab.activity.agent', '');
  const [clearedAt, setClearedAt] = usePersistentState('collab.activity.clearedAt', 0);
  const { names, byId } = useSessionIndex(sessions);
  // Followed, so that a terminal this page places later becomes a link.
  const layouts = useTerms((s) => s.layouts);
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
  // Its view options: Clear, and the cleared ones shown again.
  useTabHeader({
    menu: () => [
      {
        label: t('collab.activity.clear'),
        icon: <ListX />,
        disabled: shown.length === 0,
        disabledReason: shown.length === 0 ? { text: t('collab.activity.empty') } : undefined,
        run: clear,
      },
      ...(hidden > 0 ? [{ label: t('collab.activity.showAgain'), icon: <Eye />, run: () => setClearedAt(0) }] : []),
    ],
  });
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
    const showSubject = subjectShow(e, byId, filesOn, layouts);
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
        <ActionBar
          label={t('collab.tab.activity')}
          items={[
            {
              id: 'agent',
              kind: 'custom',
              label: t('collab.activity.agent'),
              priority: PINNED,
              render: () => (
                <span className="collab-toolbar-field" data-field="agent">
                  <Select
                    aria-label={t('collab.activity.agent')}
                    unbounded
                    items={[
                      { value: '', label: t('collab.activity.allAgents') },
                      ...sessions.map((s) => ({ value: s.sessionId, label: agentName(s), keywords: `${s.agentKind} ${s.sessionId}` })),
                    ]}
                    value={agent}
                    onChange={setAgent}
                  />
                </span>
              ),
            },
            {
              id: 'clear-activity',
              kind: 'text',
              label: t('collab.activity.clear'),
              icon: ListX,
              disabledReason: shown.length === 0 ? { text: t('collab.activity.empty') } : undefined,
              onPress: clear,
            },
          ]}
        />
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
        <List<CollabActivity>
          label={t('collab.tab.activity')}
          className="collab-list"
          items={shown}
          getKey={activityKey}
          textValue={(e) => names.get(e.sessionId) ?? e.sessionId}
          rowMenu={rowMenuOf(menuOf)}
          blankMenu={blankMenu}
          renderRow={(e) => {
            const subject = activitySubject(e, names);
            const caller = byId.get(e.sessionId);
            const showSubject = subjectShow(e, byId, filesOn);
            return (
              <div className="collab-item" data-activity={e.id}>
                <FlowHead
                  name={
                    <>
                      <span className="collab-activity-time">{time.format(e.at)}</span>
                      <ItemTitle>
                        <Link onShow={caller && shownChat(caller) ? () => void showAgent(caller) : undefined} data-link="caller">
                          {names.get(e.sessionId) ?? e.sessionId}
                        </Link>
                      </ItemTitle>
                    </>
                  }
                  badges={
                    <StatusBadge status={e.ok ? 'ready' : 'error'}>
                      {e.ok ? t('collab.activity.done') : t('collab.activity.failed')}
                    </StatusBadge>
                  }
                />
                <ItemSub ellipsis>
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
                </ItemSub>
              </div>
            );
          }}
        />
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

/** Takes a message back, which cannot be undone: asked first; failures show
 * inline while visible or toast if the panel/row is hidden or unmounted. */
function withdraw(m: CollabMessage, key: string, names: ReadonlyMap<string, string>) {
  return confirmWork(
    collabWork,
    key,
    (signal) =>
      confirmDialog(
        {
          title: t('collab.messages.withdrawTitle', { subject: m.subject || m.id }),
          message: t('collab.messages.withdrawMessage', {
            from: names.get(m.fromSessionId) ?? m.fromSessionId,
            to: names.get(m.toSessionId) ?? m.toSessionId,
          }),
          confirm: t('collab.messages.withdraw'),
          danger: true,
        },
        signal,
      ),
    async () => {
      await withdrawMessage(m.id);
      showToast(t('collab.messages.withdrawn'));
    },
  );
}

/** One message as the Messages tab shows it: whom it is from (received) or
 * to (sent), each shown when pressed, how urgent, what became of it and how
 * it reached its receiver; one still queued can be withdrawn. */
function MessageRow({
  m,
  sent,
  names,
  byId,
  workKey,
}: {
  m: CollabMessage;
  sent: boolean;
  names: ReadonlyMap<string, string>;
  byId: ReadonlyMap<string, CollabSession>;
  workKey: string;
}) {
  const work = useWork(collabWork, workKey, { visibility: collabVisibility });
  const busy = work?.kind === 'running';
  const err = work?.kind === 'failed' ? work.error : undefined;
  const peer = sent ? m.toSessionId : m.fromSessionId;
  const name = names.get(peer) ?? peer;
  const icon = m.status === 'delivered' ? MailOpen : m.status === 'queued' ? Mail : MailX;
  const how = m.status === 'delivered' ? viaText(m.via) : '';
  const showOf = (id: string) => {
    const s = byId.get(id);
    return s && shownChat(s) ? () => void showAgent(s) : undefined;
  };
  return (
    <div className={`collab-item collab-message${m.status === 'queued' ? ' unread' : ''}`} data-message={m.id} data-status={m.status}>
      <FlowHead
        name={
          <>
            <ItemIcon icon={icon} />
            <ItemTitle>{m.subject || m.id}</ItemTitle>
          </>
        }
        badges={
          <>
            {m.priority !== 'normal' && (
              <Badge tone={m.priority === 'urgent' ? 'danger' : 'accent'} data-priority={m.priority}>
                {t(`collab.messages.priority.${m.priority}`)}
              </Badge>
            )}
            {m.awaitsReply && <Badge>{t('collab.messages.awaitsReply')}</Badge>}
            <StatusBadge status={MESSAGE_STATUS[m.status] ?? 'unavailable'}>{t(`collab.messages.status.${m.status}`)}</StatusBadge>
          </>
        }
      />
      <ItemSub ellipsis>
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
      </ItemSub>
      <pre className="collab-message-body" {...selectScope}>
        {m.body}
      </pre>
      {m.status === 'queued' && (
        <ItemActions
          label={m.subject || m.id}
          items={[
            {
              id: 'withdraw',
              kind: 'text',
              label: t('collab.messages.withdraw'),
              priority: PINNED,
              disabledReason: busy ? 'running' : undefined,
              onPress: () => void withdraw(m, workKey, names),
            },
          ]}
        />
      )}
      {err && <ErrorState>{err}</ErrorState>}
    </div>
  );
}

const messageKey = (m: CollabMessage) => m.id;
const MESSAGE_BOXES = ['received', 'sent'] as const;

/** An agent's messages: what it received (those still queued for it, and
 * how the others reached it) and what it sent (its outbox), the latest
 * first, kept current by the hub's message events. The agent and the box
 * chosen come back with the panel. */
function MessagesTab() {
  const { blankMenu } = useContext(Place);
  const sessions = useCollab((s) => s.sessions);
  const messagesBySession = useCollab((s) => s.messagesBySession);
  const [kept, setSelected] = usePersistentState('collab.messages.agent', '');
  const [box, setBox] = usePersistentChoice('collab.messages.box', 'received', MESSAGE_BOXES);
  const { names, byId } = useSessionIndex(sessions);
  // The agent kept, while it is there; else the first.
  const selected = kept && byId.has(kept) ? kept : (sessions[0]?.sessionId ?? '');

  const scope = messageScope(byId.get(selected));
  useEffect(() => {
    if (selected) void loadMessages(selected);
  }, [selected, scope]);

  const thread = messagesBySession[selected];
  const current = thread?.scope === scope ? thread : undefined;
  const messages = current?.[box] ?? [];
  const workKeyOf = (id: string) => collabMessageWorkKey(scope, id);

  const menuOf = (m: CollabMessage): MenuEntry[] => {
    const showOf = (id: string) => {
      const s = byId.get(id);
      return s && shownChat(s) ? () => void showAgent(s) : undefined;
    };
    const key = workKeyOf(m.id);
    return [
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
      ...(m.status === 'queued'
        ? ([
            'sep',
            {
              label: t('collab.messages.withdraw'),
              icon: <MailX />,
              danger: true,
              disabled: collabWork.isRunning(key),
              run: () => void withdraw(m, key, names),
            },
          ] as MenuEntry[])
        : []),
    ];
  };

  return (
    <TabSection hint={t('collab.messages.hint')}>
      <div className="collab-toolbar">
        <ActionBar
          label={t('collab.tab.messages')}
          items={[
            {
              id: 'session',
              kind: 'custom',
              label: t('collab.messages.agent'),
              priority: PINNED,
              render: () => (
                <span className="collab-toolbar-field" data-field="session">
                  <Select
                    aria-label={t('collab.messages.agent')}
                    unbounded
                    items={sessions.map((s) => ({ value: s.sessionId, label: agentName(s), keywords: `${s.agentKind} ${s.sessionId}` }))}
                    value={selected || undefined}
                    onChange={setSelected}
                  />
                </span>
              ),
            },
            {
              id: 'box',
              kind: 'custom',
              label: t('collab.tab.messages'),
              priority: PINNED,
              render: () => (
                <Segmented<(typeof MESSAGE_BOXES)[number]>
                  size="sm"
                  aria-label={t('collab.tab.messages')}
                  options={MESSAGE_BOXES.map((value) => ({ value, label: t(`collab.messages.${value}`) }))}
                  value={box}
                  onChange={setBox}
                />
              ),
            },
          ]}
        />
      </div>
      {current?.error && <ErrorState>{current.error}</ErrorState>}
      {messages.length === 0 ? (
        <EmptyNote icon={Inbox} text={t(box === 'sent' ? 'collab.messages.emptySent' : 'collab.messages.emptyReceived')} />
      ) : (
        <List<CollabMessage>
          label={t('collab.tab.messages')}
          className="collab-list"
          items={messages}
          getKey={messageKey}
          textValue={(m) => m.subject || m.id}
          rowMenu={rowMenuOf(menuOf)}
          blankMenu={blankMenu}
          renderRow={(m) => <MessageRow m={m} sent={box === 'sent'} names={names} byId={byId} workKey={workKeyOf(m.id)} />}
        />
      )}
    </TabSection>
  );
}

/** Shows a folder of the managed config, on machine node, with the file
 * explorer's own actions: in the system's file manager (Reveal in Finder;
 * Reveal in File Manager elsewhere), which the hub offers only for its own
 * machine when available, or in the file explorer on a connected machine. */
function FolderActions({ node, path }: { node: string; path: string }) {
  const machine = useStore((s) => s.machines[node]);
  const openerSvc = useService(FileOpenerService);
  const revealable = useServiceValue(openerSvc?.useRevealable, (s) => s[node]) === true;
  const explorer = usePluginOn('files');
  useEffect(() => {
    openerSvc?.loadRevealable(node);
  }, [openerSvc, node]);
  const system = t(machine?.info?.os === 'darwin' ? 'collab.revealInFinder' : 'collab.revealInFileManager');
  const inApp = t('collab.revealInExplorer');
  return (
    <span className="collab-folder-actions">
      {revealable && openerSvc && (
        <IconButton icon={FolderOpen} label={system} data-reveal="system" onPress={() => void openerSvc.revealInSystem(node, path)} />
      )}
      {explorer && machine?.status === 'ready' && openerSvc && (
        <IconButton icon={FolderTree} label={inApp} data-reveal="explorer" onPress={() => openerSvc.openFolderInExplorer(node, path)} />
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

const CONFIG_SAVE_DELAY_MS = 400;
const MAX_FOLLOWED = 64;

/** Only Hubs without automatic versioning need a file watcher. Keep
 * subscriptions stable across status-only updates to the same files. */
function useConfigWatch(node: string | null) {
  const follow = useFollowFile();
  const paths = useCollab(
    useShallow(({ configAutoVersion, configWorking, configRepository }) => {
      const root = configRepository?.path;
      if (!node || configAutoVersion || !root || !configWorking) return [];
      return [root, ...configWorking.files.slice(0, MAX_FOLLOWED).map((f) => `${root}/${f.path}`)];
    }),
  );
  useEffect(() => {
    if (!paths.length || !node || !follow) return;
    // Ignore the initial notification, then debounce multi-write saves.
    let armed = false;
    let timer = setTimeout(() => (armed = true), CONFIG_SAVE_DELAY_MS);
    const changed = () => {
      if (!armed) return;
      clearTimeout(timer);
      timer = setTimeout(() => queueConfigSave('changed'), CONFIG_SAVE_DELAY_MS);
    };
    const offs = paths.map((path) => follow(node, path, changed));
    return () => {
      armed = false;
      clearTimeout(timer);
      for (const off of offs) off();
    };
  }, [follow, node, paths]);
}

/** A row of the managed config's files: a file, one removed since the last
 * version, or the new file's name being typed. */
type FileRow =
  | { kind: 'file'; path: string; state: CollabConfigWorking['files'][number]['state'] }
  | { kind: 'removed'; path: string }
  | { kind: 'new'; path: '' };
const fileKey = (r: FileRow) => `${r.kind}:${r.path}`;

function ConfigFiles({
  working,
  busy,
  save,
  run,
}: {
  working: CollabConfigWorking | null;
  busy: boolean;
  save(request: ConfigSave): Promise<unknown>;
  run(fn: () => Promise<unknown>): Promise<unknown>;
}) {
  const { blankMenu, root } = useContext(Place);
  const scope = useCollab(configScopeOf);
  const repository = useCollab((s) => s.configRepository);
  const openerSvc = useService(FileOpenerService);
  const node = repository?.node ?? null;
  const filesOn = usePluginOn('files', node ?? undefined);
  const ready = useStore((s) => (node ? s.machines[node]?.status === 'ready' : false));
  const [adding, setAdding] = useState(false);
  const canEdit = working !== null && !!repository && !!node && ready && filesOn && !!openerSvc;
  useConfigWatch(ready ? node : null);
  const abs = (path: string) => (repository ? `${repository.path}/${path}` : path);
  const open = (path: string) => {
    if (canEdit) void openerSvc.openEditor(node, abs(path));
  };

  useTabHeader({ onNew: canEdit ? () => setAdding(true) : undefined, newLabel: t('collab.config.newFile') });

  const files = working?.files ?? [];
  const problems = working?.problems ?? [];
  const problemsOf = (path: string) => problems.filter((p) => p.path === path);
  // Problems of no listed file (a path that is no file of the config, the
  // whole being too large).
  const others = problems.filter((p) => !files.some((f) => f.path === p.path));

  // The repository may live on a machine other than the selected one.
  // A provider can re-register the same object while the Hub prepares it.
  // Gate on write authority, service binding, and repository scope (never the
  // panel's DOM ref) so unmounting mid-request still opens the created file.
  const edit = (newPath?: string) =>
    run(async () => {
      if (!canEdit) return;
      const target = captureWrite(node);
      const binding = serviceRegistry.binding(FileOpenerService);
      if (binding?.impl !== openerSvc) return;
      const current = () =>
        target() && serviceRegistry.binding(FileOpenerService) === binding && configScopeOf(useCollab.getState()) === scope;
      if (!current()) return;
      const file = newPath ? await createConfigFile(newPath) : await ensureConfigFolders();
      if (!current()) return;
      if (typeof file === 'string') return openerSvc.openEditor(node, file);
      openerSvc.openFolderInExplorer(node, repository.path);
      if (!current()) return;
      const first = files.find((f) => problemsOf(f.path).length > 0) ?? files[0];
      if (first) open(first.path);
      else if (root.current) setAdding(true);
    });

  const whyNot = !node || !ready ? t('collab.config.editOffline') : !filesOn || !openerSvc ? t('collab.config.editNoExplorer') : '';

  const rows: FileRow[] = [
    ...files.map((f): FileRow => ({ kind: 'file', path: f.path, state: f.state })),
    ...(working?.removed ?? []).map((path): FileRow => ({ kind: 'removed', path })),
    ...(adding ? [{ kind: 'new', path: '' } as const] : []),
  ];
  const menuOf = (r: FileRow): MenuEntry[] =>
    r.kind === 'new'
      ? []
      : [
          ...(r.kind === 'file'
            ? [{ label: t('collab.config.openFile'), icon: <FilePen />, disabled: !canEdit, run: () => open(r.path) }]
            : []),
          { label: t('menu.copyPath'), icon: <Copy />, run: () => copyText(abs(r.path)) },
        ];

  return (
    <>
      <div className="collab-config-head">
        <Heading>{t('collab.config.files')}</Heading>
        {canEdit && (
          <Tooltip disabledReason={busy ? 'running' : undefined}>
            <button
              type="button"
              className="sm"
              data-edit-config=""
              {...disabledTriggerProps(busy ? 'running' : undefined)}
              onClick={() => void edit()}
            >
              <FilePen aria-hidden /> {t('collab.config.edit')}
            </button>
          </Tooltip>
        )}
      </div>
      {whyNot && <Hint>{whyNot}</Hint>}
      {rows.length === 0 ? (
        <EmptyState
          icon={<FileText />}
          action={canEdit ? { label: t('collab.config.newFile'), 'data-action': 'new-file', onPress: () => setAdding(true) } : undefined}
        >
          {t('collab.config.noFiles')}
        </EmptyState>
      ) : (
        <List<FileRow>
          label={t('collab.config.files')}
          className="collab-list"
          items={rows}
          getKey={fileKey}
          textValue={(r) => r.path}
          onAction={canEdit ? (_key, r) => r.kind === 'file' && open(r.path) : undefined}
          rowMenu={rowMenuOf(menuOf)}
          blankMenu={blankMenu}
          renderRow={(r) => {
            if (r.kind === 'new')
              return (
                <div className="collab-item" data-config-new="">
                  <ItemHead>
                    <ItemIcon icon={FilePlus} />
                    <InlineRename
                      value="rules/"
                      className="collab-rename mono"
                      onDone={(value: string | undefined) => {
                        setAdding(false);
                        if (value && !value.endsWith('/')) void edit(value);
                      }}
                    />
                  </ItemHead>
                  <ItemSub>{t('collab.config.newFileHint')}</ItemSub>
                </div>
              );
            if (r.kind === 'removed')
              return (
                <div className="collab-item" data-config-file={r.path} data-state="removed">
                  <ItemHead>
                    <ItemIcon icon={FileText} />
                    <span className="collab-row-title mono ellipsis collab-removed">{r.path}</span>
                    <StatusBadge status="busy">{t('collab.config.state.removed')}</StatusBadge>
                  </ItemHead>
                </div>
              );
            const wrong = problemsOf(r.path);
            return (
              <div className="collab-item" data-config-file={r.path} data-state={r.state}>
                <ItemHead>
                  <ItemIcon icon={FileText} />
                  {canEdit ? (
                    <Tooltip content={t('collab.config.openFile')}>
                      <button type="button" className="collab-file-open mono ellipsis" onClick={() => open(r.path)}>
                        {r.path}
                      </button>
                    </Tooltip>
                  ) : (
                    <ItemTitle mono>{r.path}</ItemTitle>
                  )}
                  {wrong.length > 0 ? (
                    <StatusBadge status="error">{t('collab.config.state.invalid')}</StatusBadge>
                  ) : (
                    r.state !== 'same' && <StatusBadge status="busy">{t(`collab.config.state.${r.state}`)}</StatusBadge>
                  )}
                </ItemHead>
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
              </div>
            );
          }}
        />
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
          {problems.length === 0 && (
            <Tooltip disabledReason={busy ? 'running' : undefined}>
              <button
                type="button"
                className="sm"
                data-save-config=""
                {...disabledTriggerProps(busy ? 'running' : undefined)}
                onClick={() => void save({ kind: 'manual' })}
              >
                <Save aria-hidden /> {t('collab.config.saveNow')}
              </button>
            </Tooltip>
          )}
        </div>
      )}
    </>
  );
}

const releaseKey = (r: CollabConfigRelease) => r.version;
const activationKey = (a: NodeActivation) => a.nodeId;

function ManagedConfigTab() {
  const { blankMenu } = useContext(Place);
  const working = useCollab((s) => s.configWorking);
  const releases = useCollab((s) => s.configReleases);
  const activations = useCollab((s) => s.nodeActivations);
  const repository = useCollab((s) => s.configRepository);
  const harnessReports = useCollab((s) => s.harnessReports);
  const publication = useCollab((s) => s.configPublication);
  const pendingConfirmation = visibleReview(publication);
  const machines = useStore((s) => s.machines);
  const order = useStore((s) => s.order);

  const { run, busy: acting, error } = useCollabWork(COLLAB_WORK_CONFIG);
  const busy = acting || publication.kind === 'saving' || publication.kind === 'resave';

  // A version made while the tab is shown, by this page or by the hub as a
  // file was saved, is said once.
  const latest = releases[0]?.version;
  const toldVersion = useRef(latest);
  useEffect(() => {
    if (!latest || latest === toldVersion.current) return;
    toldVersion.current = latest;
    showToast(t('collab.config.saved', { version: latest }));
  }, [latest]);

  const save = (request: ConfigSave) =>
    run(async () => {
      const status = await saveManagedConfig(request);
      if (request.kind !== 'manual') return;
      if (status === 'unchanged') showToast(t('collab.config.unchanged'));
      else if (status === 'invalid') showToast(t('collab.config.invalidSave'), 'error');
    });

  const canSave = working !== null;
  useEffect(() => {
    if (canSave) queueConfigSave('opened');
  }, [canSave]);

  // A removable version: not the newest, nor
  // one a machine runs or keeps.
  const removable = (r: CollabConfigRelease) =>
    !!repository && r !== releases[0] && !activations.some((a) => a.activeVersion === r.version || a.retainedVersions.includes(r.version));
  const doRemove = (r: CollabConfigRelease) =>
    confirmWork(
      collabWork,
      COLLAB_WORK_CONFIG,
      (signal) =>
        confirmDialog(
          {
            title: t('collab.config.removeTitle', { version: r.version }),
            message: t('collab.config.removeMessage'),
            confirm: t('collab.config.remove'),
            danger: true,
          },
          signal,
        ),
      async () => {
        await removeConfigRelease(r.version);
      },
    );

  /** Activates a version on the machines connected now, which the question
   * names (and those it leaves out, not connected); each machine on its
   * own, so that one that fails stops none of the others. */
  const doActivate = (r: CollabConfigRelease) => {
    const ready = order.filter((id) => machines[id]?.status === 'ready');
    const away = order.filter((id) => machines[id] && machines[id]!.status !== 'ready');
    const label = (id: string) => useStore.getState().machines[id]?.label ?? id;
    if (ready.length === 0) return run(() => Promise.reject(new Error(t('collab.config.activateNone'))));
    return confirmWork(
      collabWork,
      COLLAB_WORK_CONFIG,
      (signal) =>
        confirmDialog(
          {
            title: t('collab.config.activateTitle', { version: r.version }),
            message: [
              t('collab.config.activateMessage', { names: quotedNames(ready.map(label)), n: ready.length }),
              away.length ? t('collab.config.activateAway', { names: quotedNames(away.map(label)) }) : '',
              r.hasExecutableMcp ? t('collab.config.activateExec', { n: r.executableMcp.length }) : '',
            ]
              .filter(Boolean)
              .join(' '),
            confirm: t('collab.config.activateConfirm', { n: ready.length }),
          },
          signal,
        ),
      async () => {
        const res = await runBatch(ready, (id) => activateManagedConfig([id], r.version));
        if (res.done.length) showToast(t('collab.config.activated', { version: r.version, n: res.done.length }));
        if (res.failed.length)
          throw new Error(
            t('collab.config.activateFailed', {
              names: quotedNames(res.failed.map((f) => label(f.item))),
              error: collabErrorText(res.failed[0]!.error),
            }),
          );
      },
    );
  };

  /** Stops a node injecting its active version, at once: activating that
   * version again (its toast's Undo) puts it back. */
  const doDeactivate = (nodeId: string, version: string) =>
    run(async () => {
      await deactivateManagedConfig([nodeId]);
      undoToast(t('collab.config.deactivated', { version, node: useStore.getState().machines[nodeId]?.label ?? nodeId }), () =>
        activateManagedConfig([nodeId], version),
      );
    });

  const why = busy ? ('running' as const) : undefined;
  /** A button of a row (Activate, Deactivate): its hint says why it waits. */
  const rowButton = (action: string, label: string, onPress: () => void) => (
    <Tooltip disabledReason={why}>
      <button type="button" className="sm collab-row-action" data-action={action} {...disabledTriggerProps(why)} onClick={onPress}>
        {label}
      </button>
    </Tooltip>
  );

  const releaseMenu = (r: CollabConfigRelease): MenuEntry[] => [
    { label: t('collab.config.activate'), icon: <Rocket />, disabled: busy, run: () => void doActivate(r) },
    'sep',
    { label: t('collab.config.copyVersion'), icon: <Copy />, run: () => copyText(r.version) },
    { label: t('collab.config.copyCommit'), icon: <Copy />, run: () => copyText(r.commitSha) },
    ...(removable(r)
      ? ([
          'sep',
          { label: t('collab.config.remove'), icon: <Trash2 />, danger: true, disabled: busy, run: () => void doRemove(r) },
        ] as MenuEntry[])
      : []),
  ];
  const activationMenu = (a: NodeActivation): MenuEntry[] => [
    ...(a.activeVersion ? [{ label: t('collab.config.copyVersion'), icon: <Copy />, run: () => copyText(a.activeVersion!) }] : []),
    ...(a.activePath ? [{ label: t('menu.copyPath'), icon: <Copy />, run: () => copyText(a.activePath!) }] : []),
    ...(a.activeVersion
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
  ];

  const harnessEntries = Object.entries(harnessReports);

  return (
    <TabSection hint={t('collab.config.hint')} error={error}>
      {repository && (
        <Card className="collab-repository" data-config-repository="">
          <ItemHead>
            <ItemIcon icon={FolderGit2} />
            <ItemTitle>{t('collab.config.repository')}</ItemTitle>
            {repository.node && <FolderActions node={repository.node} path={repository.path} />}
          </ItemHead>
          <ItemSub code hint={repository.path}>
            {repository.path}
          </ItemSub>
          <ItemSub>{t('collab.config.repositoryHint')}</ItemSub>
        </Card>
      )}
      {pendingConfirmation && (
        <Dialog
          title={t('collab.config.confirmTitle')}
          className="collab-confirm"
          data-exec-mcp-confirm=""
          onCancel={() => clearPendingConfirmation(pendingConfirmation)}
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
            <button type="button" disabled={busy} onClick={() => clearPendingConfirmation(pendingConfirmation)}>
              {t('collab.config.cancelConfirm')}
            </button>
            <button
              type="button"
              className="primary"
              data-confirm-exec-mcp=""
              disabled={busy}
              onClick={() => void save({ kind: 'confirm', review: pendingConfirmation })}
            >
              {t('collab.config.confirmPublish')}
            </button>
          </div>
        </Dialog>
      )}
      <ConfigFiles working={working} busy={busy} save={save} run={run} />
      <Heading>{t('collab.config.releases')}</Heading>
      {releases.length === 0 ? (
        <Hint>{t('collab.config.noReleases')}</Hint>
      ) : (
        <List<CollabConfigRelease>
          label={t('collab.config.releases')}
          className="collab-list"
          items={releases}
          getKey={releaseKey}
          textValue={(r) => r.version}
          rowMenu={rowMenuOf(releaseMenu)}
          blankMenu={blankMenu}
          renderRow={(r) => (
            <div className="collab-item" data-release={r.version}>
              <ItemHead>
                <ItemTitle mono>{r.version}</ItemTitle>
                <Badge title={t('collab.config.fileCount', { n: r.fileCount })}>
                  <FileText aria-hidden />
                  {r.fileCount}
                </Badge>
                {rowButton('activate', t('collab.config.activate'), () => void doActivate(r))}
              </ItemHead>
              {/* The publisher's summary, which the hub keeps as given (none
                  when none was). */}
              <ItemSub>{r.summary || t('collab.config.noSummary')}</ItemSub>
            </div>
          )}
        />
      )}
      {activations.length > 0 && (
        <>
          <Heading>{t('collab.config.activations')}</Heading>
          <List<NodeActivation>
            label={t('collab.config.activations')}
            className="collab-list"
            items={activations}
            getKey={activationKey}
            textValue={(a) => machines[a.nodeId]?.label ?? a.nodeId}
            rowMenu={rowMenuOf(activationMenu)}
            blankMenu={blankMenu}
            rowActions={(a) => (a.activePath ? <FolderActions node={a.nodeId} path={a.activePath} /> : null)}
            renderRow={(a) => {
              const node = machines[a.nodeId]?.label ?? a.nodeId;
              return (
                <div className="collab-item" data-activation={a.nodeId}>
                  <ItemHead>
                    <ItemIcon icon={Server} />
                    <Tooltip content={a.activePath ?? undefined}>
                      <span className="collab-activation ellipsis">
                        {a.activeVersion
                          ? t('collab.config.activeOn', { node, version: a.activeVersion })
                          : t('collab.config.noneActiveOn', { node })}
                      </span>
                    </Tooltip>
                    {a.activeVersion &&
                      rowButton('deactivate', t('collab.config.deactivate'), () => void doDeactivate(a.nodeId, a.activeVersion!))}
                  </ItemHead>
                  {a.retainedVersions.length > 0 && (
                    <ItemSub>{t('collab.config.retained', { versions: listText(a.retainedVersions) })}</ItemSub>
                  )}
                </div>
              );
            }}
          />
        </>
      )}
      {harnessEntries.length > 0 && (
        <>
          <Heading>{t('collab.config.harnessHeading')}</Heading>
          <Hint>{t('collab.config.harnessHint')}</Hint>
          <div className="collab-list collab-harness-list" data-harness-reports="">
            {harnessEntries.map(([kind, items]) => (
              <div key={kind} className="collab-item collab-harness-row" data-harness-kind={kind}>
                <ItemHead>
                  <AgentIcon kind={kind} className="collab-row-icon" />
                  <ItemTitle>{agentKind(kind)?.title ?? kind}</ItemTitle>
                </ItemHead>
                <div className="ui-flow collab-harness-features">
                  {items.map((item) => {
                    const featureKey = `collab.config.harness.feature.${item.feature}` as MessageKey;
                    const statusKey = `collab.config.harness.status.${item.status}` as MessageKey;
                    const featureLabel = hasMessage(featureKey) ? t(featureKey) : item.feature;
                    const statusLabel = hasMessage(statusKey) ? t(statusKey) : item.status;
                    const badgeStatus = item.status === 'native' ? 'ready' : item.status === 'preamble_injected' ? 'attention' : 'off';
                    const tip = item.detail ? `${featureLabel}: ${statusLabel} (${item.detail})` : `${featureLabel}: ${statusLabel}`;
                    return (
                      <Tooltip key={item.feature} content={tip}>
                        <span data-harness-feature={item.feature} data-harness-status={item.status}>
                          <StatusBadge status={badgeStatus}>{`${featureLabel}: ${statusLabel}`}</StatusBadge>
                        </span>
                      </Tooltip>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </>
      )}
    </TabSection>
  );
}
