import { isTag, useWindow } from '@workspace/ui/window';
// The Port Forwards panel (`browser.forwards`,
// docs/features/32-browser-and-ports.md), in two groups that do two things:
// Forwarded lists every forward of this window's Hubs (and of the other
// Hubs the desktop app knows), each row naming its machine, whatever
// machine the panel shows, with those that could not be made (why, Retry);
// Listening lists the other ports the programs of one machine listen on,
// read from the machine, with the program and its process. That machine is
// chosen in Listening's head (the kit's scope selector: it follows the
// pane's machine, or is pinned to one, each panel instance its own), and
// in the "⋯" for the keyboard. Each group's head says when its ports were
// read; Refresh is in the "⋯" and the empty space's menu.
//
// A row is its port, its label or program, a state (ports.ts portStatus) and
// where it answers on this computer. A press opens it in a browser pane (a
// port that is no web server is forwarded instead); its actions, under the
// pointer and in its menu: Open (with ⌘/Ctrl in the system browser),
// Forward or Stop forwarding, Disable for a kept one, Copy address. A double
// click on the label renames it in place. Stopping a forward asks nothing:
// forwarding the port again gives back its local port, label and mode.
// Ending the program on the machine asks first.
//
// Forwarding a port by its number is a new row at the top of the list (the
// machine, the port there, the port here, a label; the machine is
// Listening's unless another is chosen), and Edit… changes a forward's
// local port and label in its own row: forms of a few fields that destroy
// nothing, so no dialog (docs/features/52-ui-components.md). Each field says
// what is wrong as it is typed; the hub's refusal of a local port that is
// taken comes back to that field with the next port no forward holds.
//
// The forwards kept until stopped come back after a restart: the hub (the
// desktop app, in remote Hub mode) keeps them. One it could not make again
// is a row of Forwarded with why, the local port it had, Retry (on that
// port), Edit… and Remove, which forgets it. Disabling one ends it and keeps
// it, a row of Forwarded with the local port it had, Enable (on that port,
// once: why not stays in the row) and Remove.
//
// Rows are selected together as in every list of the kit (⌘/Ctrl, Shift, a
// band, the header's Select), across both groups, and stopped, disabled or
// forwarded together from the selection bar or the menu of one of them.
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import { Check, ExternalLink, Globe, Lock, Network, Pause, Pencil, Play, Plus, RefreshCw, Square, X } from 'lucide-react';
import type { MenuEntry } from '@workspace/ui/contextMenu';
import { commandItem, commandsFor } from '@host/commands';
import { MachineScope } from '@host/machineScope';
import { confirmDialog } from '@workspace/ui/dialogState';
import { host, hostCaps } from '@host/desktop';
import { hasMessage, t, type MessageKey } from '@host/i18n';
import { isMac } from '@workspace/input/keys';
import { apiErrorText } from '@host/http';
import type { MachineState } from '@host/machine';
import { isPageVisible, onVisibilityChange, startVisiblePolling, useMinuteClock } from '@workspace/ui/scheduler';
import type { ObjectRef } from '@workspace/ui/objects';
import { usePanelScope } from '@host/panelScope';
import { useStore } from '@host/windowState';
import { useTerms } from '@host/terminals';
import {
  ago,
  CopyButton,
  Dropdown,
  EmptyState,
  IconButton,
  InlineForm,
  InlineRename,
  NoticeBar,
  registerFieldErrors,
  renameClick,
  RowContent,
  Spinner,
  StatusBadge,
  Tooltip,
  Tree,
  undoToast,
  useAsyncAction,
  usePanelHeader,
  useSelectionMode,
  validators,
  type CollectionTargets,
  type DisabledReason,
  type DropdownItem,
  type InlineFormField,
  type SelectionStore,
  type TreeChildren,
  type Validator,
} from '@workspace/ui';
import {
  applyRemoteForwardsEvent,
  browserApi,
  BrowserError,
  errorText,
  requestForward,
  isRemote,
  loadForwards,
  noteForward,
  onListeningChanged,
  openBrowserTab,
  useForwards,
  type Forward,
  type ForwardChangeInput,
  type Unrestored,
} from './api';
import { transitionForward, unloadForward } from './frames';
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
import { FORWARDS_PANEL } from './view';
import './browser.css';

/** How often the machine's listening ports are read while the panel shows. */
export const PORTS_POLL_MS = 10_000;
/** Debounce delay after a terminal foreground/status transition before re-scanning listening ports. */
export const PORTS_TERM_DEBOUNCE_MS = 250;

/** Where the forward forms' failures are mapped to their fields
 * (registerFieldErrors' scope). */
export const FORWARD_FORM = 'browser.forwards';
/** The longest label the forms take (the hub cuts longer ones). */
const LABEL_MAX = 64;
/** A local port the user may name: the system's are below. */
const LOCAL_MIN = 1024;

/** The first port after `from` (from LOCAL_MIN on) that no forward of this
 * computer holds; none past the last port. */
export function nextFreeLocal(from: number, held: ReadonlySet<number>): number | undefined {
  for (let p = Math.max(LOCAL_MIN, from + 1); p <= 65535; p++) if (!held.has(p)) return p;
  return undefined;
}

// The hub refuses a local port that is taken (409 port_in_use, only for a
// port named): said on that field, with the next one no forward holds as
// the fix. Nothing guarantees no other program holds it; the hub says so
// again if one does.
registerFieldErrors(
  'port_in_use',
  ({ values }) => {
    const local = Number(values.local?.trim());
    if (!values.local?.trim() || !Number.isInteger(local)) return { message: t('browser.error.port_in_use', { port: values.port ?? '' }) };
    const held = new Set(useForwards.getState().forwards.map((f) => f.local));
    const next = nextFreeLocal(local, held);
    return {
      field: 'local',
      message: t('browser.error.port_in_use', { port: local }),
      ...(next !== undefined
        ? { fix: { label: t('browser.forwardsPanel.useLocal', { port: next }), values: { local: String(next) } } }
        : {}),
    };
  },
  FORWARD_FORM,
);

/** A local port as typed: empty, or LOCAL_MIN to 65535. */
const validLocal: Validator = validators.number({ min: LOCAL_MIN, max: 65535, integer: true });
const validLabel: Validator = (v) => (v.trim().length > LABEL_MAX ? t('browser.forwardsPanel.labelTooLong', { n: LABEL_MAX }) : undefined);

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
/** What forwarding a row's port is called: Enable for a disabled forward,
 * Retry after a failure or for a kept one not made, else Forward. */
function forwardLabel(row: PortRow): MessageKey {
  if (row.disabled) return 'browser.forwardsPanel.enable';
  return row.failure || row.saved ? 'browser.forwardsPanel.retry' : 'browser.forwardsPanel.forward';
}

function unrestoredText(u: Unrestored, machine: string): string {
  const key = `browser.forwardsPanel.unrestored.${u.error}`;
  return t((hasMessage(key) ? key : 'browser.forwardsPanel.unrestored.other') as MessageKey, { machine, local: u.local, port: u.port });
}

/** A row of the list: a group's head, a port, or what a group without
 * ports says in their place (why, or that there are none). Heads and notes
 * are no objects of their own: never selected. */
type PortItem =
  | { kind: 'group'; group: PortGroupId }
  | { kind: 'port'; row: PortRow }
  | { kind: 'note'; group: PortGroupId; text: string; error?: boolean };

const groupKey = (g: PortGroupId) => `group:${g}`;
const itemKey = (i: PortItem) => (i.kind === 'group' ? groupKey(i.group) : i.kind === 'note' ? `note:${i.group}` : i.row.id);
const portsOf = (items: readonly PortItem[]): PortRow[] => items.flatMap((i) => (i.kind === 'port' ? [i.row] : []));
const GROUP_ITEMS: Record<PortGroupId, PortItem> = {
  forwarded: { kind: 'group', group: 'forwarded' },
  detected: { kind: 'group', group: 'detected' },
};

/** The menu items of the commands that act on these objects, after a line. */
function objectCommands(refs: readonly ObjectRef[]): MenuEntry[] {
  const ids = refs.length ? commandsFor(refs) : [];
  return ids.length ? ['sep', ...ids.map((id) => commandItem(id, refs))] : [];
}

export function ForwardsPanel() {
  const window = useWindow();

  // The Listening group's machine: the pane's, or one it is pinned to.
  const scope = usePanelScope(FORWARDS_PANEL);
  const machineId = scope.m;
  const machines = useStore((s) => s.machines);
  const order = useStore((s) => s.order);

  const forwards = useForwards((s) => s.forwards);
  const unrestored = useForwards((s) => s.unrestored);
  const disabled = useForwards((s) => s.disabled);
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
  /** The row whose forward is being changed in place. */
  const [editing, setEditing] = useState<string | undefined>();
  /** The new row is open, its machine, and what is typed in it. */
  const [adding, setAdding] = useState(false);
  const [addM, setAddM] = useState<string | undefined>();
  const [draft, setDraft] = useState<Readonly<Record<string, string>>>({});
  const [selection, setSelection] = useState<SelectionStore['value']>({ selection: [] });
  const mode = useSelectionMode();
  const timers = useRef(new Set<number>());
  /** The port the last form sent, for its failure's words. */
  const sentPort = useRef<number | undefined>(undefined);

  const machine = machineId ? machines[machineId] : undefined;
  const machineReady = machine?.status === 'ready';
  const readOnly = available === false;
  const labelOf = useCallback((m: string) => machines[m]?.label ?? m, [machines]);

  // On a remote Hub every machine's ports need a forward, its own host's
  // included; else only an ssh machine's.
  const forwardable = (m: MachineState | undefined) => !!m && (remoteMode || m.kind === 'ssh');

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
  // This computer's ports are read only once their group is unfolded.
  const isCollapsed = (g: PortGroupId) => collapsed[g] ?? (g === 'detected' && localMachine);
  const localDetectedHidden = localMachine && isCollapsed('detected');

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

  // The Listening group's machine (when ready and its group is not folded
  // on the local machine) and the other ready machines that hold forwards,
  // read so a forward of a web server offers Open.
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
    () => portRows({ machineId, activeHubId: hubs.active, forwards, unrestored, disabled, scans, failures, remote: isRemote }),
    // machines and remoteMode: whether a machine needs a forward follows them.
    [machineId, hubs.active, forwards, unrestored, disabled, scans, failures, machines, remoteMode],
  );

  // ---- What a row can do ----

  /** A forward of another Hub than this window's: shown, not changed here. */
  const foreign = (row: PortRow) => !!row.hubId && !!hubs.active && row.hubId !== hubs.active;
  const canForward = (row: PortRow) => !readOnly && !foreign(row) && row.needsForward && !row.forward;
  const canStop = (row: PortRow) => !readOnly && !foreign(row) && !!row.forward;
  /** A kept forward that is not made, disabled or not: forgotten, not stopped. */
  const canRemove = (row: PortRow) => !readOnly && !foreign(row) && (!!row.saved || !!row.disabled) && !row.forward;
  /** A kept forward, made or not, that is not disabled. */
  const canDisable = (row: PortRow) => !readOnly && !foreign(row) && (row.forward ? row.forward.mode === 'manual' : !!row.saved);
  /** Its local port and label change in place: a forward, or a kept one
   * that is not disabled (a change would enable it). */
  const canEdit = (row: PortRow) => canStop(row) || (canRemove(row) && !row.disabled);
  const canPane = (row: PortRow) => openable(row) && !foreign(row) && (!!row.forward || !row.needsForward || available !== false);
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
    if (row.saved || row.disabled) return restore(row);
    const had = usePorts.getState().stopped[row.id];
    const first: ForwardChangeInput = {
      mode: mode ?? had?.mode ?? 'manual',
      ...(had?.label ? { label: had.label } : {}),
      ...(had && had.local !== row.port && had.local >= LOCAL_MIN ? { local: had.local } : {}),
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
      requestForward(row.m, row.port);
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

  /** Retry of a kept forward that was not made again, or enabling a
   * disabled one: as the hub keeps it, so on the local port it had and no
   * other. Why not stays in its row: the hub's list gives it for a kept one;
   * a disabled one stays disabled, with why. */
  const restore = async (row: PortRow): Promise<Forward | undefined> => {
    setBusyId(row.id, true);
    setNote(row.id, undefined);
    try {
      const f = await browserApi.set(row.m, row.port, {});
      requestForward(row.m, row.port);
      noteForward(f);
      return f;
    } catch (e) {
      if (row.disabled) setNote(row.id, errorText(e, labelOf(row.m), row.port));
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

  /** Stops forwards, asking nothing: what each had is kept for Forward, and
   * those whose rows go away come back with Undo. */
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
        transitionForward(f.m, f.port, 'stopped');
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
    setSelection({ selection: [] });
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
              ...(f.local !== f.port && f.local >= LOCAL_MIN ? { local: f.local } : {}),
            });
            requestForward(f.m, f.port);
            noteForward(restored);
            noteStopped(row.id, undefined);
          }),
        );
        await loadForwards();
      });
    }
  };

  /** Disables kept forwards, asking nothing: each ends and stays listed,
   * disabled, until enabled. */
  const disable = async (rows: PortRow[]) => {
    const targets = rows.filter((r) => canDisable(r) && !busy[r.id]);
    if (!targets.length) return;
    for (const r of targets) setBusyId(r.id, true);
    await Promise.all(
      targets.map(async (r) => {
        setNote(r.id, undefined);
        transitionForward(r.m, r.port, 'stopped');
        try {
          await browserApi.disable(r.m, r.port);
        } catch (e) {
          setNote(r.id, errorText(e, labelOf(r.m), r.port));
        } finally {
          unloadForward(r.m, r.port);
        }
      }),
    );
    await loadForwards();
    for (const r of targets) setBusyId(r.id, false);
    setSelection({ selection: [] });
  };

  const forwardAll = async (rows: PortRow[]) => {
    await Promise.all(rows.filter(canForward).map((r) => forward(r)));
    setSelection({ selection: [] });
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
    // A kept forward that is not made: a press tries it again, or enables it.
    if ((row.saved || row.disabled) && !row.forward) return canForward(row) ? () => void forward(row) : undefined;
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

  // ---- The forms: a new row, and a row changed in place ----

  /** The machines a port is forwarded from by its number: those whose
   * ports are reached here only through a forward. */
  const forwardables = order.filter((id) => forwardable(machines[id]));
  /** Why no port can be forwarded by its number, if none can. */
  const addReason: DisabledReason | undefined = forwardables.length
    ? undefined
    : { text: machine ? t('browser.forwardsPanel.addLocal', { machine: machine.label }) : t('browser.forwardsPanel.emptyNoMachine') };
  const canAdd = !readOnly && !addReason;
  const startAdding = () => {
    if (!canAdd) return;
    mode.set(false);
    setEditing(undefined);
    setDraft({});
    // Listening's machine, else the first connected one that needs a forward.
    setAddM(
      machineId && forwardables.includes(machineId)
        ? machineId
        : (forwardables.find((id) => machines[id]?.status === 'ready') ?? forwardables[0]),
    );
    setAdding(true);
  };
  const stopAdding = () => {
    setAdding(false);
    setDraft({});
  };

  const addForward = async (v: Record<string, string>) => {
    const m = addM;
    if (!m) return;
    const port = Number(v.port!.trim());
    const local = v.local?.trim() ? Number(v.local.trim()) : undefined;
    const label = v.label?.trim() ?? '';
    sentPort.current = local ?? port;
    const f = await browserApi.set(m, port, {
      mode: 'manual',
      ...(local !== undefined ? { local } : {}),
      ...(label ? { label } : {}),
    });
    requestForward(m, port);
    noteForward(f);
    noteFailure(rowId(m, port), undefined);
    noteStopped(rowId(m, port), undefined);
    stopAdding();
  };

  const editForward = async (row: PortRow, v: Record<string, string>) => {
    const had = row.forward ?? row.saved;
    if (!had) return setEditing(undefined);
    const local = Number(v.local!.trim());
    const label = v.label?.trim() ?? '';
    const c: ForwardChangeInput = {
      ...(local !== had.local ? { local } : {}),
      ...(label !== (had.label ?? '') ? { label: label || null } : {}),
    };
    if (Object.keys(c).length) {
      sentPort.current = local;
      noteForward(await browserApi.set(row.m, row.port, c));
      noteFailure(row.id, undefined);
      noteStopped(row.id, undefined);
      setNote(row.id, undefined);
    }
    setEditing(undefined);
  };

  const privileged = (() => {
    const port = Number(draft.port?.trim());
    return Number.isInteger(port) && port >= 1 && port < LOCAL_MIN && !draft.local?.trim() ? port : undefined;
  })();
  const newFields: InlineFormField[] = [
    {
      name: 'port',
      label: t('browser.forwardsPanel.remotePort'),
      placeholder: t('browser.forwardsPanel.portShort'),
      required: true,
      type: 'number',
      validate: validators.port(),
    },
    {
      name: 'local',
      label: t('browser.forwardsPanel.localPort'),
      placeholder: t('browser.forwardsPanel.localShort'),
      type: 'number',
      validate: validLocal,
      description:
        privileged !== undefined ? (
          <span data-testid="forward-privileged">
            {t('browser.forwardsPanel.privilegedHint', { port: privileged, local: privileged + 10_000 })}
          </span>
        ) : undefined,
    },
    {
      name: 'label',
      label: t('browser.forwardsPanel.label'),
      placeholder: t('browser.forwardsPanel.labelShort'),
      grow: true,
      validate: validLabel,
    },
  ];
  /** A form's failure, in the words of the machine it was about. */
  const formError = (m: string | undefined) => (e: unknown) => errorText(e, m ? labelOf(m) : '', sentPort.current);

  const addMachine = addM ? machines[addM] : undefined;
  const machineItems = (): DropdownItem[] =>
    forwardables.flatMap((id) => {
      const x = machines[id];
      return x ? [{ value: x.id, label: x.label, description: t(`machine.${x.status}` as MessageKey), keywords: x.id }] : [];
    });
  const newRow =
    adding && addMachine ? (
      <div
        className="ports-new"
        data-testid="ports-new"
        // Escape on the machine's button closes the row, as in its fields.
        onKeyDown={(e) => {
          if (e.key !== 'Escape' || e.defaultPrevented || isTag(e.target, 'input')) return;
          e.preventDefault();
          e.stopPropagation();
          stopAdding();
        }}
      >
        <Dropdown<string>
          className="ports-new-machine"
          items={machineItems()}
          value={addMachine.id}
          onChange={setAddM}
          label={t('browser.forwardsPanel.machine')}
          aria-label={t('browser.forwardsPanel.machine')}
          data-testid="ports-new-machine"
        />
        <InlineForm
          key="new"
          className="ports-form"
          label={t('browser.forwardsPanel.addNamed', { machine: addMachine.label })}
          layout="row"
          actions="icons"
          autoFocus
          fields={newFields}
          submitLabel={t('browser.forwardsPanel.add')}
          errorScope={FORWARD_FORM}
          errorText={formError(addMachine.id)}
          onChange={setDraft}
          onSubmit={addForward}
          onCancel={stopAdding}
        />
      </div>
    ) : undefined;

  // ---- Menus ----

  const startEditing = (row: PortRow) => {
    setAdding(false);
    setRenaming(undefined);
    setEditing(row.id);
  };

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
              label: t(forwardLabel(row)),
              icon: <Play />,
              run: () => void forward(row),
            },
          ]
        : []),
      ...(editable && f?.mode === 'auto'
        ? [{ label: t('browser.forwardsPanel.keep'), run: () => void change(row, { mode: 'manual' }) }]
        : []),
      ...(canEdit(row) ? [{ label: t('browser.forwardsPanel.edit'), icon: <Pencil />, run: () => startEditing(row) }] : []),
      ...(editable ? [{ label: t('browser.forwardsPanel.rename'), hint: 'F2', run: () => setRenaming(row.id) }] : []),
      ...(editable && f?.label ? [{ label: t('browser.forwardsPanel.clearLabel'), run: () => void change(row, { label: null }) }] : []),
      'sep',
      ...(address ? [{ label: t('browser.forwardsPanel.copyAddress'), run: () => copy(address) }] : []),
      ...(address && openable(row)
        ? [{ label: t('browser.forwardsPanel.copyUrl'), run: () => copy(`${schemeOf(row)}://${address}/`) }]
        : []),
      { label: t('browser.forwardsPanel.copyDetails'), run: () => copy(detailsOf(row)) },
      'sep',
      ...(canDisable(row) ? [{ label: t('browser.forwardsPanel.disable'), icon: <Pause />, run: () => void disable([row]) }] : []),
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
    const disableable = rows.filter(canDisable);
    const addresses = rows.map(localAddress).filter((a): a is string => !!a);
    return [
      ...(startable.length
        ? [{ label: t('browser.forwardsPanel.forwardN', { n: startable.length }), icon: <Play />, run: () => void forwardAll(startable) }]
        : []),
      ...(disableable.length
        ? [{ label: t('browser.forwardsPanel.disableN', { n: disableable.length }), icon: <Pause />, run: () => void disable(disableable) }]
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

  /** Listening's machine, from the keyboard (its head's selector is a
   * control of a tree row, which the arrows do not reach): follow the
   * pane, or one of the machines. */
  const listenOn = (): MenuEntry[] =>
    order.length
      ? [
          'sep',
          {
            label: t('browser.forwardsPanel.listenOn'),
            submenu: [
              {
                label: t('ui.scope.follow'),
                hint: scope.followed.m ? labelOf(scope.followed.m) : undefined,
                icon: scope.following ? <Check /> : undefined,
                run: () => scope.pin(undefined),
              },
              'sep',
              ...order.flatMap((id): MenuEntry[] =>
                machines[id]
                  ? [
                      {
                        label: machines[id].label,
                        icon: !scope.following && scope.m === id ? <Check /> : undefined,
                        run: () => scope.pin({ m: id }),
                      },
                    ]
                  : [],
              ),
            ],
          },
        ]
      : [];

  /** The empty space's menu, the header's "⋯" too: forward a port, read
   * the ports again, choose Listening's machine. */
  const blankMenu = (): MenuEntry[] => [
    ...(readOnly
      ? []
      : [{ label: t('browser.forwardsPanel.addTitle'), icon: <Plus />, disabled: !canAdd, disabledReason: addReason, run: startAdding }]),
    {
      label: t('ui.refresh'),
      icon: <RefreshCw />,
      disabled: refreshing.busy,
      disabledReason: refreshing.busy ? 'running' : undefined,
      run: () => void refresh(),
    },
    ...listenOn(),
  ];

  const rowMenu = ({ items, refs }: CollectionTargets<PortItem>): MenuEntry[] => {
    const rows = portsOf(items);
    if (!rows.length) return blankMenu();
    const portRefs = refs.filter((r) => r.kind === 'port');
    return [...(rows.length > 1 ? batchMenuOf(rows) : menuOf(rows[0]!)), ...objectCommands(portRefs)];
  };

  usePanelHeader({
    onNew: readOnly ? undefined : startAdding,
    newLabel: t('browser.forwardsPanel.addTitle'),
    newDisabledReason: addReason,
    selection: mode,
    menu: blankMenu,
  });

  // ---- Drawing ----

  const firstRead = !!machineId && machineReady && !localDetectedHidden && !scans[machineId];
  const scanError = machineId ? scans[machineId]?.error : undefined;
  const openMod = isMac ? '⌘' : 'Ctrl';
  // Listening shows while there is a machine to choose, its head holding
  // the choice; Forwarded while it has forwards or Listening shows.
  const showDetected = order.length > 0;
  const visibleGroups = PORT_GROUPS.filter((g) => (g === 'detected' ? showDetected : groups.forwarded.length > 0 || showDetected));

  /** The machines whose programs the forwarded rows name: this Hub's that
   * are read (connected). */
  const forwardRead = [
    ...new Set(
      groups.forwarded
        .filter((r) => !foreign(r) && machines[r.m]?.status === 'ready' && (r.m !== machineId || activeTarget === machineId))
        .map((r) => r.m),
    ),
  ];
  /** When a group's ports were last read: Listening's machine's, or the
   * oldest of the forwards' machines'. */
  const readAt = (g: PortGroupId): number | undefined => {
    if (g === 'detected') return machineId && !localDetectedHidden ? scans[machineId]?.at : undefined;
    const ats = forwardRead.map((m) => scans[m]?.at);
    return ats.length && ats.every((a) => a !== undefined) ? Math.min(...(ats as number[])) : undefined;
  };
  const now = useMinuteClock(
    visibleGroups.some((g) => readAt(g) !== undefined),
    30_000,
  );

  const groupTitle = (g: PortGroupId): string =>
    t(g === 'forwarded' ? 'browser.forwardsPanel.group.forwarded' : 'browser.forwardsPanel.group.detected');

  /** What a group without ports says in their place; 'loading' while
   * Listening's machine is first read. */
  const noteOf = (g: PortGroupId): PortItem | 'loading' => {
    const note = (text: string, error?: boolean): PortItem => ({ kind: 'note', group: g, text, error });
    if (g === 'forwarded') return note(t('browser.forwardsPanel.noneForwarded'));
    if (!machine) return note(t('browser.forwardsPanel.emptyNoMachine'));
    if (!machineReady) return note(t('browser.forwardsPanel.emptyOffline', { machine: machine.label }));
    if (scanError) return note(scanError, true);
    if (!scans[machine.id]?.at) return 'loading';
    return note(t('browser.forwardsPanel.noneListening', { machine: machine.label }));
  };

  const items = visibleGroups.map((g) => GROUP_ITEMS[g]);
  const childrenOf = (item: PortItem): TreeChildren<PortItem> => {
    if (item.kind !== 'group') return undefined;
    const rows = groups[item.group];
    if (rows.length) return rows.map((row): PortItem => ({ kind: 'port', row }));
    const note = noteOf(item.group);
    return note === 'loading' ? note : [note];
  };
  const expanded = new Set(visibleGroups.filter((g) => !isCollapsed(g)).map(groupKey));

  /** Whose port a forward is: its machine, and another Hub's name. */
  const placeOf = (row: PortRow) =>
    row.group === 'forwarded'
      ? [foreign(row) ? (hubs.labels[row.hubId!] ?? row.hubId) : undefined, labelOf(row.m)].filter(Boolean).join(' · ')
      : undefined;

  return (
    <div className="forwards-panel" data-testid="forwards-panel">
      {available === false && <NoticeBar icon={Lock} text={t('browser.forwardsPanel.readOnly')} data-testid="forwards-readonly" />}
      {scanError && groups.detected.length > 0 && (
        <NoticeBar
          status="error"
          text={scanError}
          data-testid="ports-scan-error"
          actions={[{ label: t('ui.retry'), onPress: () => void refresh() }]}
        />
      )}
      <Tree<PortItem>
        label={t('browser.forwardsPanel.title')}
        className="ports-list"
        items={items}
        getKey={itemKey}
        textValue={(i) => (i.kind === 'group' ? groupTitle(i.group) : i.kind === 'note' ? i.text : `${i.row.port}`)}
        refOf={(i): ObjectRef =>
          i.kind === 'port' ? { kind: 'port', m: i.row.m, port: i.row.port } : { kind: 'machine', m: machineId ?? '' }
        }
        childrenOf={childrenOf}
        expanded={expanded}
        onExpandedChange={(_next, key, openGroup) => {
          const g = key.slice('group:'.length) as PortGroupId;
          setCollapsed((c) => ({ ...c, [g]: !openGroup }));
        }}
        selectable={(i) => i.kind === 'port'}
        onAction={(_key, i) => {
          if (i.kind === 'group') setCollapsed((c) => ({ ...c, [i.group]: !isCollapsed(i.group) }));
          else if (i.kind === 'note') {
            // A failed read: read again.
            if (i.error) void refresh();
          } else if (!busy[i.row.id] && editing !== i.row.id) primary(i.row)?.();
        }}
        multiple
        selection={{ value: selection, set: setSelection }}
        selectionMode={mode}
        batchActions={({ items: picked }) => {
          const rows = portsOf(picked);
          const startable = rows.filter(canForward);
          const stoppable = rows.filter(canStop);
          const disableable = rows.filter(canDisable);
          return (
            <>
              {startable.length > 0 && (
                <button type="button" className="sm" data-batch="forward" onClick={() => void forwardAll(startable)}>
                  {t('browser.forwardsPanel.forwardN', { n: startable.length })}
                </button>
              )}
              {disableable.length > 0 && (
                <button type="button" className="sm" data-batch="disable" onClick={() => void disable(disableable)}>
                  {t('browser.forwardsPanel.disableN', { n: disableable.length })}
                </button>
              )}
              {stoppable.length > 0 && (
                <button type="button" className="sm" data-batch="stop" onClick={() => void stop(stoppable)}>
                  {t('browser.forwardsPanel.stopN', { n: stoppable.length })}
                </button>
              )}
            </>
          );
        }}
        onRename={(_key, i) => {
          if (i.kind === 'port' && canStop(i.row)) setRenaming(i.row.id);
        }}
        onDelete={({ items: picked }) => {
          const rows = portsOf(picked);
          void stop(rows.filter(canStop));
          void remove(rows.filter(canRemove));
        }}
        rowMenu={rowMenu}
        blankMenu={blankMenu}
        header={newRow}
        loading={firstRead}
        // No machine at all, and no forward of another Hub.
        empty={<EmptyState icon={<Network />}>{t('browser.forwardsPanel.emptyNoMachine')}</EmptyState>}
        renderRow={(i) =>
          i.kind === 'group' ? (
            <GroupHead
              group={i.group}
              title={groupTitle(i.group)}
              scope={i.group === 'detected' ? <MachineScope scope={scope} /> : undefined}
              count={
                groups[i.group].length > 0 || (i.group === 'detected' && !!machineId && !!scans[machineId]?.at)
                  ? groups[i.group].length
                  : undefined
              }
              readAt={readAt(i.group)}
              now={now}
              refreshing={refreshing.busy}
            />
          ) : i.kind === 'note' ? (
            <span className={`ports-note${i.error ? ' error' : ''}`} data-note={i.group} role={i.error ? 'alert' : undefined}>
              {i.text}
            </span>
          ) : editing === i.row.id && canEdit(i.row) ? (
            <EditRow
              row={i.row}
              onSubmit={(v) => editForward(i.row, v)}
              onCancel={() => setEditing(undefined)}
              errorText={formError(i.row.m)}
            />
          ) : (
            <PortRowContent
              row={i.row}
              busy={!!busy[i.row.id]}
              note={notes[i.row.id]}
              renaming={renaming === i.row.id}
              machineReady={machines[i.row.m]?.status === 'ready'}
              place={placeOf(i.row)}
              onRename={canStop(i.row) ? () => setRenaming(i.row.id) : undefined}
              rename={(label) => rename(i.row, label)}
              onRenameDone={() => setRenaming(undefined)}
              savedText={i.row.saved && !i.row.forward && i.row.saved.error ? unrestoredText(i.row.saved, labelOf(i.row.m)) : undefined}
              onRetry={canForward(i.row) ? () => void forward(i.row) : undefined}
              onRemove={canRemove(i.row) ? () => void remove([i.row]) : undefined}
              onDismiss={() => {
                noteFailure(i.row.id, undefined);
                setNote(i.row.id, undefined);
              }}
            />
          )
        }
        rowActions={(i, state) => {
          if (i.kind !== 'port' || state.selecting || editing === i.row.id) return null;
          const row = i.row;
          const rowBusy = !!busy[row.id];
          const reason: DisabledReason | undefined = rowBusy ? 'running' : undefined;
          const address = localAddress(row);
          const openShown = canPane(row) || canExternal(row);
          const outside = !canPane(row);
          return (
            <span className="ports-actions">
              {openShown && (
                <IconButton
                  icon={Globe}
                  label={outside ? t('browser.forwardsPanel.openOsBrowser') : t('browser.forwardsPanel.openHint', { mod: openMod })}
                  tabIndex={-1}
                  disabledReason={reason}
                  data-action="open"
                  onPress={(e: ReactMouseEvent) => void open(row, outside || (isMac ? e.metaKey : e.ctrlKey))}
                />
              )}
              {canForward(row) && (
                <IconButton
                  icon={Play}
                  label={t(row.disabled ? 'browser.forwardsPanel.enable' : 'browser.forwardsPanel.forward')}
                  tabIndex={-1}
                  disabledReason={reason}
                  data-action="forward"
                  onPress={() => void forward(row)}
                />
              )}
              {canDisable(row) && row.forward && (
                <IconButton
                  icon={Pause}
                  label={t('browser.forwardsPanel.disable')}
                  tabIndex={-1}
                  disabledReason={reason}
                  data-action="disable"
                  onPress={() => void disable([row])}
                />
              )}
              {canStop(row) && (
                <IconButton
                  icon={Square}
                  label={t('browser.forwardsPanel.stop')}
                  tabIndex={-1}
                  disabledReason={reason}
                  data-action="stop"
                  onPress={() => void stop([row])}
                />
              )}
              {address && <CopyButton text={address} label={t('browser.forwardsPanel.copyAddress')} />}
            </span>
          );
        }}
      />
    </div>
  );
}

/** A group's head: its name, what it lists ports of (Listening's machine),
 * how many ports, and when they were read. */
function GroupHead({
  group,
  title,
  scope,
  count,
  readAt,
  now,
  refreshing,
}: {
  group: PortGroupId;
  title: string;
  /** What the group lists ports of: Listening's machine selector. */
  scope?: ReactNode;
  count?: number;
  readAt?: number;
  now: number;
  refreshing: boolean;
}) {
  return (
    <span className="ports-group-head" data-group-head={group}>
      <span className="ports-group-title ellipsis">{title}</span>
      {scope && <span className="ports-group-scope">{scope}</span>}
      {count !== undefined && <span className="ports-group-count">{count}</span>}
      {(refreshing || readAt !== undefined) && (
        <span className="ports-group-time" data-group-time="">
          {refreshing ? t('ui.refreshing') : t('ui.updatedAgo', { when: ago(readAt!, now) })}
        </span>
      )}
    </span>
  );
}

/** A forward changed in place: its local port and its label. */
function EditRow({
  row,
  onSubmit,
  onCancel,
  errorText: textOf,
}: {
  row: PortRow;
  onSubmit(v: Record<string, string>): Promise<void>;
  onCancel(): void;
  errorText(e: unknown): string;
}) {
  const had = row.forward ?? row.saved;
  return (
    // The form's presses are its own, not the row's (which opens the port).
    <span
      className="ports-edit"
      data-testid={`port-edit-${row.m}-${row.port}`}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      <span className="ports-port">{row.port}</span>
      <InlineForm
        className="ports-form"
        label={t('browser.forwardsPanel.editTitle', { port: row.port })}
        layout="row"
        actions="icons"
        autoFocus
        fields={[
          {
            name: 'local',
            label: t('browser.forwardsPanel.localPort'),
            placeholder: t('browser.forwardsPanel.localShort'),
            value: had ? String(had.local) : '',
            required: true,
            type: 'number',
            validate: validLocal,
          },
          {
            name: 'label',
            label: t('browser.forwardsPanel.label'),
            placeholder: t('browser.forwardsPanel.labelShort'),
            value: had?.label ?? '',
            grow: true,
            validate: validLabel,
          },
        ]}
        submitLabel={t('browser.forwardsPanel.save')}
        errorScope={FORWARD_FORM}
        errorText={textOf}
        onSubmit={onSubmit}
        onCancel={onCancel}
      />
    </span>
  );
}

/** One port: its number and its label (or its program), its state, where
 * it answers here, and under it what the user should know of it: why it is
 * on another port number here, or why it failed, with Retry. */
function PortRowContent({
  row,
  busy,
  note,
  renaming,
  machineReady,
  place,
  onRename,
  rename,
  onRenameDone,
  savedText,
  onRetry,
  onRemove,
  onDismiss,
}: {
  row: PortRow;
  busy: boolean;
  note?: string;
  renaming: boolean;
  machineReady: boolean;
  /** Whose port it is, for a row of another machine or Hub. */
  place?: string;
  onRename?: () => void;
  rename(label: string): Promise<void>;
  onRenameDone(): void;
  /** Why a kept forward was not made again; none before its first try ended. */
  savedText?: string;
  onRetry?: () => void;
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
  /** A kept forward that is not made: one that failed (unmade) or a disabled one. */
  const unmade = !f ? row.saved : undefined;
  const kept = unmade ?? (!f ? row.disabled : undefined);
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
  const failed = unmade ? savedText : row.failure && !f ? row.failure.text : undefined;

  const title = renaming ? (
    <span className="ports-rename">
      <span className="ports-port">{row.port}</span>
      <InlineRename
        value={f?.label ?? ''}
        className="ports-rename-input"
        label={t('browser.forwardsPanel.rename')}
        maxLength={LABEL_MAX}
        empty="cancel"
        unchanged="cancel"
        commit={rename}
        onDone={onRenameDone}
      />
    </span>
  ) : (
    <>
      <span className="ports-port">{row.port}</span>
      {name && (
        <Tooltip content={onRename ? t('browser.forwardsPanel.renameHint') : undefined}>
          <span
            className={`ports-name${f?.label ? '' : ' dim'}`}
            data-testid="port-name"
            // The label is not the row's press (a double click would open the
            // page twice): a plain click does nothing, one with a modifier
            // selects, a double click renames.
            onClick={onRename ? (e) => (e.metaKey || e.ctrlKey || e.shiftKey ? undefined : e.stopPropagation()) : undefined}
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
        </Tooltip>
      )}
    </>
  );

  return (
    <span className="ports-row" data-testid={`port-row-${row.m}-${row.port}`} data-state={state.status} data-group={row.group}>
      <span className="ports-row-line">
        <RowContent
          title={title}
          badge={
            <StatusBadge status={state.status} className="ports-state">
              {spinning && <Spinner />}
              {t(state.label)}
            </StatusBadge>
          }
          meta={meta.length ? meta.join(' · ') : undefined}
        />
      </span>
      {remap && !failed && (
        <span className="ports-row-note muted" data-testid="port-remap">
          {t(remap === 'privileged' ? 'browser.forwardsPanel.remapPrivileged' : 'browser.forwardsPanel.remapInUse', {
            port: row.port,
            local: f!.local,
          })}
        </span>
      )}
      {(failed || note) && (
        <span
          className={`ports-row-note callout${unmade?.retrying ? '' : ' error'}`}
          role={unmade?.retrying ? 'status' : 'alert'}
          data-testid="port-error"
        >
          <span className="ports-row-note-text">{failed ?? note}</span>
          {failed && onRetry && (
            <button type="button" className="sm" disabled={busy} onClick={onRetry}>
              {t('browser.forwardsPanel.retry')}
            </button>
          )}
          {unmade ? (
            onRemove && (
              <button type="button" className="sm" disabled={busy} onClick={onRemove}>
                {t('browser.forwardsPanel.remove')}
              </button>
            )
          ) : (
            <IconButton icon={X} label={t('browser.forwardsPanel.dismiss')} onPress={onDismiss} />
          )}
        </span>
      )}
    </span>
  );
}
