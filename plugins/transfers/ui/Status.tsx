// Uploads and downloads in the status bar (docs/features/06-quick-look-and-files.md):
// one item, always there: its icon alone while nothing runs, has just
// finished or failed unseen; otherwise it says how many run and how far
// together (the kit's task summary of their tasks, tasks.ts), how many
// just finished or how many failed. A press opens a popover listing every
// transfer, the uploads (a copy from another machine is one) and the
// downloads together: a running one as its task's progress (TaskProgress:
// name, machine, share, speed, time left, Cancel), a finished one with how
// it ended and its buttons (open it, show it in its folder, download
// again, forget). Cancel All (held) and Clear Finished (at once, with
// Undo) are in its head and its empty space's menu. The guards
// (docs/features/52): Cancel All is held, since a cancelled transfer
// starts over from nothing (from a key or the menu's Enter it asks
// instead); Delete on a running transfer asks first.
//
// A popover rather than a panel: transfers are looked at for a moment
// (how far, where it went, why it failed) and left, so they take no place
// of the rail or the dock. Code that asks a list to show (a toast's Show,
// the explorer's) opens it (watchShowRequests).

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { ArrowDownUp, CircleAlert, CircleCheck, Eraser, X } from 'lucide-react';
import type { StoreApi, UseBoundStore } from 'zustand';
import { t } from '@host/i18n';
import { refreshSaved, useDownloads, type Download } from './download';
import { useTransfers, type Transfer } from './uploads';
import type { ListState } from './transferList';
import { confirmDialog } from '@workspace/ui/dialogState';
import { useStore } from '@host/windowState';
import { List } from '@workspace/ui/Collection';
import type { MenuEntry } from '@workspace/ui/contextMenu';
import { HoldButton } from '@workspace/ui/HoldButton';
import { Popover } from '@workspace/ui/Popover';
import { Spinner } from '@workspace/ui/Spinner';
import { EmptyState } from '@workspace/ui/States';
import { TaskProgress, taskDetail } from '@workspace/ui/TaskProgress';
import { summarize, useTask, useTasks } from '@workspace/ui/tasks';
import { undoToast } from '@workspace/ui/toast';
import { Tooltip } from '@workspace/ui/Tooltip';
import { duration } from '@workspace/ui/time';
import { downloadsSection } from './Downloads';
import { confirmCancel, FINISHED, hideTransfers, showTransfers, useTransfersPopover, type TransferSection } from './rows';
import { isTransferTask } from './tasks';
import { uploadsSection } from './Transfers';
import './transfers.css';

/** The status bar item's id (plugins/transfers/index.ts). */
export const TRANSFERS_STATUS = 'transfers';

/** How long a finished transfer keeps the item saying so, unless the
 * popover was opened since. */
export const RECENT_MS = 30_000;

/** A transfer of the popover's list: an upload or a download. */
type Entry = { kind: 'upload'; x: Transfer } | { kind: 'download'; x: Download };

const keyOf = (e: Entry) => `${e.kind}:${e.x.id}`;

/** What fn makes of a transfer with its kind's section. */
function withSection<R>(e: Entry, fn: <T extends Entry['x']>(section: TransferSection<T>, x: T) => R): R {
  return e.kind === 'upload' ? fn(uploadsSection, e.x) : fn(downloadsSection, e.x);
}

/** Finished items still within the recent-done banner window as of `clock`. */
function recentFinished<T extends { status: string; ended?: number }>(items: readonly T[], seenAt: number, clock: number): T[] {
  const now = Math.max(clock, Date.now());
  return items.filter((x) => x.status === 'done' && x.ended !== undefined && x.ended > seenAt && now - x.ended < RECENT_MS);
}

/** The status bar's item and its popover (see the header). */
export function TransfersStatusItem() {
  const open = useTransfersPopover((s) => s.open);
  const seenAt = useTransfersPopover((s) => s.seenAt);
  const upActive = useTransfers((s) => s.active);
  const upHistory = useTransfers((s) => s.history);
  const downActive = useDownloads((s) => s.active);
  const downHistory = useDownloads((s) => s.history);
  const all = useTasks();
  const button = useRef<HTMLButtonElement>(null);
  const id = useId();
  // Opened from the keyboard (a click of detail 0): its first control takes it.
  const [keyboard, setKeyboard] = useState(false);
  const [clock, setClock] = useState(0);

  const downRunning = downActive.filter((x) => x.status !== 'interrupted');
  const running = upActive.length + downRunning.length;
  const finished = [...upHistory, ...downHistory];
  const failed = finished.filter((x) => x.status === 'failed' && (x.ended ?? 0) > seenAt).length;
  const recent = recentFinished(finished, seenAt, clock);
  // The item is its icon again once the last of the recent ones is no longer recent.
  const lastEnd = recent.length ? Math.max(...recent.map((x) => x.ended!)) : undefined;
  useEffect(() => {
    if (lastEnd === undefined) return;
    const timer = setTimeout(() => setClock(Date.now()), Math.max(0, lastEnd + RECENT_MS - Date.now()) + 1);
    return () => clearTimeout(timer);
  }, [lastEnd]);
  // Shown, the shell is asked where the finished downloads are now.
  useEffect(() => {
    if (!open) return;
    useTransfers.getState().refreshHistory();
    useDownloads.getState().refreshHistory();
    void refreshSaved();
  }, [open]);

  const list = useMemo(() => all.filter(isTransferTask), [all]);

  const sum = summarize(list);
  const n = Math.max(sum.running, running);
  // Nothing to say: the icon alone, still the way to the finished ones.
  const state = running
    ? sum.percent !== undefined
      ? t('ui.tasks.percent', { n, percent: Math.floor(sum.percent) })
      : t('ui.tasks.running', { n })
    : failed
      ? t('ui.tasks.failed', { n: failed })
      : recent.length
        ? t('transfers.done', { n: recent.length })
        : undefined;
  const Icon = failed ? CircleAlert : recent.length ? CircleCheck : ArrowDownUp;
  const lines = list.map((x) => {
    const d = taskDetail(x);
    return d ? `${x.title} · ${d}` : x.title;
  });
  return (
    <>
      <Tooltip content={lines.length ? lines.join('\n') : t('transfers.panel')}>
        <button
          ref={button}
          type="button"
          className="transfers-status"
          data-transfers-status=""
          data-tone={failed ? 'error' : !running && recent.length ? 'done' : undefined}
          data-idle={state === undefined ? '' : undefined}
          aria-label={state === undefined ? t('transfers.panel') : t('transfers.statusLabel', { state })}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={open ? id : undefined}
          onClick={(e) => {
            setKeyboard(e.detail === 0);
            if (open) hideTransfers();
            else showTransfers();
          }}
        >
          {running ? <Spinner /> : <Icon aria-hidden />}
          {state !== undefined && <span>{state}</span>}
          {running > 0 && sum.eta !== undefined && (
            <span className="transfers-status-dim">{t('ui.task.left', { time: duration(sum.eta) })}</span>
          )}
          {running > 0 && failed > 0 && <span className="transfers-status-failed">{t('ui.tasks.failed', { n: failed })}</span>}
        </button>
      </Tooltip>
      <Popover
        open={open}
        anchor={button}
        id={id}
        role="dialog"
        focus={keyboard ? 'first' : undefined}
        placement="top end"
        label={t('transfers.panel')}
        className="transfers-popover"
        onClose={() => hideTransfers()}
      >
        <TransfersList />
      </Popover>
    </>
  );
}

/** A running transfer: its task's progress (until its task is registered,
 * its name). */
function Running({ entry }: { entry: Entry }) {
  const task = useTask(withSection(entry, (s, x) => s.taskId(x)));
  const Icon = withSection(entry, (s) => s.icon);
  return (
    <div className="transfer-running">
      <Icon className="transfer-icon" aria-hidden />
      {task ? <TaskProgress task={task} /> : <span className="transfer-name">{entry.x.name}</span>}
    </div>
  );
}

/** The popover's list: the running transfers in the order they started,
 * then the finished ones, newest first. */
export function TransfersList() {
  const upActive = useTransfers((s) => s.active);
  const upHistory = useTransfers((s) => s.history);
  const downActive = useDownloads((s) => s.active);
  const downHistory = useDownloads((s) => s.history);
  const active: Entry[] = [
    ...upActive.map((x): Entry => ({ kind: 'upload', x })),
    ...downActive.map((x): Entry => ({ kind: 'download', x })),
  ].sort((a, b) => (a.x.started ?? Infinity) - (b.x.started ?? Infinity));
  const history: Entry[] = [
    ...upHistory.map((x): Entry => ({ kind: 'upload', x })),
    ...downHistory.map((x): Entry => ({ kind: 'download', x })),
  ].sort((a, b) => (b.x.ended ?? 0) - (a.x.ended ?? 0));
  const running = new Set(active.filter((e) => e.x.status !== 'interrupted').map(keyOf));
  const items = [...active, ...history];
  const cancellable = active.flatMap((e) => {
    const cancel = withSection(e, (s, x) => s.cancellation(x));
    return cancel ? [{ key: keyOf(e), cancel }] : [];
  });
  const canCancelAll = cancellable.length > 1;
  const cancelAll = () => {
    for (const { cancel } of cancellable) cancel();
  };
  const askCancelAll = () =>
    void confirmDialog({
      title: t('transfers.cancelAllTitle'),
      message: t('transfers.cancelAllConfirm', { n: cancellable.length }),
      confirm: t('transfers.cancelAll'),
      danger: true,
    }).then((ok) => ok && cancelAll());
  /** Clears the finished ones at once, with Undo. */
  const clear = () => {
    const uploads = uploadsSection.clearHistory(upHistory);
    const downloads = downloadsSection.clearHistory(downHistory);
    if (!uploads.length && !downloads.length) return;
    undoToast(t('transfers.cleared'), () => {
      uploadsSection.restoreHistory(uploads);
      downloadsSection.restoreHistory(downloads);
    });
  };
  /** The empty space's menu. */
  const menu = (): MenuEntry[] => [
    ...(canCancelAll
      ? [
          {
            label: t('transfers.cancelAll'),
            icon: <X />,
            danger: true,
            hold: t('transfers.cancelAllConfirm', { n: cancellable.length }),
            run: cancelAll,
          },
        ]
      : []),
    {
      label: t('transfers.clearFinished'),
      icon: <Eraser />,
      disabled: !history.length,
      disabledReason: history.length ? undefined : { text: t('transfers.noHistory') },
      run: clear,
    },
  ];
  return (
    <div className="transfers" data-transfers="">
      <div className="transfers-head">
        <strong className="transfers-title">{t('transfers.panel')}</strong>
        <span className="spacer" />
        {canCancelAll && (
          <HoldButton
            key={JSON.stringify(cancellable.map(({ key }) => key).sort())}
            hint={t('transfers.cancelAllHold', { n: cancellable.length })}
            danger
            className="sm"
            data-transfers-cancel-all=""
            onConfirm={cancelAll}
            onFallback={askCancelAll}
          >
            {t('transfers.cancelAll')}
          </HoldButton>
        )}
        {history.length > 0 && (
          <button type="button" className="sm" data-transfers-clear="" onClick={clear}>
            {t('transfers.clearFinished')}
          </button>
        )}
      </div>
      <List<Entry>
        className="transfers-rows"
        label={t('transfers.panel')}
        items={items}
        getKey={keyOf}
        textValue={(e) => e.x.name}
        rowMenu={({ items: [e] }) => (e ? withSection(e, (s, x) => s.menu(x)) : [])}
        blankMenu={menu}
        onDelete={({ items: [e] }) =>
          e &&
          withSection(e, (s, x) => {
            const cancel = s.cancellation(x);
            if (cancel) void confirmCancel(x.name, cancel);
            else if (FINISHED.has(x.status)) s.forget(x.id);
          })
        }
        empty={<EmptyState icon={<ArrowDownUp />}>{t('transfers.empty')}</EmptyState>}
        renderRow={(e) => {
          if (running.has(keyOf(e))) return <Running entry={e} />;
          return (
            <div className="transfer-item">
              {withSection(e, (s, x) => {
                const Row = s.row;
                return <Row x={x} />;
              })}
            </div>
          );
        }}
        rowActions={(e) => (running.has(keyOf(e)) ? null : withSection(e, (s, x) => s.actions(x)))}
      />
    </div>
  );
}

/** Opens the popover when other code asks a list to show (a toast's Show,
 * the explorer's Show Transfers): the list's request (its panel flag) is
 * taken and cleared. The item comes back if it was hidden from the status
 * bar's menu, since the popover is its own. Returns the end of
 * watching. */
export function watchShowRequests(lists: ReadonlyArray<UseBoundStore<StoreApi<ListState<never>>>>): () => void {
  const offs = lists.map((list) =>
    list.subscribe((s, prev) => {
      if (!s.panel || prev.panel) return;
      list.setState({ panel: false });
      revealTransfers();
    }),
  );
  return () => offs.forEach((off) => off());
}

/** Opens the popover, showing the status item first if it was hidden. */
export function revealTransfers() {
  const s = useStore.getState();
  if (s.hiddenStatusWidgets.includes(TRANSFERS_STATUS)) s.setStatusWidgetVisible(TRANSFERS_STATUS, true);
  showTransfers();
}
