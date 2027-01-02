// A long task where it was started (ui/tasks.ts): its title, a bar of how
// far it is (moving while that is unknown), how much of how much, its speed
// and the time it has left, and its buttons: Move to Background, and Cancel
// with the guard its task names (held, or asked first, when it ends running
// work). The buttons are explicit on touch screens too: nothing acts on a
// long press of the task. TaskSummary is the status bar's sum of them all.
import { useMemo, type ReactNode } from 'react';
import { useProgressBar } from 'react-aria';
import { Loader2 } from 'lucide-react';
import { t } from '../i18n/kit';
import { HoldButton } from './HoldButton';
import { currentTask, moveTaskToBackground, summarize, useTasks, type Task } from './tasks';
import { duration } from './time';
import { Tooltip } from './Tooltip';

/** A size in bytes, as a person reads it. */
export function byteSize(n: number): string {
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(1)} GB`;
}

const amount = (task: Task, n: number) => (task.unit === 'bytes' ? byteSize(n) : String(Math.round(n)));

/** The line under the bar: how much of how much, the speed, the time left. */
export function taskDetail(task: Task): string {
  if (task.state === 'failed') return task.error ?? '';
  const parts: string[] = [];
  if (task.done !== undefined && task.total !== undefined)
    parts.push(t('ui.task.amount', { done: amount(task, task.done), total: amount(task, task.total) }));
  else if (task.done !== undefined && task.unit === 'bytes') parts.push(byteSize(task.done));
  if (task.speed !== undefined && task.speed > 0 && task.unit === 'bytes') parts.push(t('ui.task.speed', { speed: byteSize(task.speed) }));
  if (task.eta !== undefined) parts.push(t('ui.task.left', { time: duration(task.eta) }));
  return parts.join(' · ');
}

function Cancel({ task }: { task: Task }) {
  const c = task.cancel!;
  const label = c.label ?? t('ui.task.cancel');
  const run = () => {
    if (currentTask(task)) void c.run();
  };
  const asked = async () => {
    if (!c.confirm || (await c.confirm())) run();
  };
  if (c.hold)
    return (
      <HoldButton
        hint={c.hold}
        danger
        className="sm"
        onConfirm={run}
        onFallback={c.confirm ? () => void asked() : undefined}
        data-action="cancel"
      >
        {label}
      </HoldButton>
    );
  return (
    <button type="button" className="sm" data-action="cancel" onClick={() => void asked()}>
      {label}
    </button>
  );
}

/** A task where it was started; action is what ends it there when that is
 * not its own Cancel (a connecting machine's Stop), at the end of its first
 * line. */
export function TaskProgress({ task, action }: { task: Task; action?: ReactNode }) {
  const failed = task.state === 'failed';
  const indeterminate = !failed && task.percent === undefined;
  const { progressBarProps, labelProps } = useProgressBar({
    label: task.title,
    value: task.percent ?? 0,
    isIndeterminate: indeterminate,
  });
  const detail = taskDetail(task);
  const rawPct = task.percent ?? 0;
  const fill = (Number.isFinite(rawPct) ? Math.max(0, Math.min(100, rawPct)) : 0) / 100;
  return (
    <div className="ui-task" data-task={task.id} data-state={task.state} data-indeterminate={indeterminate || undefined}>
      <div className="ui-task-head">
        <span {...labelProps} className="ui-task-title">
          {task.title}
        </span>
        {task.percent !== undefined && !failed && <span className="ui-task-percent">{Math.floor(task.percent)}%</span>}
        {action}
      </div>
      <div {...progressBarProps} className="ui-task-bar">
        <div className="ui-task-fill" style={indeterminate ? undefined : { transform: `scaleX(${fill})` }} />
      </div>
      {(task.detail || detail) && (
        <div className="ui-task-detail" role={failed ? 'alert' : undefined}>
          {task.detail && !failed && <span className="ui-task-item">{task.detail}</span>}
          {detail && <span data-detail="">{detail}</span>}
        </div>
      )}
      {!failed && (task.onBackground || task.cancel) && (
        <div className="ui-task-actions">
          {task.onBackground && !task.background && (
            <button type="button" className="sm ghost" data-action="background" onClick={() => moveTaskToBackground(task.id, task)}>
              {t('ui.task.background')}
            </button>
          )}
          {task.cancel && <Cancel key={task.registration} task={task} />}
        </div>
      )}
    </div>
  );
}

/** The status bar's sum of the running tasks: how many, how far together
 * and the time left, every one in its Tooltip; nothing while none runs. A
 * press opens where they are listed (onOpen); an item that lists only some
 * tasks sums only those (which), so a press never opens a list without the
 * task it counted. */
export function TaskSummary({ onOpen, which }: { onOpen?(): void; which?(task: Task): boolean }) {
  const all = useTasks();
  const list = useMemo(() => (which ? all.filter(which) : all), [all, which]);
  const s = summarize(list);
  if (!s.running && !s.failed) return null;
  const text =
    s.running === 0
      ? t('ui.tasks.failed', { n: s.failed })
      : s.percent !== undefined
        ? t('ui.tasks.percent', { n: s.running, percent: Math.floor(s.percent) })
        : t('ui.tasks.running', { n: s.running });
  const lines = list.map((x) => {
    const d = taskDetail(x);
    return d ? `${x.title} · ${d}` : x.title;
  });
  return (
    <Tooltip content={lines.join('\n')}>
      <button
        type="button"
        className="ui-task-summary"
        data-tasks={s.running}
        data-failed={s.failed || undefined}
        aria-label={text}
        onClick={onOpen}
      >
        {s.running > 0 && <Loader2 aria-hidden className="spin" />}
        <span>{text}</span>
        {s.eta !== undefined && <span className="ui-task-summary-eta">{t('ui.task.left', { time: duration(s.eta) })}</span>}
      </button>
    </Tooltip>
  );
}
