// Host-free bounded UI diagnostics store: records local UI & plugin fault
// entries with redaction (web/src/lib/redact.ts) without importing desktop
// host/IPC modules or hub fetchers, so shared modules (e.g. plugins/platform)
// stay isolated from web/src/host/.
import { create } from 'zustand';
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

export interface DiagnosticsState {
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

const encoder = new TextEncoder();

function estimateBytes(e: DiagnosticEntry): number {
  return (
    80 + encoder.encode(e.channel).byteLength + encoder.encode(e.message).byteLength + (e.detail ? encoder.encode(e.detail).byteLength : 0)
  );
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

/** Clears local UI diagnostic entries and resets byte accounting. */
export function clearUiDiagnostics(): void {
  uiBytes = 0;
  uiEntryBytes.clear();
  useDiagnostics.setState({ uiEntries: [] });
}

/** Resets UI sequence & byte counters and clears the store (used by tests). */
export function resetUiDiagnosticsState(): void {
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
