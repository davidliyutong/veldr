// Activity Output panel: unified redacted diagnostics across Hub, Desktop Shell,
// UI plugins, per-machine histories, and on-demand remote machine log tails.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowDownToLine, ArrowUp, Copy, RefreshCw, TerminalSquare, Trash2 } from 'lucide-react';
import {
  clearDiagnostics,
  fetchRemoteLogs,
  initDesktopDiagnostics,
  mergeDiagnostics,
  refreshHubDiagnostics,
  setSelectedDiagnosticChannel,
  useDiagnostics,
  type DiagnosticEntry,
  type DiagnosticLevel,
} from './diagnostics';
import { t } from '@host/i18n';
import { useStore } from '@host/windowState';
import {
  Badge,
  copyWithFeedback,
  Dialog,
  Switch,
  EmptyState,
  ErrorState,
  LoadingState,
  NoticeBar,
  Segmented,
  Select,
  usePanelHeader,
  type ActionBarItem,
  type SelectItem,
  type Tone,
} from '@workspace/ui';
import { saveDownload } from '@host/download';
import { compressPreview, reportSnapshot, reportText } from './evidence';
import './output.css';

type LevelFilter = 'all' | 'warn' | 'error';

const LEVEL_TONE: Record<DiagnosticLevel, Tone> = {
  info: 'neutral',
  warn: 'warning',
  error: 'danger',
};

function matchesChannel(entry: DiagnosticEntry, channel: string): boolean {
  if (!channel || channel === 'all') return true;
  if (channel === 'hub') return entry.source === 'hub' || entry.channel === 'hub' || entry.channel.startsWith('hub:');
  if (channel === 'audit') return entry.source === 'audit' || entry.channel === 'audit';
  if (channel === 'shell') return entry.source === 'shell' || entry.channel.startsWith('shell:');
  if (channel === 'ui') return entry.source === 'ui' || entry.channel.startsWith('ui:');
  if (channel.startsWith('machine:')) {
    const id = channel.slice('machine:'.length);
    return entry.channel === channel || entry.machineId === id;
  }
  return entry.channel === channel || entry.channel.startsWith(`${channel}:`);
}

function matchesLevel(level: DiagnosticLevel, filter: LevelFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'warn') return level === 'warn' || level === 'error';
  return level === 'error';
}

function matchesQuery(entry: DiagnosticEntry, q: string): boolean {
  if (!q) return true;
  const needle = q.toLowerCase();
  return (
    entry.message.toLowerCase().includes(needle) ||
    entry.channel.toLowerCase().includes(needle) ||
    (entry.code?.toLowerCase().includes(needle) ?? false) ||
    (entry.detail?.toLowerCase().includes(needle) ?? false) ||
    (entry.pluginId?.toLowerCase().includes(needle) ?? false) ||
    (entry.machineId?.toLowerCase().includes(needle) ?? false)
  );
}

function formatTime(at: string): string {
  const idx = at.indexOf('T');
  if (idx >= 0) {
    const rest = at.slice(idx + 1).replace(/Z$/, '');
    return rest.slice(0, 12);
  }
  return at;
}

export function OutputPanel() {
  const generation = useDiagnostics((s) => s.scopeGeneration);
  const uiEntries = useDiagnostics((s) => s.uiEntries);
  const shellEntries = useDiagnostics((s) => s.shellEntries);
  const hubEntries = useDiagnostics((s) => s.hubEntries);
  const hubChannels = useDiagnostics((s) => s.hubChannels);
  const hubLoading = useDiagnostics((s) => s.hubLoading);
  const hubError = useDiagnostics((s) => s.hubError);
  const selectedChannel = useDiagnostics((s) => s.selectedChannel);
  const remoteLogs = useDiagnostics((s) => s.remoteLogs);
  const machines = useStore((s) => s.machines);
  const hubSession = useDiagnostics((s) => s.hubSession);

  const [levelFilter, setLevelFilter] = useState<LevelFilter>('all');
  const [query, setQuery] = useState('');
  const [autoScroll, setAutoScroll] = useState(true);
  const [activeErrorId, setActiveErrorId] = useState<string | undefined>(undefined);

  const listRef = useRef<HTMLUListElement>(null);
  const rowRefs = useRef(new Map<string, HTMLLIElement>());

  const isRemoteLogsChannel = selectedChannel.startsWith('logs:');
  const remoteMachineId = isRemoteLogsChannel ? selectedChannel.slice('logs:'.length) : undefined;
  const activeRemoteLog = remoteMachineId ? remoteLogs[remoteMachineId] : undefined;

  useEffect(() => {
    initDesktopDiagnostics();
  }, []);

  useEffect(() => {
    const ac = new AbortController();
    void refreshHubDiagnostics(ac.signal);
    return () => ac.abort();
  }, [hubSession]);

  useEffect(() => {
    if (!remoteMachineId) return;
    const ac = new AbortController();
    void fetchRemoteLogs(remoteMachineId, activeRemoteLog?.name || undefined, ac.signal);
    return () => ac.abort();
  }, [remoteMachineId, hubSession]);

  const allMerged = useMemo(() => mergeDiagnostics({ uiEntries, shellEntries, hubEntries }), [uiEntries, shellEntries, hubEntries]);

  const channelItems = useMemo<SelectItem<string>[]>(() => {
    const items: SelectItem<string>[] = [
      { value: 'all', label: t('output.channel.all') },
      { value: 'shell', label: t('output.channel.shell') },
      { value: 'ui', label: t('output.channel.ui') },
    ];
    items.push({ value: 'hub', label: t('output.channel.hub') }, { value: 'audit', label: t('output.channel.audit') });
    const featureChannels = new Set<string>();
    for (const ch of hubChannels) {
      if (ch.startsWith('feature:')) featureChannels.add(ch);
    }
    for (const e of allMerged) {
      if (e.channel.startsWith('feature:')) featureChannels.add(e.channel);
    }
    for (const ch of [...featureChannels].sort()) {
      items.push({ value: ch, label: t('output.channel.feature', { name: ch.slice('feature:'.length) }) });
    }
    for (const m of Object.values(machines)) {
      const name = m.label || m.id;
      items.push({ value: `machine:${m.id}`, label: t('output.channel.machine', { name }) });
      items.push({ value: `logs:${m.id}`, label: t('output.channel.remoteLogs', { name }) });
    }
    if (selectedChannel && !items.some((i) => i.value === selectedChannel)) {
      items.push({ value: selectedChannel, label: selectedChannel });
    }
    return items;
  }, [hubChannels, allMerged, machines, selectedChannel]);

  const visibleEntries = useMemo(() => {
    if (isRemoteLogsChannel) return [];
    const trimmed = query.trim();
    return allMerged.filter((e) => matchesChannel(e, selectedChannel) && matchesLevel(e.level, levelFilter) && matchesQuery(e, trimmed));
  }, [allMerged, selectedChannel, levelFilter, query, isRemoteLogsChannel]);

  const errorIds = useMemo(() => visibleEntries.filter((e) => e.level === 'error').map((e) => e.id), [visibleEntries]);

  useEffect(() => {
    if (activeErrorId && !errorIds.includes(activeErrorId)) {
      setActiveErrorId(undefined);
    }
  }, [activeErrorId, errorIds]);

  useEffect(() => {
    if (!autoScroll || isRemoteLogsChannel) return;
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [visibleEntries.length, autoScroll, isRemoteLogsChannel]);

  const jumpError = useCallback(
    (delta: 1 | -1) => {
      if (!errorIds.length) return;
      const cur = activeErrorId ? errorIds.indexOf(activeErrorId) : -1;
      let nextIdx: number;
      if (cur < 0) {
        nextIdx = delta === 1 ? 0 : errorIds.length - 1;
      } else {
        nextIdx = (cur + delta + errorIds.length) % errorIds.length;
      }
      const nextId = errorIds[nextIdx]!;
      setAutoScroll(false);
      setActiveErrorId(nextId);
      const row = rowRefs.current.get(nextId);
      if (row && typeof row.scrollIntoView === 'function') {
        row.scrollIntoView({ block: 'center' });
      }
    },
    [errorIds, activeErrorId],
  );

  const handleRefresh = useCallback(() => {
    if (remoteMachineId) {
      void fetchRemoteLogs(remoteMachineId, activeRemoteLog?.name || undefined);
    } else {
      void refreshHubDiagnostics();
    }
  }, [remoteMachineId, activeRemoteLog?.name]);

  const filteredRemoteText = useMemo(() => {
    if (!activeRemoteLog?.text) return '';
    const trimmed = query.trim().toLowerCase();
    if (!trimmed) return activeRemoteLog.text;
    return activeRemoteLog.text
      .split('\n')
      .filter((line) => line.toLowerCase().includes(trimmed))
      .join('\n');
  }, [activeRemoteLog?.text, query]);

  const [preview, setPreview] = useState<{
    generation: number;
    channel: string;
    snapshot: ReturnType<typeof reportSnapshot>;
    remote: typeof activeRemoteLog;
    entries: typeof visibleEntries;
    remoteText: string;
    include: boolean;
  }>();
  const handleCopy = useCallback(() => {
    if (generation !== useDiagnostics.getState().scopeGeneration) return;
    setPreview({
      generation,
      channel: selectedChannel,
      snapshot: reportSnapshot(visibleEntries, activeRemoteLog),
      remote: activeRemoteLog,
      entries: visibleEntries,
      remoteText: filteredRemoteText,
      include: false,
    });
  }, [generation, selectedChannel, visibleEntries, activeRemoteLog, filteredRemoteText]);
  const valid = preview && preview.generation === generation && preview.channel === selectedChannel && preview.remote === activeRemoteLog;
  useEffect(() => {
    if (preview && !valid) setPreview(undefined);
  }, [valid, preview]);
  const text = useMemo(
    () => (preview && valid ? reportText(preview.snapshot, preview.include ? preview : undefined) : ''),
    [preview, valid],
  );
  const [archive, setArchive] = useState<{
    text: string;
    bytes?: Uint8Array<ArrayBuffer>;
  }>();
  useEffect(() => {
    setArchive(undefined);
    if (!text) return;
    const controller = new AbortController();
    void compressPreview(text, controller.signal).then(
      (bytes) => {
        if (!controller.signal.aborted) setArchive({ text, bytes });
      },
      () => {
        if (!controller.signal.aborted) setArchive({ text });
      },
    );
    return () => controller.abort();
  }, [text, preview]);
  const finish = (save: boolean) => {
    if (!preview || !valid) return;
    const latest = useDiagnostics.getState();
    if (
      latest.scopeGeneration !== preview.generation ||
      latest.selectedChannel !== selectedChannel ||
      (remoteMachineId && latest.remoteLogs[remoteMachineId] !== preview.remote)
    )
      return;
    const checked = reportText(preview.snapshot, preview.include ? preview : undefined);
    if (checked !== text) {
      setPreview(undefined);
      return;
    }
    if (save) {
      if (!archive?.bytes || archive.text !== text) return;
      try {
        saveDownload(archive.bytes, 'diagnostics.json.gz', 'application/gzip');
      } catch {
        setArchive({ text });
        return;
      }
    } else void copyWithFeedback(text, { done: t('output.copied') });
    setPreview(undefined);
  };

  const handleClear = useCallback(() => {
    setActiveErrorId(undefined);
    if (selectedChannel === 'ui') void clearDiagnostics('ui');
    else if (selectedChannel === 'shell') void clearDiagnostics('shell');
    else if (selectedChannel === 'hub' || selectedChannel === 'audit') void clearDiagnostics('hub');
    else void clearDiagnostics('all');
  }, [selectedChannel]);

  const actions = useMemo<ActionBarItem[]>(() => {
    const list: ActionBarItem[] = [];
    if (!isRemoteLogsChannel) {
      list.push(
        {
          id: 'output.prevError',
          label: t('output.prevError'),
          icon: ArrowUp,
          priority: 30,
          onPress: () => jumpError(-1),
          disabledReason: errorIds.length ? undefined : { text: t('output.noErrors') },
        },
        {
          id: 'output.nextError',
          label: t('output.nextError'),
          icon: ArrowDown,
          priority: 30,
          onPress: () => jumpError(1),
          disabledReason: errorIds.length ? undefined : { text: t('output.noErrors') },
        },
        {
          id: 'output.autoScroll',
          label: t('output.autoScroll'),
          icon: ArrowDownToLine,
          priority: 20,
          pressed: autoScroll,
          onPress: () => setAutoScroll((v) => !v),
        },
      );
    }
    list.push(
      {
        id: 'output.refresh',
        label: t('output.refresh'),
        icon: RefreshCw,
        priority: 25,
        busy: isRemoteLogsChannel ? Boolean(activeRemoteLog?.loading) : hubLoading,
        onPress: handleRefresh,
      },
      {
        id: 'output.copy',
        label: t('output.copyBundle'),
        icon: Copy,
        priority: 20,
        onPress: handleCopy,
      },
    );
    if (!isRemoteLogsChannel) {
      list.push({
        id: 'output.clear',
        label: t('output.clear'),
        icon: Trash2,
        priority: 10,
        onPress: handleClear,
      });
    }
    return list;
  }, [
    isRemoteLogsChannel,
    jumpError,
    errorIds.length,
    autoScroll,
    activeRemoteLog?.loading,
    hubLoading,
    handleRefresh,
    handleCopy,
    handleClear,
  ]);

  const levelOptions = useMemo(
    () => [
      { value: 'all' as const, label: t('output.level.all') },
      { value: 'warn' as const, label: t('output.level.warn') },
      { value: 'error' as const, label: t('output.level.error') },
    ],
    [],
  );

  const remoteSourceItems = useMemo<SelectItem<string>[]>(
    () => (activeRemoteLog?.sources ?? []).map((src) => ({ value: src, label: src })),
    [activeRemoteLog?.sources],
  );

  usePanelHeader({
    actions,
    scope: (
      <>
        <Select
          className="output-channel-select"
          aria-label={t('output.channel')}
          items={channelItems}
          value={selectedChannel}
          onChange={(v) => setSelectedDiagnosticChannel(v)}
        />
        {isRemoteLogsChannel && remoteMachineId && remoteSourceItems.length > 0 ? (
          <Select
            aria-label={t('output.remoteLogSource')}
            items={remoteSourceItems}
            value={activeRemoteLog?.name || remoteSourceItems[0]?.value}
            onChange={(src) => void fetchRemoteLogs(remoteMachineId, src)}
          />
        ) : !isRemoteLogsChannel ? (
          <Segmented<LevelFilter>
            size="sm"
            aria-label={t('output.level')}
            options={levelOptions}
            value={levelFilter}
            onChange={setLevelFilter}
          />
        ) : null}
      </>
    ),
    filter: {
      value: query,
      onChange: setQuery,
      label: t('output.filter'),
      placeholder: t('output.filterPlaceholder'),
    },
  });

  return (
    <div className="output-panel" data-channel={selectedChannel}>
      {preview && valid && (
        <Dialog title={t('output.previewTitle')} className="output-preview" onCancel={() => setPreview(undefined)}>
          <div className="dialog-body">
            <p>{t('output.previewScope')}</p>
            {(preview.entries.length > 0 || !!preview.remoteText) && (
              <div className="output-preview-toggle">
                <Switch
                  aria-label={t('output.includeText')}
                  checked={preview.include}
                  onChange={(include) => setPreview({ ...preview, include })}
                />
                {t('output.includeText')}
              </div>
            )}
            {preview.include && <NoticeBar tone="warning" text={t('output.checkText')} />}
            {archive?.text === text && !archive.bytes && <NoticeBar tone="warning" text={t('output.archiveFailed')} />}
            <pre className="output-remote-pre">{text}</pre>
          </div>
          <div className="dialog-actions">
            <button type="button" onClick={() => setPreview(undefined)}>
              {t('dialog.cancel')}
            </button>
            <button type="button" disabled={archive?.text !== text || !archive?.bytes} onClick={() => finish(true)}>
              {t('output.saveArchive')}
            </button>
            <button type="button" className="primary" onClick={() => finish(false)}>
              {t('output.copyPreview')}
            </button>
          </div>
        </Dialog>
      )}
      {hubError && hubError !== 'forbidden' && !isRemoteLogsChannel && selectedChannel !== 'shell' && selectedChannel !== 'ui' && (
        <NoticeBar
          tone="warning"
          text={t('output.hubOfflineNotice', { error: hubError })}
          actions={[{ label: t('output.refresh'), onPress: handleRefresh }]}
        />
      )}

      {isRemoteLogsChannel ? (
        <div className="output-remote-wrap">
          {activeRemoteLog?.truncated && <NoticeBar tone="neutral" text={t('output.remoteLogTruncated')} />}
          {activeRemoteLog?.error ? (
            <ErrorState onRetry={handleRefresh}>{t('output.remoteLogError', { error: activeRemoteLog.error })}</ErrorState>
          ) : activeRemoteLog?.loading && !activeRemoteLog.text ? (
            <LoadingState />
          ) : !filteredRemoteText ? (
            <EmptyState icon={<TerminalSquare />}>{t('output.remoteLogEmpty')}</EmptyState>
          ) : (
            <pre className="output-remote-pre" data-testid="output-remote-log">
              {filteredRemoteText}
            </pre>
          )}
        </div>
      ) : visibleEntries.length === 0 ? (
        <EmptyState icon={<TerminalSquare />} title={t('output.emptyTitle')}>
          {allMerged.length > 0 ? t('output.emptyFiltered') : t('output.empty')}
        </EmptyState>
      ) : (
        <ul ref={listRef} className="output-list" role="log" aria-live="off">
          {visibleEntries.map((entry) => {
            const active = entry.id === activeErrorId;
            return (
              <li
                key={entry.id}
                ref={(el) => {
                  if (el) rowRefs.current.set(entry.id, el);
                  else rowRefs.current.delete(entry.id);
                }}
                className={active ? 'output-row is-active-error' : 'output-row'}
                data-entry-id={entry.id}
                data-level={entry.level}
                data-channel={entry.channel}
                data-active-error={active ? 'true' : undefined}
              >
                <div className="output-row-head">
                  <span className="output-time">{formatTime(entry.at)}</span>
                  <Badge tone={LEVEL_TONE[entry.level]}>{entry.level.toUpperCase()}</Badge>
                  <span className="output-channel">[{entry.channel}]</span>
                  {entry.code && <span className="output-code">{entry.code}</span>}
                  <span className="output-message">{entry.message}</span>
                </div>
                {entry.detail && (
                  <details className="output-detail">
                    <summary>{t('output.details')}</summary>
                    <pre>{entry.detail}</pre>
                  </details>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
