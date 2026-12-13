// The Task Manager panel (docs/features/34-system-monitor.md): the processes
// of the machine it acts on, in the right sidebar, the dock or a pane. Which
// machine is its scope (the header's third row): the pane's machine, the
// one shown for the sidebar's and the dock's, or one it is pinned to, each
// instance its own (state/panelScope.ts), so a task manager per pane watches
// its own machine. Beside the scope: the tree or the list (a Segmented with
// words), and the machine's load, whose hover card says more.
//
// The processes are the kit's Table: a tree (parent → child, a collapsed
// branch showing its subtree's CPU and memory) or a flat list, sorted by a
// column's header, searched by the filter above them (a match keeps its
// ancestors, dimmed), windowed for thousands of rows. A click shows a
// process's details below the rows; ⌘/Ctrl, Shift, a band from the empty
// space or the header's Select take several, which the selection bar copies
// or ends. Signals keep 52's guards: ending one process asks while
// `monitor.confirmKill` is on (and always for the product's own), else a
// kill under the pointer is held; ending several is held, or asked.
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronsDownUp,
  ChevronsUpDown,
  FolderOpen,
  HardDrive,
  Network,
  Pause,
  Play,
  RefreshCw,
  Search,
  Skull,
  Square,
  Usb,
  UserRound,
  X,
} from 'lucide-react';
import { useStore } from '../../state/store';
import { useTerms } from '../../state/terms';
import { usePanelScope } from '../../state/panelScope';
import { actions } from '../../actions';
import { terminalFinder } from './terminals';
import { setSetting, useSettings } from '../../settings';
import { t, type MessageKey } from '../../i18n';
import { selectScope } from '../../selectionScope';
import { Highlight } from '../../components/Highlight';
import { MachineScope } from '../../components/MachineScope';
import { useSize } from '../../lib/sizes';
import type { MenuEntry } from '../../contextMenu';
import { commandItem, commandsFor } from '../../commands/commandItem';
import type { ObjectRef } from '../../objects';
import { confirmCheckDialog, confirmDialog } from '../../dialog';
import { useFindTarget } from '../../findTarget';
import {
  Badge,
  copyWithFeedback,
  CopyButton,
  EmptyState,
  HoldButton,
  HoverCard,
  IconButton,
  LoadingState,
  NoticeBar,
  runBatch,
  Segmented,
  Spinner,
  Table,
  Tooltip,
  Truncate,
  usePanelHeader,
  usePersistentState,
  useSelectionMode,
  type CollectionTargets,
  type SelectionStore,
  type SortDescriptor,
  type TableColumn,
  type Tone,
} from '../../ui';
import { FileOpenerService, serviceRegistry } from '../platform';
import { APP_NAME } from '../../brand';
import { errorText, monitorApi, type Metrics, type ProcessInfo, type RemovableVolume, type SignalName, type VolumeAction } from './api';
import {
  branchPids,
  buildFlatProcessList,
  buildProcessTree,
  collectSubtreePids,
  collectSubtreeProcesses,
  formatBytes,
  formatPct,
  formatRate,
  formatUptime,
  metricLevel,
  peakGpuPct,
  searchProcessTree,
  shownChildren,
  type ProcessTreeNode,
  type SortDir,
  type SortKey,
} from './model';
import { RateSparkline } from './DashboardCard';
import {
  actOnVolume,
  fetchMetrics,
  fetchProcesses,
  fetchVolumes,
  sendProcessSignal,
  subscribeMetrics,
  subscribeProcesses,
  useMonitor,
  type HistoryPoint,
  type MachineMonitorState,
} from './state';

/** The panel's id, and its scope's (state/panelScope.ts). */
const PANEL = 'monitor';

/** From this width the table has room for the user and the state. */
const WIDE_PX = 460;

/** A metric's level as a badge's tone: high is a warning, near full a danger. */
const LEVEL_TONE: Record<ReturnType<typeof metricLevel>, Tone> = { ok: 'neutral', warn: 'warning', hot: 'danger' };

function refreshMs(val: unknown): number {
  const sec = typeof val === 'number' && Number.isFinite(val) ? val : 2;
  return Math.max(1, Math.min(30, sec)) * 1000;
}

/** Whether a process is one of the product's own (its node, terminal core,
 * terminals' holders, chat host): ending it ends terminals and agents too. */
export function ownProcess(proc: Pick<ProcessInfo, 'name' | 'command'>): boolean {
  const text = `${proc.name} ${proc.command ?? ''}`;
  return text.includes(APP_NAME) || /\bpty-holder\b/.test(text) || /\bherdr-core\b/.test(text);
}

/** How many processes a question names before "and N more". */
const NAMED = 5;

/** Processes as a question names them: "python3 (201), bash (200)", the
 * first few and how many more. */
export function processNames(procs: readonly Pick<ProcessInfo, 'name' | 'pid'>[]): string {
  const list = procs
    .slice(0, NAMED)
    .map((p) => `${p.name} (${p.pid})`)
    .join(', ');
  return procs.length > NAMED ? t('monitor.tm.andMore', { list, n: procs.length - NAMED }) : list;
}

/** Processes as tab-separated rows with the columns' names first: PID,
 * user, name, CPU, memory and command, as the list shows them. */
export function processesTsv(procs: readonly ProcessInfo[]): string {
  const field = (s: string) => s.replace(/[\t\r\n]+/g, ' ');
  return [
    [
      t('monitor.tm.colPid'),
      t('monitor.tm.colUser'),
      t('monitor.tm.colName'),
      t('monitor.tm.colCpu'),
      t('monitor.tm.colMem'),
      t('monitor.tm.colCommand'),
    ],
    ...procs.map((p) => [String(p.pid), p.user, p.name, formatPct(p.cpuPct), formatBytes(p.rssBytes), p.command || p.name]),
  ]
    .map((cols) => cols.map(field).join('\t'))
    .join('\n');
}

/** The menu items of the commands that act on these objects, after a line. */
function objectCommands(refs: readonly ObjectRef[]): MenuEntry[] {
  const ids = refs.length ? commandsFor(refs) : [];
  return ids.length ? ['sep', ...ids.map((id) => commandItem(id, refs))] : [];
}

/** Whether an element is at least px wide, as it is resized. */
function useWide(ref: RefObject<HTMLElement | null>, px: number): boolean {
  const [wide, setWide] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setWide(el.getBoundingClientRect().width >= px);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref, px]);
  return wide;
}

/** A process as a row of the list: a node of the tree with no children. */
const leaf = (proc: ProcessInfo): ProcessTreeNode => ({
  proc,
  children: [],
  subtreeCpu: proc.cpuPct,
  subtreeRss: proc.rssBytes,
  descendantCount: 0,
});
const keyOf = (n: ProcessTreeNode) => String(n.proc.pid);
/** The column a sort key is, and the way a new column sorts first. */
const firstDir = (key: SortKey): SortDir => (key === 'name' || key === 'pid' ? 'asc' : 'desc');

export function TaskManagerPanel() {
  const machines = useStore((s) => s.machines);
  const viewOnly = useStore((s) => s.viewOnly);
  const intervalMs = useSettings((s) => refreshMs(s.values['monitor.refreshSeconds']?.value));
  const confirmKill = useSettings((s) => s.values['monitor.confirmKill']?.value !== false);

  // The machine: this instance's scope (the pane's, or the one pinned).
  const scope = usePanelScope(PANEL);
  const m = scope.m && machines[scope.m] ? scope.m : undefined;
  const machine = m ? machines[m] : undefined;

  const st = useMonitor((s) => (m ? s.machines[m] : undefined));
  const metrics = st?.metrics;
  const history = st?.history ?? [];
  const procReply = st?.processes;

  // How the list is shown and sorted is kept for the next visit (the panel
  // unmounts when another is shown).
  const [viewMode, setViewMode] = usePersistentState<'tree' | 'list'>('monitor.view', 'tree');
  const [sortKey, setSortKey] = usePersistentState<SortKey>('monitor.sortKey', 'cpu');
  const [sortDir, setSortDir] = usePersistentState<SortDir>('monitor.sortDir', 'desc');
  const [query, setQuery] = useState('');
  const [paused, setPaused] = useState(false);
  const [volumesOpen, setVolumesOpen] = useState(false);
  const [collapsed, setCollapsed] = useState<ReadonlySet<number>>(() => new Set());
  /** The process whose details show: the one last clicked or focused. */
  const [current, setCurrent] = useState<number>();
  const [selection, setSelection] = useState<SelectionStore['value']>({ selection: [] });
  const mode = useSelectionMode();
  const tree = viewMode === 'tree';
  const searching = !!query.trim();

  const rootRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const targetKey = `monitor:${useId()}`;
  const rowH = useSize('row');
  const wide = useWide(rootRef, WIDE_PX);

  useFindTarget(
    targetKey,
    rootRef,
    {
      open(seed?: string) {
        if (seed) setQuery(seed);
        searchRef.current?.focus({ preventScroll: true });
        searchRef.current?.select();
      },
      close() {
        if (query) setQuery('');
      },
    },
    !!m && !!machine,
  );

  // Another machine: nothing of the last one stays chosen or folded.
  useEffect(() => {
    setCollapsed(new Set());
    setSelection({ selection: [] });
    setCurrent(undefined);
  }, [m]);

  // Poll metrics and processes while mounted, unpaused, and page visible.
  useEffect(() => {
    if (!m || machine?.status !== 'ready' || paused) return;
    const stopMetrics = subscribeMetrics(m, intervalMs);
    const stopProcesses = subscribeProcesses(m, intervalMs);
    return () => {
      stopMetrics();
      stopProcesses();
    };
  }, [m, machine?.status, paused, intervalMs]);

  // Fetch removable volumes strictly on demand when the drawer is opened.
  useEffect(() => {
    if (!volumesOpen || !m || machine?.status !== 'ready') return;
    const ac = new AbortController();
    void fetchVolumes(m, ac.signal);
    return () => ac.abort();
  }, [volumesOpen, m, machine?.status]);

  const processes = useMemo(() => procReply?.processes ?? [], [procReply]);
  // The machine's terminals: which a process runs in (terminals.ts).
  const records = useTerms((s) => (m ? s.machines[m]?.terminals : undefined));
  const terminalOf = useMemo(() => terminalFinder(processes, records), [processes, records]);

  const treeRoots = useMemo(() => buildProcessTree(processes, sortKey, sortDir), [processes, sortKey, sortDir]);
  const search = useMemo(() => searchProcessTree(tree ? treeRoots : [], query), [tree, treeRoots, query]);
  const flat = useMemo(
    () => (tree ? [] : buildFlatProcessList(processes, sortKey, sortDir, query)),
    [tree, processes, sortKey, sortDir, query],
  );
  /** The rows: the tree's roots as searched, or the list. */
  const items = useMemo(
    () => (tree ? (search.kept ? treeRoots.filter((r) => search.kept!.has(r.proc.pid)) : treeRoots) : flat.map((r) => leaf(r.proc))),
    [tree, search, treeRoots, flat],
  );
  /** The ranges of a name that match the search. */
  const hits = useMemo(
    () => (tree ? search.hits : new Map(flat.filter((r) => r.nameRanges.length).map((r) => [r.proc.pid, r.nameRanges] as const))),
    [tree, search, flat],
  );
  const branches = useMemo(() => (tree ? branchPids(treeRoots, search) : []), [tree, treeRoots, search]);
  // While searching every branch shown is open: the matches are what is shown.
  const expanded = useMemo(
    () => new Set(branches.filter((pid) => searching || !collapsed.has(pid)).map(String)),
    [branches, searching, collapsed],
  );
  const childrenOf = useCallback((n: ProcessTreeNode) => shownChildren(n, search), [search]);
  const matchedCount = tree ? (searching ? search.hits.size : processes.length) : flat.length;

  const setFolded = useCallback((pids: Iterable<number>, folded: boolean) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      for (const pid of pids) {
        if (folded) next.add(pid);
        else next.delete(pid);
      }
      return next;
    });
  }, []);
  const expandAll = useCallback(() => setCollapsed(new Set()), []);
  const collapseAll = useCallback(() => setCollapsed(new Set(branchPids(treeRoots, { hits: new Map() }))), [treeRoots]);

  const copyValue = useCallback((text: string, what: string) => {
    void copyWithFeedback(text, { done: t('monitor.tm.copied', { what }) });
  }, []);

  /** Sends a signal; ending a process asks first while `monitor.confirmKill`
   * is on (or when asked to: a held button reached without holding), and
   * always for one of the product's own processes, which the question
   * names as such. */
  const runSignal = useCallback(
    async (proc: ProcessInfo, sig: SignalName, opts: { ask?: boolean } = {}) => {
      if (!m || !machine || viewOnly) return;
      if ((opts.ask || ownProcess(proc) || (opts.ask === undefined && confirmKill)) && (sig === 'TERM' || sig === 'KILL')) {
        const action = sig === 'KILL' ? t('monitor.tm.kill') : t('monitor.tm.terminate');
        const message = t('monitor.tm.confirmMessage', { signal: `SIG${sig}`, name: proc.name, pid: proc.pid, machine: machine.label });
        const answer = await confirmCheckDialog({
          title: t('monitor.tm.confirmTitle', { action }),
          message: ownProcess(proc) ? `${message} ${t('monitor.tm.ownProcess', { app: APP_NAME })}` : message,
          confirm: action,
          danger: sig === 'KILL',
          check: t('monitor.tm.dontAsk'),
          checked: false,
        });
        if (!answer) return;
        // Not asking again always leaves a way back: the setting, one click away.
        if (answer.checked && confirmKill) {
          void setSetting('monitor.confirmKill', false);
          useStore.getState().toast(t('monitor.tm.dontAskDone'), {
            label: t('monitor.tm.openSetting'),
            run: () => useStore.getState().openSettings({ page: 'monitor', row: 'monitor.confirmKill' }),
          });
        }
      }
      try {
        await sendProcessSignal(m, proc.pid, sig);
        useStore.getState().toast(t('monitor.tm.signalSent', { signal: `SIG${sig}`, name: proc.name, pid: proc.pid }));
      } catch (err) {
        useStore.getState().toast(errorText(err), undefined, undefined, 'error');
      }
    },
    [m, machine, viewOnly, confirmKill],
  );

  /** Whether ending these processes asks first rather than being held: while
   * `monitor.confirmKill` is on, and always when one is the product's own. */
  const mustAsk = useCallback((procs: readonly ProcessInfo[]) => confirmKill || procs.some(ownProcess), [confirmKill]);

  /** Ends several processes (PID 1 never) after at most one question that
   * names them, how many and on which machine, and the product's own among
   * them; ask: false is a hold that went full, true a press that could not
   * hold (or a key). Says once how it went. */
  const signalMany = useCallback(
    async (procs: readonly ProcessInfo[], sig: 'TERM' | 'KILL', opts: { ask?: boolean } = {}) => {
      if (!m || !machine || viewOnly) return;
      const targets = procs.filter((p) => p.pid > 1);
      if (!targets.length) return;
      if (targets.length === 1) return runSignal(targets[0]!, sig, opts);
      const n = targets.length;
      const signal = `SIG${sig}`;
      const own = targets.filter(ownProcess);
      if (opts.ask || own.length || (opts.ask === undefined && confirmKill)) {
        const message = t('monitor.tm.confirmManyMessage', { signal, n, machine: machine.label, names: processNames(targets) });
        const ok = await confirmDialog({
          title: t('monitor.tm.confirmManyTitle', { signal, n }),
          message: own.length ? `${message} ${t('monitor.tm.ownProcesses', { app: APP_NAME, names: processNames(own) })}` : message,
          confirm: sig === 'KILL' ? t('monitor.tm.killN', { n }) : t('monitor.tm.terminateN', { n }),
          danger: true,
        });
        if (!ok) return;
      }
      const res = await runBatch(targets, (p) => monitorApi.signal(m, p.pid, sig));
      // Ended processes leave before the next snapshot.
      setTimeout(() => void fetchProcesses(m), 250);
      const store = useStore.getState();
      if (!res.failed.length) store.toast(t('monitor.tm.signalSentN', { signal, n }));
      else
        store.toast(
          t('monitor.tm.signalSentSome', { signal, done: res.done.length, n, error: errorText(res.failed[0]!.error) }),
          undefined,
          undefined,
          'error',
        );
    },
    [m, machine, viewOnly, confirmKill, runSignal],
  );

  const copyRows = useCallback((procs: readonly ProcessInfo[]) => {
    void copyWithFeedback(processesTsv(procs), { done: t('monitor.tm.copiedN', { n: procs.length }) });
  }, []);

  const byPid = useMemo(() => new Map(processes.map((p) => [p.pid, p] as const)), [processes]);
  const currentProc = current !== undefined ? byPid.get(current) : undefined;

  // ---- Menus ----

  /** The menu of several processes: copy them, end them (held, or asked). */
  const manyMenu = (procs: ProcessInfo[]): MenuEntry[] => {
    const n = procs.length;
    const entries: MenuEntry[] = [
      { label: t('monitor.tm.copyRows', { n }), run: () => copyRows(procs) },
      { label: t('monitor.tm.copyPids', { n }), run: () => copyValue(procs.map((p) => p.pid).join(' '), t('monitor.tm.pidsOf', { n })) },
    ];
    const ends = viewOnly ? [] : procs.filter((p) => p.pid > 1);
    if (ends.length) {
      // Started with the pointer, ending several is held; what asks anyway asks.
      const hold = mustAsk(ends) ? undefined : t('monitor.tm.endsN', { n: ends.length });
      entries.push(
        'sep',
        {
          label: t('monitor.tm.terminateN', { n: ends.length }),
          hold,
          run: () => void signalMany(ends, 'TERM', hold ? { ask: false } : {}),
        },
        {
          label: t('monitor.tm.killN', { n: ends.length }),
          danger: true,
          hold,
          run: () => void signalMany(ends, 'KILL', hold ? { ask: false } : {}),
        },
      );
    }
    return entries;
  };

  /** A process's menu: its terminal, copies, its subtree, its signals. */
  const oneMenu = (node: ProcessTreeNode): MenuEntry[] => {
    const proc = node.proc;
    const terminal = m ? terminalOf(proc) : undefined;
    const entries: MenuEntry[] = [
      ...(terminal ? [{ label: t('monitor.tm.showTerminal'), run: () => void actions.showTerminal(m!, terminal) }, 'sep' as const] : []),
      { label: t('monitor.tm.copyPid'), run: () => copyValue(String(proc.pid), `PID ${proc.pid}`) },
      { label: t('monitor.tm.copyName'), run: () => copyValue(proc.name, proc.name) },
      { label: t('monitor.tm.copyCommand'), run: () => copyValue(proc.command || proc.name, proc.name) },
      ...(proc.cwd ? [{ label: t('monitor.tm.copyCwd'), run: () => copyValue(proc.cwd!, proc.cwd!) }] : []),
    ];
    if (proc.user) entries.push({ label: t('monitor.tm.filterUser', { user: proc.user }), run: () => setQuery(proc.user) });
    if (tree && !searching && shownChildren(node, search)) {
      const pids = () => collectSubtreePids(treeRoots, proc.pid);
      entries.push(
        'sep',
        { label: t('monitor.tm.expandSubtree'), run: () => setFolded(pids(), false) },
        { label: t('monitor.tm.collapseSubtree'), run: () => setFolded(pids(), true) },
      );
    }
    if (!viewOnly && proc.pid > 1) {
      entries.push(
        'sep',
        { label: t('monitor.tm.terminate'), run: () => void runSignal(proc, 'TERM') },
        { label: t('monitor.tm.kill'), danger: true, run: () => void runSignal(proc, 'KILL') },
      );
      const subtreeProcs = collectSubtreeProcesses(treeRoots, proc.pid).filter((p) => p.pid > 1);
      if (subtreeProcs.length > 1) {
        const hold = mustAsk(subtreeProcs) ? undefined : t('monitor.tm.endsN', { n: subtreeProcs.length });
        entries.push(
          {
            label: t('monitor.tm.terminateTree', { n: subtreeProcs.length }),
            hold,
            run: () => void signalMany(subtreeProcs, 'TERM', hold ? { ask: false } : {}),
          },
          {
            label: t('monitor.tm.killTree', { n: subtreeProcs.length }),
            danger: true,
            hold,
            run: () => void signalMany(subtreeProcs, 'KILL', hold ? { ask: false } : {}),
          },
        );
      }
      entries.push(
        'sep',
        { label: t('monitor.tm.stop'), run: () => void runSignal(proc, 'STOP') },
        { label: t('monitor.tm.cont'), run: () => void runSignal(proc, 'CONT') },
      );
    }
    return entries;
  };

  const rowMenu = ({ items: picked, refs }: CollectionTargets<ProcessTreeNode>): MenuEntry[] => [
    ...(picked.length > 1 ? manyMenu(picked.map((n) => n.proc)) : oneMenu(picked[0]!)),
    ...objectCommands(refs),
  ];

  const users = useMemo(() => [...new Set(processes.map((p) => p.user).filter(Boolean))].sort(), [processes]);
  const treeOnly = !tree ? { text: t('monitor.tm.treeOnly') } : searching ? { text: t('monitor.tm.searchOpen') } : undefined;
  const refresh = () => {
    if (!m) return;
    void fetchMetrics(m);
    void fetchProcesses(m);
  };

  /** The empty space's menu, the header's "⋯" too: whose processes, the
   * tree's folds, and the updates. */
  const blankMenu = (): MenuEntry[] => [
    {
      label: t('monitor.tm.filterByUser'),
      icon: <UserRound />,
      disabled: !users.length,
      submenu: users.map((u) => ({ label: u, icon: query === u ? <Check /> : undefined, run: () => setQuery(query === u ? '' : u) })),
    },
    'sep',
    { label: t('monitor.tm.expandAll'), icon: <ChevronsUpDown />, disabled: !!treeOnly, disabledReason: treeOnly, run: expandAll },
    { label: t('monitor.tm.collapseAll'), icon: <ChevronsDownUp />, disabled: !!treeOnly, disabledReason: treeOnly, run: collapseAll },
    'sep',
    { label: t('monitor.tm.pauseRefresh'), icon: paused ? <Check /> : <Pause />, run: () => setPaused((p) => !p) },
    {
      label: t('monitor.refresh'),
      icon: <RefreshCw />,
      disabled: machine?.status !== 'ready',
      disabledReason: machine?.status !== 'ready' ? 'offline' : undefined,
      run: refresh,
    },
  ];

  usePanelHeader({
    actions: [
      {
        id: 'monitor.volumes',
        label: t('monitor.volumes.toggle'),
        icon: Usb,
        pressed: volumesOpen,
        priority: 20,
        disabledReason: machine?.status !== 'ready' ? 'offline' : undefined,
        onPress: () => setVolumesOpen((v) => !v),
      },
      {
        id: 'monitor.pause',
        label: paused ? t('monitor.resume') : t('monitor.pause'),
        icon: paused ? Play : Pause,
        pressed: paused,
        priority: 10,
        onPress: () => setPaused((p) => !p),
      },
    ],
    selection: mode,
    menu: blankMenu,
    scope: (
      <>
        <MachineScope scope={scope} />
        <Segmented<'tree' | 'list'>
          size="sm"
          aria-label={t('monitor.tm.view')}
          data-monitor-view=""
          value={viewMode}
          onChange={setViewMode}
          options={[
            { value: 'tree', label: t('monitor.tm.tree'), title: t('monitor.tm.treeView') },
            { value: 'list', label: t('monitor.tm.list'), title: t('monitor.tm.listView') },
          ]}
        />
        {machine && metrics && <MachineSummary machine={machine.label} metrics={metrics} history={history} processes={processes.length} />}
      </>
    ),
  });

  // ---- Drawing ----

  const columns: TableColumn<ProcessTreeNode>[] = [
    {
      key: 'name',
      header: t('monitor.tm.colName'),
      sortable: true,
      cell: (node, state) => {
        const proc = node.proc;
        const folded = state.expanded === false;
        return (
          <span className="monitor-proc-name-cell" data-pid={proc.pid} data-ancestor={search.kept && !hits.has(proc.pid) ? '' : undefined}>
            <span className="monitor-proc-name ellipsis">
              <Highlight text={proc.name} ranges={hits.get(proc.pid)} />
            </span>
            {folded && (
              <Tooltip content={t('monitor.tm.children', { n: node.descendantCount })}>
                <Badge>+{node.descendantCount}</Badge>
              </Tooltip>
            )}
            {!viewOnly && proc.pid > 1 && !state.selecting && <ProcActions proc={proc} confirm={mustAsk([proc])} run={runSignal} />}
          </span>
        );
      },
    },
    {
      key: 'pid',
      header: t('monitor.tm.colPid'),
      sortable: true,
      align: 'end',
      width: '4.2rem',
      cell: (node) => <span className="monitor-nums muted">{node.proc.pid}</span>,
    },
    ...(wide
      ? [
          {
            key: 'user',
            header: t('monitor.tm.colUser'),
            width: '6.5rem',
            cell: (node: ProcessTreeNode) => <span className="muted ellipsis">{node.proc.user}</span>,
          },
          {
            key: 'state',
            header: t('monitor.tm.colState'),
            width: '3.4rem',
            cell: (node: ProcessTreeNode) => (
              <Tooltip content={t(`monitor.tm.state.${node.proc.state}` as MessageKey)}>
                <span className="monitor-state" data-state={node.proc.state}>
                  {node.proc.state}
                </span>
              </Tooltip>
            ),
          },
        ]
      : []),
    {
      key: 'cpu',
      header: t('monitor.tm.colCpu'),
      sortable: true,
      align: 'end',
      width: '3.9rem',
      cell: (node, state) => {
        const cpu = state.expanded === false ? node.subtreeCpu : node.proc.cpuPct;
        return <span className={`monitor-nums level-${metricLevel(cpu)}`}>{formatPct(cpu)}</span>;
      },
    },
    {
      key: 'mem',
      header: t('monitor.tm.colMem'),
      sortable: true,
      align: 'end',
      width: '5rem',
      cell: (node, state) => (
        <span className="monitor-nums">{formatBytes(state.expanded === false ? node.subtreeRss : node.proc.rssBytes)}</span>
      ),
    },
  ];
  const sort: SortDescriptor = { column: sortKey, direction: sortDir === 'asc' ? 'ascending' : 'descending' };
  const onSortChange = (next: SortDescriptor) => {
    const key = next.column as SortKey;
    if (key !== sortKey) {
      setSortKey(key);
      setSortDir(firstDir(key));
    } else setSortDir(next.direction === 'ascending' ? 'asc' : 'desc');
  };

  /** The selection bar's actions: copy them, end them (held, or asked). */
  const batch = ({ items: picked }: CollectionTargets<ProcessTreeNode>): ReactNode => {
    const procs = picked.map((n) => n.proc);
    const endable = viewOnly ? [] : procs.filter((p) => p.pid > 1);
    return (
      <span className="monitor-tm-batch" data-monitor-batch="">
        <button type="button" className="sm" onClick={() => copyRows(procs)}>
          {t('monitor.tm.copyRows', { n: procs.length })}
        </button>
        {endable.length > 0 &&
          (['TERM', 'KILL'] as const).map((sig) => {
            const label = sig === 'KILL' ? t('monitor.tm.killN', { n: endable.length }) : t('monitor.tm.terminateN', { n: endable.length });
            // Ending several under the pointer is held, unless it asks anyway.
            return mustAsk(endable) ? (
              <button key={sig} type="button" className="sm danger" onClick={() => void signalMany(endable, sig)}>
                {label}
              </button>
            ) : (
              <HoldButton
                key={sig}
                className="sm danger"
                hint={t(sig === 'KILL' ? 'monitor.tm.killHoldN' : 'monitor.tm.terminateHoldN', { n: endable.length })}
                danger
                data-monitor-end={sig}
                onConfirm={() => void signalMany(endable, sig, { ask: false })}
                onFallback={() => void signalMany(endable, sig, { ask: true })}
              >
                {label}
              </HoldButton>
            );
          })}
      </span>
    );
  };

  if (!m || !machine) {
    return (
      <div className="monitor-tm" ref={rootRef}>
        <EmptyState>{t('monitor.noMachine')}</EmptyState>
      </div>
    );
  }

  return (
    <div
      className="monitor-tm"
      ref={rootRef}
      data-machine={m}
      // The details follow the row the keyboard or the pointer is on.
      onFocusCapture={(e) => {
        const row = e.target as HTMLElement;
        const key = row.getAttribute?.('data-sel-id');
        if (key && row.getAttribute('role') === 'row') setCurrent(Number(key));
      }}
      // A double click on a branch folds it (a search shows them all open).
      onDoubleClick={(e) => {
        const row = (e.target as HTMLElement).closest<HTMLElement>('[role="row"][data-sel-id]');
        if (!row || !tree || searching || !row.hasAttribute('aria-expanded') || (e.target as HTMLElement).closest('button')) return;
        setFolded([Number(row.getAttribute('data-sel-id'))], row.getAttribute('aria-expanded') === 'true');
      }}
    >
      {/* Search, and how many it shows */}
      <div className="monitor-tm-toolbar">
        <label className="monitor-search-box">
          <Search className="monitor-search-icon" aria-hidden />
          <input
            ref={searchRef}
            type="search"
            className="monitor-search-input"
            value={query}
            placeholder={t('monitor.tm.search')}
            aria-label={t('monitor.tm.search')}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && query) {
                e.stopPropagation();
                e.preventDefault();
                setQuery('');
              }
            }}
          />
        </label>
        <span className="monitor-tm-count muted">
          {searching
            ? t('monitor.tm.procsFiltered', { shown: matchedCount, total: processes.length })
            : t('monitor.tm.procs', { n: processes.length })}
        </span>
      </div>

      {machine.status !== 'ready' ? (
        <EmptyState>{t('monitor.offline', { status: t(`machine.${machine.status}` as MessageKey) })}</EmptyState>
      ) : (
        <>
          {metrics && <IoNetworkCards metrics={metrics} history={history} wide={wide} />}
          {volumesOpen && <VolumesDrawer m={m} st={st} viewOnly={viewOnly} onClose={() => setVolumesOpen(false)} />}
          {procReply && st?.processesError && (
            <NoticeBar
              status="error"
              text={st.processesError}
              data-monitor-error=""
              actions={[{ label: t('ui.retry'), onPress: () => void fetchProcesses(m) }]}
            />
          )}
          <Table<ProcessTreeNode>
            label={t('monitor.taskManager')}
            className="monitor-tm-table"
            items={items}
            getKey={keyOf}
            textValue={(n) => n.proc.name}
            refOf={(n): ObjectRef => ({ kind: 'process', m, pid: n.proc.pid })}
            columns={columns}
            sort={sort}
            onSortChange={onSortChange}
            childrenOf={tree ? childrenOf : undefined}
            expanded={tree ? expanded : undefined}
            onExpandedChange={(_next, key, open) => {
              if (!searching) setFolded([Number(key)], !open);
            }}
            currentKey={currentProc ? String(currentProc.pid) : undefined}
            onAction={(_key, n) => setCurrent(n.proc.pid)}
            multiple
            keepOutside
            selection={{ value: selection, set: setSelection }}
            selectionMode={mode}
            batchActions={batch}
            // Delete ends the processes it is on, after the question.
            onDelete={
              viewOnly
                ? undefined
                : ({ items: picked }) =>
                    void signalMany(
                      picked.map((n) => n.proc),
                      'TERM',
                      { ask: true },
                    )
            }
            rowMenu={rowMenu}
            blankMenu={blankMenu}
            loading={!procReply && !!st?.processesLoading}
            error={!procReply && st?.processesError ? st.processesError : undefined}
            onRetry={() => void fetchProcesses(m)}
            empty={procReply ? t('monitor.tm.empty') : undefined}
            windowed={{ rowHeight: rowH }}
          />

          {/* The process clicked last: its details and its signals. */}
          {currentProc && selection.selection.length === 0 && (
            <div className="monitor-tm-detail" data-monitor-detail="">
              <div className="monitor-tm-detail-head">
                <b className="ellipsis">{currentProc.name}</b>
                <span className="muted monitor-nums">{t('monitor.tm.detailPid', { pid: currentProc.pid, ppid: currentProc.ppid })}</span>
                <span className="spacer" />
                <CopyButton text={currentProc.command || currentProc.name} label={t('monitor.tm.copyCommand')} />
                {!viewOnly && currentProc.pid > 1 && (
                  <>
                    <button type="button" className="sm" onClick={() => void runSignal(currentProc, 'TERM')}>
                      {t('monitor.tm.terminate')}
                    </button>
                    {mustAsk([currentProc]) ? (
                      <button type="button" className="sm danger" onClick={() => void runSignal(currentProc, 'KILL')}>
                        {t('monitor.tm.kill')}
                      </button>
                    ) : (
                      // Without the question, a kill under the pointer is held.
                      <HoldButton
                        className="sm danger"
                        hint={t('monitor.tm.killHold', { name: currentProc.name })}
                        danger
                        data-monitor-detail-kill=""
                        onConfirm={() => void runSignal(currentProc, 'KILL', { ask: false })}
                        onFallback={() => void runSignal(currentProc, 'KILL', { ask: true })}
                      >
                        {t('monitor.tm.kill')}
                      </HoldButton>
                    )}
                  </>
                )}
              </div>
              <Truncate
                className="monitor-tm-detail-meta muted"
                text={[
                  currentProc.user,
                  t(`monitor.tm.state.${currentProc.state}` as MessageKey),
                  currentProc.elapsed ? t('monitor.tm.detailElapsed', { time: currentProc.elapsed }) : '',
                  `${t('monitor.cpu')} ${formatPct(currentProc.cpuPct)}`,
                  `${t('monitor.memory')} ${formatBytes(currentProc.rssBytes)} (${formatPct(currentProc.memPct)})`,
                  currentProc.gpuMemBytes ? t('monitor.tm.detailGpuMem', { size: formatBytes(currentProc.gpuMemBytes) }) : '',
                  currentProc.tty ? t('monitor.tm.tty', { tty: currentProc.tty }) : '',
                ]
                  .filter(Boolean)
                  .join(' · ')}
              />
              <code className="monitor-tm-detail-cmd" {...selectScope}>
                {currentProc.command || currentProc.name}
              </code>
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** A process's own buttons, under the pointer: terminate, and kill (held
 * where it does not ask). */
function ProcActions({
  proc,
  confirm,
  run,
}: {
  proc: ProcessInfo;
  /** Ending it asks first. */
  confirm: boolean;
  run(proc: ProcessInfo, sig: SignalName, opts?: { ask?: boolean }): Promise<void>;
}) {
  return (
    <span className="monitor-proc-actions">
      <IconButton icon={Square} label={t('monitor.tm.terminate')} tabIndex={-1} onPress={() => void run(proc, 'TERM')} />
      {confirm ? (
        <IconButton icon={Skull} label={t('monitor.tm.kill')} danger tabIndex={-1} onPress={() => void run(proc, 'KILL')} />
      ) : (
        // Without the question, a kill under the pointer is held.
        <HoldButton
          className="monitor-proc-hold"
          label={t('monitor.tm.kill')}
          hint={t('monitor.tm.killHold', { name: proc.name })}
          danger
          data-monitor-kill=""
          onConfirm={() => void run(proc, 'KILL', { ask: false })}
          onFallback={() => void run(proc, 'KILL', { ask: true })}
        >
          <Skull aria-hidden />
        </HoldButton>
      )}
    </span>
  );
}

/** Compact on-demand drawer for removable USB / external storage volumes:
 * mount, unmount, safe-eject, capacity bar and "Open in File Explorer". */
function VolumesDrawer({
  m,
  st,
  viewOnly,
  onClose,
}: {
  m: string;
  st: MachineMonitorState | undefined;
  viewOnly: boolean;
  onClose(): void;
}) {
  const volumes = st?.volumes;
  const loading = Boolean(st?.volumesLoading);
  const error = st?.volumesError;
  const busyMap = st?.volumeBusy ?? {};
  const opener = serviceRegistry.peek(FileOpenerService);

  const openInExplorer = (path: string) => {
    serviceRegistry.peek(FileOpenerService)?.openFolderInExplorer(m, path);
  };

  const runAction = async (v: RemovableVolume, action: VolumeAction) => {
    try {
      const reply = await actOnVolume(m, v.id, action);
      const store = useStore.getState();
      if (action === 'mount') {
        const mp = reply.mountPoint ?? reply.volume?.mountPoint;
        if (mp) {
          store.toast(
            t('monitor.volumes.mountedToast', { label: v.label, path: mp }),
            opener ? { label: t('monitor.volumes.openInFiles'), run: () => openInExplorer(mp) } : undefined,
          );
        }
      } else if (action === 'unmount') {
        store.toast(t('monitor.volumes.unmountedToast', { label: v.label }));
      } else {
        store.toast(t('monitor.volumes.ejectedToast', { label: v.label }));
      }
    } catch (err) {
      useStore.getState().toast(errorText(err), undefined, undefined, 'error');
    }
  };

  return (
    <section className="monitor-volumes" data-monitor-volumes="">
      <div className="monitor-volumes-head">
        <span className="monitor-volumes-title">
          <Usb aria-hidden />
          <span>{t('monitor.volumes.title')}</span>
        </span>
        <span className="spacer" />
        <IconButton
          icon={loading ? <Spinner /> : RefreshCw}
          label={t('monitor.refresh')}
          data-volumes-refresh=""
          onPress={() => void fetchVolumes(m)}
        />
        <IconButton icon={X} label={t('ui.hoverCard.close')} data-volumes-close="" onPress={onClose} />
      </div>

      {error && (
        <NoticeBar
          status="error"
          text={error}
          data-volumes-error=""
          actions={[{ label: t('ui.retry'), onPress: () => void fetchVolumes(m) }]}
        />
      )}

      {!volumes && loading ? (
        <LoadingState>{t('monitor.volumes.loading')}</LoadingState>
      ) : volumes && !volumes.supported ? (
        <div className="monitor-volumes-empty muted">{t('monitor.volumes.unsupported')}</div>
      ) : (
        <>
          {volumes?.toolMissing && <NoticeBar status="attention" text={t('monitor.volumes.toolMissing')} data-volumes-tool-missing="" />}
          {volumes && volumes.volumes.length === 0 ? (
            <div className="monitor-volumes-empty muted" data-volumes-empty="">
              {t('monitor.volumes.empty')}
            </div>
          ) : (
            <div className="monitor-volumes-list">
              {(volumes?.volumes ?? []).map((v) => {
                const busy = Boolean(busyMap[v.id]);
                const pct = v.mounted && v.totalBytes > 0 && v.usedBytes !== undefined ? (v.usedBytes / v.totalBytes) * 100 : undefined;
                const level = pct !== undefined ? metricLevel(pct) : 'ok';
                const canMutate = !viewOnly && !volumes?.toolMissing && !busy;
                return (
                  <div key={v.id} className="monitor-volume-row" data-volume-id={v.id} data-volume-mounted={v.mounted ? 'true' : 'false'}>
                    <div className="monitor-volume-top">
                      <Badge>{t(`monitor.volumes.bus.${v.bus}` as MessageKey)}</Badge>
                      <Truncate text={v.label} className="monitor-volume-label" />
                      {v.fsType && <Badge>{v.fsType}</Badge>}
                      {v.readOnly && <Badge tone="warning">{t('monitor.volumes.readOnly')}</Badge>}
                      <Badge tone={v.mounted ? 'success' : 'neutral'}>
                        {v.mounted ? t('monitor.volumes.mounted') : t('monitor.volumes.unmounted')}
                      </Badge>
                    </div>
                    <div className="monitor-volume-meta muted">
                      <Truncate text={v.mountPoint ?? v.id} className="monitor-volume-path" />
                      <span className="monitor-nums">
                        {v.mounted && v.usedBytes !== undefined
                          ? `${formatBytes(v.usedBytes)} / ${formatBytes(v.totalBytes)}`
                          : formatBytes(v.totalBytes)}
                      </span>
                    </div>
                    {pct !== undefined && (
                      <div className="monitor-meter small">
                        <i
                          style={{
                            width: `${Math.max(0, Math.min(100, pct))}%`,
                            background: level === 'hot' ? 'var(--error)' : level === 'warn' ? 'var(--warning)' : 'var(--ds-chart-cyan)',
                          }}
                        />
                      </div>
                    )}
                    <div className="monitor-volume-actions">
                      {v.mounted && v.mountPoint && opener && (
                        <IconButton
                          icon={FolderOpen}
                          label={t('monitor.volumes.openInFiles')}
                          data-volume-open=""
                          onPress={() => openInExplorer(v.mountPoint!)}
                        />
                      )}
                      {!viewOnly && !v.mounted && (
                        <button
                          type="button"
                          className="sm"
                          data-volume-mount=""
                          disabled={!canMutate}
                          onClick={() => void runAction(v, 'mount')}
                        >
                          {t('monitor.volumes.mount')}
                        </button>
                      )}
                      {!viewOnly && v.mounted && (
                        <button
                          type="button"
                          className="sm"
                          data-volume-unmount=""
                          disabled={!canMutate}
                          onClick={() => void runAction(v, 'unmount')}
                        >
                          {t('monitor.volumes.unmount')}
                        </button>
                      )}
                      {!viewOnly && v.ejectable && (
                        <button
                          type="button"
                          className="sm"
                          data-volume-eject=""
                          disabled={!canMutate}
                          onClick={() => void runAction(v, 'eject')}
                        >
                          {t('monitor.volumes.eject')}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}
    </section>
  );
}

/** Compact Disk I/O and Network cards in the Task Manager: live rates,
 * cumulative bytes, adaptive bidirectional sparklines and active interface
 * details on hover or expand. */
function IoNetworkCards({ metrics, history, wide }: { metrics: Metrics; history: readonly HistoryPoint[]; wide: boolean }) {
  const [ifacesOpen, setIfacesOpen] = useState(false);
  const ioHistory = history.filter((h) => h.diskRead !== undefined && h.diskWrite !== undefined);
  const netHistory = history.filter((h) => h.rx !== undefined && h.tx !== undefined);
  const ifaces = metrics.network.interfaces ?? [];

  return (
    <div className={`monitor-tm-io-cards${wide ? ' wide' : ''}`} data-monitor-io-cards="">
      <div className="monitor-tm-io-card" data-monitor-card-kind="diskIO">
        <div className="monitor-tm-io-head">
          <span className="monitor-tm-io-label">
            <HardDrive aria-hidden />
            <span>{t('monitor.diskIOLabel')}</span>
          </span>
          <span className="monitor-tm-io-rates monitor-nums">
            <Tooltip content={t('monitor.diskRead')}>
              <span className="monitor-io-read" data-io-read="">
                R {formatRate(metrics.diskIO.readBytesPerSec)}
              </span>
            </Tooltip>
            <Tooltip content={t('monitor.diskWrite')}>
              <span className="monitor-io-write" data-io-write="">
                W {formatRate(metrics.diskIO.writeBytesPerSec)}
              </span>
            </Tooltip>
          </span>
        </div>
        <div className="monitor-tm-io-sub muted">
          <span className="ellipsis monitor-nums">
            {t('monitor.diskIOTotal', {
              r: formatBytes(metrics.diskIO.readBytes),
              w: formatBytes(metrics.diskIO.writeBytes),
            })}
          </span>
          {ioHistory.length >= 2 && (
            <RateSparkline
              primary={ioHistory.map((h) => h.diskRead!)}
              secondary={ioHistory.map((h) => h.diskWrite!)}
              primaryColor="var(--ds-chart-cyan)"
              secondaryColor="var(--ds-chart-orange)"
              showScale
            />
          )}
        </div>
      </div>

      <div className="monitor-tm-io-card" data-monitor-card-kind="network">
        <div className="monitor-tm-io-head">
          <span className="monitor-tm-io-label">
            <Network aria-hidden />
            <span>{t('monitor.network')}</span>
          </span>
          <span className="monitor-tm-io-rates monitor-nums">
            <Tooltip content={t('monitor.netRx')}>
              <span className="monitor-net-rx" data-net-rx="">
                <ArrowDown aria-hidden />
                {formatRate(metrics.network.rxBytesPerSec)}
              </span>
            </Tooltip>
            <Tooltip content={t('monitor.netTx')}>
              <span className="monitor-net-tx" data-net-tx="">
                <ArrowUp aria-hidden />
                {formatRate(metrics.network.txBytesPerSec)}
              </span>
            </Tooltip>
          </span>
        </div>
        <div className="monitor-tm-io-sub muted">
          <span className="ellipsis monitor-nums">
            {t('monitor.netTotal', {
              rx: formatBytes(metrics.network.rxBytes),
              tx: formatBytes(metrics.network.txBytes),
            })}
          </span>
          {netHistory.length >= 2 && (
            <RateSparkline
              primary={netHistory.map((h) => h.rx!)}
              secondary={netHistory.map((h) => h.tx!)}
              primaryColor="var(--ds-chart-green)"
              secondaryColor="var(--ds-chart-blue)"
              showScale
            />
          )}
          {ifaces.length > 0 && (
            <HoverCard
              label={t('monitor.netIfacesLabel')}
              title={t('monitor.netIfacesLabel')}
              content={
                <div className="monitor-ifaces-popover" data-monitor-ifaces-popover="">
                  {ifaces.map((ni) => (
                    <div key={ni.name} className="monitor-iface">
                      <span className="ellipsis">{ni.name}</span>
                      <span className="monitor-nums muted">
                        ↓ {formatRate(ni.rxBytesPerSec)} · ↑ {formatRate(ni.txBytesPerSec)} ({formatBytes(ni.rxBytes)} /{' '}
                        {formatBytes(ni.txBytes)})
                      </span>
                    </div>
                  ))}
                </div>
              }
            >
              <button
                type="button"
                className="monitor-ifaces-toggle"
                data-monitor-ifaces-toggle=""
                aria-expanded={ifacesOpen}
                onClick={() => setIfacesOpen((v) => !v)}
              >
                {t('monitor.netIfaces', { n: ifaces.length })}
              </button>
            </HoverCard>
          )}
        </div>
        {ifacesOpen && ifaces.length > 0 && (
          <div className="monitor-ifaces" data-monitor-ifaces-list="">
            {ifaces.map((ni) => (
              <div key={ni.name} className="monitor-iface muted">
                <span className="ellipsis">{ni.name}</span>
                <span className="monitor-nums">
                  ↓ {formatRate(ni.rxBytesPerSec)} · ↑ {formatRate(ni.txBytesPerSec)}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/** The machine's load beside its scope: CPU, memory, the busiest GPU, disk
 * I/O and network throughput; its hover card says more (cores, load, swap,
 * each GPU, Disk I/O, Network with active interfaces, processes and uptime). */
function MachineSummary({
  machine,
  metrics,
  history,
  processes,
}: {
  machine: string;
  metrics: Metrics;
  history: readonly HistoryPoint[];
  processes: number;
}) {
  const gpuPeak = peakGpuPct(metrics.gpus);
  const level = (pct: number) => `level-${metricLevel(pct)}`;
  const ioRate = metrics.diskIO.readBytesPerSec + metrics.diskIO.writeBytesPerSec;
  const netRate = metrics.network.rxBytesPerSec + metrics.network.txBytesPerSec;
  return (
    <HoverCard
      label={t('monitor.tm.summaryOf', { machine })}
      title={machine}
      content={() => <SummaryCard metrics={metrics} history={history} processes={processes} />}
    >
      <button type="button" className="monitor-tm-summary" data-monitor-summary="">
        <span data-metric="cpu" className={level(metrics.cpu.usagePct)}>
          {t('monitor.cpu')} {formatPct(metrics.cpu.usagePct)}
        </span>
        <span data-metric="memory" className={level(metrics.memory.usedPct)}>
          {t('monitor.memoryShort')} {formatPct(metrics.memory.usedPct)}
        </span>
        {gpuPeak !== undefined && (
          <span data-metric="gpu" className={level(gpuPeak)}>
            {t('monitor.gpu')} {formatPct(gpuPeak)}
          </span>
        )}
        <span data-metric="diskIO">
          {t('monitor.ioShort')} {formatRate(ioRate)}
        </span>
        <span data-metric="network">
          {t('monitor.netShort')} {formatRate(netRate)}
        </span>
      </button>
    </HoverCard>
  );
}

/** The summary card: each figure with its tone, plus Disk I/O and Network. */
function SummaryCard({ metrics, history, processes }: { metrics: Metrics; history: readonly HistoryPoint[]; processes: number }) {
  const mem = metrics.memory;
  const tone = (pct: number) => LEVEL_TONE[metricLevel(pct)];
  const ioHistory = history.filter((h) => h.diskRead !== undefined && h.diskWrite !== undefined);
  const netHistory = history.filter((h) => h.rx !== undefined && h.tx !== undefined);
  const ifaces = metrics.network.interfaces ?? [];
  const rows: [string, ReactNode][] = [
    [
      t('monitor.cpu'),
      <>
        <Badge tone={tone(metrics.cpu.usagePct)}>{formatPct(metrics.cpu.usagePct)}</Badge>
        <span className="muted">
          {t('monitor.cores', { n: metrics.cpu.cores })} ·{' '}
          {t('monitor.load', {
            l1: metrics.cpu.load1.toFixed(2),
            l5: metrics.cpu.load5.toFixed(2),
            l15: metrics.cpu.load15.toFixed(2),
          })}
        </span>
      </>,
    ],
    [
      t('monitor.memory'),
      <>
        <Badge tone={tone(mem.usedPct)}>{formatPct(mem.usedPct)}</Badge>
        <span className="muted">
          {formatBytes(mem.usedBytes)} / {formatBytes(mem.totalBytes)}
        </span>
      </>,
    ],
    ...(mem.swapTotalBytes > 0
      ? [
          [
            t('monitor.swap'),
            <span className="muted">
              {formatBytes(mem.swapUsedBytes)} / {formatBytes(mem.swapTotalBytes)}
            </span>,
          ] as [string, ReactNode],
        ]
      : []),
    ...(metrics.gpus ?? []).map((g): [string, ReactNode] => [
      `${t('monitor.gpu')} ${g.index}`,
      <>
        {g.utilPct !== undefined && <Badge tone={tone(g.utilPct)}>{formatPct(g.utilPct)}</Badge>}
        <span className="muted ellipsis">
          {g.name}
          {g.memTotalBytes ? ` · ${t('monitor.gpuVram')} ${formatBytes(g.memUsedBytes ?? 0)} / ${formatBytes(g.memTotalBytes)}` : ''}
        </span>
      </>,
    ]),
    [
      t('monitor.diskIOLabel'),
      <div className="monitor-tm-summary-stack">
        <div className="monitor-tm-summary-line monitor-nums">
          <span>
            {t('monitor.diskIO', {
              r: formatRate(metrics.diskIO.readBytesPerSec),
              w: formatRate(metrics.diskIO.writeBytesPerSec),
            })}
          </span>
          {ioHistory.length >= 2 && (
            <RateSparkline
              primary={ioHistory.map((h) => h.diskRead!)}
              secondary={ioHistory.map((h) => h.diskWrite!)}
              primaryColor="var(--ds-chart-cyan)"
              secondaryColor="var(--ds-chart-orange)"
            />
          )}
        </div>
        <span className="muted monitor-nums">
          {t('monitor.diskIOTotal', {
            r: formatBytes(metrics.diskIO.readBytes),
            w: formatBytes(metrics.diskIO.writeBytes),
          })}
        </span>
      </div>,
    ],
    [
      t('monitor.network'),
      <div className="monitor-tm-summary-stack">
        <div className="monitor-tm-summary-line monitor-nums">
          <span>
            ↓ {formatRate(metrics.network.rxBytesPerSec)} · ↑ {formatRate(metrics.network.txBytesPerSec)}
          </span>
          {netHistory.length >= 2 && (
            <RateSparkline
              primary={netHistory.map((h) => h.rx!)}
              secondary={netHistory.map((h) => h.tx!)}
              primaryColor="var(--ds-chart-green)"
              secondaryColor="var(--ds-chart-blue)"
            />
          )}
        </div>
        <span className="muted monitor-nums">
          {t('monitor.netTotal', {
            rx: formatBytes(metrics.network.rxBytes),
            tx: formatBytes(metrics.network.txBytes),
          })}
        </span>
        {ifaces.length > 0 && (
          <div className="monitor-ifaces">
            {ifaces.slice(0, 4).map((ni) => (
              <div key={ni.name} className="monitor-iface muted">
                <span className="ellipsis">{ni.name}</span>
                <span className="monitor-nums">
                  ↓ {formatRate(ni.rxBytesPerSec)} · ↑ {formatRate(ni.txBytesPerSec)}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>,
    ],
    [t('monitor.tm.processes'), <span className="muted">{t('monitor.tm.procs', { n: processes })}</span>],
    ...(metrics.uptimeSec
      ? [[t('monitor.uptimeLabel'), <span className="muted">{formatUptime(metrics.uptimeSec)}</span>] as [string, ReactNode]]
      : []),
  ];
  return (
    <dl className="monitor-tm-summary-list" data-monitor-summary-card="">
      {rows.map(([label, value]) => (
        <div key={label} className="monitor-tm-summary-row">
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}
