// The navigation (app/nav.ts, app/navigation.ts): the places a stack holds,
// each entered as a history entry, left one at a time by the back gesture,
// read back after a reload; a deep link opened above the home list; the
// place kept per Hub shown again; another Hub's places left.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

// The terminal page's emulator in jsdom (vtStage.ts).
vi.mock('@workspace/terminal/vt/module', async (a) => (await import('./vtStage.ts')).moduleMock(a));
vi.mock('@workspace/terminal/vt/atlas', async (a) => (await import('./vtStage.ts')).atlasMock(a));
vi.mock('@workspace/terminal/vt/renderer', async (a) => (await import('./vtStage.ts')).rendererMock(a));

import { App } from '../App.tsx';
import {
  basePage,
  HISTORY_KEY,
  HOME,
  HOME_STACK,
  NavHistory,
  overlay,
  popTo,
  pushEntry,
  readStack,
  SELECT_HISTORY_KEY,
  type HistoryLike,
  type NavEntry,
  type NavStack,
} from '../app/nav.ts';
import { navigate, navigateBack } from '../app/navigation.ts';
import { t } from '../i18n/index.ts';
import { useMobileStore } from '../state/mobileStore.ts';
import { LOCAL_ACCOUNT_ID, MemoryIndexedDbDriver, MobileNamespaceStore } from '../storage/index.ts';
import { paneHandle } from '@workspace/terminal/panes';
import { createFakeLink } from './fakeLink.ts';
import { at, button, elapse, startAt, until, useFakeClock } from './screens.ts';
import { stage } from './vtStage.ts';
import type { MobileOpsClient } from '../ops/index.ts';

const CHAT: NavEntry = { page: 'chat', machineId: 'm1', chatId: 'c0123456789abcdef' };
const TERM: NavEntry = { page: 'terminal', machineId: 'm1', terminal: 't1' };
const MENU: NavEntry = { page: 'menu', menu: 'root' };
const APPEARANCE: NavEntry = { page: 'menu', menu: 'appearance' };

/** A History of entries in memory: go() moves later, as a browser's does,
 * and fires popstate with the entry's state. */
function memoryHistory() {
  const target = new EventTarget();
  const entries: unknown[] = [null];
  let index = 0;
  const pending: Array<() => void> = [];
  const history: HistoryLike = {
    get state() {
      return entries[index];
    },
    pushState(data) {
      entries.splice(index + 1, entries.length, data);
      index = entries.length - 1;
    },
    replaceState(data) {
      entries[index] = data;
    },
    go(delta) {
      pending.push(() => {
        const next = Math.max(0, Math.min(entries.length - 1, index + delta));
        if (next === index) return;
        index = next;
        const ev = new Event('popstate') as Event & { state?: unknown };
        Object.defineProperty(ev, 'state', { value: entries[index] });
        target.dispatchEvent(ev);
      });
    },
  };
  return {
    history,
    target,
    entries,
    get index() {
      return index;
    },
    /** The traversals asked for happen. */
    settle() {
      while (pending.length > 0) pending.shift()!();
    },
  };
}

function keeper(mem: ReturnType<typeof memoryHistory>) {
  let stack: NavStack = HOME_STACK;
  const nav = new NavHistory({ history: mem.history, target: mem.target, get: () => stack, set: (s) => (stack = s) });
  return { nav, stack: () => stack };
}

describe('the navigation stack', () => {
  it('enters a place once, leaves down to a depth, and tells the page under the layers', () => {
    let s = pushEntry(HOME_STACK, CHAT);
    expect(pushEntry(s, CHAT)).toBe(s);
    s = pushEntry(pushEntry(s, MENU), APPEARANCE);
    expect(basePage(s)).toEqual(CHAT);
    expect(overlay(s)).toEqual(APPEARANCE);
    expect(overlay(pushEntry(s, TERM))).toBeNull();
    expect(popTo(s, 1)).toEqual([HOME, CHAT]);
    expect(popTo(s, -3)).toEqual(HOME_STACK);
    expect(basePage(HOME_STACK)).toEqual(HOME);
  });

  it('reads back only stacks it wrote: the home list at the bottom, every place known', () => {
    expect(readStack([HOME, CHAT, { page: 'menu', menu: 'hub', hubId: 'h1' }])).toEqual([
      HOME,
      CHAT,
      { page: 'menu', menu: 'hub', hubId: 'h1' },
    ]);
    for (const bad of [
      null,
      [],
      [CHAT],
      [HOME, HOME],
      [HOME, { page: 'chat', machineId: 'm1' }],
      [HOME, { page: 'menu', menu: 'nope' }],
      [HOME, { page: 'x' }],
    ])
      expect([bad, readStack(bad)]).toEqual([bad, null]);
  });
});

describe('the stack in the history', () => {
  it('enters each place as a history entry and leaves one at a time, as the back gesture does', () => {
    const mem = memoryHistory();
    const { nav, stack } = keeper(mem);
    nav.start();
    nav.push(MENU);
    nav.push(APPEARANCE);
    expect(stack()).toEqual([HOME, MENU, APPEARANCE]);
    expect(mem.entries).toHaveLength(3);

    // The back gesture: the browser goes back an entry.
    mem.history.go(-1);
    mem.settle();
    expect(stack()).toEqual([HOME, MENU]);
    nav.back();
    mem.settle();
    expect(stack()).toEqual(HOME_STACK);
    // At the home list the app's own back does nothing: the app is not left.
    nav.back();
    mem.settle();
    expect(mem.index).toBe(0);
    // Forward again shows the places the entry holds.
    mem.history.go(2);
    mem.settle();
    expect(stack()).toEqual([HOME, MENU, APPEARANCE]);
  });

  it('reopens the same menu on a new hub before the old history traversal has landed', () => {
    const mem = memoryHistory();
    const { nav, stack } = keeper(mem);
    nav.start();
    nav.push(MENU);
    nav.backTo(0);
    nav.push(MENU);
    mem.settle();
    expect(stack()).toEqual([HOME, MENU]);
    expect(mem.index).toBe(1);
    nav.back();
    mem.settle();
    expect(stack()).toEqual(HOME_STACK);
  });

  it('keeps only new destinations when several actions race a return to the home list', () => {
    const mem = memoryHistory();
    const { nav, stack } = keeper(mem);
    nav.start();
    nav.push(CHAT);
    nav.push(MENU);
    nav.back();
    nav.backTo(0);
    nav.push(TERM);
    nav.push(MENU);
    nav.back();
    expect(stack()).toEqual([HOME, TERM]);
    mem.settle();
    expect(stack()).toEqual([HOME, TERM]);
    expect(mem.index).toBe(1);
    expect(mem.history.state).toMatchObject({ [HISTORY_KEY]: [HOME, TERM] });
  });

  it('never leaves past the home list when going back twice before the history moved', () => {
    const mem = memoryHistory();
    const { nav, stack } = keeper(mem);
    nav.start();
    nav.push(CHAT);
    nav.push({ page: 'sessionMenu' });
    nav.back();
    nav.back();
    nav.back();
    mem.settle();
    expect(stack()).toEqual(HOME_STACK);
    expect(mem.index).toBe(0);
    nav.push(TERM);
    nav.backTo(0);
    nav.backTo(0);
    mem.settle();
    expect(stack()).toEqual(HOME_STACK);
  });

  it('opens a deep link above the home list, so that going back leads home, not out of the app', () => {
    const mem = memoryHistory();
    const { nav, stack } = keeper(mem);
    nav.start(at(CHAT), '/');
    expect(stack()).toEqual([HOME, CHAT]);
    expect(mem.entries.map((e) => (e as Record<string, unknown>)[HISTORY_KEY])).toEqual([HOME_STACK, [HOME, CHAT]]);
    nav.back();
    mem.settle();
    expect(stack()).toEqual(HOME_STACK);
  });

  it('shows after a reload the places the history entry holds, keeping what others put there', () => {
    const mem = memoryHistory();
    mem.history.replaceState({ other: 1, [HISTORY_KEY]: [HOME, TERM, { page: 'sessionMenu' }] }, '');
    const { nav, stack } = keeper(mem);
    nav.start();
    expect(stack()).toEqual([HOME, TERM, { page: 'sessionMenu' }]);
    expect(mem.history.state).toMatchObject({ other: 1 });
    nav.stop();

    // An entry of no stack of the app's: the home list.
    const other = memoryHistory();
    other.history.replaceState({ [HISTORY_KEY]: [CHAT] }, '');
    const k = keeper(other);
    k.nav.start();
    expect(k.stack()).toEqual(HOME_STACK);
  });

  it('pushes and pops a selection-mode history entry so Back exits selection without leaving the page', () => {
    const mem = memoryHistory();
    let stack: NavStack = HOME_STACK;
    let exited = 0;
    const nav = new NavHistory({
      history: mem.history,
      target: mem.target,
      get: () => stack,
      set: (s) => (stack = s),
      onSelectExit: () => exited++,
    });
    nav.start();
    nav.push(MENU);
    expect(mem.index).toBe(1);

    // Entering selection pushes an entry on top of MENU.
    nav.pushSelect('notOpen');
    expect(mem.index).toBe(2);
    expect((mem.history.state as Record<string, unknown>)[SELECT_HISTORY_KEY]).toBe('notOpen');

    // Back pops selection and keeps MENU.
    mem.history.go(-1);
    mem.settle();
    expect(exited).toBe(1);
    expect(stack).toEqual([HOME, MENU]);
    expect(mem.index).toBe(1);

    // Entering selection and cancelling pops the selection history entry cleanly.
    nav.pushSelect('notOpen');
    expect(mem.index).toBe(2);
    nav.popSelect();
    mem.settle();
    expect(mem.index).toBe(1);
    expect(stack).toEqual([HOME, MENU]);

    // Pushing a new place while selecting replaces the selection entry and exits selection.
    nav.pushSelect('notOpen');
    expect(mem.index).toBe(2);
    nav.push(APPEARANCE);
    expect(exited).toBe(3);
    expect(mem.index).toBe(2);
    expect((mem.history.state as Record<string, unknown>)[SELECT_HISTORY_KEY]).toBeUndefined();
    expect(stack).toEqual([HOME, MENU, APPEARANCE]);
  });
});

describe('the app on the history', () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;
  afterEach(() => {
    if (root) act(() => root!.unmount());
    root = null;
    container?.remove();
    container = null;
  });

  async function mount(stack: NavStack = HOME_STACK, store = new MobileNamespaceStore(new MemoryIndexedDbDriver())) {
    useMobileStore.getState().resetNamespaceData();
    startAt(stack);
    useMobileStore.setState({
      locale: 'en',
      account: null,
      pairings: [],
      activeHubId: 'hub_nav',
      connectionStatus: 'disconnected',
      uncertainActions: [],
    });
    let ops: MobileOpsClient | null = null;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(<App cloud={null} store={store} autoConnect={false} onOpsClientReady={(c) => (ops = c)} />);
    });
    // Connected as a session does it: the link, then the status.
    const fake = createFakeLink();
    act(() => {
      ops!.attachLink(fake.link);
      useMobileStore.getState().setConnection({ status: 'connected' });
    });
    return { fake, store };
  }

  it('goes through the menu and back with the browser’s history, one layer at a time', async () => {
    await mount();
    await act(async () => button(container!, t('menu.title'))!.click());
    expect(useMobileStore.getState().nav).toEqual([HOME, MENU]);
    expect(container!.querySelector('[aria-label="Menu"].m-layer')).not.toBeNull();
    act(() => navigate(APPEARANCE));
    expect(window.history.state[HISTORY_KEY]).toEqual([HOME, MENU, APPEARANCE]);

    // The back gesture.
    act(() => window.history.back());
    await until(() => useMobileStore.getState().nav.length === 2);
    // The bar's back button.
    await act(async () => button(container!, t('nav.back'))!.click());
    await until(() => useMobileStore.getState().nav.length === 1);
    expect(container!.querySelector('.m-layer')).toBeNull();
  });

  it('opens a notification’s chat above the home list, and back leads home', async () => {
    await mount();
    await act(async () => {
      window.dispatchEvent(new CustomEvent('mobile:open-target', { detail: { machineId: 'm1', chatId: 'c0123456789abcdef' } }));
    });
    expect(useMobileStore.getState().nav).toEqual([HOME, CHAT]);
    // Its session's menu lies over it, the chat still shown under it.
    act(() => navigate({ page: 'sessionMenu' }));
    expect(container!.querySelector('.chat-page, .m-session')).not.toBeNull();
    expect(container!.querySelector('[role="menu"]')).not.toBeNull();
    // Escape (a hardware keyboard's) closes it as the back gesture does.
    act(() => void document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    await until(() => useMobileStore.getState().nav.length === 2);
    expect(container!.querySelector('[role="menu"]')).toBeNull();
    act(() => navigateBack());
    await until(() => useMobileStore.getState().nav.length === 1);
    expect(container!.querySelector('.m-home')).not.toBeNull();
  });

  it('shows the place kept for the Hub at the next start, above the home list', async () => {
    useFakeClock();
    const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    await store.savePairing({
      accountId: LOCAL_ACCOUNT_ID,
      hubId: 'hub_nav',
      hubName: 'Nav Hub',
      hubPubkey: 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8',
      deviceId: 'd1',
      deviceName: 'Phone',
      directEndpoints: [],
      pushRoutingId: null,
      pushPubkey: null,
      pairedAt: 1,
      revoked: false,
    });
    await store.saveUiState({
      accountId: LOCAL_ACCOUNT_ID,
      hubId: 'hub_nav',
      activeTab: 'terminal',
      selectedChatId: null,
      selectedTerminalId: 't1',
      selectedTerminalMachineId: 'm1',
      updatedAt: 1,
    });
    const unstage = stage();
    try {
      const { fake } = await mount(HOME_STACK, store);
      act(() => useMobileStore.setState({ terminalRecords: { m1: { t1: { address: 't1', state: 'live', cols: 80, rows: 24 } } } }));
      await until(() => useMobileStore.getState().nav.length === 2);
      expect(useMobileStore.getState().nav).toEqual([HOME, TERM]);
      // Its page attaches its terminal.
      await until(() => fake.sent.some((s) => s.op === 'terminal.subscribe'));
      const sub = fake.sent.find((s) => s.op === 'terminal.subscribe')!;
      expect(sub.params).toMatchObject({ machineId: 'm1', terminal: 't1' });
      act(() => sub.resolve({ stream: 3, cols: 80, rows: 24 }));
      await elapse(700);
      await until(() => !!paneHandle('m1', 't1')?.canSend?.());
      act(() => navigateBack());
      await until(() => useMobileStore.getState().nav.length === 1);
      // Leaving it ends its stream.
      await until(() => fake.sent.some((s) => s.op === 'terminal.unsubscribe'));
    } finally {
      unstage();
    }
  });

  it('leaves another Hub’s places when the Hub is switched', async () => {
    await mount(at(CHAT));
    expect(useMobileStore.getState().nav).toEqual([HOME, CHAT]);
    act(() => useMobileStore.getState().setActiveHub('hub_other'));
    await until(() => useMobileStore.getState().nav.length === 1);
    await act(async () => {
      const moved = new Promise<void>((resolve) => window.addEventListener('popstate', () => resolve(), { once: true }));
      window.history.forward();
      await moved;
    });
    expect(useMobileStore.getState().nav).toEqual(HOME_STACK);
    expect(window.history.state[HISTORY_KEY]).toEqual(HOME_STACK);
  });
});
