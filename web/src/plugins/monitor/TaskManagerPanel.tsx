// Task Manager panel (docs/features/34-system-monitor.md):
// A Tern-inspired live process explorer that works both in the right sidebar
// and as a full workspace pane/tab. Supports Tree View (parent→child hierarchy
// with subtree CPU/memory rollups) and Flat List, live fuzzy search with
// ancestor preservation, windowed rendering for thousands of processes,
// keyboard navigation, context menu, and audited process signaling.
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  List,
  ListTree,
  Pause,
  Play,
  RefreshCw,
  Search,
  Skull,
  Square,
  X,
} from 'lucide-react';
import { useStore } from '../../state/store';
import { useTerms } from '../../state/terms';
import { actions } from '../../actions';
import { terminalFinder } from './terminals';
import { setSetting, useSettings } from '../../settings';
import { t, type MessageKey } from '../../i18n';
import { selectScope } from '../../selectionScope';
import { Picker, type PickerItem } from '../../components/Picker';
import { Highlight } from '../../components/Highlight';
import { useScrollView, visibleRange, revealTop } from '../../lib/windowed';
import { openMenu, type MenuEntry } from '../../contextMenu';
import { confirmCheckDialog, confirmDialog } from '../../dialog';
import { useFindTarget } from '../../findTarget';
import {
  Badge,
  copyWithFeedback,
  CopyButton,
  EmptyState,
  ErrorState,
  HoldButton,
  LoadingState,
  PanelActions,
  runBatch,
  Segmented,
  SelectionBar,
  Spinner,
  useMarquee,
  usePersistentState,
  useSelection,
  type Tone,
} from '../../ui';
import { selectBand, selectOnly, selectRange, type Selection } from '../../ui/selection';
import { APP_NAME } from '../../brand';
import { errorText, monitorApi, type ProcessInfo, type SignalName } from './api';
import {
  buildFlatProcessList,
  buildProcessTree,
  collectSubtreePids,
  collectSubtreeProcesses,
  flattenProcessTree,
  formatBytes,
  formatPct,
  metricLevel,
  peakGpuPct,
  type DisplayProcessRow,
  type SortDir,
  type SortKey,
} from './model';
import { fetchMetrics, fetchProcesses, sendProcessSignal, subscribeMetrics, subscribeProcesses, useMonitor } from './state';

const ROW_HEIGHT = 26;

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

export function TaskManagerPanel() {
  const order = useStore((s) => s.order);
  const machines = useStore((s) => s.machines);
  const activeMachine = useStore((s) => s.machineId);
  const viewOnly = useStore((s) => s.viewOnly);
  const intervalMs = useSettings((s) => refreshMs(s.values['monitor.refreshSeconds']?.value));
  const confirmKill = useSettings((s) => s.values['monitor.confirmKill']?.value !== false);

  const targetMachine = useMonitor((s) => s.targetMachine);
  const setTargetMachine = useMonitor((s) => s.setTargetMachine);
  const m = targetMachine && machines[targetMachine] ? targetMachine : activeMachine;
  const machine = m ? machines[m] : undefined;

  const st = useMonitor((s) => (m ? s.machines[m] : undefined));
  const metrics = st?.metrics;
  const procReply = st?.processes;

  // How the list is shown and sorted is kept for the next visit (the panel
  // unmounts when another is shown).
  const [viewMode, setViewMode] = usePersistentState<'tree' | 'list'>('monitor.view', 'tree');
  const [sortKey, setSortKey] = usePersistentState<SortKey>('monitor.sortKey', 'cpu');
  const [sortDir, setSortDir] = usePersistentState<SortDir>('monitor.sortDir', 'desc');
  const [query, setQuery] = useState('');
  const [paused, setPaused] = useState(false);
  const [collapsed, setCollapsed] = useState<Set<number>>(() => new Set());

  const rootRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const targetKey = `monitor:${useId()}`;
  const scrollElRef = useRef<HTMLDivElement | null>(null);
  const scrollView = useScrollView(420, ROW_HEIGHT);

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

  // Reset collapse state when switching machines.
  useEffect(() => {
    setCollapsed(new Set());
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

  const processes = useMemo(() => procReply?.processes ?? [], [procReply]);
  // The machine's terminals: which a process runs in (terminals.ts).
  const records = useTerms((s) => (m ? s.machines[m]?.terminals : undefined));
  const terminalOf = useMemo(() => terminalFinder(processes, records), [processes, records]);

  const treeRoots = useMemo(
    () => (viewMode === 'tree' ? buildProcessTree(processes, sortKey, sortDir) : []),
    [processes, viewMode, sortKey, sortDir],
  );

  const rows: DisplayProcessRow[] = useMemo(() => {
    if (viewMode === 'tree') return flattenProcessTree(treeRoots, collapsed, query);
    return buildFlatProcessList(processes, sortKey, sortDir, query);
  }, [viewMode, treeRoots, collapsed, query, processes, sortKey, sortDir]);

  const toggleSort = useCallback((key: SortKey) => {
    setSortKey((prev) => {
      if (prev === key) {
        setSortDir((d) => (d === 'desc' ? 'asc' : 'desc'));
        return prev;
      }
      setSortDir(key === 'name' || key === 'pid' ? 'asc' : 'desc');
      return key;
    });
  }, []);

  const toggleCollapse = useCallback((pid: number) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(pid)) next.delete(pid);
      else next.add(pid);
      return next;
    });
  }, []);

  const expandAll = useCallback(() => setCollapsed(new Set()), []);

  const collapseAll = useCallback(() => {
    const parents = new Set<number>();
    const walk = (nodes: typeof treeRoots) => {
      for (const n of nodes) {
        if (n.children.length > 0) {
          parents.add(n.proc.pid);
          walk(n.children);
        }
      }
    };
    walk(treeRoots);
    setCollapsed(parents);
  }, [treeRoots]);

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

  // Processes selected together (ui/useSelection.ts): a click selects one,
  // whose details show below; ⌘/Ctrl adds or removes one, Shift takes the
  // rows between, a press dragged over rows sweeps them; ⌘/Ctrl+A takes every
  // row shown; Escape and a press on the list's empty space clear. Processes
  // that exit, or that a search or a fold hides, leave it. The search and
  // the actions are apart from the rows: a press there keeps it.
  const ids = useMemo(() => rows.map((r) => String(r.proc.pid)), [rows]);
  const byPid = useMemo(() => new Map(processes.map((p) => [String(p.pid), p] as const)), [processes]);
  const procsOf = useCallback(
    (picked: readonly string[]) => picked.map((id) => byPid.get(id)).filter((p): p is ProcessInfo => !!p),
    [byPid],
  );
  const sel = useSelection({
    ids,
    selectOnClick: true,
    keepOutside: true,
    // Delete ends the processes selected, after the question.
    onDelete: viewOnly ? undefined : (picked) => void signalMany(procsOf(picked), 'TERM', { ask: true }),
  });
  const { set: setSelection } = sel;
  useEffect(() => setSelection({ selection: [] }), [m, setSelection]);
  const selectedProc = sel.count === 1 ? byPid.get(sel.selected[0]!) : undefined;
  const picked = sel.count > 1 ? procsOf(sel.selected) : [];
  const endable = viewOnly ? [] : picked.filter((p) => p.pid > 1);

  const listRef = sel.listProps.ref;
  const bindScroll = useCallback(
    (el: HTMLDivElement | null) => {
      scrollElRef.current = el;
      listRef.current = el;
      scrollView.ref(el);
    },
    [scrollView.ref, listRef],
  );

  // A press on a row dragged over others sweeps them (rows out of view have
  // no elements: the band is measured against the rows' heights).
  const bandBase = useRef<Selection>({ selection: [] });
  const marquee = useMarquee({
    scroller: scrollElRef,
    sweep: true,
    rowsIn: (top, bottom) => ids.slice(Math.max(0, Math.floor(top / ROW_HEIGHT)), Math.max(0, Math.ceil(bottom / ROW_HEIGHT))),
    onStart: () => {
      bandBase.current = sel.state;
      scrollElRef.current?.focus({ preventScroll: true });
    },
    onBand: (band, additive) => sel.set(selectBand(bandBase.current, band, additive)),
    onCancel: () => sel.set(bandBase.current),
  });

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

  /** A row's menu; on a row of several selected, the menu of them all. */
  const openProcessMenu = (e: React.MouseEvent, row: DisplayProcessRow) => {
    const proc = row.proc;
    const several = sel.menu(String(proc.pid));
    if (several.length > 1) return openMenu(e, manyMenu(procsOf(several)));
    // The pane of the terminal it runs in.
    const terminal = m ? terminalOf(proc) : undefined;
    const entries: MenuEntry[] = [
      ...(terminal ? [{ label: t('monitor.tm.showTerminal'), run: () => void actions.showTerminal(m!, terminal) }, 'sep' as const] : []),
      { label: t('monitor.tm.copyPid'), run: () => copyValue(String(proc.pid), `PID ${proc.pid}`) },
      { label: t('monitor.tm.copyName'), run: () => copyValue(proc.name, proc.name) },
      { label: t('monitor.tm.copyCommand'), run: () => copyValue(proc.command || proc.name, proc.name) },
      ...(proc.cwd ? [{ label: t('monitor.tm.copyCwd'), run: () => copyValue(proc.cwd!, proc.cwd!) }] : []),
    ];
    if (proc.user) {
      entries.push({ label: t('monitor.tm.filterUser', { user: proc.user }), run: () => setQuery(proc.user) });
    }
    if (viewMode === 'tree' && row.hasChildren && !query.trim()) {
      entries.push('sep');
      entries.push({
        label: t('monitor.tm.expandSubtree'),
        run: () => {
          const pids = collectSubtreePids(treeRoots, proc.pid);
          setCollapsed((prev) => {
            const next = new Set(prev);
            for (const pid of pids) next.delete(pid);
            return next;
          });
        },
      });
      entries.push({
        label: t('monitor.tm.collapseSubtree'),
        run: () => {
          const pids = collectSubtreePids(treeRoots, proc.pid);
          setCollapsed((prev) => {
            const next = new Set(prev);
            for (const pid of pids) next.add(pid);
            return next;
          });
        },
      });
    }
    if (!viewOnly && proc.pid > 1) {
      entries.push('sep');
      entries.push({ label: t('monitor.tm.terminate'), run: () => void runSignal(proc, 'TERM') });
      entries.push({ label: t('monitor.tm.kill'), danger: true, run: () => void runSignal(proc, 'KILL') });
      const roots = viewMode === 'tree' ? treeRoots : buildProcessTree(processes, sortKey, sortDir);
      const subtreeProcs = collectSubtreeProcesses(roots, proc.pid).filter((p) => p.pid > 1);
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
      entries.push('sep');
      entries.push({ label: t('monitor.tm.stop'), run: () => void runSignal(proc, 'STOP') });
      entries.push({ label: t('monitor.tm.cont'), run: () => void runSignal(proc, 'CONT') });
    }
    openMenu(e, entries);
  };

  /** The list's keys: arrows, Home and End move (Shift extends), ← → fold
   * the tree; Escape, ⌘/Ctrl+A, Ctrl+Space and Delete are the selection's. */
  const onListKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === '/' || ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f')) {
      e.preventDefault();
      searchRef.current?.focus();
      searchRef.current?.select();
      return;
    }
    if (!rows.length) return;
    const cursor = sel.cursor;
    const idx = cursor !== undefined ? ids.indexOf(cursor) : -1;
    const moveTo = (nextIdx: number, extend = false) => {
      const clamped = Math.max(0, Math.min(rows.length - 1, nextIdx));
      const to = ids[clamped];
      if (to === undefined) return;
      const from: Selection = sel.state.anchor ? sel.state : { ...sel.state, anchor: cursor ?? to };
      sel.set(extend ? selectRange(from, ids, to) : selectOnly(to));
      const el = scrollElRef.current;
      if (el) {
        el.scrollTop = revealTop(el.scrollTop, el.clientHeight, clamped * ROW_HEIGHT, (clamped + 1) * ROW_HEIGHT);
      }
    };
    const plain = !e.metaKey && !e.ctrlKey && !e.altKey;
    const move = (to: number) => {
      e.preventDefault();
      moveTo(to, e.shiftKey);
    };

    if (plain && e.key === 'ArrowDown') return move(idx < 0 ? 0 : idx + 1);
    if (plain && e.key === 'ArrowUp') return move(idx < 0 ? 0 : idx - 1);
    if (plain && e.key === 'Home') return move(0);
    if (plain && e.key === 'End') return move(rows.length - 1);
    if (plain && !e.shiftKey && e.key === 'ArrowRight') {
      if (viewMode === 'tree' && idx >= 0 && rows[idx].hasChildren && !rows[idx].expanded) {
        e.preventDefault();
        toggleCollapse(rows[idx].proc.pid);
      }
      return;
    }
    if (plain && !e.shiftKey && e.key === 'ArrowLeft') {
      if (viewMode === 'tree' && idx >= 0) {
        e.preventDefault();
        if (rows[idx].hasChildren && rows[idx].expanded) {
          toggleCollapse(rows[idx].proc.pid);
        } else if (rows[idx].depth > 0) {
          const parentIdx = rows.findIndex((r) => r.proc.pid === rows[idx].proc.ppid);
          if (parentIdx >= 0) moveTo(parentIdx);
        }
      }
      return;
    }
    sel.listProps.onKeyDown(e);
  };

  const machineItems: PickerItem[] = useMemo(
    () =>
      order
        .map((id) => machines[id])
        .filter((x): x is NonNullable<typeof x> => !!x)
        .map((x) => ({
          value: x.id,
          label: x.label,
          description: t(`machine.${x.status}` as MessageKey),
        })),
    [order, machines],
  );

  const [first, last] = visibleRange(rows.length, ROW_HEIGHT, scrollView.top, scrollView.height || 420);
  const totalHeight = rows.length * ROW_HEIGHT;
  const gpuPeak = peakGpuPct(metrics?.gpus);

  const matchedCount = useMemo(() => rows.filter((r) => !r.ancestorOnly).length, [rows]);

  if (!m || !machine) {
    return (
      <div className="monitor-tm">
        <EmptyState>{t('monitor.noMachine')}</EmptyState>
      </div>
    );
  }

  return (
    <div className="monitor-tm" ref={rootRef} data-machine={m}>
      {/* Compact resource & machine header */}
      <div className="monitor-tm-summary">
        {machineItems.length > 1 ? (
          <div className="monitor-tm-machine">
            <Picker items={machineItems} value={m} onChange={(v) => setTargetMachine(v)} label={t('sidebar.machines')} />
          </div>
        ) : (
          <span className="monitor-tm-machine-label ellipsis">{machine.label}</span>
        )}
        {metrics && (
          <div className="monitor-tm-pills">
            <Badge tone={LEVEL_TONE[metricLevel(metrics.cpu.usagePct)]} data-metric="cpu">
              {t('monitor.cpu')} {formatPct(metrics.cpu.usagePct)}
            </Badge>
            <Badge tone={LEVEL_TONE[metricLevel(metrics.memory.usedPct)]} data-metric="memory">
              {t('monitor.memory')} {formatPct(metrics.memory.usedPct)}
            </Badge>
            {gpuPeak !== undefined && (
              <Badge tone={LEVEL_TONE[metricLevel(gpuPeak)]} data-metric="gpu">
                {t('monitor.gpu')} {formatPct(gpuPeak)}
              </Badge>
            )}
          </div>
        )}
      </div>

      <PanelActions>
        <Segmented<'tree' | 'list'>
          size="sm"
          aria-label={t('monitor.tm.view')}
          value={viewMode}
          onChange={setViewMode}
          options={[
            { value: 'tree', label: <ListTree aria-label={t('monitor.tm.treeView')} role="img" />, title: t('monitor.tm.treeView') },
            { value: 'list', label: <List aria-label={t('monitor.tm.listView')} role="img" />, title: t('monitor.tm.listView') },
          ]}
        />
        {viewMode === 'tree' && !query.trim() && (
          <>
            <button className="icon" title={t('monitor.tm.expandAll')} aria-label={t('monitor.tm.expandAll')} onClick={expandAll}>
              <ChevronsUpDown />
            </button>
            <button className="icon" title={t('monitor.tm.collapseAll')} aria-label={t('monitor.tm.collapseAll')} onClick={collapseAll}>
              <ChevronsDownUp />
            </button>
          </>
        )}
        <button
          className={`icon ${paused ? 'on' : ''}`}
          title={paused ? t('monitor.resume') : t('monitor.pause')}
          aria-label={paused ? t('monitor.resume') : t('monitor.pause')}
          aria-pressed={paused}
          onClick={() => setPaused((p) => !p)}
        >
          {paused ? <Play /> : <Pause />}
        </button>
        <button
          className="icon"
          title={t('monitor.refresh')}
          aria-label={t('monitor.refresh')}
          aria-busy={!!st?.processesLoading}
          onClick={() => {
            void fetchMetrics(m);
            void fetchProcesses(m);
          }}
        >
          {st?.processesLoading ? <Spinner /> : <RefreshCw />}
        </button>
      </PanelActions>

      {/* Search, and how many it shows */}
      <div className="monitor-tm-toolbar">
        <div className="monitor-search-box">
          <Search className="monitor-search-icon" />
          <input
            ref={searchRef}
            type="text"
            className="monitor-search-input"
            value={query}
            placeholder={t('monitor.tm.search')}
            aria-label={t('monitor.tm.search')}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && query) {
                e.stopPropagation();
                setQuery('');
              }
            }}
          />
          {query && (
            <button
              className="icon monitor-search-clear"
              title={t('monitor.tm.clearSearch')}
              aria-label={t('monitor.tm.clearSearch')}
              onClick={() => setQuery('')}
            >
              <X />
            </button>
          )}
        </div>
        <span className="monitor-tm-count muted">
          {query.trim()
            ? t('monitor.tm.procsFiltered', { shown: matchedCount, total: processes.length })
            : t('monitor.tm.procs', { n: processes.length })}
        </span>
      </div>

      {machine.status !== 'ready' ? (
        <EmptyState>{t('monitor.offline', { status: t(`machine.${machine.status}` as MessageKey) })}</EmptyState>
      ) : (
        <>
          {/* Sortable column headers */}
          <div className="monitor-tm-cols" role="row">
            <SortCol
              label={t('monitor.tm.colName')}
              active={sortKey === 'name'}
              dir={sortDir}
              className="col-name"
              onClick={() => toggleSort('name')}
            />
            <SortCol
              label={t('monitor.tm.colPid')}
              active={sortKey === 'pid'}
              dir={sortDir}
              className="col-pid"
              onClick={() => toggleSort('pid')}
            />
            <SortCol label={t('monitor.tm.colUser')} active={false} dir={sortDir} className="col-user" />
            <SortCol label={t('monitor.tm.colState')} active={false} dir={sortDir} className="col-state" />
            <SortCol
              label={t('monitor.tm.colCpu')}
              active={sortKey === 'cpu'}
              dir={sortDir}
              className="col-cpu"
              onClick={() => toggleSort('cpu')}
            />
            <SortCol
              label={t('monitor.tm.colMem')}
              active={sortKey === 'mem'}
              dir={sortDir}
              className="col-mem"
              onClick={() => toggleSort('mem')}
            />
          </div>

          {st?.processesError && <ErrorState onRetry={() => void fetchProcesses(m)}>{st.processesError}</ErrorState>}

          {/* Windowed process list / tree */}
          <div
            ref={bindScroll}
            className="monitor-tm-scroll"
            role={viewMode === 'tree' ? 'tree' : 'listbox'}
            aria-label={t('monitor.taskManager')}
            aria-multiselectable
            tabIndex={0}
            onScroll={scrollView.onScroll}
            onKeyDown={onListKeyDown}
            onMouseDown={sel.listProps.onMouseDown}
            onPointerDown={(e) => {
              // A row's buttons and its fold are its own; a press elsewhere on a row may sweep.
              if (!(e.target as HTMLElement).closest('.monitor-proc-actions, .tree-twisty')) marquee.onPointerDown(e);
            }}
          >
            {!procReply && st?.processesLoading ? (
              <LoadingState>{t('monitor.loadingProcs')}</LoadingState>
            ) : rows.length === 0 ? (
              <EmptyState>{t('monitor.tm.empty')}</EmptyState>
            ) : (
              <div className="tree" style={{ height: totalHeight }}>
                {rows.slice(first, last).map((row, i) => {
                  const index = first + i;
                  const proc = row.proc;
                  const id = String(proc.pid);
                  const selected = sel.isSelected(id);
                  const cpuShown = viewMode === 'tree' && row.hasChildren && !row.expanded ? row.subtreeCpu : proc.cpuPct;
                  const rssShown = viewMode === 'tree' && row.hasChildren && !row.expanded ? row.subtreeRss : proc.rssBytes;
                  const cpuLevel = metricLevel(cpuShown);

                  return (
                    <div
                      key={proc.pid}
                      role={viewMode === 'tree' ? 'treeitem' : 'option'}
                      aria-level={viewMode === 'tree' ? row.depth + 1 : undefined}
                      aria-expanded={viewMode === 'tree' && row.hasChildren ? row.expanded : undefined}
                      aria-selected={selected}
                      data-pid={proc.pid}
                      data-sel-id={id}
                      className={`monitor-proc-row ${selected ? 'selected' : ''} ${row.ancestorOnly ? 'ancestor' : ''}`}
                      style={{ top: index * ROW_HEIGHT, height: ROW_HEIGHT }}
                      title={[proc.command || proc.name, proc.tty && t('monitor.tm.tty', { tty: proc.tty }), proc.cwd]
                        .filter(Boolean)
                        .join('\n')}
                      // Shift selects rows, not the text between.
                      onMouseDown={(e) => e.shiftKey && e.preventDefault()}
                      onClick={(e) => sel.click(e, id)}
                      onDoubleClick={() => {
                        if (viewMode === 'tree' && row.hasChildren && !query.trim()) toggleCollapse(proc.pid);
                      }}
                      onContextMenu={(e) => openProcessMenu(e, row)}
                    >
                      <div className="col-name">
                        {viewMode === 'tree' && (
                          <>
                            {Array.from({ length: Math.min(row.depth, 10) }, (_, g) => (
                              <span key={g} className="tree-guide" aria-hidden />
                            ))}
                            <span
                              className="tree-twisty"
                              aria-hidden
                              onClick={
                                row.hasChildren && !query.trim()
                                  ? (e) => {
                                      e.stopPropagation();
                                      toggleCollapse(proc.pid);
                                    }
                                  : undefined
                              }
                            >
                              {row.hasChildren && (row.expanded ? <ChevronDown /> : <ChevronRight />)}
                            </span>
                          </>
                        )}
                        <span className="monitor-proc-name ellipsis">
                          <Highlight text={proc.name} ranges={row.nameRanges} />
                        </span>
                        {viewMode === 'tree' && row.hasChildren && !row.expanded && (
                          <Badge title={t('monitor.tm.children', { n: row.descendantCount })}>+{row.descendantCount}</Badge>
                        )}
                      </div>

                      <span className="col-pid monitor-nums muted">{proc.pid}</span>
                      <span className="col-user muted ellipsis">{proc.user}</span>
                      <span
                        className={`col-state monitor-state st-${proc.state}`}
                        title={t(`monitor.tm.state.${proc.state}` as MessageKey)}
                      >
                        {proc.state}
                      </span>
                      <span className={`col-cpu monitor-nums level-${cpuLevel}`}>{formatPct(cpuShown)}</span>
                      <span className="col-mem monitor-nums">{formatBytes(rssShown)}</span>

                      {!viewOnly && proc.pid > 1 && (
                        <span className="monitor-proc-actions" onClick={(e) => e.stopPropagation()}>
                          <button
                            className="icon"
                            title={t('monitor.tm.terminate')}
                            aria-label={t('monitor.tm.terminate')}
                            onClick={() => void runSignal(proc, 'TERM')}
                          >
                            <Square />
                          </button>
                          {confirmKill ? (
                            <button
                              className="icon danger"
                              title={t('monitor.tm.kill')}
                              aria-label={t('monitor.tm.kill')}
                              onClick={() => void runSignal(proc, 'KILL')}
                            >
                              <Skull />
                            </button>
                          ) : (
                            // Without the question, a kill under the pointer is held.
                            <HoldButton
                              className="icon danger"
                              label={t('monitor.tm.kill')}
                              hint={t('monitor.tm.killHold', { name: proc.name })}
                              danger
                              data-monitor-kill=""
                              onConfirm={() => void runSignal(proc, 'KILL', { ask: false })}
                              onFallback={() => void runSignal(proc, 'KILL', { ask: true })}
                            >
                              <Skull />
                            </HoldButton>
                          )}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Several selected: how many, copy them, end them. */}
          {picked.length > 1 && (
            <SelectionBar count={picked.length} onClear={sel.clear} className="monitor-tm-selection">
              <button type="button" className="sm" onClick={() => copyRows(picked)}>
                {t('monitor.tm.copyRows', { n: picked.length })}
              </button>
              {endable.length > 0 &&
                (['TERM', 'KILL'] as const).map((sig) => {
                  const label =
                    sig === 'KILL' ? t('monitor.tm.killN', { n: endable.length }) : t('monitor.tm.terminateN', { n: endable.length });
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
            </SelectionBar>
          )}

          {/* Selected process detail footer */}
          {selectedProc && (
            <div className="monitor-tm-detail">
              <div className="monitor-tm-detail-head">
                <b className="ellipsis">{selectedProc.name}</b>
                <span className="muted monitor-nums">{t('monitor.tm.detailPid', { pid: selectedProc.pid, ppid: selectedProc.ppid })}</span>
                <span className="spacer" />
                <CopyButton text={selectedProc.command || selectedProc.name} label={t('monitor.tm.copyCommand')} />
                {!viewOnly && selectedProc.pid > 1 && (
                  <>
                    <button className="sm" onClick={() => void runSignal(selectedProc, 'TERM')}>
                      {t('monitor.tm.terminate')}
                    </button>
                    <button className="sm danger" onClick={() => void runSignal(selectedProc, 'KILL')}>
                      {t('monitor.tm.kill')}
                    </button>
                  </>
                )}
              </div>
              <div className="monitor-tm-detail-meta muted">
                <span>{selectedProc.user}</span>
                <span>{t(`monitor.tm.state.${selectedProc.state}` as MessageKey)}</span>
                {selectedProc.elapsed && <span>{t('monitor.tm.detailElapsed', { time: selectedProc.elapsed })}</span>}
                <span>
                  {t('monitor.cpu')} {formatPct(selectedProc.cpuPct)}
                </span>
                <span>
                  {t('monitor.memory')} {formatBytes(selectedProc.rssBytes)} ({formatPct(selectedProc.memPct)})
                </span>
                {selectedProc.gpuMemBytes ? (
                  <span>{t('monitor.tm.detailGpuMem', { size: formatBytes(selectedProc.gpuMemBytes) })}</span>
                ) : null}
              </div>
              <code className="monitor-tm-detail-cmd" {...selectScope}>
                {selectedProc.command || selectedProc.name}
              </code>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function SortCol({
  label,
  active,
  dir,
  className,
  onClick,
}: {
  label: string;
  active: boolean;
  dir: SortDir;
  className: string;
  onClick?: () => void;
}) {
  if (!onClick) return <span className={`monitor-col ${className}`}>{label}</span>;
  return (
    <button
      className={`monitor-col sortable ${className} ${active ? 'active' : ''}`}
      title={t('monitor.tm.sortBy', { field: label })}
      onClick={onClick}
    >
      <span>{label}</span>
      {active && <span className="monitor-sort-arrow">{dir === 'asc' ? '▲' : '▼'}</span>}
    </button>
  );
}
