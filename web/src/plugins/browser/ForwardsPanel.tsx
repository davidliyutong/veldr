// The right-hand Ports panel (`browser.forwards`,
// docs/features/32-browser-and-ports.md): the ports of the machine the main
// view shows, in groups — Forwarded (its forwards, and those that could not
// be made, each with why and Retry), Listening (the other ports its programs
// listen on, read from the machine, with the program and its process), and
// Other machines (the forwards of other machines and Hubs).
//
// A row is its port, its label or program, a state (ports.ts portStatus) and
// where it answers on this computer. A press opens it in a browser pane (a
// port that is no web server is forwarded instead); its actions, under the
// pointer and in its context menu: Open (with ⌘/Ctrl in the system browser),
// Forward or Stop forwarding, Copy address. A double click on the label
// renames it in place. Stopping a forward asks nothing: forwarding the port
// again gives back its local port, label and mode. Ending the program on the
// machine asks first.
//
// The forwards kept until stopped come back after a restart: the hub (the
// desktop app, in remote Hub mode) keeps them. One it could not make again
// is a row of Forwarded with why, the local port it had, Retry (on that
// port), Change Local Port… and Remove, which forgets it.
//
// Several rows are selected with ⌘/Ctrl (one) and Shift (a range), as in
// every list (ui/useSelection.ts), and stopped or forwarded together from
// the bar above the list or the menu of one of them.
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { ChevronDown, ChevronRight, ExternalLink, Globe, Lock, Network, Play, Plus, RefreshCw, Square, X } from 'lucide-react';
import { openMenu, type MenuEntry } from '../../contextMenu';
import { confirmDialog } from '../../dialog';
import { host, hostCaps } from '../../host';
import { hasMessage, t, type MessageKey } from '../../i18n';
import { isMac } from '../../keys';
import { apiErrorText } from '../../lib/api';
import { isPageVisible, onVisibilityChange, startVisiblePolling } from '../../lib/scheduler';
import { useStore } from '../../state/store';
import { useTerms } from '../../state/terms';
import {
  CopyButton,
  EmptyState,
  ErrorState,
  InlineRename,
  List,
  ListRow,
  LoadingState,
  PanelActions,
  RefreshButton,
  renameClick,
  SelectionBar,
  Spinner,
  StatusBadge,
  undoToast,
  useAsyncAction,
  useSelection,
  type RowSelection,
} from '../../ui';
import {
  applyRemoteForwardsEvent,
  browserApi,
  BrowserError,
  errorText,
  grantForward,
  isRemote,
  loadForwards,
  noteForward,
  onListeningChanged,
  openBrowserTab,
  revokeForward,
  useForwards,
  type Forward,
  type ForwardChangeInput,
  type Unrestored,
} from './api';
import { ForwardDialog } from './ForwardDialog';
import { clearForwardStopped, markForwardStopped, unloadForward } from './frames';
import { useDelayed } from './useDelayed';
import {
  localAddress,
  localPort,
  noteFailure,
  noteScan,
  noteScanError,
  noteStopped,
  openable,
  PORT_GROUPS,
  portRows,
  portStatus,
  remapOf,
  rowId,
  schemeOf,
  usePorts,
  type PortGroupId,
  type PortRow,
} from './ports';
import './browser.css';

/** How often the machine's listening ports are read while the panel shows. */
export const PORTS_POLL_MS = 10_000;
/** Debounce delay after a terminal foreground/status transition before re-scanning listening ports. */
export const PORTS_TERM_DEBOUNCE_MS = 250;

type MachineTermsState = ReturnType<typeof useTerms.getState>['machines'][string];

/** Compact signature of a machine's terminals' foreground/command/status fields so
 * starting or ending a command triggers a debounced port scan without waking on layout edits. */
function termActivitySignature(mt: MachineTermsState | undefined): string {
  if (!mt) return '';
  const raw = (mt as unknown as { terminals?: unknown; terms?: unknown }).terminals ?? (mt as unknown as { terms?: unknown }).terms;
  if (!raw) return '';
  const list: Array<Record<string, unknown>> = Array.isArray(raw)
    ? (raw as Array<Record<string, unknown>>)
    : raw instanceof Map
      ? [...(raw as Map<string, Record<string, unknown>>).values()]
      : Object.values(raw as Record<string, Record<string, unknown>>);
  if (list.length === 0) return '';
  const parts: string[] = [];
  for (const rec of list) {
    if (!rec || typeof rec !== 'object') continue;
    const addr = typeof rec.address === 'string' ? rec.address : typeof rec.id === 'string' ? rec.id : '';
    const state = typeof rec.state === 'string' ? rec.state : typeof rec.status === 'string' ? rec.status : '';
    const fg =
      typeof rec.foreground === 'string'
        ? rec.foreground
        : rec.foreground && typeof rec.foreground === 'object'
          ? JSON.stringify(rec.foreground)
          : typeof rec.fg === 'string'
            ? rec.fg
            : '';
    const agent = typeof rec.agent === 'string' ? rec.agent : '';
    const agentStatus =
      typeof rec.agent_status === 'string' ? rec.agent_status : typeof rec.agentStatus === 'string' ? rec.agentStatus : '';
    const exit = typeof rec.exit_code === 'number' ? String(rec.exit_code) : typeof rec.exitCode === 'number' ? String(rec.exitCode) : '';
    const pid = typeof rec.pid === 'number' ? String(rec.pid) : '';
    const title = typeof rec.title === 'string' ? rec.title : '';
    parts.push(`${addr}\t${state}\t${fg}\t${agent}\t${agentStatus}\t${exit}\t${pid}\t${title}`);
  }
  parts.sort();
  return parts.join('\n');
}

const copy = (text: string) => void navigator.clipboard?.writeText(text).catch(() => {});

/** Why the listening ports could not be read. */
function scanErrorText(e: unknown, machine: string): string {
  if (e instanceof BrowserError && e.code === 'offline') return t('browser.error.offline', { machine });
  return t('browser.portsFailed');
}

/** Why the program could not be ended. */
function stopProcessErrorText(e: unknown, machine: string): string {
  if (e instanceof BrowserError) {
    const key = `browser.forwardsPanel.stopProcessError.${e.code}`;
    if (hasMessage(key)) return t(key as MessageKey, { machine });
    return apiErrorText(e);
  }
  return errorText(e, machine);
}

/** Why a kept forward was not made again. */
function unrestoredText(u: Unrestored, machine: string): string {
  const key = `browser.forwardsPanel.unrestored.${u.error}`;
  return t((hasMessage(key) ? key : 'browser.forwardsPanel.unrestored.other') as MessageKey, { machine, local: u.local, port: u.port });
}

export function ForwardsPanel() {
  const machineId = useStore((s) => s.machineId);
  const machines = useStore((s) => s.machines);
  const order = useStore((s) => s.order);
  const viewOnly = useStore((s) => s.viewOnly);
  const forwards = useForwards((s) => s.forwards);
  const unrestored = useForwards((s) => s.unrestored);
  const available = useForwards((s) => s.available);
  const scans = usePorts((s) => s.scans);
  const failures = usePorts((s) => s.failures);

  const caps = hostCaps();
  const remoteMode = caps.forwards || caps.mode === 'remote';
  const [hubs, setHubs] = useState<{ active?: string; labels: Record<string, string> }>({ labels: {} });
  const [collapsed, setCollapsed] = useState<Partial<Record<PortGroupId, boolean>>>({});
  const [busy, setBusy] = useState<Record<string, true>>({});
  /** A failed change of a row (rename, keep, ending its program), in the row. */
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [renaming, setRenaming] = useState<string | undefined>();
  const [dialog, setDialog] = useState<{ forward?: Forward } | undefined>();
  const timers = useRef(new Set<number>());

  const machine = machineId ? machines[machineId] : undefined;
  const machineReady = machine?.status === 'ready';
  const readOnly = available === false || viewOnly;
  const labelOf = useCallback((m: string) => machines[m]?.label ?? m, [machines]);

  // The machines a port can be forwarded from: on a remote Hub every
  // machine, its own host included; else the ssh machines.
  const forwardable = useMemo(
    () => order.map((id) => machines[id]).filter((m): m is NonNullable<typeof m> => !!m && (remoteMode || m.kind === 'ssh')),
    [order, machines, remoteMode],
  );

  useEffect(() => {
    void loadForwards();
    if (!caps.forwards) return;
    return host().forwards.onChanged(applyRemoteForwardsEvent);
  }, [caps.forwards]);

  useEffect(() => {
    if (!caps.hubs) return;
    let dead = false;
    const refresh = () => {
      void host()
        .hubs.list()
        .then((snap) => {
          if (dead) return;
          const labels: Record<string, string> = {};
          for (const h of snap.hubs) labels[h.id] = h.name || h.id;
          setHubs({ active: snap.activeHubId ?? undefined, labels });
        })
        .catch(() => {});
    };
    refresh();
    const off = host().hubs.onStatus(refresh);
    return () => {
      dead = true;
      off();
    };
  }, [caps.hubs]);

  const localMachine = Boolean(machineId && !isRemote(machineId));
  const isCollapsed = (g: PortGroupId) => collapsed[g] ?? (g === 'detected' && localMachine);
  const localDetectedHidden = localMachine && isCollapsed('detected');
  const groupOrder: readonly PortGroupId[] = localMachine ? ['forwarded', 'other', 'detected'] : PORT_GROUPS;

  /** Reads a machine's listening ports; why not, when it fails (the ports
   * read before stay). Local machines are never actively probed. */
  const scan = useCallback(
    async (m: string, signal?: AbortSignal): Promise<string | undefined> => {
      try {
        const ports = await browserApi.listening(m, signal, isRemote(m));
        if (!signal?.aborted) noteScan(m, ports, Date.now());
        return undefined;
      } catch (e) {
        if (signal?.aborted) return undefined;
        const text = scanErrorText(e, labelOf(m));
        noteScanError(m, text);
        return text;
      }
    },
    [labelOf],
  );

  // Active machine target (when ready and its listening section is not hidden
  // on the local machine) and other ready machines that hold active forwards.
  const activeTarget = machineId && machineReady && !localDetectedHidden ? machineId : undefined;
  const others = useMemo(() => {
    const ids = new Set<string>();
    for (const f of forwards) {
      const sameHub = !f.hubId || !hubs.active || f.hubId === hubs.active;
      if (sameHub && f.m !== machineId && machines[f.m]?.status === 'ready') ids.add(f.m);
    }
    return [...ids].sort().join('\n');
  }, [forwards, machines, machineId, hubs.active]);
  const otherReady = useMemo(() => (others ? others.split('\n') : []), [others]);
  const pollTargetsKey = [activeTarget, others].filter(Boolean).join('\n');

  // Initial read when the active machine opens/changes while visible.
  useEffect(() => {
    if (!activeTarget || !isPageVisible()) return;
    const ac = new AbortController();
    void scan(activeTarget, ac.signal);
    return () => ac.abort();
  }, [activeTarget, scan]);

  // Initial read of other ready machines with forwards while visible, so a
  // forward of a web server offers Open.
  useEffect(() => {
    if (!others || !isPageVisible()) return;
    const ac = new AbortController();
    for (const m of others.split('\n')) void scan(m, ac.signal);
    return () => ac.abort();
  }, [others, scan]);

  // Periodic visibility-aware polling (and immediate refresh when returning
  // from hidden -> visible) for both active machine and otherReady machines.
  useEffect(() => {
    if (!pollTargetsKey) return;
    const targets = [...new Set(pollTargetsKey.split('\n').filter(Boolean))];
    const ac = new AbortController();
    const stopPoll = startVisiblePolling(PORTS_POLL_MS, () => Promise.all(targets.map((m) => scan(m, ac.signal))), {
      maxBackoffMs: PORTS_POLL_MS,
      immediate: false,
      runOnShow: true,
    });
    return () => {
      ac.abort();
      stopPoll();
    };
  }, [pollTargetsKey, scan]);

  // Re-scan listening ports on a machine ~250ms after a terminal starts or
  // ends a foreground command / changes status while mounted and visible.
  useEffect(() => {
    if (!pollTargetsKey) return;
    const targets = [...new Set(pollTargetsKey.split('\n').filter(Boolean))];
    const ac = new AbortController();
    const prevSigs = new Map<string, string>();
    const initMachines = useTerms.getState().machines;
    for (const m of targets) prevSigs.set(m, termActivitySignature(initMachines[m]));
    const debounceTimers = new Map<string, number>();
    const clearAllDebounce = () => {
      for (const tid of debounceTimers.values()) window.clearTimeout(tid);
      debounceTimers.clear();
    };
    const unsubTerms = useTerms.subscribe((s) => {
      const vis = isPageVisible();
      for (const m of targets) {
        const nextSig = termActivitySignature(s.machines[m]);
        if (nextSig === prevSigs.get(m)) continue;
        prevSigs.set(m, nextSig);
        if (!vis) continue;
        const prevTimer = debounceTimers.get(m);
        if (prevTimer !== undefined) window.clearTimeout(prevTimer);
        const tid = window.setTimeout(() => {
          debounceTimers.delete(m);
          if (!ac.signal.aborted && isPageVisible()) void scan(m, ac.signal);
        }, PORTS_TERM_DEBOUNCE_MS);
        debounceTimers.set(m, tid);
      }
    });
    const unsubVis = onVisibilityChange((vis) => {
      if (!vis) clearAllDebounce();
    });
    const unsubListening = onListeningChanged((changedMachine) => {
      if (!targets.includes(changedMachine) || !isPageVisible()) return;
      const prevTimer = debounceTimers.get(changedMachine);
      if (prevTimer !== undefined) window.clearTimeout(prevTimer);
      const tid = window.setTimeout(() => {
        debounceTimers.delete(changedMachine);
        if (!ac.signal.aborted && isPageVisible()) void scan(changedMachine, ac.signal);
      }, PORTS_TERM_DEBOUNCE_MS);
      debounceTimers.set(changedMachine, tid);
    });
    return () => {
      unsubTerms();
      unsubVis();
      unsubListening();
      ac.abort();
      clearAllDebounce();
    };
  }, [pollTargetsKey, scan]);

  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const id of pending) window.clearTimeout(id);
    };
  }, []);

  const [refresh, refreshing] = useAsyncAction(
    async () => {
      await loadForwards({ fresh: true });
      const otherScans = otherReady.map((m) => scan(m));
      if (!activeTarget) {
        await Promise.all(otherScans);
        return;
      }
      const [failed] = await Promise.all([scan(activeTarget), ...otherScans]);
      if (failed) throw new Error(failed);
    },
    (e) => (e instanceof Error ? e.message : String(e)),
  );

  const groups = useMemo(
    () => portRows({ machineId, activeHubId: hubs.active, forwards, unrestored, scans, failures, remote: isRemote }),
    // machines and remoteMode: whether a machine needs a forward follows them.
    [machineId, hubs.active, forwards, unrestored, scans, failures, machines, remoteMode],
  );
  const shownIds = useMemo(
    () => groupOrder.flatMap((g) => (isCollapsed(g) ? [] : groups[g].map((r) => r.id))),
    [groupOrder, groups, collapsed, localMachine],
  );
  const byId = useMemo(() => new Map(PORT_GROUPS.flatMap((g) => groups[g]).map((r) => [r.id, r] as const)), [groups]);
  const selection = useSelection({ ids: shownIds, onRename: (id) => (byId.get(id)?.forward && !readOnly ? setRenaming(id) : undefined) });
  const total = groups.forwarded.length + groups.detected.length + groups.other.length;

  // ---- What a row can do ----

  /** A forward of another Hub than this window's: shown, not changed here. */
  const foreign = (row: PortRow) => !!row.hubId && !!hubs.active && row.hubId !== hubs.active;
  const canForward = (row: PortRow) => !readOnly && !foreign(row) && row.needsForward && !row.forward;
  const canStop = (row: PortRow) => !readOnly && !foreign(row) && !!row.forward;
  /** A kept forward that is not made: forgotten, not stopped. */
  const canRemove = (row: PortRow) => !readOnly && !foreign(row) && !!row.saved && !row.forward;
  const canPane = (row: PortRow) =>
    !viewOnly && openable(row) && !foreign(row) && (!!row.forward || !row.needsForward || available !== false);
  const canExternal = (row: PortRow) => openable(row) && (localPort(row) !== undefined || canForward(row));
  const canStopProcess = (row: PortRow) => !readOnly && !foreign(row) && row.listening?.pid !== undefined;

  const setBusyId = (id: string, on: boolean) =>
    setBusy((b) => {
      const next = { ...b };
      if (on) next[id] = true;
      else delete next[id];
      return next;
    });
  const setNote = (id: string, text: string | undefined) =>
    setNotes((n) => {
      const next = { ...n };
      if (text) next[id] = text;
      else delete next[id];
      return next;
    });

  /** Forwards the row's port: as it was before it was stopped here, else
   * kept until stopped. A failure stays in the row. */
  const forward = async (row: PortRow, mode?: 'auto'): Promise<Forward | undefined> => {
    if (busy[row.id]) return undefined;
    if (row.saved) return restore(row);
    const had = usePorts.getState().stopped[row.id];
    const first: ForwardChangeInput = {
      mode: mode ?? had?.mode ?? 'manual',
      ...(had?.label ? { label: had.label } : {}),
      ...(had && had.local !== row.port && had.local >= 1024 ? { local: had.local } : {}),
    };
    setBusyId(row.id, true);
    setNote(row.id, undefined);
    noteFailure(row.id, undefined);
    try {
      let f: Forward;
      try {
        f = await browserApi.set(row.m, row.port, first);
      } catch (e) {
        // The port it had here was taken meanwhile: another one.
        if (first.local === undefined || !(e instanceof BrowserError) || e.code !== 'port_in_use') throw e;
        f = await browserApi.set(row.m, row.port, { mode: first.mode, ...(first.label ? { label: first.label } : {}) });
      }
      grantForward(row.m, row.port);
      noteForward(f);
      noteStopped(row.id, undefined);
      return f;
    } catch (e) {
      noteFailure(row.id, { code: e instanceof BrowserError ? e.code : 'failed', text: errorText(e, labelOf(row.m), row.port) });
      return undefined;
    } finally {
      setBusyId(row.id, false);
    }
  };

  /** Retry of a kept forward that was not made again: as the hub keeps it,
   * so on the local port it had and no other. Why not stays in its row,
   * which the hub's list gives. */
  const restore = async (row: PortRow): Promise<Forward | undefined> => {
    setBusyId(row.id, true);
    setNote(row.id, undefined);
    try {
      const f = await browserApi.set(row.m, row.port, {});
      grantForward(row.m, row.port);
      noteForward(f);
      return f;
    } catch {
      await loadForwards();
      return undefined;
    } finally {
      setBusyId(row.id, false);
    }
  };

  /** Forgets kept forwards that are not made. */
  const remove = async (rows: PortRow[]) => {
    const targets = rows.filter((r) => canRemove(r) && !busy[r.id]);
    if (!targets.length) return;
    for (const r of targets) setBusyId(r.id, true);
    await Promise.all(targets.map((r) => browserApi.stop(r.m, r.port).catch(() => undefined)));
    await loadForwards();
    for (const r of targets) {
      setBusyId(r.id, false);
      setNote(r.id, undefined);
    }
  };

  /** Stops forwards, asking nothing: what each had is kept for Forward. */
  const stop = async (rows: PortRow[]) => {
    const targets = rows.filter((r) => canStop(r) && !busy[r.id]);
    if (!targets.length) return;
    const stoppedItems = targets.map((r) => ({ row: r, forward: r.forward! }));
    const disappears = stoppedItems.some(({ row }) => !row.listening || row.m !== machineId);
    for (const r of targets) setBusyId(r.id, true);
    await Promise.all(
      targets.map(async (r) => {
        const f = r.forward!;
        noteStopped(r.id, { local: f.local, label: f.label, mode: f.mode });
        revokeForward(f.m, f.port);
        markForwardStopped(f.m, f.port);
        try {
          await browserApi.stop(f.m, f.port);
        } catch {
          /* already gone */
        } finally {
          unloadForward(f.m, f.port);
        }
      }),
    );
    await loadForwards();
    for (const r of targets) {
      setBusyId(r.id, false);
      setNote(r.id, undefined);
    }
    selection.clear();
    if (disappears) {
      const msg =
        stoppedItems.length === 1
          ? t('browser.forwardsPanel.stoppedOne', { port: stoppedItems[0]!.forward.port })
          : t('browser.forwardsPanel.stoppedN', { n: stoppedItems.length });
      undoToast(msg, async () => {
        await Promise.all(
          stoppedItems.map(async ({ row, forward: f }) => {
            const restored = await browserApi.set(f.m, f.port, {
              mode: f.mode,
              ...(f.label ? { label: f.label } : {}),
              ...(f.local !== f.port && f.local >= 1024 ? { local: f.local } : {}),
            });
            grantForward(f.m, f.port);
            clearForwardStopped(f.m, f.port);
            noteForward(restored);
            noteStopped(row.id, undefined);
          }),
        );
        await loadForwards();
      });
    }
  };

  const forwardAll = async (rows: PortRow[]) => {
    await Promise.all(rows.filter(canForward).map((r) => forward(r)));
    selection.clear();
  };

  const change = async (row: PortRow, c: ForwardChangeInput) => {
    setBusyId(row.id, true);
    setNote(row.id, undefined);
    try {
      noteForward(await browserApi.set(row.m, row.port, c));
    } catch (e) {
      setNote(row.id, errorText(e, labelOf(row.m), row.port));
    } finally {
      setBusyId(row.id, false);
    }
  };

  /** Saves the label typed in place; why not, in the field, when it fails. */
  const rename = async (row: PortRow, label: string) => {
    try {
      noteForward(await browserApi.set(row.m, row.port, { label }));
    } catch (e) {
      throw new Error(errorText(e, labelOf(row.m), row.port));
    }
  };

  const open = async (row: PortRow, external: boolean) => {
    const scheme = schemeOf(row);
    if (!external) {
      if (canPane(row)) void openBrowserTab(row.m, `${scheme}://localhost:${row.port}/`);
      return;
    }
    // The system browser reaches the port where it answers here: through a
    // forward, made now when there is none (ended when unused).
    const local = localPort(row) ?? (canForward(row) ? (await forward(row, 'auto'))?.local : undefined);
    if (local !== undefined) window.open(`${scheme}://localhost:${local}/`, '_blank', 'noopener,noreferrer');
  };

  /** What a press on the row does: the page in a pane; a port that is no
   * web server is forwarded. */
  const primary = (row: PortRow): (() => void) | undefined => {
    // A kept forward that is not made: a press tries it again.
    if (row.saved && !row.forward) return canForward(row) ? () => void forward(row) : undefined;
    if (canPane(row)) return () => void open(row, false);
    if (canForward(row)) return () => void forward(row);
    return undefined;
  };

  /** Ends the program on the machine: asked first, naming what ends. */
  const stopProcess = async (row: PortRow) => {
    const p = row.listening;
    if (!p?.pid || !canStopProcess(row)) return;
    const args = { process: p.process ?? String(p.pid), pid: p.pid, port: row.port, machine: labelOf(row.m) };
    const ok = await confirmDialog({
      title: t('browser.forwardsPanel.stopProcessTitle', args),
      message: t(row.forward ? 'browser.forwardsPanel.stopProcessMessageForward' : 'browser.forwardsPanel.stopProcessMessage', args),
      confirm: t('browser.forwardsPanel.stopProcess'),
      danger: true,
    });
    if (!ok) return;
    setBusyId(row.id, true);
    setNote(row.id, undefined);
    try {
      await browserApi.stopProcess(row.m, row.port, p.pid);
      await scan(row.m);
      // A program takes a moment to end: look once more.
      const id = window.setTimeout(() => {
        timers.current.delete(id);
        void scan(row.m);
      }, 1500);
      timers.current.add(id);
    } catch (e) {
      setNote(row.id, stopProcessErrorText(e, labelOf(row.m)));
    } finally {
      setBusyId(row.id, false);
    }
  };

  const detailsOf = (row: PortRow): string => {
    const lines = [t('browser.forwardsPanel.details.port', { port: row.port, machine: labelOf(row.m) })];
    const address = localAddress(row);
    if (address) lines.push(t('browser.forwardsPanel.details.address', { address }));
    const p = row.listening;
    if (p?.process) lines.push(t('browser.forwardsPanel.details.process', { process: p.pid ? `${p.process} (${p.pid})` : p.process }));
    if (p?.protocol && p.protocol !== 'unknown')
      lines.push(t('browser.forwardsPanel.details.protocol', { protocol: t(`browser.proto.${p.protocol}`) }));
    if (row.forward?.label) lines.push(t('browser.forwardsPanel.details.label', { label: row.forward.label }));
    return lines.join('\n');
  };

  // ---- Menus ----

  const menuOf = (row: PortRow): MenuEntry[] => {
    const f = row.forward;
    const address = localAddress(row);
    const editable = canStop(row);
    return [
      ...(canPane(row) ? [{ label: t('browser.forwardsPanel.openBrowser'), icon: <Globe />, run: () => void open(row, false) }] : []),
      ...(canExternal(row)
        ? [{ label: t('browser.forwardsPanel.openOsBrowser'), icon: <ExternalLink />, run: () => void open(row, true) }]
        : []),
      'sep',
      ...(canForward(row)
        ? [
            {
              label: t(row.failure || row.saved ? 'browser.forwardsPanel.retry' : 'browser.forwardsPanel.forward'),
              icon: <Play />,
              run: () => void forward(row),
            },
          ]
        : []),
      ...(editable && f?.mode === 'auto'
        ? [{ label: t('browser.forwardsPanel.keep'), run: () => void change(row, { mode: 'manual' }) }]
        : []),
      ...(editable ? [{ label: t('browser.forwardsPanel.changeLocal'), run: () => setDialog({ forward: f }) }] : []),
      ...(canRemove(row)
        ? [{ label: t('browser.forwardsPanel.changeLocal'), run: () => setDialog({ forward: { ...row.saved!, connections: 0 } }) }]
        : []),
      ...(editable ? [{ label: t('browser.forwardsPanel.rename'), run: () => setRenaming(row.id) }] : []),
      ...(editable && f?.label ? [{ label: t('browser.forwardsPanel.clearLabel'), run: () => void change(row, { label: null }) }] : []),
      'sep',
      ...(address ? [{ label: t('browser.forwardsPanel.copyAddress'), run: () => copy(address) }] : []),
      ...(address && openable(row)
        ? [{ label: t('browser.forwardsPanel.copyUrl'), run: () => copy(`${schemeOf(row)}://${address}/`) }]
        : []),
      { label: t('browser.forwardsPanel.copyDetails'), run: () => copy(detailsOf(row)) },
      'sep',
      ...(canStop(row) ? [{ label: t('browser.forwardsPanel.stop'), icon: <Square />, run: () => void stop([row]) }] : []),
      ...(row.failure && !f ? [{ label: t('browser.forwardsPanel.dismiss'), run: () => noteFailure(row.id, undefined) }] : []),
      ...(canRemove(row) ? [{ label: t('browser.forwardsPanel.remove'), icon: <X />, run: () => void remove([row]) }] : []),
      ...(canStopProcess(row)
        ? [
            {
              label: t('browser.forwardsPanel.stopProcessNamed', { process: row.listening?.process ?? String(row.listening?.pid) }),
              danger: true,
              run: () => void stopProcess(row),
            },
          ]
        : []),
    ];
  };

  /** The menu of several rows: each action names how many rows it takes. */
  const batchMenuOf = (rows: PortRow[]): MenuEntry[] => {
    const stoppable = rows.filter(canStop);
    const startable = rows.filter(canForward);
    const addresses = rows.map(localAddress).filter((a): a is string => !!a);
    return [
      ...(startable.length
        ? [{ label: t('browser.forwardsPanel.forwardN', { n: startable.length }), icon: <Play />, run: () => void forwardAll(startable) }]
        : []),
      ...(stoppable.length
        ? [{ label: t('browser.forwardsPanel.stopN', { n: stoppable.length }), icon: <Square />, run: () => void stop(stoppable) }]
        : []),
      'sep',
      ...(addresses.length
        ? [{ label: t('browser.forwardsPanel.copyAddressN', { n: addresses.length }), run: () => copy(addresses.join('\n')) }]
        : []),
      { label: t('browser.forwardsPanel.copyDetailsN', { n: rows.length }), run: () => copy(rows.map(detailsOf).join('\n\n')) },
    ];
  };

  // A right click on one of several rows selected acts on all of them; on
  // any other row, on that row.
  const onRowMenu = (e: ReactMouseEvent, row: PortRow) => {
    if ((e.target as Element).closest('input')) return;
    const rows = selection
      .menu(row.id)
      .map((id) => byId.get(id))
      .filter((r): r is PortRow => !!r);
    openMenu(e, rows.length > 1 ? batchMenuOf(rows) : menuOf(row));
  };

  // ---- Drawing ----

  const firstRead = !!machineId && machineReady && !localDetectedHidden && !scans[machineId];
  const showLoading = useDelayed(firstRead && total === 0);
  const scanError = machineId ? scans[machineId]?.error : undefined;
  const openMod = isMac ? '⌘' : 'Ctrl';
  const localDetectedVisible = localMachine && machineReady && (localDetectedHidden || !scans[machineId!]);
  const visibleGroups = groupOrder.filter((g) => groups[g].length > 0 || (g === 'detected' && localDetectedVisible));

  const groupTitle = (g: PortGroupId): string => {
    if (g === 'forwarded') return t('browser.forwardsPanel.group.forwarded');
    if (g === 'other') return t('browser.forwardsPanel.group.other');
    return machine ? t('browser.portsListening', { machine: machine.label }) : t('browser.forwardsPanel.group.detected');
  };

  const selectedRows = selection.selected.map((id) => byId.get(id)).filter((r): r is PortRow => !!r);
  const stoppable = selectedRows.filter(canStop);
  const startable = selectedRows.filter(canForward);

  const addButton = !readOnly && forwardable.length > 0 && (
    <button type="button" className="sm" data-testid="ports-add" onClick={() => setDialog({})}>
      <Plus /> {t('browser.forwardsPanel.addTitle')}
    </button>
  );

  return (
    <div className="forwards-panel" data-testid="forwards-panel">
      <PanelActions>
        {!readOnly && forwardable.length > 0 && (
          <button
            type="button"
            className="icon sm"
            title={t('browser.forwardsPanel.addTitle')}
            aria-label={t('browser.forwardsPanel.addTitle')}
            onClick={() => setDialog({})}
          >
            <Plus />
          </button>
        )}
        <RefreshButton
          state={refreshing}
          onRefresh={() => void refresh()}
          updatedAt={machineId ? scans[machineId]?.at : undefined}
          note={machine && !machineReady ? t('browser.error.offline', { machine: machine.label }) : undefined}
        />
      </PanelActions>

      <div className="forwards-body">
        {available === false && (
          <div className="callout" data-testid="forwards-readonly">
            <Lock />
            <span>{t('browser.forwardsPanel.readOnly')}</span>
          </div>
        )}

        {selectedRows.length > 1 && (
          <SelectionBar count={selectedRows.length} onClear={selection.clear} className="ports-selection">
            {startable.length > 0 && (
              <button type="button" className="sm" onClick={() => void forwardAll(startable)}>
                {t('browser.forwardsPanel.forwardN', { n: startable.length })}
              </button>
            )}
            {stoppable.length > 0 && (
              <button type="button" className="sm" onClick={() => void stop(stoppable)}>
                {t('browser.forwardsPanel.stopN', { n: stoppable.length })}
              </button>
            )}
          </SelectionBar>
        )}

        {scanError && total > 0 && <ErrorState onRetry={() => void refresh()}>{scanError}</ErrorState>}

        {visibleGroups.length === 0 ? (
          showLoading ? (
            <LoadingState>{t('browser.portsLoading')}</LoadingState>
          ) : firstRead ? null : scanError ? (
            <ErrorState onRetry={() => void refresh()}>{scanError}</ErrorState>
          ) : (
            <EmptyState icon={<Network />} action={addButton || undefined}>
              {!machine
                ? t('browser.forwardsPanel.emptyNoMachine')
                : !machineReady
                  ? t('browser.forwardsPanel.emptyOffline', { machine: machine.label })
                  : t(addButton && forwardable.includes(machine) ? 'browser.forwardsPanel.empty' : 'browser.forwardsPanel.emptyLocal', {
                      machine: machine.label,
                    })}
            </EmptyState>
          )
        ) : (
          <div className="ports-groups" {...selection.listProps}>
            {visibleGroups.map((g) => {
              const folded = isCollapsed(g);
              const showCount = groups[g].length > 0 || (g === 'detected' && !!machineId && !!scans[machineId]);
              const showDetectedRefresh = g === 'detected' && !folded && !!machineId && machineReady;
              return (
                <section key={g} className="ports-group" data-group={g}>
                  <div style={showDetectedRefresh ? { display: 'flex', alignItems: 'center' } : undefined}>
                    <button
                      type="button"
                      className="ports-group-head"
                      style={showDetectedRefresh ? { flex: 1, minWidth: 0, width: 'auto' } : undefined}
                      aria-expanded={!folded}
                      onClick={() => setCollapsed((c) => ({ ...c, [g]: !folded }))}
                    >
                      {folded ? <ChevronRight aria-hidden /> : <ChevronDown aria-hidden />}
                      <span className="ellipsis">{groupTitle(g)}</span>
                      {showCount && <span className="ports-group-count">{groups[g].length}</span>}
                    </button>
                    {showDetectedRefresh && (
                      <button
                        type="button"
                        className="icon sm"
                        data-testid="ports-refresh-detected"
                        title={t('ui.refresh')}
                        aria-label={t('ui.refresh')}
                        disabled={refreshing.busy}
                        onClick={() => void refresh()}
                      >
                        {refreshing.busy ? <Spinner /> : <RefreshCw />}
                      </button>
                    )}
                  </div>
                  {!folded && groups[g].length > 0 && (
                    <List flush multiselectable label={groupTitle(g)}>
                      {groups[g].map((row) => (
                        <PortRowView
                          key={row.id}
                          row={row}
                          busy={!!busy[row.id]}
                          note={notes[row.id]}
                          pick={selection.rowProps(row.id)}
                          renaming={renaming === row.id}
                          onMenu={(e) => onRowMenu(e, row)}
                          machineReady={machines[row.m]?.status === 'ready'}
                          place={
                            g === 'other'
                              ? [row.hubId ? hubs.labels[row.hubId] : undefined, labelOf(row.m)].filter(Boolean).join(' · ')
                              : undefined
                          }
                          openMod={openMod}
                          onPrimary={primary(row)}
                          onOpen={canPane(row) || canExternal(row) ? (external) => void open(row, external || !canPane(row)) : undefined}
                          openOutside={!canPane(row)}
                          onForward={canForward(row) ? () => void forward(row) : undefined}
                          onStop={canStop(row) ? () => void stop([row]) : undefined}
                          onRename={canStop(row) ? () => setRenaming(row.id) : undefined}
                          rename={(label) => rename(row, label)}
                          onRenameDone={() => setRenaming(undefined)}
                          savedText={row.saved && !row.forward && row.saved.error ? unrestoredText(row.saved, labelOf(row.m)) : undefined}
                          onRemove={canRemove(row) ? () => void remove([row]) : undefined}
                          onDismiss={() => {
                            noteFailure(row.id, undefined);
                            setNote(row.id, undefined);
                          }}
                        />
                      ))}
                    </List>
                  )}
                </section>
              );
            })}
          </div>
        )}
      </div>

      {dialog && (
        <ForwardDialog
          machines={forwardable}
          machine={forwardable.some((m) => m.id === machineId) ? machineId! : (forwardable[0]?.id ?? '')}
          forward={dialog.forward}
          submit={async (m, port, c) => {
            if (dialog.forward && Object.keys(c).length === 0) return;
            const f = await browserApi.set(m, port, c);
            // The port is granted only once the hub made the forward.
            if (!dialog.forward) grantForward(m, port);
            noteForward(f);
            noteFailure(rowId(m, port), undefined);
            noteStopped(rowId(m, port), undefined);
          }}
          onDone={() => setDialog(undefined)}
        />
      )}
    </div>
  );
}

/** One port: its number and its label (or its program), its state, where
 * it answers here, and under it what the user should know of it: why it is
 * on another port number here, or why it failed, with Retry. */
function PortRowView({
  row,
  busy,
  note,
  pick,
  renaming,
  machineReady,
  place,
  openMod,
  onPrimary,
  onOpen,
  openOutside,
  onForward,
  onStop,
  onRename,
  rename,
  onRenameDone,
  onMenu,
  savedText,
  onRemove,
  onDismiss,
}: {
  row: PortRow;
  busy: boolean;
  note?: string;
  /** The row in the list's selection (ui/useSelection.ts rowProps). */
  pick: RowSelection;
  renaming: boolean;
  machineReady: boolean;
  /** Whose port it is, for a row of another machine or Hub. */
  place?: string;
  openMod: string;
  onPrimary?: () => void;
  onOpen?: (external: boolean) => void;
  /** Open leads only to the system browser (no pane can show the port). */
  openOutside?: boolean;
  onForward?: () => void;
  onStop?: () => void;
  onRename?: () => void;
  rename(label: string): Promise<void>;
  onRenameDone(): void;
  onMenu(e: ReactMouseEvent): void;
  /** Why a kept forward was not made again; none before its first try ended. */
  savedText?: string;
  /** Forgets a kept forward that is not made. */
  onRemove?: () => void;
  onDismiss(): void;
}) {
  const f = row.forward;
  const p = row.listening;
  const spinning = useDelayed(busy);
  const state = portStatus(row, { busy, machineReady });
  const address = localAddress(row);
  const remap = f ? remapOf(f) : undefined;
  const kept = !f ? row.saved : undefined;
  const name = f?.label ?? kept?.label ?? p?.process;
  const meta = [
    place,
    address,
    kept ? t('browser.forwardsPanel.savedLocal', { local: kept.local }) : undefined,
    f?.label && p?.process ? p.process : undefined,
    p?.pid ? t('browser.forwardsPanel.pid', { pid: p.pid }) : undefined,
    p?.protocol && p.protocol !== 'unknown' ? t(`browser.proto.${p.protocol}`) : undefined,
    f?.mode === 'auto' ? t('browser.forwardsPanel.modeAuto') : undefined,
    f && f.connections > 0 ? t('browser.forwardsPanel.connections', { n: f.connections }) : undefined,
  ].filter(Boolean);
  const failed = kept ? savedText : row.failure && !f ? row.failure.text : undefined;

  return (
    <>
      <ListRow
        {...pick}
        onContextMenu={onMenu}
        data-testid={`port-row-${row.m}-${row.port}`}
        data-state={state.status}
        className="ports-row"
        hoverActions
        onOpen={onPrimary}
        openProps={{ disabled: busy }}
        editor={
          renaming ? (
            <span className="ports-rename">
              <span className="ports-port">{row.port}</span>
              <InlineRename
                value={f?.label ?? ''}
                className="ports-rename-input"
                label={t('browser.forwardsPanel.rename')}
                maxLength={64}
                empty="cancel"
                unchanged="cancel"
                commit={rename}
                onDone={onRenameDone}
              />
            </span>
          ) : undefined
        }
        title={
          <>
            <span className="ports-port">{row.port}</span>
            {name && (
              <span
                className={`ports-name${f?.label ? '' : ' dim'}`}
                data-testid="port-name"
                title={onRename ? t('browser.forwardsPanel.renameHint') : undefined}
                // The label is not the row's button (a double click would
                // open the page twice): a click with a modifier selects, a
                // double click renames.
                onClick={
                  onRename
                    ? (e) => {
                        pick.onPick(e);
                        e.stopPropagation();
                      }
                    : undefined
                }
                onDoubleClick={
                  onRename
                    ? (e) => {
                        e.stopPropagation();
                        if (renameClick(e)) onRename();
                      }
                    : undefined
                }
              >
                {name}
              </span>
            )}
          </>
        }
        badge={
          <StatusBadge status={state.status} className="ports-state">
            {spinning && <Spinner />}
            {t(state.label)}
          </StatusBadge>
        }
        meta={meta.length ? meta.join(' · ') : undefined}
        actions={
          <>
            {onOpen && (
              <button
                type="button"
                className="icon sm"
                title={openOutside ? t('browser.forwardsPanel.openOsBrowser') : t('browser.forwardsPanel.openHint', { mod: openMod })}
                aria-label={t(openOutside ? 'browser.forwardsPanel.openOsBrowser' : 'browser.forwardsPanel.openBrowser')}
                disabled={busy}
                onClick={(e) => onOpen(isMac ? e.metaKey : e.ctrlKey)}
              >
                <Globe />
              </button>
            )}
            {onForward && (
              <button
                type="button"
                className="icon sm"
                title={t('browser.forwardsPanel.forward')}
                aria-label={t('browser.forwardsPanel.forward')}
                disabled={busy}
                onClick={onForward}
              >
                <Play />
              </button>
            )}
            {onStop && (
              <button
                type="button"
                className="icon sm"
                title={t('browser.forwardsPanel.stop')}
                aria-label={t('browser.forwardsPanel.stop')}
                disabled={busy}
                onClick={onStop}
              >
                <Square />
              </button>
            )}
            {address && <CopyButton text={address} label={t('browser.forwardsPanel.copyAddress')} />}
          </>
        }
      />
      {remap && !failed && (
        <div className="ports-row-note muted" data-testid="port-remap">
          {t(remap === 'privileged' ? 'browser.forwardsPanel.remapPrivileged' : 'browser.forwardsPanel.remapInUse', {
            port: row.port,
            local: f!.local,
          })}
        </div>
      )}
      {(failed || note) && (
        <div
          className={`ports-row-note callout${kept?.retrying ? '' : ' error'}`}
          role={kept?.retrying ? 'status' : 'alert'}
          data-testid="port-error"
        >
          <span className="ports-row-note-text">{failed ?? note}</span>
          {failed && onForward && (
            <button type="button" className="sm" disabled={busy} onClick={onForward}>
              {t('browser.forwardsPanel.retry')}
            </button>
          )}
          {kept ? (
            onRemove && (
              <button type="button" className="sm" disabled={busy} onClick={onRemove}>
                {t('browser.forwardsPanel.remove')}
              </button>
            )
          ) : (
            <button
              type="button"
              className="icon sm"
              title={t('browser.forwardsPanel.dismiss')}
              aria-label={t('browser.forwardsPanel.dismiss')}
              onClick={onDismiss}
            >
              <X />
            </button>
          )}
        </div>
      )}
    </>
  );
}
