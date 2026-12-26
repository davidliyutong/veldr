// The notification history's status item (notifyHistory.ts): a bell
// with the count of what went unseen, whose press opens the history in a
// popover above it, the newest first. Each entry says what it said, when
// it went and how (expired, dismissed, answered elsewhere…), and keeps its
// action while that can still be taken: an Undo asks the undo history
// (undoHistory.ts), so one whose offer ended shows as no longer possible,
// with why, and one still offered undoes from here as ⌘Z would. An entry
// is cleared by its button, Delete or its menu; Clear All forgets them all.
//
// A popover rather than a panel or the dock: the history is looked at for
// a moment (find the failure missed, take its action) and left, not worked
// beside the panes, so it takes no place of the rail or the dock and gives
// the keyboard back to where it was when it closes. It opens where the
// toasts are: while it shows they give way to it, their time stopped.
import { useEffect, type ReactNode } from 'react';
import { Bell, BellDot, CircleAlert, CircleCheck, Info, ListX, MessageSquareReply, TriangleAlert, Undo2, X } from 'lucide-react';
import { t } from '../i18n/kit';
import { useSecondTick } from '../lib/scheduler';
import { List } from './Collection';
import { disabledTriggerProps } from './disabled';
import { IconButton } from './IconButton';
import { RowContent } from './ListRow';
import {
  clearHistory,
  clearHistoryEntry,
  markHistorySeen,
  setHistoryShown,
  unseenOf,
  useNotificationHistory,
  type HistoryEntry,
  type HistoryKind,
} from './notifyHistory';
import { Popover, usePopoverTrigger } from './Popover';
import { EmptyState } from './States';
import { since } from './time';
import { copyWithFeedback } from './toast';
import { Tooltip } from './Tooltip';
import { undoEntry, undoStateText, useUndoHistory, type UndoEntry } from './undoHistory';

type Data = { [key: `data-${string}`]: string | undefined };

const ICONS: Record<HistoryKind, typeof Info> = {
  info: Info,
  success: CircleCheck,
  warning: TriangleAlert,
  error: CircleAlert,
  undo: Undo2,
  request: MessageSquareReply,
};

/** How an entry went, said. */
function howText(e: HistoryEntry): string {
  switch (e.how) {
    case 'expired':
      return t('ui.history.how.expired');
    case 'dismissed':
      return t('ui.history.how.dismissed');
    case 'acted':
      return t('ui.history.how.acted');
    case 'withdrawn':
      return t('ui.history.how.withdrawn');
    case 'answered':
      return e.answer ? t('ui.history.how.answered', { answer: e.answer }) : t('ui.history.how.answeredHere');
    case 'elsewhere':
      return t('ui.history.how.elsewhere');
    case 'timedOut':
      return t('ui.history.how.timedOut');
  }
}

/** What an entry's action is now: its label, why it cannot be taken
 * (undefined: it can), and what takes it. */
interface EntryAction {
  label: string;
  reason?: string;
  run?(): void;
}

function actionOf(e: HistoryEntry, undos: readonly UndoEntry[]): EntryAction | undefined {
  if (e.undo) {
    const entry = e.undo.entry !== undefined ? undos.find((u) => u.id === e.undo!.entry) : undefined;
    if (!entry) return { label: e.undo.label, reason: t('ui.history.undoGone') };
    const reason = undoStateText(entry);
    return reason ? { label: e.undo.label, reason } : { label: e.undo.label, run: () => void undoEntry(entry.id) };
  }
  return e.action && { label: e.action.label, run: e.action.run };
}

/** The status bar's item: the bell, the unseen count, the history. */
export function NotificationHistoryButton({ className, ...data }: { className?: string } & Data) {
  const list = useNotificationHistory();
  const pop = usePopoverTrigger<HTMLButtonElement>();
  const { count, error } = unseenOf(list);
  // Opened, everything in it is seen, what comes in while it shows too.
  useEffect(() => {
    if (pop.open) markHistorySeen();
  }, [pop.open, list]);
  // The toasts give way to it while it shows.
  useEffect(() => {
    setHistoryShown(pop.open);
    return () => setHistoryShown(false);
  }, [pop.open]);
  const label = count ? t('ui.history.unseen', { n: count }) : t('ui.history.title');
  return (
    <>
      <Tooltip content={label}>
        <button
          type="button"
          {...pop.triggerProps}
          className={['ui-history-trigger', className].filter(Boolean).join(' ')}
          aria-label={label}
          data-unseen={count || undefined}
          data-tone={count ? (error ? 'error' : 'accent') : undefined}
          {...data}
        >
          {count ? <BellDot aria-hidden /> : <Bell aria-hidden />}
          {count > 0 && <span className="ui-history-count">{count > 99 ? '99+' : count}</span>}
        </button>
      </Tooltip>
      <Popover {...pop.popoverProps} placement="top end" label={t('ui.history.title')} className="ui-history">
        <NotificationHistoryList onDone={() => pop.setOpen(false)} />
      </Popover>
    </>
  );
}

/** The history's list, with its head (its name, Clear All). onDone: an
 * action taken from it (the popover closes). */
export function NotificationHistoryList({ onDone }: { onDone?(): void }) {
  const list = useNotificationHistory();
  const undos = useUndoHistory();
  // The times say "2 min ago" and move on while it shows.
  const now = useSecondTick(true);
  const take = (a: EntryAction) => {
    a.run?.();
    onDone?.();
  };
  return (
    <div className="ui-history-body" data-notification-history="">
      <div className="ui-history-head">
        <strong className="ui-history-title">{t('ui.history.title')}</strong>
        <span className="spacer" />
        <IconButton
          icon={ListX}
          label={t('ui.history.clearAll')}
          disabledReason={list.length ? undefined : { text: t('ui.history.empty') }}
          onPress={() => clearHistory()}
          data-action="clear-all"
        />
      </div>
      <List<HistoryEntry>
        label={t('ui.history.title')}
        className="ui-history-list"
        items={list}
        getKey={(e) => String(e.id)}
        textValue={(e) => e.text}
        renderRow={(e) => {
          // An Undo's entry is drawn as one, whatever kind its toast was.
          const Icon = e.undo ? Undo2 : ICONS[e.kind];
          const a = actionOf(e, undos);
          const meta = [since(e.left, now), howText(e), a?.reason].filter(Boolean).join(' · ');
          return (
            <span className="ui-history-entry" data-kind={e.kind} data-how={e.how} data-history-entry={e.id}>
              <RowContent icon={<Icon aria-hidden />} title={e.text} meta={meta} />
            </span>
          );
        }}
        rowActions={(e) => {
          const a = actionOf(e, undos);
          return (
            <>
              {a && <ActionButton action={a} onTake={() => take(a)} />}
              <IconButton icon={X} label={t('ui.history.clear')} onPress={() => clearHistoryEntry(e.id)} data-action="clear" />
            </>
          );
        }}
        onDelete={({ items }) => {
          for (const e of items) clearHistoryEntry(e.id);
        }}
        rowMenu={({ items }) => {
          const e = items[0];
          if (!e) return [];
          const a = actionOf(e, undos);
          return [
            ...(a
              ? [{ label: a.label, disabled: !!a.reason, disabledReason: a.reason ? { text: a.reason } : undefined, run: () => take(a) }]
              : []),
            { label: t('ui.history.copy'), run: () => void copyWithFeedback(e.text) },
            'sep' as const,
            { label: t('ui.history.clear'), run: () => clearHistoryEntry(e.id) },
          ];
        }}
        blankMenu={() => [{ label: t('ui.history.clearAll'), disabled: !list.length, run: () => clearHistory() }]}
        empty={<EmptyState icon={<Bell />}>{t('ui.history.empty')}</EmptyState>}
      />
    </div>
  );
}

/** An entry's action: a text button, aria-disabled with why while it
 * cannot be taken. */
function ActionButton({ action, onTake }: { action: EntryAction; onTake(): void }): ReactNode {
  return (
    <Tooltip content={action.reason}>
      <button
        type="button"
        className="sm ui-history-action"
        data-action="take"
        {...disabledTriggerProps(action.reason ? { text: action.reason } : undefined)}
        onClick={onTake}
      >
        {action.label}
      </button>
    </Tooltip>
  );
}
