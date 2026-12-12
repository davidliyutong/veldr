// @vitest-environment jsdom
//
// The window's notification history (ui/notifyHistory.ts, NotificationHistory.tsx):
// every toast that leaves is kept with how it left (its time ran out, it
// was dismissed, its action was taken, the app took it away), but a copy's
// echo; a request card that goes is kept with its outcome (answered here,
// elsewhere, past its deadline); what went without the user is unseen and
// counted on the status bar's bell until the history is opened; an entry
// keeps its action while it can still be taken, an Undo as the undo
// history says (no longer possible, with why); entries are cleared one by
// one or all together; at most MAX_HISTORY are kept.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { Notifications } from '../components/Notifications';
import { t } from '../i18n';
import { resumeToasts, useStore } from '../state/store';
import { RequestCard, RequestStack, copyWithFeedback, showToast, undoToast } from '../ui';
import { NotificationHistoryButton } from '../ui/NotificationHistory';
import { resetNotifications } from '../ui/notifications';
import {
  MAX_HISTORY,
  historyEntries,
  recordNotification,
  resetNotificationHistory,
  unseenOf,
  type HistoryEntry,
} from '../ui/notifyHistory';
import { resetOverlays } from '../ui/overlay';
import { resetUndoHistory, undoEntries, undoStateText } from '../ui/undoHistory';
import { tooltipText } from './tooltipText';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
const render = (el: ReactElement) => act(() => root.render(el));
const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector<T>(sel);
const $$ = (sel: string) => [...document.querySelectorAll<HTMLElement>(sel)];
const pass = (ms: number) => act(() => vi.advanceTimersByTime(ms));
const click = (el: Element | null) => act(() => (el as HTMLElement).click());
const entries = () => historyEntries().map((e) => [e.text, e.kind, e.how, e.seen]);
/** A toast of the notification area by what it says. */
const toastOf = (msg: string) => $$('[data-toast]').find((x) => x.querySelector('.ui-toast-msg')?.textContent === msg) ?? null;

beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  useStore.setState({ toasts: [] });
  resetNotificationHistory();
  resetUndoHistory();
});

afterEach(() => {
  resumeToasts();
  act(() => root.unmount());
  host.remove();
  resetOverlays();
  resetNotifications();
  useStore.setState({ toasts: [] });
  resetNotificationHistory();
  resetUndoHistory();
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('toasts that leave', () => {
  it('are kept with how they left: their time ran out (unseen), dismissed, acted on, taken away by the app', async () => {
    vi.useFakeTimers();
    render(<Notifications />);
    act(() => void showToast('Pushed', 'success'));
    act(() => void showToast('Push failed', 'error'));
    const show = vi.fn();
    act(() => void showToast('Agent done', 'info', { label: 'Show', run: show }));
    act(() => void showToast('Fetched'));
    // Dismissed by its button, acted on by its action.
    await click(toastOf('Push failed')!.querySelector('[data-action="dismiss"]'));
    await click(toastOf('Agent done')!.querySelector('[data-toast-action]'));
    expect(show).toHaveBeenCalledTimes(1);
    // Taken away by the app.
    act(() => useStore.setState((s) => ({ toasts: s.toasts.filter((x) => x.msg !== 'Fetched') })));
    // The first one's time runs out.
    pass(5000);
    expect(entries()).toEqual([
      ['Pushed', 'success', 'expired', false],
      ['Fetched', 'info', 'withdrawn', true],
      ['Agent done', 'info', 'acted', true],
      ['Push failed', 'error', 'dismissed', true],
    ]);
    // An action that is no Undo stays offered.
    expect(historyEntries()[2].action?.label).toBe('Show');
    expect(unseenOf(historyEntries())).toEqual({ count: 1, error: false });
  });

  it('keeps no echo of a copy', async () => {
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: vi.fn(async () => {}) } });
    vi.useFakeTimers();
    render(<Notifications />);
    await act(async () => void (await copyWithFeedback('text')));
    expect(useStore.getState().toasts.map((x) => x.msg)).toEqual([t('ui.copied')]);
    pass(5000);
    expect(useStore.getState().toasts).toEqual([]);
    expect(historyEntries()).toEqual([]);
  });

  it('keeps at most MAX_HISTORY entries, the newest first', () => {
    for (let i = 0; i < MAX_HISTORY + 5; i++) recordNotification({ text: `n${i}`, kind: 'info', at: i, how: 'expired' });
    const list = historyEntries();
    expect(list).toHaveLength(MAX_HISTORY);
    expect(list[0].text).toBe(`n${MAX_HISTORY + 4}`);
    expect(list.at(-1)!.text).toBe('n5');
  });
});

/** The history, opened from its status bar button. */
function open() {
  const button = $('[data-status-widget="app.notifications"]')!;
  act(() => button.click());
  return $('[data-notification-history]')!;
}
const rows = () => $$('[data-history-entry]');

describe('the status bar’s history', () => {
  it('counts what went unseen, in the error’s tone when a failure is among them, and opening it sees them all', () => {
    render(<NotificationHistoryButton data-status-widget="app.notifications" />);
    const button = $('[data-status-widget="app.notifications"]')!;
    expect(button.dataset.unseen).toBeUndefined();
    expect(button.getAttribute('aria-label')).toBe(t('ui.history.title'));
    act(() => {
      recordNotification({ text: 'Saved', kind: 'success', at: 1, how: 'dismissed' });
      recordNotification({ text: 'Synced', kind: 'info', at: 2, how: 'expired' });
      recordNotification({ text: 'Failed', kind: 'error', at: 3, how: 'expired' });
    });
    expect(button.dataset.unseen).toBe('2');
    expect(button.dataset.tone).toBe('error');
    expect(button.getAttribute('aria-label')).toBe(t('ui.history.unseen', { n: 2 }));
    expect(tooltipText(button)).toBe(t('ui.history.unseen', { n: 2 }));
    const list = open();
    expect(list.querySelector('[role="grid"], [role="treegrid"], [role="listbox"], [role="list"]')).not.toBeNull();
    expect(rows().map((r) => r.querySelector('.ui-row-title')?.textContent)).toEqual(['Failed', 'Synced', 'Saved']);
    expect(rows().map((r) => r.dataset.kind)).toEqual(['error', 'info', 'success']);
    expect(rows()[0].querySelector('.ui-row-meta')?.textContent).toContain(t('ui.history.how.expired'));
    expect(historyEntries().every((e) => e.seen)).toBe(true);
    expect(button.dataset.unseen).toBeUndefined();
  });

  it('opens where the toasts are: they give way to it, their time stopped, and come back when it closes', () => {
    vi.useFakeTimers();
    render(
      <>
        <Notifications />
        <NotificationHistoryButton data-status-widget="app.notifications" />
      </>,
    );
    act(() => void showToast('Pushed'));
    expect($$('[data-toast]')).toHaveLength(1);
    open();
    pass(1000);
    expect($$('[data-toast]:not([data-state="closed"])')).toHaveLength(0);
    // Its time stopped: it is still the store's long after its own.
    pass(10_000);
    expect(useStore.getState().toasts.map((x) => x.msg)).toEqual(['Pushed']);
    act(() => $('[data-status-widget="app.notifications"]')!.click());
    expect($('[data-notification-history]')).toBeNull();
    expect($$('[data-toast]').map((x) => x.textContent)).toEqual([expect.stringContaining('Pushed')]);
  });

  it('clears one entry by its button or Delete, and all by Clear All', () => {
    act(() => {
      for (const text of ['a', 'b', 'c']) recordNotification({ text, kind: 'info', at: 1, how: 'dismissed' });
    });
    render(<NotificationHistoryButton data-status-widget="app.notifications" />);
    open();
    const clear = (text: string) =>
      rows()
        .find((r) => r.querySelector('.ui-row-title')?.textContent === text)!
        .closest('[role="row"], .ui-collection-row')!
        .querySelector<HTMLElement>('[data-action="clear"]')!;
    act(() => clear('b').click());
    expect(historyEntries().map((e: HistoryEntry) => e.text)).toEqual(['c', 'a']);
    act(() => $('[data-action="clear-all"]')!.click());
    expect(historyEntries()).toEqual([]);
    expect($('[data-notification-history]')!.textContent).toContain(t('ui.history.empty'));
  });

  it('takes an entry’s action from the history, and closes', () => {
    const show = vi.fn();
    act(() => void recordNotification({ text: 'Agent done', kind: 'info', at: 1, how: 'expired', action: { label: 'Show', run: show } }));
    render(<NotificationHistoryButton data-status-widget="app.notifications" />);
    open();
    const take = $<HTMLButtonElement>('[data-notification-history] [data-action="take"]')!;
    expect(take.textContent).toBe('Show');
    expect(take.getAttribute('aria-disabled')).toBeNull();
    act(() => take.click());
    expect(show).toHaveBeenCalledTimes(1);
    expect($('[data-notification-history]')).toBeNull();
  });

  it('shows an Undo whose offer ended as no longer possible, saying why; one still offered undoes from here', async () => {
    vi.useFakeTimers();
    render(
      <>
        <Notifications />
        <NotificationHistoryButton data-status-widget="app.notifications" />
      </>,
    );
    const undoA = vi.fn();
    const undoB = vi.fn();
    act(() => void undoToast('Closed A', undoA, { ttl: 4000 }));
    act(() => void undoToast('Closed B', undoB, { ttl: 4000 }));
    // B is dismissed early: its offer stands for its time.
    await click(toastOf('Closed B')!.querySelector('[data-action="dismiss"]'));
    pass(1000);
    open();
    const row = (text: string) =>
      rows()
        .find((r) => r.querySelector('.ui-row-title')?.textContent === text)!
        .closest('.ui-collection-row')!;
    const takeB = row('Closed B').querySelector<HTMLButtonElement>('[data-action="take"]')!;
    expect(takeB.getAttribute('aria-disabled')).toBeNull();
    await act(async () => takeB.click());
    expect(undoB).toHaveBeenCalledTimes(1);
    // A's time runs out: no longer possible, with the undo history's why.
    pass(4000);
    open();
    const takeA = row('Closed A').querySelector<HTMLButtonElement>('[data-action="take"]')!;
    expect(takeA.getAttribute('aria-disabled')).toBe('true');
    const why = undoStateText(undoEntries().find((e) => e.label === 'Closed A')!)!;
    expect(why).toBeTruthy();
    vi.useRealTimers();
    // From its row (the list's keys: → goes to a row's controls).
    act(() => (row('Closed A') as HTMLElement).focus());
    expect(tooltipText(takeA)).toBe(why);
    expect(row('Closed A').querySelector('.ui-row-meta')?.textContent).toContain(why);
    act(() => takeA.click());
    expect(undoA).not.toHaveBeenCalled();
  });
});

describe('requests that go', () => {
  const card = (props: Partial<Parameters<typeof RequestCard>[0]> = {}) => (
    <RequestStack label="Requests">
      <RequestCard
        title="Agent approval required"
        history={{ key: 'r1', text: 'Close terminal 3' }}
        deny={{ label: 'Deny', onPress: () => {} }}
        allow={{ label: 'Approve', onPress: () => {} }}
        {...props}
      />
    </RequestStack>
  );
  const gone = async () => {
    await act(async () => root.render(<></>));
    await act(async () => {
      await Promise.resolve();
    });
  };

  it('are kept with the answer given here', async () => {
    render(card());
    act(() => $<HTMLButtonElement>('button.primary')!.click());
    await gone();
    expect(historyEntries().map((e) => [e.text, e.kind, e.how, e.answer, e.seen])).toEqual([
      ['Agent approval required: Close terminal 3', 'request', 'answered', 'Approve', true],
    ]);
  });

  it('are kept as answered elsewhere before their deadline, timed out after it, unseen either way', async () => {
    render(card({ deadline: Date.now() + 60_000 }));
    await gone();
    render(card({ deadline: Date.now() - 1 }));
    await gone();
    expect(historyEntries().map((e) => [e.how, e.seen])).toEqual([
      ['timedOut', false],
      ['elsewhere', false],
    ]);
  });

  it('count an answer sent from the card’s field as answered here, one that failed as not', async () => {
    render(card({ busy: true }));
    await gone();
    render(card());
    act(() => $<HTMLButtonElement>('button.ghost')!.click());
    render(card({ error: 'refused' }));
    await gone();
    expect(historyEntries().map((e) => [e.how, e.answer])).toEqual([
      ['elsewhere', undefined],
      ['answered', undefined],
    ]);
  });

  it('are kept once however many cards showed them, or however often a card was mounted again', async () => {
    const approval = (
      <RequestCard
        title="Agent approval required"
        history={{ key: 'r1', text: 'Close terminal 3' }}
        deny={{ label: 'Deny', onPress: () => {} }}
        allow={{ label: 'Approve', onPress: () => {} }}
      />
    );
    render(
      <RequestStack label="Requests">
        {approval}
        {approval}
      </RequestStack>,
    );
    act(() => $<HTMLButtonElement>('button.primary')!.click());
    // Mounted again under another parent: still the one request.
    render(<div>{card()}</div>);
    await act(async () => {
      await Promise.resolve();
    });
    expect(historyEntries()).toEqual([]);
    await gone();
    expect(historyEntries().map((e) => [e.how, e.answer])).toEqual([['answered', 'Approve']]);
  });

  it('are not kept from a record (inline), nor without history', async () => {
    render(card({ inline: true }));
    await gone();
    render(card({ history: undefined }));
    await gone();
    expect(historyEntries()).toEqual([]);
  });
});
