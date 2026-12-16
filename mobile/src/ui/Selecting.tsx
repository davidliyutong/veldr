// A list selecting its rows (docs/features/53-mobile-pwa.md#selecting-rows):
// in its page's bar Cancel, how many rows are checked and Select all (or
// none); each row a check mark that a tap sets or clears; at the foot, over
// the home indicator, the actions on the rows checked, each counting the
// rows it applies to and guarded as the kit's guards say
// (docs/features/52-ui-components.md#guards): run at once, held, or asked
// first in a dialog that names them.
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Circle, CircleCheck } from 'lucide-react';
import { Dialog } from '@workspace/ui/Dialog';
import { HoldButton } from '@workspace/ui/HoldButton';
import { useApp } from '../app/context.ts';
import { batchTargets, endGuard, nameList, outcomeText, runOnRows, stopGuard, type BatchGuard, type SelectedRow } from '../app/batch.ts';
import type { ListSelection } from '../app/selectMode.ts';
import { t } from '../i18n/index.ts';
import { useMobileStore } from '../state/mobileStore.ts';
import { AppBar } from './AppBar.tsx';
import { errorText } from './errorText.ts';
import './select.css';

/** A row's check mark while its list selects. */
export function CheckMark({ picked }: { readonly picked: boolean }) {
  return (
    <span className={`m-check${picked ? ' on' : ''}`} aria-hidden>
      {picked ? <CircleCheck /> : <Circle />}
    </span>
  );
}

/** The page's bar while its list selects: Cancel, the count, Select all or none. */
export function SelectingBar({
  selection,
  total,
  below,
}: {
  readonly selection: ListSelection;
  readonly total: number;
  readonly below?: ReactNode;
}) {
  const count = selection.keys.length;
  const every = total > 0 && count >= total;
  return (
    <AppBar
      leading={
        <button type="button" className="m-bar-text" onClick={selection.stop} data-select="cancel">
          {t('dialog.cancel')}
        </button>
      }
      title={<span aria-live="polite">{count ? t('select.count', { count }) : t('select.title')}</span>}
      actions={
        <button type="button" className="m-bar-text" disabled={total === 0} onClick={() => selection.all(!every)} data-select="all">
          {every ? t('select.none') : t('select.all')}
        </button>
      }
      below={below}
    />
  );
}

/** The actions on the rows checked, at the page's foot. */
export function SelectingFoot({ count, children }: { readonly count: number; readonly children?: ReactNode }) {
  const empty = !children || (Array.isArray(children) && children.every((c) => !c));
  return (
    <div className="m-select-foot" role="toolbar" aria-label={t('select.actions')}>
      {count === 0 ? (
        <span className="m-select-hint">{t('select.hint')}</span>
      ) : empty ? (
        <span className="m-select-hint">{t('select.nothing')}</span>
      ) : (
        children
      )}
    </div>
  );
}

/** One action on the rows checked, guarded: at once, held (a click that
 * cannot be held asks), or asked first, the keyboard on Cancel. */
export function GuardedAction({
  id,
  label,
  guard,
  hint,
  ask,
  run,
  disabled,
}: {
  readonly id: string;
  readonly label: string;
  readonly guard: BatchGuard;
  /** What a hold let go too early says. */
  readonly hint?: string;
  /** The dialog's title, what it says is lost, and its button. */
  readonly ask?: { readonly title: string; readonly body: string; readonly confirm: string };
  readonly run: () => void;
  readonly disabled?: boolean;
}) {
  const [asking, setAsking] = useState(false);
  const dialog = asking && ask && (
    <Dialog title={ask.title} onCancel={() => setAsking(false)} data-dialog={id}>
      <div className="dialog-body">{ask.body}</div>
      <div className="dialog-actions">
        <button type="button" autoFocus onClick={() => setAsking(false)}>
          {t('dialog.cancel')}
        </button>
        <button
          type="button"
          className="primary danger"
          onClick={() => {
            setAsking(false);
            run();
          }}
        >
          {ask.confirm}
        </button>
      </div>
    </Dialog>
  );
  if (guard === 'hold') {
    return (
      <>
        <HoldButton hint={hint ?? label} danger disabled={disabled} onConfirm={run} onFallback={() => setAsking(true)} data-action={id}>
          {label}
        </HoldButton>
        {dialog}
      </>
    );
  }
  return (
    <>
      <button
        type="button"
        className={guard === 'confirm' ? 'danger' : undefined}
        disabled={disabled}
        onClick={() => (guard === 'confirm' ? setAsking(true) : run())}
        data-action={id}
      >
        {label}
      </button>
      {dialog}
    </>
  );
}

/** The actions on chats, agents and terminals checked (the home list's,
 * Chats not open's): mark seen, archive (chats in no pane, `archive`),
 * stop their agents, end their terminals; the selection ends once one runs. */
export function RowBatchActions({
  rows,
  archive,
  onDone,
}: {
  readonly rows: readonly SelectedRow[];
  readonly archive: boolean;
  readonly onDone: () => void;
}) {
  const { hub, session } = useApp();
  const chats = useMobileStore((s) => s.chatStates);
  const connected = useMobileStore((s) => s.connectionStatus === 'connected');
  const targets = useMemo(() => batchTargets(rows, chats, { archive }), [rows, chats, archive]);
  useEffect(
    () =>
      hub.ops.onConnection((up) => {
        if (!up) onDone();
      }),
    [hub.ops, onDone],
  );
  const id = hub.ops.connectionId;
  const current = () => id !== null && id === hub.ops.connectionId;
  const say = (text: string, undo?: () => void) => {
    if (!current()) return;
    const restore = () => {
      if (current()) undo?.();
    };
    useMobileStore.getState().showUndo({ text, ...(undo ? { undo: restore } : {}) });
  };
  const ops = () => (current() ? hub.ops : null);

  const markSeen = () => {
    for (const c of targets.seen) session.handleChatSeen(c.machineId, c.chatId, c.seq);
    onDone();
  };

  const archiveAll = async () => {
    const o = ops();
    if (!o) return;
    const list = targets.archive;
    onDone();
    const res = await runOnRows(o, list, (c) => o.call('chat.archive', { machineId: c.machineId, chatId: c.chatId }));
    const restore = () =>
      void runOnRows(o, res.done, (c) => o.call('chat.unarchive', { machineId: c.machineId, chatId: c.chatId })).then((back) => {
        if (back.failed.length || back.skipped.length) say(outcomeText({ ...back, done: [] }, () => '', errorText));
      });
    say(
      outcomeText(
        res,
        (done) => (done.length === 1 ? t('row.archived', { title: done[0]!.title }) : t('select.archived', { count: done.length })),
        errorText,
      ),
      res.done.length ? restore : undefined,
    );
  };

  const stopAll = async () => {
    const o = ops();
    if (!o) return;
    const list = targets.stop;
    onDone();
    const res = await runOnRows(o, list, (c) => o.call('chat.close', { machineId: c.machineId, chatId: c.chatId }));
    say(
      outcomeText(
        res,
        (done) => (done.length === 1 ? t('row.stopped', { title: done[0]!.title }) : t('select.stopped', { count: done.length })),
        errorText,
      ),
    );
  };

  const endAll = async () => {
    const o = ops();
    if (!o) return;
    const list = targets.end;
    onDone();
    const res = await runOnRows(o, list, (x) => o.call('terminal.kill', { machineId: x.machineId, terminal: x.terminal }));
    say(
      outcomeText(
        res,
        (done) => (done.length === 1 ? t('row.ended', { title: done[0]!.title }) : t('select.ended', { count: done.length })),
        errorText,
      ),
    );
  };

  const stopWorking = targets.stop.filter((c) => c.running).length;
  const endWorking = targets.end.filter((x) => x.atWork).length;
  const one = <T extends { readonly title: string }>(list: readonly T[]) => list.length === 1;
  return (
    <SelectingFoot count={rows.length}>
      {targets.seen.length > 0 && (
        <GuardedAction id="seen" label={t('select.markSeen', { count: targets.seen.length })} guard="none" run={markSeen} />
      )}
      {targets.archive.length > 0 && (
        <GuardedAction
          id="archive"
          label={t('select.archive', { count: targets.archive.length })}
          guard="none"
          disabled={!connected}
          run={() => void archiveAll()}
        />
      )}
      {targets.stop.length > 0 && (
        <GuardedAction
          id="stop"
          label={t('select.stopAgents', { count: targets.stop.length })}
          guard={stopGuard(targets.stop)}
          hint={t('select.holdStopAgents', { count: targets.stop.length })}
          ask={
            one(targets.stop)
              ? {
                  title: t('row.stopAgentTitle', { title: targets.stop[0]!.title }),
                  body: t('row.stopAgentBody'),
                  confirm: t('row.stopAgent'),
                }
              : {
                  title: t('select.stopAgentsTitle', { count: targets.stop.length }),
                  body: t('select.stopAgentsBody', { names: nameList(targets.stop.map((c) => c.title)), working: stopWorking }),
                  confirm: t('select.stopAgents', { count: targets.stop.length }),
                }
          }
          disabled={!connected}
          run={() => void stopAll()}
        />
      )}
      {targets.end.length > 0 && (
        <GuardedAction
          id="end"
          label={t('select.endTerminals', { count: targets.end.length })}
          guard={endGuard(targets.end)}
          hint={t('select.holdEndTerminals', { count: targets.end.length })}
          ask={
            one(targets.end)
              ? {
                  title: t('row.endTerminalTitle', { title: targets.end[0]!.title }),
                  body: [t('row.endTerminalBody'), endWorking ? t('row.endTerminalAgent') : ''].filter(Boolean).join(' '),
                  confirm: t('row.endTerminal'),
                }
              : {
                  title: t('select.endTerminalsTitle', { count: targets.end.length }),
                  body: t('select.endTerminalsBody', { names: nameList(targets.end.map((x) => x.title)), working: endWorking }),
                  confirm: t('select.endTerminals', { count: targets.end.length }),
                }
          }
          disabled={!connected}
          run={() => void endAll()}
        />
      )}
    </SelectingFoot>
  );
}
