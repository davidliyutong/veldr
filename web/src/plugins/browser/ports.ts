// The Ports panel's rows (docs/features/32-browser-and-ports.md): what the
// hub and the machine know of a port, as one row, sorted into the panel's
// groups; what a row's state means (ui/status.ts); and what the panel
// remembers between its openings, in this page only: the last ports read
// from each machine (a failed read keeps them), the forwards that could
// not be made (listed with why until retried or dismissed), and what a
// stopped forward had (its local port, label and mode), so forwarding the
// port again gives it back. The forwards kept across restarts are the
// hub's (the desktop app's, in remote Hub mode), not the page's: one that
// could not be made again is a row with what was kept and why.
import { create } from 'zustand';
import type { MessageKey } from '../../i18n';
import type { Status } from '../../ui';
import type { Forward, ForwardMode, ListeningPort, PortProtocol, Unrestored } from './api';

export type PortGroupId = 'forwarded' | 'detected' | 'other';

/** The groups in the order the panel shows them. */
export const PORT_GROUPS: readonly PortGroupId[] = ['forwarded', 'detected', 'other'];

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
  /** Unique among the rows: the Hub, the machine and the port. */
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
  /** The machine the main view shows. */
  machineId?: string;
  /** The Hub this window shows, when the app knows several. */
  activeHubId?: string;
  forwards: readonly Forward[];
  /** The kept forwards that could not be made again. */
  unrestored?: readonly Unrestored[];
  scans: Readonly<Record<string, PortScan>>;
  failures: Readonly<Record<string, ForwardFailure>>;
  /** Whether a machine's ports need a forward to be reached here. */
  remote(m: string): boolean;
}

/**
 * The rows by group. Forwarded: the forwards of the machine shown, and
 * those that could not be made, or made again. Detected: the other ports its programs
 * listen on, web servers first. Other: the forwards of other machines and
 * Hubs. A port the hub itself listens on for a forward (the local machine
 * lists it too) is no row of its own.
 */
export function portRows(i: PortRowsInput): Record<PortGroupId, PortRow[]> {
  const out: Record<PortGroupId, PortRow[]> = { forwarded: [], detected: [], other: [] };
  const here = (f: { hubId?: string; m: string }) => f.m === i.machineId && (!f.hubId || !i.activeHubId || f.hubId === i.activeHubId);
  const seen = new Set<string>();
  for (const f of i.forwards) {
    const mine = here(f);
    // Another Hub's machine may share an id with one of this Hub's.
    const sameHub = !f.hubId || !i.activeHubId || f.hubId === i.activeHubId;
    const id = rowId(f.m, f.port, mine ? undefined : f.hubId);
    seen.add(id);
    out[mine ? 'forwarded' : 'other'].push({
      id,
      group: mine ? 'forwarded' : 'other',
      hubId: f.hubId,
      m: f.m,
      port: f.port,
      forward: f,
      listening: sameHub ? i.scans[f.m]?.ports.find((p) => p.port === f.port) : undefined,
      needsForward: true,
    });
  }
  for (const u of i.unrestored ?? []) {
    const mine = here(u);
    const sameHub = !u.hubId || !i.activeHubId || u.hubId === i.activeHubId;
    const id = rowId(u.m, u.port, mine ? undefined : u.hubId);
    if (seen.has(id)) continue;
    seen.add(id);
    out[mine ? 'forwarded' : 'other'].push({
      id,
      group: mine ? 'forwarded' : 'other',
      hubId: u.hubId,
      m: u.m,
      port: u.port,
      saved: u,
      listening: sameHub ? i.scans[u.m]?.ports.find((p) => p.port === u.port) : undefined,
      needsForward: true,
    });
  }
  const m = i.machineId;
  if (m) {
    const remote = i.remote(m);
    const scan = i.scans[m];
    // The hub's own listeners, on its host: the forwards' local ports.
    const own = remote ? new Set<number>() : new Set(i.forwards.filter((f) => !f.hubId).map((f) => f.local));
    for (const p of scan?.ports ?? []) {
      const id = rowId(m, p.port);
      if (seen.has(id) || own.has(p.port)) continue;
      seen.add(id);
      const failure = i.failures[id];
      out[failure ? 'forwarded' : 'detected'].push({
        id,
        group: failure ? 'forwarded' : 'detected',
        m,
        port: p.port,
        listening: p,
        failure,
        needsForward: remote,
      });
    }
    // A forward that failed for a port nothing listens on (typed by hand).
    for (const [id, failure] of Object.entries(i.failures)) {
      if (seen.has(id)) continue;
      const [hub, fm, port] = id.split('|');
      if (hub || fm !== m) continue;
      out.forwarded.push({ id, group: 'forwarded', m, port: Number(port), failure, needsForward: remote });
    }
  }
  out.forwarded.sort((a, b) => a.port - b.port);
  out.detected.sort(
    (a, b) => PROTO_RANK[a.listening?.protocol ?? 'unknown'] - PROTO_RANK[b.listening?.protocol ?? 'unknown'] || a.port - b.port,
  );
  out.other.sort((a, b) => (a.hubId ?? '').localeCompare(b.hubId ?? '') || a.m.localeCompare(b.m) || a.port - b.port);
  return out;
}

/** A row's state and its words: failed, on its way, forwarded (or not
 * answering while its machine or Hub is away), reached without a forward,
 * or not forwarded. A kept forward that is not made is being restored
 * while it is tried again (waiting for its Hub: reconnecting), else not
 * restored. */
export function portStatus(row: PortRow, o: { busy?: boolean; machineReady: boolean }): { status: Status; label: MessageKey } {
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

/** Whether the port number is one the user may ask a forward for. */
export const validPort = (n: number, min = 1): boolean => Number.isInteger(n) && n >= min && n <= 65535;
