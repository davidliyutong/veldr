// Web-side bounded diagnostics store unifying:
// 1. Local UI & plugin fault entries (channel 'ui:plugins', 'ui:app', ...)
// 2. Desktop Shell diagnostics via host().diagnostics (available even when the
//    local or remote hub is offline or crash-looping)
// 3. Hub & per-machine ring buffer entries via GET /api/diagnostics or
//    GET /api/m/:id/diagnostics (scoped to the caller's authorization)
// 4. On-demand remote machine log tails via GET /api/m/:id/diagnostics/logs
//
// All locally recorded entries and exported diagnostic bundles are scrubbed
// through web/src/lib/redact.ts (spec/redaction.json).
import { create } from 'zustand';
import { useAccess } from './access';
import { host, type ShellDiagnosticEntry } from './host';
import { defaultRedactor } from './lib/redact';

export type DiagnosticSource = 'hub' | 'machine' | 'feature' | 'audit' | 'shell' | 'ui';
export type DiagnosticLevel = 'info' | 'warn' | 'error';

export interface DiagnosticEntry {
  /** Stable unique identifier across sources (e.g. 'hub:12', 'shell:4', 'ui:1'). */
  readonly id: string;
  readonly seq: number;
  readonly at: string;
  readonly source: DiagnosticSource;
  readonly channel: string;
  readonly level: DiagnosticLevel;
  readonly machineId?: string;
  readonly pluginId?: string;
  readonly code?: string;
  readonly message: string;
  readonly detail?: string;
}

export interface RemoteLogState {
  readonly machineId: string;
  readonly sources: readonly string[];
  readonly name: string;
  readonly text: string;
  readonly truncated: boolean;
  readonly loading: boolean;
  readonly error?: string;
}

export interface UiDiagnosticInput {
  readonly channel?: string;
  readonly level: DiagnosticLevel;
  readonly pluginId?: string;
  readonly machineId?: string;
  readonly code?: string;
  readonly message: string;
  readonly detail?: string;
}

export const MAX_UI_ENTRIES = 1_000;
export const MAX_UI_BYTES = 2 * 1024 * 1024;
const MAX_SHELL_ENTRIES = 1_000;
const MAX_HUB_ENTRIES = 2_000;

interface DiagnosticsState {
  readonly uiEntries: readonly DiagnosticEntry[];
  readonly shellEntries: readonly DiagnosticEntry[];
  readonly hubEntries: readonly DiagnosticEntry[];
  readonly hubChannels: readonly string[];
  readonly hubLoading: boolean;
  readonly hubError?: string;
  readonly selectedChannel: string;
  readonly remoteLogs: Readonly<Record<string, RemoteLogState>>;
}

let uiSeq = 0;
let uiBytes = 0;
const uiEntryBytes = new Map<string, number>();
let stopShellSubscription: (() => void) | undefined;
let shellBootstrapped = false;

const encoder = new TextEncoder();

function estimateBytes(e: DiagnosticEntry): number {
  return (
    80 + encoder.encode(e.channel).byteLength + encoder.encode(e.message).byteLength + (e.detail ? encoder.encode(e.detail).byteLength : 0)
  );
}

function adaptShellEntry(e: ShellDiagnosticEntry): DiagnosticEntry {
  return {
    id: `shell:${e.seq}`,
    seq: e.seq,
    at: e.at,
    source: 'shell',
    channel: e.channel,
    level: e.level,
    ...(e.code ? { code: e.code } : {}),
    message: defaultRedactor.redactText(e.message, { maxBytes: 4096 }),
    ...(e.detail ? { detail: defaultRedactor.redactText(e.detail, { maxBytes: 16_384 }) } : {}),
  };
}

interface RawHubEntry {
  seq: number;
  at: string;
  source: DiagnosticSource;
  channel: string;
  level: DiagnosticLevel;
  machineId?: string;
  pluginId?: string;
  code?: string;
  message: string;
  detail?: string;
}

function adaptHubEntry(e: RawHubEntry): DiagnosticEntry {
  return {
    id: `hub:${e.seq}`,
    seq: e.seq,
    at: e.at,
    source: e.source,
    channel: e.channel,
    level: e.level,
    ...(e.machineId ? { machineId: e.machineId } : {}),
    ...(e.pluginId ? { pluginId: e.pluginId } : {}),
    ...(e.code ? { code: e.code } : {}),
    message: e.message,
    ...(e.detail ? { detail: e.detail } : {}),
  };
}

export const useDiagnostics = create<DiagnosticsState>(() => ({
  uiEntries: [],
  shellEntries: [],
  hubEntries: [],
  hubChannels: [],
  hubLoading: false,
  selectedChannel: 'all',
  remoteLogs: {},
}));

/** Records a local UI / plugin diagnostic entry into the bounded UI ring buffer. */
export function recordUiDiagnostic(input: UiDiagnosticInput): DiagnosticEntry {
  const seq = ++uiSeq;
  const id = `ui:${seq}`;
  const entry: DiagnosticEntry = {
    id,
    seq,
    at: new Date().toISOString(),
    source: 'ui',
    channel: input.channel || 'ui:app',
    level: input.level,
    ...(input.pluginId ? { pluginId: input.pluginId } : {}),
    ...(input.machineId ? { machineId: input.machineId } : {}),
    ...(input.code ? { code: input.code } : {}),
    message: defaultRedactor.redactText(input.message, { maxBytes: 4096 }),
    ...(input.detail ? { detail: defaultRedactor.redactText(input.detail, { maxBytes: 16_384 }) } : {}),
  };
  const bytes = estimateBytes(entry);
  uiEntryBytes.set(id, bytes);
  uiBytes += bytes;

  useDiagnostics.setState((s) => {
    const next = [...s.uiEntries, entry];
    while (next.length > MAX_UI_ENTRIES || (next.length > 1 && uiBytes > MAX_UI_BYTES)) {
      const dropped = next.shift()!;
      const b = uiEntryBytes.get(dropped.id) ?? 0;
      uiEntryBytes.delete(dropped.id);
      uiBytes = Math.max(0, uiBytes - b);
    }
    return { uiEntries: next };
  });
  return entry;
}

/** Selects the active channel shown in the Output panel. */
export function setSelectedDiagnosticChannel(channel: string): void {
  useDiagnostics.setState({ selectedChannel: channel || 'all' });
}

/** Connects to the Desktop Shell's bounded diagnostic channel (idempotent).
 * Works even when the local or remote hub is offline or crash-looping. */
export function initDesktopDiagnostics(): () => void {
  const port = host().diagnostics;
  if (!port.available) return () => {};
  if (!shellBootstrapped) {
    shellBootstrapped = true;
    const off = port.onEntry((raw) => {
      const entry = adaptShellEntry(raw);
      useDiagnostics.setState((s) => {
        if (s.shellEntries.some((x) => x.id === entry.id)) return s;
        const next = [...s.shellEntries, entry];
        if (next.length > MAX_SHELL_ENTRIES) next.splice(0, next.length - MAX_SHELL_ENTRIES);
        return { shellEntries: next };
      });
    });
    stopShellSubscription = off;
    void port
      .list()
      .then((list) => {
        if (!Array.isArray(list)) return;
        const adapted = list.map(adaptShellEntry);
        useDiagnostics.setState((s) => {
          const byId = new Map<string, DiagnosticEntry>();
          for (const e of adapted) byId.set(e.id, e);
          for (const e of s.shellEntries) byId.set(e.id, e);
          const merged = [...byId.values()].sort((a, b) => a.seq - b.seq);
          if (merged.length > MAX_SHELL_ENTRIES) merged.splice(0, merged.length - MAX_SHELL_ENTRIES);
          return { shellEntries: merged };
        });
      })
      .catch(() => {});
  }
  return () => {
    stopShellSubscription?.();
    stopShellSubscription = undefined;
    shellBootstrapped = false;
  };
}

/** Determines whether the active caller may query global /api/diagnostics, or only
 * specific machine channels /api/m/:id/diagnostics. */
function diagnosticFetchPlan(): { mode: 'global' } | { mode: 'machines'; ids: string[] } | { mode: 'none' } {
  const access = useAccess.getState();
  const caps = access.capabilities;
  if (!caps) {
    // Before capabilities hydrate (or desktop default), attempt global fetch.
    return { mode: 'global' };
  }
  if (caps.deviceClass === 'mobile' || !caps.operations.machines) {
    return { mode: 'none' };
  }
  if (caps.canAdmin || caps.level === 'operate' || caps.level === 'admin') {
    return { mode: 'global' };
  }
  const ids = Object.entries(caps.machines)
    .filter(([, cap]) => cap.canOperate || cap.canAdmin)
    .map(([id]) => id);
  return ids.length > 0 ? { mode: 'machines', ids } : { mode: 'none' };
}

/** Fetches hub & authorized machine diagnostics from the backend without ever
 * erasing desktop shell or local UI entries if the hub is unreachable. */
export async function refreshHubDiagnostics(signal?: AbortSignal): Promise<void> {
  const plan = diagnosticFetchPlan();
  if (plan.mode === 'none') {
    useDiagnostics.setState({ hubEntries: [], hubChannels: [], hubLoading: false, hubError: undefined });
    return;
  }
  useDiagnostics.setState({ hubLoading: true, hubError: undefined });
  try {
    if (plan.mode === 'global') {
      const res = await fetch('/api/diagnostics?limit=1000', { signal });
      if (!res.ok) {
        if (res.status === 403) {
          useDiagnostics.setState({ hubLoading: false, hubError: 'forbidden' });
          return;
        }
        throw new Error(`HTTP ${res.status}`);
      }
      const data = (await res.json()) as { entries?: RawHubEntry[]; channels?: string[] };
      const entries = (data.entries ?? []).map(adaptHubEntry).slice(-MAX_HUB_ENTRIES);
      const channels = Array.isArray(data.channels) ? data.channels : [];
      useDiagnostics.setState({ hubEntries: entries, hubChannels: channels, hubLoading: false, hubError: undefined });
      return;
    }

    // Tag-scoped user: query only authorized machines' /api/m/:id/diagnostics.
    const all: DiagnosticEntry[] = [];
    const chanSet = new Set<string>();
    await Promise.all(
      plan.ids.map(async (id) => {
        const res = await fetch(`/api/m/${encodeURIComponent(id)}/diagnostics?limit=500`, { signal });
        if (!res.ok) return;
        const data = (await res.json()) as { entries?: RawHubEntry[]; channels?: string[] };
        for (const e of data.entries ?? []) all.push(adaptHubEntry(e));
        for (const ch of data.channels ?? []) chanSet.add(ch);
      }),
    );
    all.sort((a, b) => a.seq - b.seq);
    useDiagnostics.setState({
      hubEntries: all.slice(-MAX_HUB_ENTRIES),
      hubChannels: [...chanSet].sort(),
      hubLoading: false,
      hubError: undefined,
    });
  } catch (e) {
    if (signal?.aborted) return;
    useDiagnostics.setState({
      hubLoading: false,
      hubError: defaultRedactor.redactLine(e instanceof Error ? e.message : String(e)) || 'hub_unreachable',
    });
  }
}

/** Fetches the redacted tail (up to 64 KiB) of an allowlisted remote log file on machineId. */
export async function fetchRemoteLogs(machineId: string, source?: string, signal?: AbortSignal): Promise<void> {
  useDiagnostics.setState((s) => {
    const prev = s.remoteLogs[machineId];
    return {
      remoteLogs: {
        ...s.remoteLogs,
        [machineId]: {
          machineId,
          sources: prev?.sources ?? [],
          name: source ?? prev?.name ?? '',
          text: prev?.text ?? '',
          truncated: prev?.truncated ?? false,
          loading: true,
          error: undefined,
        },
      },
    };
  });
  try {
    const q = source ? `?source=${encodeURIComponent(source)}` : '';
    const res = await fetch(`/api/m/${encodeURIComponent(machineId)}/diagnostics/logs${q}`, { signal });
    if (!res.ok) {
      let code = `HTTP ${res.status}`;
      try {
        const errBody = (await res.json()) as { error?: string; message?: string };
        code = errBody.error || errBody.message || code;
      } catch {
        // non-JSON
      }
      throw new Error(code);
    }
    const data = (await res.json()) as { sources?: string[]; name?: string; text?: string; truncated?: boolean };
    useDiagnostics.setState((s) => ({
      remoteLogs: {
        ...s.remoteLogs,
        [machineId]: {
          machineId,
          sources: Array.isArray(data.sources) ? data.sources : [],
          name: typeof data.name === 'string' ? data.name : '',
          text: typeof data.text === 'string' ? defaultRedactor.redactText(data.text) : '',
          truncated: Boolean(data.truncated),
          loading: false,
          error: undefined,
        },
      },
    }));
  } catch (e) {
    if (signal?.aborted) return;
    const msg = defaultRedactor.redactLine(e instanceof Error ? e.message : String(e)) || 'failed';
    useDiagnostics.setState((s) => {
      const prev = s.remoteLogs[machineId];
      return {
        remoteLogs: {
          ...s.remoteLogs,
          [machineId]: {
            machineId,
            sources: prev?.sources ?? [],
            name: prev?.name ?? source ?? '',
            text: prev?.text ?? '',
            truncated: prev?.truncated ?? false,
            loading: false,
            error: msg,
          },
        },
      };
    });
  }
}

/** Clears local UI diagnostics, desktop shell diagnostics (if permitted), and
 * hub diagnostics (if admin). */
export async function clearDiagnostics(scope: 'all' | 'ui' | 'shell' | 'hub' = 'all'): Promise<void> {
  if (scope === 'all' || scope === 'ui') {
    uiBytes = 0;
    uiEntryBytes.clear();
    useDiagnostics.setState({ uiEntries: [] });
  }
  if ((scope === 'all' || scope === 'shell') && host().diagnostics.canClear) {
    await host()
      .diagnostics.clear()
      .catch(() => {});
    useDiagnostics.setState({ shellEntries: [] });
  }
  if (scope === 'all' || scope === 'hub') {
    const caps = useAccess.getState().capabilities;
    if (!caps || caps.canAdmin) {
      await fetch('/api/diagnostics', { method: 'DELETE' }).catch(() => {});
      useDiagnostics.setState({ hubEntries: [], hubChannels: [] });
    }
  }
}

/** Merges UI, desktop shell, and hub entries in chronological order. */
export function mergeDiagnostics(state: Pick<DiagnosticsState, 'uiEntries' | 'shellEntries' | 'hubEntries'>): DiagnosticEntry[] {
  const merged = [...state.hubEntries, ...state.shellEntries, ...state.uiEntries];
  merged.sort((a, b) => {
    const cmp = a.at.localeCompare(b.at);
    return cmp !== 0 ? cmp : a.seq - b.seq;
  });
  return merged;
}

/** Formats visible entries (and optional remote log tail) into a redacted diagnostic
 * bundle suitable for one-click clipboard copy and issue reports. */
export function formatDiagnosticBundle(
  entries: readonly DiagnosticEntry[],
  opts: { channel?: string; remoteLog?: RemoteLogState } = {},
): string {
  const lines: string[] = [
    `# Diagnostic Bundle (${new Date().toISOString()})`,
    `# Channel: ${opts.channel || 'all'} | Entries: ${entries.length}`,
    '',
  ];
  for (const e of entries) {
    const code = e.code ? ` (${e.code})` : '';
    lines.push(`${e.at} [${e.level.toUpperCase()}] [${e.channel}]${code} ${e.message}`);
    if (e.detail) {
      for (const dl of e.detail.split('\n')) lines.push(`  ${dl}`);
    }
  }
  if (opts.remoteLog && opts.remoteLog.text) {
    lines.push('', `# Remote Log: ${opts.remoteLog.machineId} / ${opts.remoteLog.name}`, opts.remoteLog.text);
  }
  return defaultRedactor.redactText(lines.join('\n'));
}

/** Resets diagnostics state cleanly between unit tests. */
export function resetDiagnosticsForTests(): void {
  stopShellSubscription?.();
  stopShellSubscription = undefined;
  shellBootstrapped = false;
  uiSeq = 0;
  uiBytes = 0;
  uiEntryBytes.clear();
  useDiagnostics.setState({
    uiEntries: [],
    shellEntries: [],
    hubEntries: [],
    hubChannels: [],
    hubLoading: false,
    hubError: undefined,
    selectedChannel: 'all',
    remoteLogs: {},
  });
}
