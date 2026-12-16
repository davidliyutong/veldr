// The shell can still report faults while a hub is offline.
import { useAccess } from '@host/access';
import { onReconnect } from '@host/reconnect';
import {
  clearUiDiagnostics,
  MAX_UI_BYTES,
  MAX_UI_ENTRIES,
  mergeDiagnostics,
  recordUiDiagnostic,
  resetUiDiagnosticsState,
  setSelectedDiagnosticChannel,
  useDiagnostics,
  type DiagnosticEntry,
  type DiagnosticLevel,
  type DiagnosticSource,
  type DiagnosticsState,
  type RemoteLogState,
  type UiDiagnosticInput,
} from '@host/diagnosticsStore';
import { host, type ShellDiagnosticEntry } from '@host/desktop';
import { pricingEvidence } from '@host/pricingEvidence';
import { evidence } from '@host/diagnosticEvidence';
import { defaultRedactor } from '@workspace/redaction';

export {
  MAX_UI_BYTES,
  MAX_UI_ENTRIES,
  mergeDiagnostics,
  recordUiDiagnostic,
  setSelectedDiagnosticChannel,
  useDiagnostics,
  type DiagnosticEntry,
  type DiagnosticLevel,
  type DiagnosticSource,
  type DiagnosticsState,
  type RemoteLogState,
  type UiDiagnosticInput,
};

const MAX_SHELL_ENTRIES = 1_000;
const MAX_HUB_ENTRIES = 2_000;

let activeOwner: AbortSignal | undefined;
let stopShellSubscription: (() => void) | undefined;
let shellBootstrapped = false;
let shellGeneration = 0;
let hubRequest: AbortController | undefined;
const logRequests = new Map<string, AbortController>();

const field = (s: string) => defaultRedactor.redactText(s, { maxBytes: 256 }).replace(/[\r\n]/g, ' ');

// Only a new session asks a mounted panel to reload. A denied request
// invalidates the preview without starting a retry loop.
function dropRemoteState(change?: 'identity' | 'reconnect') {
  hubRequest?.abort();
  hubRequest = undefined;
  for (const request of logRequests.values()) request.abort();
  logRequests.clear();
  useDiagnostics.setState((s) => ({
    hubSession: change ? s.hubSession + 1 : s.hubSession,
    scopeGeneration: s.scopeGeneration + 1,
    hubBuild: undefined,
    hubEntries: [],
    hubChannels: [],
    hubLoading: false,
    hubError: undefined,
    remoteLogs: {},
    selectedChannel: change !== 'reconnect' && /^(logs:|machine:|feature:|hub$|audit$)/.test(s.selectedChannel) ? 'all' : s.selectedChannel,
  }));
}
export function startDiagnostics(owner: AbortSignal) {
  activeOwner = owner;
  evidence.setEnabled(true);
  const reset = (change: 'identity' | 'reconnect') => {
    if (owner.aborted || activeOwner !== owner) return;
    evidence.clear();
    if (change === 'identity') clearUiDiagnostics();
    else pricingEvidence.clear();
    dropRemoteState(change);
  };
  const offAccess = useAccess.subscribe(() => reset('identity'));
  const offReconnect = onReconnect(() => reset('reconnect'));
  const stop = () => {
    offAccess();
    offReconnect();
    if (activeOwner !== owner) return;
    activeOwner = undefined;
    stopShell();
    dropRemoteState();
    evidence.setEnabled(false);
    clearUiDiagnostics();
  };
  try {
    initDesktopDiagnostics();
    return stop;
  } catch (error) {
    stop();
    throw error;
  }
}

function stopShell() {
  shellGeneration++;
  stopShellSubscription?.();
  stopShellSubscription = undefined;
  shellBootstrapped = false;
  useDiagnostics.setState({ shellEntries: [] });
}

function adaptShellEntry(e: ShellDiagnosticEntry): DiagnosticEntry {
  return {
    id: `shell:${e.seq}`,
    seq: e.seq,
    at: field(e.at),
    source: 'shell',
    tickMs: e.tickMs,
    evicted: e.evicted,
    partition: e.partition,
    channel: field(e.channel),
    level: e.level,
    ...(e.code ? { code: field(e.code) } : {}),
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
    at: field(e.at),
    source: e.source,
    channel: field(e.channel),
    level: e.level,
    ...(e.machineId ? { machineId: field(e.machineId) } : {}),
    ...(e.pluginId ? { pluginId: field(e.pluginId) } : {}),
    ...(e.code ? { code: field(e.code) } : {}),
    message: defaultRedactor.redactText(e.message, { maxBytes: 4096 }),
    ...(e.detail ? { detail: defaultRedactor.redactText(e.detail, { maxBytes: 16384 }) } : {}),
  };
}

/** Connects to the Desktop Shell's bounded diagnostic channel (idempotent).
 * Works even when the local or remote hub is offline or crash-looping. */
export function initDesktopDiagnostics(): void {
  const owner = activeOwner;
  if (!owner || owner.aborted) return;
  const port = host().diagnostics;
  if (!port.available) return;
  if (!shellBootstrapped) {
    shellBootstrapped = true;
    const generation = ++shellGeneration;
    let clearedThrough = -1;
    const offEntry = port.onEntry((raw) => {
      if (owner.aborted || shellGeneration !== generation || raw.seq <= clearedThrough) return;
      const entry = adaptShellEntry(raw);
      useDiagnostics.setState((s) => {
        if (s.shellEntries.some((x) => x.id === entry.id)) return s;
        const next = [...s.shellEntries, entry];
        if (next.length > MAX_SHELL_ENTRIES) next.splice(0, next.length - MAX_SHELL_ENTRIES);
        return { shellEntries: next };
      });
    });
    const offClear = port.onCleared?.((through) => {
      if (owner.aborted || shellGeneration !== generation || through <= clearedThrough || !Number.isSafeInteger(through)) return;
      clearedThrough = through;
      useDiagnostics.setState((state) => ({
        scopeGeneration: state.scopeGeneration + 1,
        shellEntries: state.shellEntries.filter((row) => row.seq > through),
      }));
    });
    const off = () => {
      offEntry();
      offClear?.();
    };
    if (owner.aborted || shellGeneration !== generation) {
      off();
      return;
    }
    stopShellSubscription = off;
    void port
      .list()
      .then((list) => {
        if (owner.aborted || shellGeneration !== generation || !Array.isArray(list)) return;
        const adapted = list.filter((row) => row.seq > clearedThrough).map(adaptShellEntry);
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
}

export async function refreshHubDiagnostics(external?: AbortSignal): Promise<void> {
  if (!activeOwner || activeOwner.aborted) return;
  hubRequest?.abort();
  const request = (hubRequest = new AbortController());
  const signal = external ? AbortSignal.any([external, request.signal]) : request.signal;
  try {
    await readHubDiagnostics(signal);
  } finally {
    if (hubRequest === request) {
      hubRequest = undefined;
      if (signal.aborted) useDiagnostics.setState({ hubLoading: false });
    }
  }
}

async function readHubDiagnostics(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  useDiagnostics.setState({ hubLoading: true, hubError: undefined });
  try {
    const res = await fetch('/api/diagnostics?limit=1000', { signal });
    signal.throwIfAborted();
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) {
        dropRemoteState();
        useDiagnostics.setState({ hubLoading: false, hubError: 'forbidden' });
        return;
      }
      throw new Error(`HTTP ${res.status}`);
    }
    const data = (await res.json()) as {
      entries?: RawHubEntry[];
      channels?: string[];
      build?: unknown;
    };
    signal.throwIfAborted();
    const entries = (data.entries ?? []).slice(-MAX_HUB_ENTRIES).map(adaptHubEntry);
    const channels = Array.isArray(data.channels) ? data.channels.slice(0, MAX_HUB_ENTRIES).map(field) : [];
    useDiagnostics.setState({
      hubBuild: typeof data.build === 'string' ? field(data.build) : undefined,
      hubEntries: entries,
      hubChannels: channels,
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
export async function fetchRemoteLogs(machineId: string, source?: string, external?: AbortSignal): Promise<void> {
  if (!activeOwner || activeOwner.aborted || !machineId || external?.aborted) return;
  logRequests.get(machineId)?.abort();
  const request = new AbortController();
  logRequests.set(machineId, request);
  const signal = external ? AbortSignal.any([external, request.signal]) : request.signal;
  try {
    await readRemoteLogs(machineId, source, signal);
  } finally {
    if (logRequests.get(machineId) === request) {
      logRequests.delete(machineId);
      if (signal.aborted) forgetLog(machineId);
    }
  }
}

function forgetLog(machineId: string) {
  useDiagnostics.setState((s) => {
    const remoteLogs = { ...s.remoteLogs };
    delete remoteLogs[machineId];
    return { remoteLogs };
  });
}

async function readRemoteLogs(machineId: string, source: string | undefined, signal: AbortSignal) {
  useDiagnostics.setState((s) => {
    const prev = s.remoteLogs[machineId];
    return {
      remoteLogs: {
        ...s.remoteLogs,
        [machineId]: {
          machineId,
          sources: prev?.sources ?? [],
          name: source ?? prev?.name ?? '',
          text: '',
          truncated: false,
          loading: true,
          error: undefined,
        },
      },
    };
  });
  try {
    const q = source ? `?source=${encodeURIComponent(source)}` : '';
    const res = await fetch(`/api/m/${encodeURIComponent(machineId)}/diagnostics/logs${q}`, { signal });
    signal.throwIfAborted();
    if (res.status === 401 || res.status === 403) {
      forgetLog(machineId);
      return;
    }
    if (!res.ok) {
      let code = `HTTP ${res.status}`;
      try {
        const errBody = (await res.json()) as {
          error?: string;
          message?: string;
        };
        code = errBody.error || errBody.message || code;
      } catch {
        // non-JSON
      }
      throw new Error(code);
    }
    const data = (await res.json()) as {
      sources?: string[];
      name?: string;
      text?: string;
      truncated?: boolean;
    };
    signal.throwIfAborted();
    useDiagnostics.setState((s) => ({
      remoteLogs: {
        ...s.remoteLogs,
        [machineId]: {
          machineId,
          sources: Array.isArray(data.sources) ? data.sources.slice(0, 32).map(field) : [],
          name: typeof data.name === 'string' ? field(data.name) : '',
          text: typeof data.text === 'string' ? defaultRedactor.redactText(data.text, { maxBytes: 65536 }) : '',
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
            text: '',
            truncated: false,
            loading: false,
            error: msg,
          },
        },
      };
    });
  }
}

export async function clearDiagnostics(scope: 'all' | 'ui' | 'shell' | 'hub' = 'all'): Promise<void> {
  const owner = activeOwner;
  if (!owner || owner.aborted) return;
  const { hubSession } = useDiagnostics.getState();
  if (scope === 'all' || scope === 'ui') {
    evidence.clear();
    pricingEvidence.clear();
    clearUiDiagnostics();
  }
  if ((scope === 'all' || scope === 'shell') && host().diagnostics.canClear) {
    const port = host().diagnostics;
    const cleared = await port.clear().catch(() => false);
    if (owner.aborted || activeOwner !== owner) return;
    if (cleared && !port.onCleared) {
      // Older shells cannot tell us which rows survived. Reattach before
      // listing so a delayed pre-clear snapshot cannot refill the store.
      stopShell();
      useDiagnostics.setState((state) => ({ scopeGeneration: state.scopeGeneration + 1 }));
      initDesktopDiagnostics();
    }
  }
  if ((scope === 'all' || scope === 'hub') && hubSession === useDiagnostics.getState().hubSession) {
    const res = await fetch('/api/diagnostics', { method: 'DELETE' }).catch(() => undefined);
    if (owner.aborted || activeOwner !== owner || hubSession !== useDiagnostics.getState().hubSession || !res?.ok) return;
    hubRequest?.abort();
    useDiagnostics.setState((s) => ({
      scopeGeneration: s.scopeGeneration + 1,
      hubEntries: [],
      hubChannels: [],
      hubLoading: false,
    }));
  }
}

/** Resets diagnostics state cleanly between unit tests. */
export function resetDiagnosticsForTests(): void {
  dropRemoteState();
  stopShell();
  evidence.clear();
  resetUiDiagnosticsState();
}
