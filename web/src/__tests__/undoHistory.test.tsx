// @vitest-environment jsdom
//
// The window's undo history (ui/undoHistory.ts): every Undo the app offers
// (undoToast, a closing's toast) is an entry, the newest first; Undo
// (app.undo, ⌘Z/Ctrl+Z outside fields, editors and terminals) undoes the
// newest that can still be undone, one per press; an entry whose offer
// ended, that was undone or whose undo failed stays, greyed, saying why;
// Undo History… lists them and undoes one from its row.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {} } }));

import '../commands/commands';
import { closingGroup, notifyUndoClose, rememberClosed, resetClosed, takeClosed } from '../workbench/closedPanes';
import { undoHistoryDialog, useDialog } from '../dialog';
import { t } from '../i18n';
import registry from '../../../spec/generated/registry.json';
import { useKeys } from '../commands/keybindings';
import { commandEnabled, handleKey, runCommand } from '../commands/keymap';
import { collectBrowserShortcuts } from '../plugins/browser/BrowserLayer';
import { useStore } from '../state/store';
import type * as L from '../workbench/layout';
import { undoToast } from '../ui/toast';
import {
  canUndo,
  MAX_UNDO_ENTRIES,
  recordUndo,
  resetUndoHistory,
  undoEntries,
  undoEntryOfToast,
  undoLatest,
  undoStateText,
} from '../ui/undoHistory';
import { Dialogs } from '../components/Dialogs';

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

const states = () => undoEntries().map((e) => [e.label, e.state]);
const flush = () => act(async () => {});

beforeEach(() => {
  resetUndoHistory();
  resetClosed();
  useStore.setState({ toasts: [], viewOnly: false });
});

afterEach(() => {
  vi.useRealTimers();
  resetUndoHistory();
  resetClosed();
  useStore.setState({ toasts: [] });
  document.body.innerHTML = '';
});

describe('undo history', () => {
  it('holds every undoToast, the newest first; Undo takes the newest, then the next', async () => {
    const undone: string[] = [];
    undoToast('Moved a', () => undone.push('a'));
    undoToast('Moved b', () => undone.push('b'));
    expect(states()).toEqual([
      ['Moved b', 'ready'],
      ['Moved a', 'ready'],
    ]);
    expect(canUndo()).toBe(true);
    expect(await undoLatest()).toBe(true);
    expect(undone).toEqual(['b']);
    // Its toast went with it; the other stays.
    expect(useStore.getState().toasts.map((x) => x.msg)).toEqual(['Moved a']);
    expect(await undoLatest()).toBe(true);
    expect(undone).toEqual(['b', 'a']);
    expect(states()).toEqual([
      ['Moved b', 'undone'],
      ['Moved a', 'undone'],
    ]);
    expect(canUndo()).toBe(false);
    expect(await undoLatest()).toBe(false);
    expect(undoStateText(undoEntries()[0])).toBe(t('undo.state.undone'));
  });

  it("is the toast's Undo too: the entry is undone once, from either", async () => {
    const undo = vi.fn();
    const id = undoToast('Removed x', undo)!;
    expect(undoEntryOfToast(id)?.label).toBe('Removed x');
    act(() =>
      useStore
        .getState()
        .toasts.find((x) => x.id === id)!
        .action!.run(),
    );
    await flush();
    expect(undo).toHaveBeenCalledTimes(1);
    expect(await undoLatest()).toBe(false);
    expect(undo).toHaveBeenCalledTimes(1);
    expect(states()).toEqual([['Removed x', 'undone']]);
  });

  it("can be undone for its toast's time, which stops while the toasts' clocks do; then it is greyed", async () => {
    vi.useFakeTimers();
    const undo = vi.fn();
    const h = recordUndo({ label: 'Cleared', undo, ttl: 1000 });
    vi.advanceTimersByTime(600);
    h.hold(true, 400);
    vi.advanceTimersByTime(5000);
    expect(canUndo()).toBe(true);
    h.hold(false, 400);
    vi.advanceTimersByTime(401);
    expect(states()).toEqual([['Cleared', 'expired']]);
    expect(undoStateText(undoEntries()[0])).toBe(t('undo.state.expired'));
    expect(await undoLatest()).toBe(false);
    expect(undo).not.toHaveBeenCalled();
  });

  it('skips what can no longer be undone for the newest that can', async () => {
    vi.useFakeTimers();
    const older = vi.fn();
    recordUndo({ label: 'older', undo: older, ttl: 60_000 });
    recordUndo({ label: 'gone', undo: () => {}, ttl: 60_000, live: () => false });
    recordUndo({ label: 'short', undo: () => {}, ttl: 10 });
    vi.advanceTimersByTime(20);
    expect(await undoLatest()).toBe(true);
    expect(older).toHaveBeenCalledTimes(1);
    expect(states()).toEqual([
      ['short', 'expired'],
      ['gone', 'expired'],
      ['older', 'undone'],
    ]);
  });

  it('says why an undo failed, in its entry and a toast', async () => {
    undoToast('Renamed', () => Promise.reject(new Error('the file is gone')));
    expect(await undoLatest()).toBe(false);
    const [e] = undoEntries();
    expect(e.state).toBe('failed');
    expect(undoStateText(e)).toBe(t('ui.undoFailedWhy', { reason: 'the file is gone' }));
    expect(useStore.getState().toasts.map((x) => [x.msg, x.kind])).toEqual([
      [t('ui.undoFailedWhy', { reason: 'the file is gone' }), 'error'],
    ]);
  });

  it('keeps the newest MAX_UNDO_ENTRIES', () => {
    for (let i = 0; i < MAX_UNDO_ENTRIES + 5; i++) recordUndo({ label: `e${i}`, undo: () => {}, ttl: 1000 });
    const list = undoEntries();
    expect(list).toHaveLength(MAX_UNDO_ENTRIES);
    expect(list[0].label).toBe(`e${MAX_UNDO_ENTRIES + 4}`);
    expect(list[list.length - 1].label).toBe('e5');
  });

  it('holds closings: Undo Close taking one marks it undone, its time over marks it expired', async () => {
    const now = Date.now();
    const g1 = closingGroup();
    const g2 = closingGroup();
    rememberClosed('m', layout(), ['t1'], now, g1);
    rememberClosed('m', layout(), ['t2'], now, g2);
    const undo1 = vi.fn(() => takeClosed(Date.now(), g1));
    notifyUndoClose(g1, t('closed.pane'), undo1);
    notifyUndoClose(g2, t('closed.tab'), () => takeClosed(Date.now(), g2));
    // Undo Close (cmd+shift+t) takes the newest closing: its entry is undone.
    takeClosed(Date.now());
    expect(states()).toEqual([
      [t('closed.tab'), 'undone'],
      [t('closed.pane'), 'ready'],
    ]);
    // Undo runs the older closing's own undo.
    expect(await undoLatest()).toBe(true);
    expect(undo1).toHaveBeenCalledTimes(1);
    expect(states()).toEqual([
      [t('closed.tab'), 'undone'],
      [t('closed.pane'), 'undone'],
    ]);
    expect(useStore.getState().toasts).toEqual([]);

    // A closing whose time is over: expired.
    const g3 = closingGroup();
    rememberClosed('m', layout(), ['t1'], now - 60_000, g3);
    notifyUndoClose(g3, 'old', () => {});
    takeClosed(Date.now(), closingGroup());
    expect(undoEntries()[0]).toMatchObject({ label: 'old', state: 'expired' });
  });
});

describe('Undo (app.undo)', () => {
  const press = (init: KeyboardEventInit, ctx: 'terminal' | 'shell') => {
    const ev = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
    return { handled: handleKey(ev, ctx), ev };
  };

  it("runs on Ctrl+Z outside terminals on Windows and Linux, never in one (the program's suspend)", async () => {
    const undo = vi.fn();
    undoToast('Moved', undo);
    // In a terminal: the program gets the key.
    expect(press({ key: 'z', code: 'KeyZ', ctrlKey: true }, 'shell').handled).toBe(false);
    expect(undo).not.toHaveBeenCalled();
    const r = press({ key: 'z', code: 'KeyZ', ctrlKey: true }, 'terminal');
    expect(r.handled).toBe(true);
    expect(r.ev.defaultPrevented).toBe(true);
    await flush();
    expect(undo).toHaveBeenCalledTimes(1);
    // It says what it undid.
    expect(useStore.getState().toasts.map((x) => x.msg)).toContain(t('undo.done', { what: 'Moved' }));
    // Nothing left: the key is left alone.
    expect(press({ key: 'z', code: 'KeyZ', ctrlKey: true }, 'terminal').handled).toBe(false);
  });

  it("is Cmd+Z on macOS and Ctrl+Z elsewhere, bound where 'editor' applies: never in a terminal", () => {
    const keys = registry.keybindings as Record<string, { key: string; command: string; when: string }[]>;
    const of = (p: string) => keys[p].filter((b) => b.command === 'app.undo');
    expect(of('mac')).toEqual([{ key: 'cmd+z', command: 'app.undo', when: 'editor' }]);
    for (const p of ['windows', 'linux']) expect(of(p)).toEqual([{ key: 'ctrl+z', command: 'app.undo', when: 'editor' }]);
    expect(useKeys.getState().effective.some((b) => b.command === 'app.undo')).toBe(true);
  });

  it('leaves the key to what undoes its own changes (the whiteboard), and is listed in the palette while it can run', () => {
    undoToast('Moved', () => {});
    expect(commandEnabled('app.undo')).toBe(true);
    const board = document.createElement('div');
    board.className = 'excalidraw';
    const canvas = document.createElement('div');
    canvas.tabIndex = 0;
    board.appendChild(canvas);
    document.body.appendChild(board);
    canvas.focus();
    expect(commandEnabled('app.undo')).toBe(false);
    canvas.blur();
    expect(commandEnabled('app.undo')).toBe(true);
  });

  it('is not a key browser panes and VS Code forward: they undo their own edits', () => {
    expect(collectBrowserShortcuts([{ key: 'cmd+z', command: 'app.undo', when: 'editor' }])).toEqual([]);
  });
});

describe('Undo History…', () => {
  let root: Root | undefined;
  afterEach(() => {
    act(() => root?.unmount());
    root = undefined;
    useDialog.setState({ current: undefined });
  });

  it('lists the entries, greys those that cannot be undone with why, and undoes one from its row', async () => {
    const undo = vi.fn();
    recordUndo({ label: 'Tab closed.', undo, ttl: 60_000 });
    const done = recordUndo({ label: 'Pane closed.', undo: () => {}, ttl: 60_000 });
    await done.run();
    const host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root!.render(createElement(Dialogs)));
    act(() => runCommand('app.undoHistory'));
    await flush();
    const dialog = document.querySelector('[data-undo-history]')!;
    expect(dialog).toBeTruthy();
    const entries = [...dialog.querySelectorAll('[data-undo-state]')];
    expect(entries.map((e) => [e.textContent?.includes('Pane closed.') ? 'pane' : 'tab', e.getAttribute('data-undo-state')])).toEqual([
      ['pane', 'undone'],
      ['tab', 'ready'],
    ]);
    expect(entries[0].textContent).toContain(t('undo.state.undone'));
    // Only the one that can be undone has an Undo button.
    const buttons = dialog.querySelectorAll<HTMLButtonElement>('[data-undo-entry]');
    expect(buttons).toHaveLength(1);
    act(() => buttons[0].click());
    await flush();
    expect(undo).toHaveBeenCalledTimes(1);
    expect(useDialog.getState().current).toBeUndefined();
  });

  it('says there is nothing yet, and resolves when it closes', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root!.render(createElement(Dialogs)));
    let closed = false;
    act(() => void undoHistoryDialog().then(() => (closed = true)));
    await flush();
    expect(document.querySelector('[data-undo-history]')?.textContent).toContain(t('undo.history.empty'));
    const done = [...document.querySelectorAll<HTMLButtonElement>('[data-undo-history] button')].find(
      (b) => b.textContent === t('undo.history.done'),
    )!;
    act(() => done.click());
    await flush();
    expect(closed).toBe(true);
  });
});
