// The Port Forwards panel's rows (docs/features/32-browser-and-ports.md):
// what the hub and the machine know of a port, as one row, sorted into the
// panel's two groups; what a row's state means (ui/status.ts); and what the panel
// remembers between its openings, in this page only: the last ports read
// from each machine (a failed read keeps them), the forwards that could
// not be made (listed with why until retried or dismissed), and what a
// stopped forward had (its local port, label and mode), so forwarding the
// port again gives it back. The forwards kept across restarts are the
// hub's (the desktop app's, in remote Hub mode), not the page's: one that
// could not be made again is a row with what was kept and why, one the user
// disabled a row with what was kept.
import { create } from 'zustand';
import type { MessageKey } from '@host/i18n';
import type { Status } from '@workspace/ui';
import type { Disabled, Forward, ForwardMode, ListeningPort, PortProtocol, Unrestored } from './api';

/** Forwarded: every forward of this window's Hubs, whatever machine the
 * panel shows; detected: what listens on the machine chosen in its head. */
export type PortGroupId = 'forwarded' | 'detected';

/** The groups in the order the panel shows them. */
export const PORT_GROUPS: readonly PortGroupId[] = ['forwarded', 'detected'];

/** A forward that could not be made. */
export interface ForwardFailure {
  code: string;
  text: string;
}

/** What a stopped forward had. */
export interface StoppedForward {
  local: number;
  label?: string;
  mode?: ForwardMode;
}

/** The ports last read from a machine. */
export interface PortScan {
  ports: ListeningPort[];
  /** When they were read (ms); undefined before the first answer. */
  at?: number;
  /** Why the last read failed; the ports are those of the one before. */
  error?: string;
}

export interface PortRow {
  /** Unique among the rows: the machine and the port, and the Hub for a
   * forward of another Hub than this window's. */
  id: string;
  group: PortGroupId;
  hubId?: string;
  m: string;
  port: number;
  forward?: Forward;
  /** What listens on the port, when the machine's node saw it. */
  listening?: ListeningPort;
  failure?: ForwardFailure;
  /** A kept forward that could not be made again: what was kept, and why. */
  saved?: Unrestored;
  /** A kept forward the user disabled: what was kept. */
  disabled?: Disabled;
  /** Reached on this computer only through a forward. */
  needsForward: boolean;
}

export const rowId = (m: string, port: number, hubId?: string) => `${hubId ?? ''}|${m}|${port}`;

export const usePorts = create<{
  scans: Record<string, PortScan>;
  failures: Record<string, ForwardFailure>;
  stopped: Record<string, StoppedForward>;
}>(() => ({ scans: {}, failures: {}, stopped: {} }));

/** Forgets what the panel remembers (tests). */
export function resetPorts() {
  usePorts.setState({ scans: {}, failures: {}, stopped: {} });
}

function setKey<K extends 'scans' | 'failures' | 'stopped'>(
  field: K,
  key: string,
  value: ReturnType<typeof usePorts.getState>[K][string] | undefined,
) {
  usePorts.setState((s) => {
    const next = { ...s[field] } as Record<string, unknown>;
    if (value === undefined) delete next[key];
    else next[key] = value;
    return { [field]: next } as Partial<ReturnType<typeof usePorts.getState>>;
  });
}

export const noteScan = (m: string, ports: ListeningPort[], at: number) => setKey('scans', m, { ports, at });
/** A read that failed: the ports of the one before stay. */
export const noteScanError = (m: string, error: string) =>
  setKey('scans', m, { ports: usePorts.getState().scans[m]?.ports ?? [], at: usePorts.getState().scans[m]?.at, error });
export const noteFailure = (id: string, failure: ForwardFailure | undefined) => setKey('failures', id, failure);
export const noteStopped = (id: string, had: StoppedForward | undefined) => setKey('stopped', id, had);

const PROTO_RANK: Record<PortProtocol, number> = { http: 0, https: 0, unknown: 1, other: 2 };

export interface PortRowsInput {
  /** The machine whose listening ports are listed (the Listening group's). */
  machineId?: string;
  /** The Hub this window shows, when the app knows several. */
  activeHubId?: string;
  forwards: readonly Forward[];
  /** The kept forwards that could not be made again. */
  unrestored?: readonly Unrestored[];
  /** The kept forwards the user disabled. */
  disabled?: readonly Disabled[];
  scans: Readonly<Record<string, PortScan>>;
  failures: Readonly<Record<string, ForwardFailure>>;
  /** Whether a machine's ports need a forward to be reached here. */
  remote(m: string): boolean;
}

/**
 * The rows by group. Forwarded: the forwards of every machine and Hub, those
 * kept that could not be made again or are disabled, and those that could
 * not be made, by
 * Hub (this window's first), machine and port. Detected: the other ports the
 * programs of the machine listen on, web servers first. A port the hub
 * itself listens on for a forward (the local machine lists it too) is no
 * row of its own.
 */
export function portRows(i: PortRowsInput): Record<PortGroupId, PortRow[]> {
  const out: Record<PortGroupId, PortRow[]> = { forwarded: [], detected: [] };
  // Another Hub's machine may share an id with one of this Hub's.
  const sameHub = (f: { hubId?: string }) => !f.hubId || !i.activeHubId || f.hubId === i.activeHubId;
  const seen = new Set<string>();
  const kept = (f: { hubId?: string; m: string; port: number }) => {
    const id = rowId(f.m, f.port, sameHub(f) ? undefined : f.hubId);
    const listening = sameHub(f) ? i.scans[f.m]?.ports.find((p) => p.port === f.port) : undefined;
    return { id, listening };
  };
  for (const f of i.forwards) {
    const { id, listening } = kept(f);
    seen.add(id);
    out.forwarded.push({ id, group: 'forwarded', hubId: f.hubId, m: f.m, port: f.port, forward: f, listening, needsForward: true });
  }
  for (const u of i.unrestored ?? []) {
    const { id, listening } = kept(u);
    if (seen.has(id)) continue;
    seen.add(id);
    out.forwarded.push({ id, group: 'forwarded', hubId: u.hubId, m: u.m, port: u.port, saved: u, listening, needsForward: true });
  }
  for (const d of i.disabled ?? []) {
    const { id, listening } = kept(d);
    if (seen.has(id)) continue;
    seen.add(id);
    out.forwarded.push({ id, group: 'forwarded', hubId: d.hubId, m: d.m, port: d.port, disabled: d, listening, needsForward: true });
  }
  const m = i.machineId;
  if (m) {
    const remote = i.remote(m);
    // The hub's own listeners, on its host: the forwards' local ports.
    const own = remote ? new Set<number>() : new Set(i.forwards.filter((f) => !f.hubId).map((f) => f.local));
    for (const p of i.scans[m]?.ports ?? []) {
      const id = rowId(m, p.port);
      if (seen.has(id) || own.has(p.port)) continue;
      seen.add(id);
      const failure = i.failures[id];
      const group = failure ? 'forwarded' : 'detected';
      out[group].push({ id, group, m, port: p.port, listening: p, failure, needsForward: remote });
    }
  }
  // A forward that failed for a port of another machine, or one nothing
  // listens on (typed by hand).
  for (const [id, failure] of Object.entries(i.failures)) {
    if (seen.has(id)) continue;
    const [hub, fm, port] = id.split('|');
    if (hub || !fm) continue;
    const listening = i.scans[fm]?.ports.find((p) => p.port === Number(port));
    out.forwarded.push({ id, group: 'forwarded', m: fm, port: Number(port), listening, failure, needsForward: i.remote(fm) });
  }
  const hubOrder = (r: PortRow) => (sameHub(r) ? '' : (r.hubId ?? ''));
  out.forwarded.sort((a, b) => hubOrder(a).localeCompare(hubOrder(b)) || a.m.localeCompare(b.m) || a.port - b.port);
  out.detected.sort(
    (a, b) => PROTO_RANK[a.listening?.protocol ?? 'unknown'] - PROTO_RANK[b.listening?.protocol ?? 'unknown'] || a.port - b.port,
  );
  return out;
}

/** A row's state and its words: failed, on its way, forwarded (or not
 * answering while its machine or Hub is away), reached without a forward,
 * or not forwarded. A kept forward that is not made is being restored
 * while it is tried again (waiting for its Hub: reconnecting), else not
 * restored; one the user disabled is disabled until enabled. */
export function portStatus(row: PortRow, o: { busy?: boolean; machineReady: boolean }): { status: Status; label: MessageKey } {
  if (row.disabled && !row.forward) {
    return o.busy
      ? { status: 'busy', label: 'browser.forwardsPanel.state.forwarding' }
      : { status: 'off', label: 'browser.forwardsPanel.state.disabled' };
  }
  if (row.saved && !row.forward) {
    if (row.saved.error === 'disconnected') return { status: 'busy', label: 'browser.forwardsPanel.state.reconnecting' };
    if (o.busy || row.saved.retrying) return { status: 'busy', label: 'browser.forwardsPanel.state.restoring' };
    return { status: 'error', label: 'browser.forwardsPanel.state.notRestored' };
  }
  if (row.failure && !row.forward) return { status: 'error', label: 'browser.forwardsPanel.state.failed' };
  if (o.busy && !row.forward) return { status: 'busy', label: 'browser.forwardsPanel.state.forwarding' };
  if (row.forward?.suspended) return { status: 'busy', label: 'browser.forwardsPanel.state.reconnecting' };
  if (row.forward) {
    return o.machineReady
      ? { status: 'running', label: 'browser.forwardsPanel.state.forwarded' }
      : { status: 'offline', label: 'browser.forwardsPanel.state.offline' };
  }
  return row.needsForward
    ? { status: 'off', label: 'browser.forwardsPanel.state.notForwarded' }
    : { status: 'ready', label: 'browser.forwardsPanel.state.local' };
}

/** The port a row answers on, on this computer; undefined while it needs a
 * forward it has not. */
export function localPort(row: PortRow): number | undefined {
  if (row.forward) return row.forward.local;
  return row.needsForward ? undefined : row.port;
}

/** Whether a page can be asked of the port: all but those known to speak
 * another protocol. */
export const openable = (row: PortRow): boolean => row.listening?.protocol !== 'other';

export const schemeOf = (row: PortRow): 'http' | 'https' => (row.listening?.protocol === 'https' ? 'https' : 'http');

/** `localhost:41000`, where the row answers here. */
export function localAddress(row: PortRow): string | undefined {
  const local = localPort(row);
  return local === undefined ? undefined : `localhost:${local}`;
}

/** Why a forward is not on its own port number here: a privileged port is
 * the system's (80 is on 10080), any other was taken by another program. */
export function remapOf(f: Forward): 'privileged' | 'inUse' | undefined {
  if (f.local === f.port) return undefined;
  return f.port < 1024 ? 'privileged' : 'inUse';
}
