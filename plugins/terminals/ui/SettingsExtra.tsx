// @state history-settings-work | Terminal history clear mutation flight state | machine replacement or access change | keep confirmed history clears notifying followers and reporting failures after settings close | toast unhandled failures when the machine settings page is unmounted | Terminal history snapshots
// @state-input write-context | Machine or access changes retire pending history clears
// The end of the terminal history plugin's page in Settings: for the
// machine whose scope the page shows (else the workspace's), how many snapshots of terminal output it keeps and their
// size, whether the terminal core restores screens itself (its own
// restore_screen, which this app only reads), and a button that removes
// the snapshots after asking: a setting's row, the terminals' snapshots
// listed under it, each with its own Clear (its button and its menu).
import { useLayoutEffect, useState } from 'react';
import { Trash2 } from 'lucide-react';
import { t } from '@host/i18n';
import { confirmDialog } from '@workspace/ui/dialogState';
import { formatSize } from '@host/files';
import { terminalTitle } from '@host/machine';
import { useStore } from '@host/windowState';
import { captureMachine, captureNavigation } from '@host/writeContext';
import { createWorkVisibility, toastUnhandledErrors, useWork, workOwner } from '@host/workOwner';
import { terms } from '@host/terminals';
import { SettingItem } from '@host/settingItem';
import { disabledTriggerProps, IconButton, List, ListRow, openMenu, Tooltip, type DisabledReason } from '@workspace/ui';
import type { PluginSettingsProps } from '@host/contributions';
import { clearHistory, historyErrorText, listHistory, type HistoryEntry, type HistoryList } from './api';
import { historyCleared } from './follow';

const historyWork = workOwner<string, void, string>({
  formatError: historyErrorText,
  maxSettled: 0,
});
const historyVisibility = createWorkVisibility<string>();
const offHistoryToast = toastUnhandledErrors(historyWork, historyVisibility);
if (import.meta.hot) import.meta.hot.dispose(offHistoryToast);

/** The generations a list holds and the bytes they take. */
export function listTotals(l: HistoryList): { count: number; bytes: number } {
  let count = 0;
  let bytes = 0;
  for (const e of l.terminals) {
    if (e.at > 0) {
      count++;
      bytes += e.bytes;
    }
    if (e.previous) {
      count++;
      bytes += e.previous.bytes;
    }
  }
  return { count, bytes };
}

export function HistorySettingsExtra({ machine: scope }: PluginSettingsProps) {
  const m = useStore((s) => scope ?? s.machineId);
  const target = useStore((s) => (m ? s.machines[m] : undefined));
  const key = JSON.stringify([scope, m, target?.kind, target?.target, target?.status]);
  return <MachineHistory key={key} m={m} machine={target?.label ?? m ?? ''} followsSelection={scope === undefined} />;
}

/** A confirmation belongs to the displayed list. An issued DELETE may
 * outlive this page, still notifies the original machine's follower, and
 * surfaces failures via global toast if Settings closes before completion. */
function MachineHistory({ m, machine, followsSelection }: { m?: string; machine: string; followsSelection: boolean }) {
  const [page, setPage] = useState<{ list: HistoryList; signal: AbortSignal } | { error: string }>();
  const [removed, setRemoved] = useState<{ count: number }>();
  const [confirming, setConfirming] = useState(false);
  const [clearError, setClearError] = useState<string>();
  const workKey = m ? `history:clear:${m}` : undefined;
  const clearWork = useWork(historyWork, workKey, { visibility: historyVisibility });
  const busy = confirming || clearWork?.kind === 'running';
  useLayoutEffect(() => {
    if (!m) return;
    const owner = new AbortController();
    const { signal } = owner;
    setPage(undefined);
    void listHistory(m, signal).then(
      (list) => !signal.aborted && setPage({ list, signal }),
      (e) => !signal.aborted && setPage({ error: historyErrorText(e) }),
    );
    return () => owner.abort();
  }, [m, removed]);

  const clear = async (entry?: HistoryEntry) => {
    if (busy || !m || !workKey || !page || !('list' in page) || (entry && !page.list.terminals.includes(entry))) return;
    const target = captureMachine(m);
    const selected = followsSelection ? captureNavigation(m) : target;
    const current = () => !page.signal.aborted && selected() && (!followsSelection || useStore.getState().machineId === m);
    if (!current()) return;
    setConfirming(true);
    let ok = false;
    try {
      ok = await confirmDialog(
        {
          title: t(entry ? 'history.settings.clearOneTitle' : 'history.settings.clearTitle'),
          message: entry
            ? t('history.settings.clearOneMessage', { terminal: terminalTitle(terms.terminal(m, entry.terminal), entry.terminal), machine })
            : t('history.settings.clearMessage', { machine }),
          confirm: t('history.settings.clearConfirm'),
          danger: true,
        },
        page.signal,
      );
    } finally {
      if (!page.signal.aborted) setConfirming(false);
    }
    if (!ok || !current()) return;
    setClearError(undefined);
    const settled = await historyWork.run(
      workKey,
      async () => {
        const count = await clearHistory(m, entry?.terminal);
        if (target()) historyCleared(m);
        if (current()) setRemoved({ count });
      },
      { authority: target, retain: 'none' },
    );
    if (current() && settled?.kind === 'failed') setClearError(settled.error);
  };
  const list = page && 'list' in page ? page.list : undefined;
  const error = page && 'error' in page ? page.error : clearError;

  const totals = list && listTotals(list);
  const summary = !m
    ? t('history.settings.noMachine')
    : error
      ? error
      : !totals
        ? t('history.settings.loading')
        : totals.count === 0
          ? t('history.settings.none', { machine })
          : t('history.settings.count', { machine, count: totals.count, size: formatSize(totals.bytes) });
  const clearReason: DisabledReason | undefined = busy ? 'running' : !m || !totals?.count ? { text: summary } : undefined;
  const oneReason: DisabledReason | undefined = busy ? 'running' : undefined;
  return (
    <SettingItem
      data-history-saved=""
      title={t('history.settings.saved')}
      description={<span data-summary="">{summary}</span>}
      control={
        <Tooltip disabledReason={clearReason}>
          <button type="button" className="sm" data-action="clear" {...disabledTriggerProps(clearReason)} onClick={() => void clear()}>
            <Trash2 aria-hidden /> {t('history.settings.clear')}
          </button>
        </Tooltip>
      }
      wide={
        m && list && list.terminals.length > 0 ? (
          <List label={t('history.settings.saved')} flush>
            {list.terminals.map((entry) => {
              const bytes = (entry.at > 0 ? entry.bytes : 0) + (entry.previous?.bytes ?? 0);
              const name = terminalTitle(terms.terminal(m, entry.terminal), entry.terminal);
              const label = t('history.settings.clearOneLabel', { terminal: name });
              return (
                <ListRow
                  key={entry.terminal}
                  data-history-terminal={entry.terminal}
                  title={name}
                  meta={formatSize(bytes)}
                  onContextMenu={(e) =>
                    openMenu(e, [
                      {
                        label: t('history.settings.clearOne'),
                        icon: <Trash2 />,
                        disabledReason: oneReason,
                        run: () => void clear(entry),
                      },
                    ])
                  }
                  actions={
                    <IconButton
                      icon={Trash2}
                      label={label}
                      data-action="clear-one"
                      disabledReason={oneReason}
                      onPress={() => void clear(entry)}
                    />
                  }
                />
              );
            })}
          </List>
        ) : undefined
      }
    >
      {list && (
        <p className="settings-note" data-restore-screen={list.restoreScreen ? 'on' : 'off'}>
          {t(list.restoreScreen ? 'history.settings.restoreScreenOn' : 'history.settings.restoreScreenOff', { machine })}
        </p>
      )}
      {removed !== undefined && (
        <p className="settings-note" data-removed role="status">
          {t('history.settings.removed', removed)}
        </p>
      )}
    </SettingItem>
  );
}
