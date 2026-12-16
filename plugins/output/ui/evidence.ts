import { readResources } from '@host/listReader';
import { onViewChange, onViewStatus, onWorkspaceIndicatorChange } from '@host/registry';
import { FileWatchService, serviceRegistry } from '@host/services';
import { pluginHost } from '@host/lifecycle';
import { pricingEvidence } from '@host/pricingEvidence';
import { evidence } from '@host/diagnosticEvidence';
import { useDiagnostics, type DiagnosticEntry, type RemoteLogState } from '@host/diagnosticsStore';
import { partitionEvidence } from '@workspace/desktop-contract';
import { defaultRedactor, truncateUtf8 } from '@workspace/redaction';

// Export an allowlist, never a serialized diagnostic store. In particular
// channel names, search terms and machine identities can contain user text.
const sources = ['hub', 'machine', 'feature', 'audit', 'shell', 'ui'] as const;
const levels = ['error', 'warn', 'info'] as const;
const maxLogBytes = 64 * 1024;
const encoder = new TextEncoder();
// Keep shell order independent of the renderer clock. Only the selected
// rows participate. Neither channel strings nor wall times enter a report.
const shellChannels = ['hub', 'hublink', 'forwards', 'window', 'layout', 'browser', 'vscode'] as const;
const counter = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
function shellTimeline(entries: readonly DiagnosticEntry[]) {
  const rows = entries.filter((row) => row.source === 'shell' && counter(row.seq)).sort((a, b) => a.seq - b.seq);
  if (!rows.length) return null;
  const selected = rows.slice(-128);
  const start = selected[0]!.tickMs;
  const last = selected.at(-1)!.evicted;
  const steps = selected.map((row, index) => {
    const kind = shellChannels.find((name) => row.channel === 'shell:' + name) ?? 'other';
    const level = levels.find((level) => level === row.level) ?? 'unknown';
    const elapsedMs = counter(start) && counter(row.tickMs) && row.tickMs >= start ? row.tickMs - start : null;
    const partition = kind === 'hublink' ? partitionEvidence(row.partition) : undefined;
    return { seq: index + 1, kind, level, elapsedMs, ...(partition ? { partition } : {}) };
  });
  return { steps, omitted: rows.length - selected.length, evicted: counter(last) ? last : null };
}

export function reportSnapshot(entries: readonly DiagnosticEntry[], remote: RemoteLogState | undefined) {
  const state = useDiagnostics.getState();
  const counts = sources.map((source) => {
    const rows = entries.filter((e) => e.source === source);
    return { source, ...Object.fromEntries(levels.map((level) => [level, rows.filter((e) => e.level === level).length])) };
  });
  const shell = shellTimeline(entries);
  const timeline = evidence.snapshot();
  const remoteActions = timeline?.steps.filter((step) => step.scenario === 'latex-compile' || step.scenario === 'project-scan') ?? [];
  const starts = remoteActions.filter((step) => step.phase === 'start');
  const ends = new Map(remoteActions.filter((step) => step.execution).map((step) => [step.action, step.execution]));
  const incomplete = !starts.length || !!timeline?.dropped || starts.some((step) => !ends.has(step.action));
  const pricing = pricingEvidence.snapshot();
  const build =
    state.hubBuild && /^(?:dev|v?\d+\.\d+\.\d+(?:-\d+-g[a-f0-9]{7,40})?(?:-dirty(?:\.\d+)?)?|[a-f0-9]{7,40})$/.test(state.hubBuild)
      ? state.hubBuild
      : null;
  return {
    format: 1,
    resources: {
      plugins: pluginHost.resources(),
      reads: readResources(),
      services: serviceRegistry.resources(),
      fileReads: serviceRegistry.peek(FileWatchService)?.readCounts?.() ?? null,
      subscriptions: {
        panes: onViewChange.resources(),
        statuses: onViewStatus.resources(),
        indicators: onWorkspaceIndicatorChange.resources(),
      },
    },
    pricing,
    build: { hub: build, expected: null },
    missing: [
      ...(!build ? ['hub-build'] : []),
      'expected-build',
      ...(incomplete ? ['hub-timeline'] : []),
      ...(incomplete || starts.some((step) => !ends.get(step.action)?.node) ? ['node-timeline'] : []),
      ...(!shell || shell.steps.some((step) => step.elapsedMs === null) ? ['shell-timeline'] : []),
      ...(pricing?.costs?.ambiguous == null ? ['pricing-ambiguity'] : []),
      ...(!pricing?.status ? ['price-check'] : []),
      ...(!pricing?.costs ? ['node-pricing'] : []),
    ],
    counts,
    uiDropped: state.uiDropped,
    timeline,
    shell,
    remote: remote ? { available: !remote.loading && !remote.error, truncated: remote.truncated } : null,
  };
}

export function reportText(
  snapshot: ReturnType<typeof reportSnapshot>,
  logs?: { entries: readonly DiagnosticEntry[]; remoteText: string },
) {
  if (!logs) return JSON.stringify(snapshot, null, 2);
  const rows: string[] = [];
  let left = maxLogBytes;
  let truncated = false;
  const add = (value: string) => {
    const clipped = truncateUtf8(defaultRedactor.redactText(value), maxLogBytes);
    if (clipped.truncated) truncated = true;
    const safe = clipped.text;
    const size = encoder.encode(safe).length;
    if (size > left) {
      truncated = true;
      return false;
    }
    rows.push(safe);
    left -= size + 1;
    return true;
  };
  if (logs.remoteText) add(logs.remoteText);
  else
    for (let i = logs.entries.length - 1; i >= 0; i--) {
      const e = logs.entries[i]!;
      if (!add(e.message)) break;
    }
  return JSON.stringify({ ...snapshot, logs: rows.reverse(), logsTruncated: truncated }, null, 2);
}

export async function compressPreview(text: string, signal: AbortSignal) {
  if (!text || encoder.encode(text).length > 1024 * 1024) throw new Error('report_size');
  const stream = new Response(text).body!.pipeThrough(new CompressionStream('gzip'), { signal });
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
