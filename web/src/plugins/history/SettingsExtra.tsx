// The end of the terminal history plugin's page in Settings: for the
// machine whose scope the page shows (else the workspace's), how many snapshots of terminal output it keeps and their
// size, whether the terminal core restores screens itself (its own
// restore_screen, which this app only reads), and a button that removes
// the snapshots after asking: a setting's row, the terminals' snapshots
// listed under it, each with its own Clear (its button and its menu).
import { useEffect, useState } from 'react';
import { Trash2 } from 'lucide-react';
import { t } from '../../i18n';
import { confirmDialog } from '../../dialog';
import { formatSize } from '../../lib/files';
import { terminalTitle } from '../../lib/machine';
import { useStore } from '../../state/store';
import { terms } from '../../state/terms';
import { SettingItem } from '../../components/settings/SettingItem';
import { disabledTriggerProps, IconButton, List, ListRow, openMenu, Tooltip, type DisabledReason } from '../../ui';
import type { PluginSettingsProps } from '../api';
import { clearHistory, historyErrorText, listHistory, type HistoryEntry, type HistoryList } from './api';
import { historyCleared } from './follow';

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

export function HistorySettingsExtra({ viewOnly, machine: scope }: PluginSettingsProps) {
  const m = useStore((s) => scope ?? s.machineId);
  const machine = useStore((s) => (m ? (s.machines[m]?.label ?? m) : ''));
  const [list, setList] = useState<HistoryList>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [removed, setRemoved] = useState<number>();
  const [reads, setReads] = useState(0);

  useEffect(() => {
    let live = true;
    setList(undefined);
    setError('');
    if (!m) return;
    listHistory(m).then(
      (l) => live && setList(l),
      (e) => live && setError(historyErrorText(e)),
    );
    return () => {
      live = false;
    };
  }, [m, reads]);
  // Another machine shown: what was removed was another's.
  useEffect(() => setRemoved(undefined), [m]);

  const clear = async () => {
    if (!m) return;
    const ok = await confirmDialog({
      title: t('history.settings.clearTitle'),
      message: t('history.settings.clearMessage', { machine }),
      confirm: t('history.settings.clearConfirm'),
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    try {
      setRemoved(await clearHistory(m));
      historyCleared(m);
      setReads((n) => n + 1);
    } catch (e) {
      setError(historyErrorText(e));
    } finally {
      setBusy(false);
    }
  };

  const clearOne = async (entry: HistoryEntry) => {
    if (!m) return;
    const name = terminalTitle(terms.terminal(m, entry.terminal), entry.terminal);
    const ok = await confirmDialog({
      title: t('history.settings.clearOneTitle'),
      message: t('history.settings.clearOneMessage', { terminal: name, machine }),
      confirm: t('history.settings.clearConfirm'),
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    try {
      setRemoved(await clearHistory(m, entry.terminal));
      historyCleared(m);
      setReads((n) => n + 1);
    } catch (e) {
      setError(historyErrorText(e));
    } finally {
      setBusy(false);
    }
  };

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
  const clearReason: DisabledReason | undefined = viewOnly
    ? 'viewOnly'
    : busy
      ? 'running'
      : !m || !totals?.count
        ? { text: summary }
        : undefined;
  const oneReason: DisabledReason | undefined = viewOnly ? 'viewOnly' : busy ? 'running' : undefined;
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
                        run: () => void clearOne(entry),
                      },
                    ])
                  }
                  actions={
                    <IconButton
                      icon={Trash2}
                      label={label}
                      data-action="clear-one"
                      disabledReason={oneReason}
                      onPress={() => void clearOne(entry)}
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
          {t('history.settings.removed', { count: removed })}
        </p>
      )}
    </SettingItem>
  );
}
