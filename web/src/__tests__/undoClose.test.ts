// The time to undo a close is the setting layout.undoClose, read when the close happens.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hasClosed, notifyUndoClose, rememberClosed, resetClosed, takeClosed, undoMs } from '../closedPanes';
import { t } from '../i18n';
import { useSettings } from '../settings';
import { useStore } from '../state/store';
import type * as L from '../term/layout';

const layout = (): L.Layout => ({
  version: 2,
  workspaces: [
    {
      id: 'wwwwwwww',
      name: 'w',
      cwd: '',
      tabs: [{ root: { split: 'horizontal', ratio: 0.5, children: [{ terminal: 't1' }, { terminal: 't2' }] }, focused: 't1' }],
      selected: 0,
    },
  ],
  selected: 0,
});

const initial = useSettings.getState().values;
const setUndo = (seconds: number) =>
  useSettings.setState({ values: { ...initial, 'layout.undoClose': { value: seconds, source: 'user' } } as never });

describe('layout.undoClose', () => {
  beforeEach(() => {
    resetClosed();
    useStore.setState({ toasts: [] });
  });
  afterEach(() => {
    useSettings.setState({ values: initial });
    useStore.setState({ toasts: [] });
    vi.useRealTimers();
  });

  it('is 5 s by default', () => {
    expect(undoMs()).toBe(5000);
  });

  it('gives a close the deadline of the setting at that time, and Undo works until then', () => {
    setUndo(30);
    const now = 1_000_000;
    const first = rememberClosed('m', layout(), ['t2'], now)!;
    expect(first.deadline).toBe(now + 30_000);
    // The setting changes afterwards: the record keeps its deadline.
    setUndo(5);
    expect(first.deadline).toBe(now + 30_000);
    const second = rememberClosed('m', layout(), ['t1'], now + 1000)!;
    expect(second.deadline).toBe(now + 1000 + 5000);
    expect(hasClosed(now + 10_000)).toBe(true);
    expect(takeClosed(now + 10_000).tabs[0]?.deadline).toBe(now + 30_000);
  });

  it('disables undo retention and toast when layout.undoClose is 0', () => {
    setUndo(0);
    expect(undoMs()).toBe(0);
    const now = 1_000_000;
    const rec = rememberClosed('m', layout(), ['t2'], now)!;
    expect(rec.deadline).toBe(now);
    expect(hasClosed(now)).toBe(false);
    expect(notifyUndoClose(t('closed.pane'), () => {})).toBeUndefined();
    expect(useStore.getState().toasts).toEqual([]);
  });

  it('shows a non-sticky Undo toast via notifyUndoClose and dismisses stale undo toasts on takeClosed', () => {
    vi.useFakeTimers();
    setUndo(5);
    const onUndo = vi.fn();
    const now = 2_000_000;
    rememberClosed('m', layout(), ['t2'], now);
    const id = notifyUndoClose(t('closed.pane'), onUndo);
    expect(id).toBeDefined();

    // Also verify unrelated toasts are left intact when undo toasts clear.
    useStore.getState().toast('Unrelated info');
    const undoToast = useStore.getState().toasts.find((toast) => toast.id === id);
    expect(undoToast).toMatchObject({ msg: t('closed.pane') });
    expect(undoToast?.action?.label).toBe(t('closed.undo'));
    expect(undoToast?.action?.sticky).toBeFalsy();
    expect(undoToast?.action?.ttl).toBe(5000);

    // Invoking the Undo action button calls the callback.
    undoToast!.action!.run();
    expect(onUndo).toHaveBeenCalledTimes(1);

    // Popping the last closed group (e.g. via keyboard shortcut) dismisses the stale Undo toast.
    const taken = takeClosed(now + 100);
    expect(taken.tabs).toHaveLength(1);
    expect(useStore.getState().toasts.map((toast) => toast.msg)).toEqual(['Unrelated info']);
  });
});
