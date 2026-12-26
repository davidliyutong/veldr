// @vitest-environment jsdom
//
// The kit's feedback beside the notification area: a long task's progress
// (ui/tasks.ts, TaskProgress: percent or indeterminate, speed and time left
// from the progress, a guarded Cancel, Move to Background, the status bar's
// sum); a pane's one-line notice (NoticeBar and its presets: cut text whole
// in its hint, at most three actions, never wrapped); and the empty and failed states' buttons.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { withTestRoot } from '@workspace/ui/testing/teardown';

import { t } from '@workspace/ui/kit';
import {
  AgentNotice,
  ConflictNotice,
  deferredView,
  EmptyState,
  ErrorState,
  HOLD_MS,
  NoticeBar,
  OfflineNotice,
  registerTask,
  summarize,
  TaskProgress,
  TaskSummary,
  useTask,
  type Task,
} from '@workspace/ui';
import { resetTasks } from '@workspace/ui/tasks';
import { duration } from '@workspace/ui/time';
import { tooltipText } from '@workspace/ui/testing';

// Node's file system, without its types in the browser project; the tests
// run in the web UI's directory.
const fsModule = 'node:fs';
const fs = (await import(/* @vite-ignore */ fsModule)) as { readFileSync(p: string, enc: 'utf8'): string };

const ui = withTestRoot();
const render = ui.render;
const $ = <T extends HTMLElement = HTMLElement>(sel: string) => ui.host.querySelector<T>(sel);
const $$ = (sel: string) => [...ui.host.querySelectorAll<HTMLElement>(sel)];
const pass = (ms: number) => act(() => vi.advanceTimersByTime(ms));

afterEach(() => {
  ui.unmount();
  act(() => resetTasks());
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function Shown({ id }: { id: string }) {
  const task = useTask(id);
  return task ? <TaskProgress task={task} /> : null;
}

describe('a long task', () => {
  it('shows its percent, how much of how much, its speed and the time left, measured from its progress', () => {
    vi.useFakeTimers();
    const h = registerTask({ id: 'up', title: 'Uploading notes.zip', done: 0, total: 4000, unit: 'bytes' });
    render(<Shown id="up" />);
    const bar = $('[role="progressbar"]')!;
    expect(bar.getAttribute('aria-valuenow')).toBe('0');
    pass(1000);
    act(() => h.update({ done: 1000, detail: 'notes.zip' }));
    expect(bar.getAttribute('aria-valuenow')).toBe('25');
    expect($('.ui-task-fill')!.style.transform).toBe('scaleX(0.25)');
    expect($('.ui-task-percent')!.textContent).toBe('25%');
    // Non-finite or negative percent values clamp cleanly to scaleX(0) rather than scaleX(NaN).
    render(
      <TaskProgress
        task={{
          id: 'nan',
          title: 'Bad',
          state: 'running',
          percent: Number.NaN,
          unit: 'bytes',
          background: false,
          startedAt: 0,
          registration: 1,
        }}
      />,
    );
    expect($('.ui-task-fill')!.style.transform).toBe('scaleX(0)');
    render(<Shown id="up" />);
    // 1000 bytes in a second: 1 KB/s, 3 s left.
    const detail = $('[data-detail]')!.textContent!;
    expect(detail).toContain(t('ui.task.amount', { done: '1000 B', total: '3.9 KB' }));
    expect(detail).toContain(t('ui.task.speed', { speed: '1000 B' }));
    expect(detail).toContain(t('ui.task.left', { time: duration(3000) }));
    expect($('.ui-task-item')!.textContent).toBe('notes.zip');
    // A second of no progress moves the average, not to nothing.
    pass(1000);
    act(() => h.update({ done: 1000 }));
    expect($('[data-detail]')!.textContent).toContain(t('ui.task.speed', { speed: '700 B' }));
    act(() => h.done());
    expect($('[data-task]')).toBeNull();
  });

  it('is indeterminate without a total, and says so to assistive technology', () => {
    registerTask({ id: 'idx', title: 'Indexing' });
    render(<Shown id="idx" />);
    const bar = $('[role="progressbar"]')!;
    expect($('[data-task]')!.hasAttribute('data-indeterminate')).toBe(true);
    expect(bar.hasAttribute('aria-valuenow')).toBe(false);
    expect($('.ui-task-percent')).toBeNull();
  });

  it('is cancelled at once, after a hold when it ends running work, or after asking', async () => {
    vi.useFakeTimers();
    const run = vi.fn();
    registerTask({ id: 'a', title: 'A', cancel: { run } });
    render(<Shown id="a" />);
    act(() => $<HTMLButtonElement>('[data-action="cancel"]')!.click());
    expect(run).toHaveBeenCalledTimes(1);

    // Held: a click only says how, a hold cancels.
    const held = vi.fn();
    registerTask({ id: 'b', title: 'B', cancel: { run: held, hold: 'Stops the upload of 3 files' } });
    render(<Shown id="b" />);
    const button = $<HTMLButtonElement>('[data-action="cancel"]')!;
    expect(button.classList.contains('ui-hold')).toBe(true);
    act(() => button.click());
    expect(held).not.toHaveBeenCalled();
    act(() => void button.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 })));
    pass(HOLD_MS);
    expect(held).toHaveBeenCalledTimes(1);

    // Asked first: only a yes cancels.
    const asked = vi.fn();
    let answer = false;
    const confirm = vi.fn(async () => answer);
    registerTask({ id: 'c', title: 'C', cancel: { run: asked, confirm } });
    render(<Shown id="c" />);
    await act(async () => $<HTMLButtonElement>('[data-action="cancel"]')!.click());
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(asked).not.toHaveBeenCalled();
    answer = true;
    await act(async () => $<HTMLButtonElement>('[data-action="cancel"]')!.click());
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it('retires the old handle and pending cancellation when an id is reused', async () => {
    const run = vi.fn();
    let accept!: (ok: boolean) => void;
    const confirm = () =>
      new Promise<boolean>((resolve) => {
        accept = resolve;
      });
    const old = registerTask({ id: 'deploy:m', title: 'First', cancel: { run, confirm } });
    render(<Shown id="deploy:m" />);
    act(() => $<HTMLButtonElement>('[data-action="cancel"]')!.click());
    await act(async () => {
      registerTask({ id: 'deploy:m', title: 'Next', cancel: { run } });
      old.update({ title: 'Late' });
      old.fail('Late');
      old.done();
      old.remove();
      accept(true);
    });
    expect(run).not.toHaveBeenCalled();
    expect($('.ui-task')?.textContent).toContain('Next');
    act(() => $<HTMLButtonElement>('[data-action="cancel"]')!.click());
    expect(run).toHaveBeenCalledOnce();
  });

  it('moves to the background, where the status bar keeps it', () => {
    const onBackground = vi.fn();
    registerTask({ id: 'up', title: 'Uploading', done: 50, total: 200, onBackground });
    render(
      <>
        <Shown id="up" />
        <TaskSummary />
      </>,
    );
    act(() => $<HTMLButtonElement>('[data-action="background"]')!.click());
    expect(onBackground).toHaveBeenCalledTimes(1);
    expect($('[data-action="background"]')).toBeNull();
    const summary = $('.ui-task-summary')!;
    expect(summary.dataset.tasks).toBe('1');
    expect(summary.textContent).toContain(t('ui.tasks.percent', { n: 1, percent: 25 }));
    expect(tooltipText(summary)).toContain('Uploading');
  });

  it('sums only the tasks a status item lists, when it says which', () => {
    registerTask({ id: 'upload:1', title: 'Uploading', done: 50, total: 100 });
    registerTask({ id: 'deploy:m', title: 'Installing the node…' });
    render(<TaskSummary which={(x) => x.id.startsWith('upload:')} />);
    const summary = $('.ui-task-summary')!;
    expect(summary.dataset.tasks).toBe('1');
    // The other task's indeterminate share does not hide this one's.
    expect(summary.textContent).toContain(t('ui.tasks.percent', { n: 1, percent: 50 }));
    expect(tooltipText(summary)).not.toContain('Installing');
  });

  it('says why it failed and stays until removed; the status bar counts it', () => {
    const h = registerTask({ id: 'x', title: 'Installing', done: 1, total: 2, cancel: { run: () => {} } });
    render(
      <>
        <Shown id="x" />
        <TaskSummary />
      </>,
    );
    act(() => h.fail('The disk is full.'));
    expect($('[data-task]')!.dataset.state).toBe('failed');
    expect($('[role="alert"]')!.textContent).toBe('The disk is full.');
    expect($('[data-action="cancel"]')).toBeNull();
    expect($('.ui-task-summary')!.textContent).toBe(t('ui.tasks.failed', { n: 1 }));
    act(() => h.remove());
    expect($('[data-task]')).toBeNull();
    expect($('.ui-task-summary')).toBeNull();
  });

  it('sums the running tasks: by size within one unit, the longest time left, nothing while one is indeterminate', () => {
    const task = (p: Partial<Task>): Task => ({
      registration: 1,
      id: '',
      title: '',
      unit: 'bytes',
      startedAt: 0,
      state: 'running',
      background: false,
      ...p,
    });
    const a = task({ done: 100, total: 100, percent: 100, eta: 0 });
    const b = task({ done: 0, total: 300, percent: 0, eta: 9000 });
    expect(summarize([a, b])).toEqual({ running: 2, background: 0, failed: 0, percent: 25, eta: 9000 });
    expect(summarize([a, task({ unit: 'items', done: 0, total: 4, percent: 0 })]).percent).toBe(50);
    expect(summarize([a, task({})]).percent).toBeUndefined();
    expect(summarize([a, task({})]).eta).toBeUndefined();
    expect(summarize([task({ state: 'failed' })])).toEqual({ running: 0, background: 0, failed: 1 });
  });
});

describe('NoticeBar', () => {
  it('keeps to one line: its text is cut, whole in its hint only then, and its actions never wrap', () => {
    const css = fs.readFileSync('../packages/ui/src/ui/ui.css', 'utf8');
    const rule = (sel: string) => new RegExp(`${sel.replace(/[.[\]]/g, '\\$&')} \\{[^}]*\\}`).exec(css)?.[0] ?? '';
    expect(rule('.ui-notice')).toContain('flex-wrap: nowrap');
    expect(rule('.ui-notice-actions')).toContain('flex-wrap: nowrap');
    expect(rule('.ui-truncate')).toContain('white-space: nowrap');
    expect(rule('.ui-truncate')).toContain('text-overflow: ellipsis');

    const text = 'The vault was changed on another client while you edited it';
    render(<NoticeBar text={text} />);
    expect(tooltipText($('.ui-truncate')!)).toBeNull();
    // Cut by its box: the whole text is its hint.
    vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('ui-truncate') ? 400 : 0;
    });
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('ui-truncate') ? 120 : 0;
    });
    render(<NoticeBar text={`${text}.`} />);
    expect($('.ui-truncate')!.dataset.truncated).toBe('true');
    expect(tooltipText($('.ui-truncate')!)).toBe(`${text}.`);
  });

  it('draws its actions in one bar that folds into a "⋯", the suggested one primary, a disabled one with its reason, and a dismiss', () => {
    const ran: string[] = [];
    const onDismiss = vi.fn();
    const action = (label: string, more: object = {}) => ({ label, onPress: () => ran.push(label), ...more });
    render(
      <NoticeBar
        status="error"
        text="Could not save."
        actions={[
          action('Retry', { primary: true }),
          action('Save As…'),
          action('Discard', { disabledReason: 'viewOnly' }),
          action('Fourth'),
        ]}
        onDismiss={onDismiss}
      />,
    );
    const bar = $('.ui-notice')!;
    expect(bar.dataset.tone).toBe('danger');
    expect(bar.getAttribute('role')).toBe('alert');
    // One toolbar (the kit's ActionBar): all of them while they fit.
    expect($('.ui-notice-actions')!.getAttribute('role')).toBe('toolbar');
    const buttons = $$('.ui-notice-actions .ui-action-custom button');
    expect(buttons.map((b) => b.textContent)).toEqual(['Retry', 'Save As…', 'Discard', 'Fourth']);
    expect(buttons[0].classList.contains('primary')).toBe(true);
    expect(buttons[2].getAttribute('aria-disabled')).toBe('true');
    expect(tooltipText(buttons[2])).toBe(t('ui.disabled.viewOnly'));
    act(() => buttons[2].click());
    act(() => buttons[0].click());
    expect(ran).toEqual(['Retry']);
    act(() => $<HTMLButtonElement>('[data-action="dismiss"]')!.click());
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('folds the actions that do not fit into a "⋯", the last first and never the suggested one', () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const width = this.classList.contains('ui-notice-actions')
        ? 100
        : this.classList.contains('ui-action-custom')
          ? 60
          : this.hasAttribute('data-ghost-icon')
            ? 24
            : 0;
      return { width, height: 20, left: 0, top: 0, right: width, bottom: 20, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    });
    const action = (label: string, more: object = {}) => ({ label, onPress: () => {}, ...more });
    render(
      <NoticeBar text="Disconnected." actions={[action('Retry', { primary: true }), action('Paired Hubs'), action('Switch to Local')]} />,
    );
    const folded = $$('.ui-notice-actions [data-folded]').map((el) => el.textContent);
    expect(folded).toEqual(['Paired Hubs', 'Switch to Local']);
    expect($('.ui-notice-actions [data-action-more]')).not.toBeNull();
    vi.restoreAllMocks();
  });

  it('has presets: a conflict (see the changes, use mine, use theirs), offline (neutral), an agent at work', () => {
    const mine = vi.fn();
    const theirs = vi.fn();
    const diff = vi.fn();
    render(<ConflictNotice what="GITHUB_TOKEN" onDiff={diff} onMine={mine} onTheirs={theirs} />);
    expect($('[data-notice="conflict"]')!.dataset.tone).toBe('warning');
    expect($('.ui-truncate')!.textContent).toBe(t('ui.notice.conflict.named', { what: 'GITHUB_TOKEN' }));
    expect($$('button').map((b) => b.textContent)).toEqual([
      t('ui.notice.conflict.diff'),
      t('ui.notice.conflict.mine'),
      t('ui.notice.conflict.theirs'),
    ]);
    // Neither side is suggested over the other.
    expect($('button.primary')).toBeNull();
    act(() => $<HTMLButtonElement>('[data-action="theirs"]')!.click());
    expect(theirs).toHaveBeenCalledTimes(1);

    const retry = vi.fn();
    render(<OfflineNotice onRetry={retry} />);
    expect($('[data-notice="offline"]')!.dataset.tone).toBe('neutral');
    act(() => $<HTMLButtonElement>('[data-action="retry"]')!.click());
    expect(retry).toHaveBeenCalledTimes(1);

    const take = vi.fn();
    const stop = vi.fn();
    render(<AgentNotice agent="Claude" onTakeOver={take} onStop={stop} />);
    expect($('.ui-truncate')!.textContent).toBe(t('ui.notice.agent', { agent: 'Claude' }));
    act(() => $<HTMLButtonElement>('[data-action="take-over"]')!.click());
    act(() => $<HTMLButtonElement>('[data-action="stop"]')!.click());
    expect([take.mock.calls.length, stop.mock.calls.length]).toEqual([1, 1]);

    // In the caller's words; neither action where it cannot act, saying why.
    render(<AgentNotice agent="Claude" text="Claude drives this page." onTakeOver={take} onStop={stop} disabledReason="viewOnly" />);
    expect($('.ui-truncate')!.textContent).toBe('Claude drives this page.');
    for (const action of ['take-over', 'stop']) {
      const b = $<HTMLButtonElement>(`[data-action="${action}"]`)!;
      expect(b.getAttribute('aria-disabled')).toBe('true');
      act(() => b.click());
    }
    expect([take.mock.calls.length, stop.mock.calls.length]).toEqual([1, 1]);
  });
});

describe('empty and failed states', () => {
  it('name the next step on the primary button, a second one quieter, and keep an action of the caller’s', () => {
    const add = vi.fn();
    const learn = vi.fn();
    render(
      <EmptyState
        title="No variables yet"
        action={{ label: 'Add a Variable', onPress: add, 'data-action': 'add' }}
        secondary={{ label: 'Import…', onPress: learn }}
      >
        Variables are kept on the hub.
      </EmptyState>,
    );
    const buttons = $$('.ui-empty-actions button');
    expect(buttons.map((b) => [b.textContent, b.className])).toEqual([
      ['Add a Variable', 'primary'],
      ['Import…', 'ghost'],
    ]);
    act(() => buttons[0].click());
    act(() => buttons[1].click());
    expect([add.mock.calls.length, learn.mock.calls.length]).toEqual([1, 1]);
    expect($('.ui-empty-title')!.textContent).toBe('No variables yet');
    // An element of the caller's is drawn as it was.
    render(<EmptyState action={<button data-own="">Mine</button>}>Nothing here.</EmptyState>);
    expect($('.empty-note > [data-own]')).not.toBeNull();
    expect($('.ui-empty-actions')).toBeNull();
  });

  it('a failure offers Try Again (or the caller’s word) and another way out', () => {
    const retry = vi.fn();
    const other = vi.fn();
    render(<ErrorState onRetry={retry}>It failed.</ErrorState>);
    expect($('[role="alert"] [data-action="retry"]')!.textContent).toBe(t('ui.retry'));
    render(
      <ErrorState onRetry={retry} retryLabel="Connect Again" action={{ label: 'Open Settings', onPress: other }}>
        It failed.
      </ErrorState>,
    );
    expect($$('.ui-error-actions button').map((b) => b.textContent)).toEqual(['Open Settings', 'Connect Again']);
    act(() => $<HTMLButtonElement>('[data-action="retry"]')!.click());
    expect(retry).toHaveBeenCalledTimes(1);
  });
});

it('shares a page import and retries with the current visit after a load failure', async () => {
  let finish!: () => void;
  const ready = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let loads = 0;
  const Page = deferredView<{ visit: string }>(async () => {
    if (++loads === 1) throw new Error('unavailable');
    await ready;
    return ({ visit }: { visit: string }) => <span>{visit}</span>;
  });
  await ui.renderAsync(
    <>
      <Page visit="old" />
      <Page visit="other" />
    </>,
  );
  expect(loads).toBe(1);
  expect($$('[role="alert"]')).toHaveLength(2);
  await act(async () => $('[data-action="retry"]')!.click());
  render(<Page visit="current" />);
  await act(async () => finish());
  expect(loads).toBe(2);
  expect(ui.host.textContent).toBe('current');
});
