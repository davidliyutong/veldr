// @vitest-environment jsdom
// Switching the sidebar's tools and the tabs with a swipe (swipe.ts,
// swipeSteps.ts): steps by distance either way while the modifier is held,
// momentum that steps no further, a mouse's notches a step each; up and
// down the sidebar's tools in a list beside the rail, left and right the
// tabs marked on the bar, from the first event; with the pointer over the
// left sidebar, up and down its agents and workspaces; the pick taken on
// release (or after a pause when the page cannot see the release, never an
// agent's) and dropped with Escape, nothing selected before then,
// the ends where it stops, a tick of the desktop app's trackpad per step;
// each direction's way through the items set by layout.swipeTools and
// layout.swipeTabs.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DesktopShell } from '../host/contract';

const bridge = vi.hoisted(() => ({ shell: undefined as Partial<DesktopShell> | undefined }));
vi.mock('../host/desktop/bridge', () => ({
  readDesktopShell: () => bridge.shell,
}));
vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {} } }));

import { createElement } from 'react';
import { Files, GitBranch, Search } from 'lucide-react';
import { isMac } from '../commands/keys';
import { actions } from '../actions';
import type { PluginDef } from '../plugins/api';
import { useStore } from '../state/store';
import { useTerms } from '../state/terms';
import { useSettings } from '../settings';
import { withPlugins } from './fixtures';
import {
  agentKey,
  agentOfKey,
  endSwipe,
  followSwipe,
  IDLE_MS,
  keyboardFrames,
  onSwipeWheel,
  resetSwipe,
  SETTINGS_TAB_ID,
  swipeSign,
  useSwipe,
  workspaceKey,
} from '../commands/swipe';
import * as L from '../workbench/layout';
import { FIRST_STEP_PX, STEP_PX, STREAM_GAP_MS, SwipeSteps, type Step } from '../commands/swipeSteps';

/** Feeds events {dy, t}, taking a held step when no event follows within
 * STREAM_GAP_MS, as swipe.ts does; the steps made. */
function stepsOf(events: { dy: number; t: number }[], s = new SwipeSteps()): Step[] {
  const out: Step[] = [];
  events.forEach((e, i) => {
    const step = s.feed(e.dy, e.t);
    if (step) out.push(step);
    const next = events[i + 1];
    if (s.holding && (!next || next.t - e.t > STREAM_GAP_MS)) out.push(s.flush());
  });
  return out;
}

/** Events of a trackpad at 60 Hz from t0, one per size. */
const frames = (sizes: number[], t0 = 0, dir = 1) => sizes.map((size, i) => ({ dy: dir * size, t: t0 + (i + 1) * 16 }));

describe('the steps of a swipe', () => {
  it('a slow move steps after FIRST_STEP_PX, then every STEP_PX, and back the other way after a turn', () => {
    // 4 px a frame: 0.25 px/ms, too slow to coast.
    const down = frames(Array(6 + 20).fill(4));
    expect(FIRST_STEP_PX).toBe(24);
    expect(STEP_PX).toBe(40);
    const s = new SwipeSteps();
    expect(stepsOf(down, s)).toEqual([1, 1, 1]);
    const t = down[down.length - 1].t;
    expect(stepsOf(frames(Array(16).fill(4), t, -1), s)).toEqual([-1, -1]);
  });

  it("a flick's momentum steps no further, and fingers pushing again during it step again", () => {
    // The fingers speed up to 30 px a frame and leave; momentum decays from there.
    const finger = [3, 8, 15, 24, 30, 30];
    const momentum = Array.from({ length: 60 }, (_, i) => 30 * 0.93 ** (i + 1));
    const flick = frames([...finger, ...momentum]);
    const fingerSteps = stepsOf(frames(finger)).length;
    expect(fingerSteps).toBe(2);
    expect(stepsOf(flick)).toEqual([1, 1]);
    // The same, then the fingers push again while it coasts.
    const again = frames([...finger, ...momentum.slice(0, 15), 4, 10, 18, 26, 30, 30]);
    expect(stepsOf(again).length).toBeGreaterThanOrEqual(fingerSteps + 2);
  });

  it("a mouse's notches are a step each, however fast or slowly they come; lines and pages too", () => {
    let t = 0;
    const notches = [0, 150, 40, 20, 25, 30, 60, 12, 14, 18, 35].map((gap) => ({ dy: 40, t: (t += gap) }));
    expect(stepsOf(notches)).toEqual(Array(notches.length).fill(1));
    const s = new SwipeSteps();
    expect([s.feed(3, 0, true), s.feed(3, 10, true), s.feed(-1, 20, true)]).toEqual([1, 1, -1]);
  });

  it('a step reached while the stroke slows is held, and taken when no momentum follows', () => {
    const s = new SwipeSteps();
    const steps = [10, 12, 14, 9, 6].map((dy, i) => s.feed(dy, (i + 1) * 16));
    expect(steps).toEqual([0, 0, 1, 0, 0]);
    // 9 + 6 after the first step, then a stop: nothing held. A fast stroke
    // that slows down past a step holds it: taken when the stroke ends there,
    // dropped when it goes on slowing down (momentum).
    const fast = new SwipeSteps();
    expect([20, 25, 30, 26].map((dy, i) => fast.feed(dy, (i + 1) * 16))).toEqual([0, 1, 0, 0]);
    expect(fast.holding).toBe(true);
    expect(fast.flush()).toBe(1);
    expect(fast.flush()).toBe(0);
    const coasting = new SwipeSteps();
    expect([20, 25, 30, 26, 22].map((dy, i) => coasting.feed(dy, (i + 1) * 16))).toEqual([0, 1, 0, 0, 0]);
    expect(coasting.holding).toBe(false);
    expect(coasting.coasting).toBe(true);
  });
});

const plugin = (id: string, icon = Files): PluginDef => ({
  id,
  title: 'plugins.gui.title',
  icon,
  panels: [{ id, title: 'plugins.gui.title', icon, component: () => createElement('div') }],
});

/** A workspace of n tabs, of one terminal each (t1, t2, …), showing the first. */
function layoutOf(n: number): L.Layout {
  const tabs = Array.from({ length: n }, (_, i) => ({ root: { terminal: `t${i + 1}` }, focused: `t${i + 1}` }));
  return { version: 2, selected: 0, workspaces: [{ id: 'ws1', name: 'demo', cwd: '/tmp', selected: 0, tabs }] };
}

/** Sets the swipe's direction of the sidebar's tools and of the tabs. */
function directions(tools: string, tabs: string) {
  const v = (value: string) => ({ value, source: 'global' as const });
  useSettings.setState((s) => ({ values: { ...s.values, 'layout.swipeTools': v(tools), 'layout.swipeTabs': v(tabs) } }));
}

const shownTab = () => {
  const ws = useTerms.getState().machines.local?.layout?.workspaces[0];
  return ws?.tabs[ws.selected]?.focused;
};

describe('the swipe', () => {
  withPlugins([plugin('git', GitBranch), plugin('files'), plugin('search', Search)]);
  const mod = isMac ? { metaKey: true } : { altKey: true };
  const key = isMac ? 'Meta' : 'Alt';
  const haptic = vi.fn();
  const selected: number[] = [];
  let off: () => void;
  let now = 0;
  /** A wheel event with the modifier held (or o's), 16 ms after the last. */
  const wheel = (deltaY: number, o: WheelEventInit = mod) => {
    const ev = new WheelEvent('wheel', { deltaY, cancelable: true, ...o });
    return { ev, taken: onSwipeWheel(ev, (now += 16)) };
  };
  const sideways = (deltaX: number, o: WheelEventInit = mod) => wheel(0, { deltaX, ...o });
  /** A slow move of n frames of 4 px (a step after 24 px, then every 40):
   * up and down, or left and right. */
  const move = (n: number, dir = 1) => {
    for (let i = 0; i < n; i++) wheel(4 * dir);
  };
  const slide = (n: number, dir = 1) => {
    for (let i = 0; i < n; i++) sideways(4 * dir);
  };
  const pause = () => (now += 500);
  const pick = () => {
    const { ids, index, open } = useSwipe.getState();
    return open ? ids[index] : undefined;
  };

  /** A machine "local" whose workspace has n tabs; selectTab is recorded. */
  function tabs(n: number) {
    useStore.setState({ machineId: 'local' });
    useTerms.setState({ machines: { local: { backend: { phase: 'ready', code: '', version: '' }, layout: layoutOf(n), terminals: {} } } });
    vi.spyOn(actions, 'selectTab').mockImplementation((m, ws, index) => {
      selected.push(index);
      useTerms.setState((s) => ({
        machines: { ...s.machines, [m]: { ...s.machines[m], layout: L.selectTab(s.machines[m].layout!, ws, index) } },
      }));
    });
  }

  beforeEach(() => {
    useStore.setState({ railOrder: ['git', 'files', 'search'], hiddenRailPanels: [], panel: 'git', lastPanel: 'git' });
    bridge.shell = { haptic };
    haptic.mockClear();
    selected.length = 0;
    directions('standard', 'standard');
    resetSwipe();
    now = 1000;
    off = followSwipe();
  });
  afterEach(() => {
    off();
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.querySelector('.modal-backdrop')?.remove();
    document.querySelector('.sidebar')?.remove();
    useStore.setState({
      railOrder: [],
      hiddenRailPanels: [],
      panel: undefined,
      lastPanel: undefined,
      machineId: undefined,
      settingsTab: undefined,
    });
    useTerms.setState({ machines: {} });
    useSettings.setState({ values: {} });
    bridge.shell = undefined;
  });

  describe('through the sidebar, up and down', () => {
    it('without the modifier a wheel is left alone, and so is a diagonal swipe or one under a dialog', () => {
      expect(wheel(200, {}).taken).toBe(false);
      const diagonal = wheel(50, { deltaX: 50, ...mod });
      expect(diagonal.taken).toBe(false);
      expect(diagonal.ev.defaultPrevented).toBe(false);
      const backdrop = document.createElement('div');
      backdrop.className = 'modal-backdrop';
      document.body.append(backdrop);
      expect(wheel(50).taken).toBe(false);
      expect(useSwipe.getState().target).toBeUndefined();
    });

    it('shows the list at the first event on the tool shown; each step moves the pick with a tick, and the sidebar follows on release', () => {
      const first = wheel(2);
      expect(first.taken).toBe(true);
      expect(first.ev.defaultPrevented).toBe(true);
      expect(useSwipe.getState()).toMatchObject({ target: 'panel', ids: ['git', 'files', 'search'] });
      expect(pick()).toBe('git');
      move(6);
      expect(pick()).toBe('files');
      expect(haptic).toHaveBeenCalledTimes(1);
      expect(useStore.getState().panel).toBe('git');
      window.dispatchEvent(new KeyboardEvent('keyup', { key }));
      expect(useStore.getState().panel).toBe('files');
      expect(useSwipe.getState().target).toBeUndefined();
    });

    it('goes back and forth while the key is held, and stops at the ends without a tick', () => {
      wheel(4);
      move(6 + 10 + 10 + 10);
      expect(pick()).toBe('search');
      expect(haptic).toHaveBeenCalledTimes(2);
      move(6, -1);
      expect(pick()).toBe('files');
      move(6 + 10 + 10, -1);
      expect(pick()).toBe('git');
      expect(haptic).toHaveBeenCalledTimes(4);
      move(6);
      expect(pick()).toBe('files');
      endSwipe(true);
      expect(useStore.getState().panel).toBe('files');
    });

    it('Escape leaves the sidebar as it was, and the rest of the stroke scrolls nothing', () => {
      move(7);
      expect(pick()).toBe('files');
      const esc = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
      window.dispatchEvent(esc);
      expect(esc.defaultPrevented).toBe(true);
      expect(useStore.getState().panel).toBe('git');
      expect(useSwipe.getState().target).toBeUndefined();
      // Its momentum, the key released: taken, without a list.
      expect(wheel(3, {}).taken).toBe(true);
      expect(useSwipe.getState().target).toBeUndefined();
      pause();
      expect(wheel(3, {}).taken).toBe(false);
    });

    it("the key held again once it was let go starts the next swipe at once, within the last stroke's momentum too", () => {
      move(7);
      window.dispatchEvent(new KeyboardEvent('keyup', { key }));
      expect(useStore.getState().panel).toBe('files');
      // Its momentum, the key released: taken, picking nothing.
      expect(wheel(4, {}).taken).toBe(true);
      expect(useSwipe.getState().target).toBeUndefined();
      // The key held again, while the events still follow each other.
      move(7);
      expect(useSwipe.getState().target).toBe('panel');
      expect(pick()).toBe('search');
      // Dropped with the key held on: what follows is the momentum.
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
      move(7);
      expect(useSwipe.getState().target).toBeUndefined();
      expect(useStore.getState().panel).toBe('files');
      // Let go and held again: the next swipe.
      window.dispatchEvent(new KeyboardEvent('keyup', { key }));
      move(7);
      expect(pick()).toBe('search');
    });

    it('with panels at the bottom too, steps through the group of the panel shown last, the dock showing the pick', () => {
      useStore.setState({ panelPlaces: { files: 'bottom', search: 'bottom' }, dock: 'files', lastDock: 'files', lastPlace: 'bottom' });
      try {
        wheel(2);
        expect(useSwipe.getState()).toMatchObject({ target: 'panel', ids: ['files', 'search'] });
        expect(pick()).toBe('files');
        move(6);
        expect(pick()).toBe('search');
        window.dispatchEvent(new KeyboardEvent('keyup', { key }));
        expect(useStore.getState()).toMatchObject({ dock: 'search', panel: 'git' });
        // The right sidebar shown last: its group.
        useStore.getState().setPanel('git');
        pause();
        wheel(2);
        expect(useSwipe.getState().ids).toEqual(['git']);
        endSwipe(false);
      } finally {
        useStore.setState({ panelPlaces: {}, dock: undefined, lastDock: undefined, lastPlace: 'right' });
      }
    });

    it("a hidden sidebar's first step opens it on the tool shown last; a swipe that picks nothing leaves it hidden", () => {
      useStore.setState({ panel: undefined, lastPanel: 'files' });
      wheel(4);
      endSwipe(true);
      expect(useStore.getState().panel).toBeUndefined();
      pause();
      wheel(4);
      expect(useSwipe.getState().ids).toHaveLength(3);
      expect(pick()).toBeUndefined();
      move(6);
      expect(pick()).toBe('files');
      expect(haptic).toHaveBeenCalledTimes(1);
      move(10);
      expect(pick()).toBe('search');
      endSwipe(true);
      expect(useStore.getState().panel).toBe('search');
    });

    it('the release is also seen in a wheel event without the key; a pause takes the pick only when the page cannot see it', () => {
      vi.useFakeTimers();
      const focused = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
      move(7);
      pause();
      expect(wheel(4, {}).taken).toBe(false);
      expect(useStore.getState().panel).toBe('files');
      pause();
      move(7, -1);
      expect(pick()).toBe('git');
      // The page sees the key: held through a pause, nothing is taken.
      vi.advanceTimersByTime(IDLE_MS * 3);
      expect(useSwipe.getState().target).toBe('panel');
      expect(useStore.getState().panel).toBe('files');
      endSwipe(false);
      pause();
      // The focus elsewhere (or in a frame), the pause takes it.
      focused.mockReturnValue(false);
      move(7, -1);
      expect(pick()).toBe('git');
      vi.advanceTimersByTime(IDLE_MS);
      expect(useStore.getState().panel).toBe('git');
      expect(useSwipe.getState().target).toBeUndefined();
    });
  });

  describe('with the keyboard in a frame', () => {
    it("of the page's origin (a VS Code pane's), listens there while a swipe is under way: its keyup takes the pick, its Escape drops it", () => {
      vi.useFakeTimers();
      vi.spyOn(document, 'hasFocus').mockReturnValue(true);
      const frame = document.createElement('iframe');
      document.body.append(frame);
      try {
        frame.focus();
        expect(document.activeElement).toBe(frame);
        const w = frame.contentWindow as Window & typeof globalThis;
        expect(keyboardFrames()).toEqual({ windows: [w], reached: true });
        move(7);
        expect(pick()).toBe('files');
        // The release is seen there: a pause with the key held takes nothing.
        vi.advanceTimersByTime(IDLE_MS * 3);
        expect(useStore.getState().panel).toBe('git');
        w.dispatchEvent(new w.KeyboardEvent('keyup', { key }));
        expect(useStore.getState().panel).toBe('files');
        expect(useSwipe.getState().target).toBeUndefined();
        pause();
        move(7);
        const esc = new w.KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
        w.dispatchEvent(esc);
        expect(esc.defaultPrevented).toBe(true);
        expect(useSwipe.getState().target).toBeUndefined();
        expect(useStore.getState().panel).toBe('files');
        // No longer listened to once the swipe is over.
        const later = new w.KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
        w.dispatchEvent(later);
        expect(later.defaultPrevented).toBe(false);
      } finally {
        frame.remove();
      }
    });

    it("of another origin, or a plugin's content, hides the release; a webview's the desktop app's shell passes on", () => {
      const denied = {
        activeElement: {
          tagName: 'IFRAME',
          contentWindow: {
            get document(): Document {
              throw new DOMException('Blocked a frame', 'SecurityError');
            },
          },
        },
      } as unknown as Document;
      expect(keyboardFrames(denied)).toEqual({ windows: [], reached: false });
      expect(keyboardFrames({ activeElement: { tagName: 'EMBED' } } as unknown as Document).reached).toBe(false);
      const webview = { activeElement: { tagName: 'WEBVIEW' } } as unknown as Document;
      expect(keyboardFrames(webview).reached).toBe(false);

      let up: ((key: 'Meta' | 'Alt') => void) | undefined;
      bridge.shell = { haptic, browser: { onKeyUp: (fn) => ((up = fn), () => (up = undefined)) } };
      off();
      off = followSwipe();
      expect(keyboardFrames(webview).reached).toBe(true);
      move(7);
      expect(pick()).toBe('files');
      // Another key let go there ends nothing.
      up!(isMac ? 'Alt' : 'Meta');
      expect(useSwipe.getState().target).toBe('panel');
      up!(key as 'Meta' | 'Alt');
      expect(useStore.getState().panel).toBe('files');
      off();
      expect(up).toBeUndefined();
      off = followSwipe();
    });
  });

  describe('through the tabs, left and right', () => {
    it('picks tabs in the bar’s order back and forth, stopping at the ends, and selects only the last one, once, on release', () => {
      tabs(4);
      sideways(2);
      expect(useSwipe.getState()).toMatchObject({ target: 'tab', ids: ['t1', 't2', 't3', 't4'], index: 0, open: true });
      slide(6 + 10);
      expect(pick()).toBe('t3');
      slide(6, -1);
      expect(pick()).toBe('t2');
      slide(6 + 10 + 10, -1);
      expect(pick()).toBe('t1');
      slide(6 + 10 + 10 + 10 + 10);
      expect(pick()).toBe('t4');
      expect(haptic).toHaveBeenCalledTimes(2 + 1 + 1 + 3);
      // Nothing is selected on the way: the tabs gone through are not shown,
      // nor kept in the history of places.
      expect(selected).toEqual([]);
      expect(shownTab()).toBe('t1');
      window.dispatchEvent(new KeyboardEvent('keyup', { key }));
      expect(selected).toEqual([3]);
      expect(shownTab()).toBe('t4');
    });

    it('back to the tab shown, or Escape, selects nothing', () => {
      tabs(3);
      slide(7);
      expect(pick()).toBe('t2');
      slide(7, -1);
      expect(pick()).toBe('t1');
      endSwipe(true);
      pause();
      slide(7);
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
      expect(selected).toEqual([]);
      expect(shownTab()).toBe('t1');
    });

    it('keeps to the direction it started in, and a workspace of one tab is no swipe', () => {
      tabs(3);
      slide(7);
      move(20);
      expect(useSwipe.getState().target).toBe('tab');
      expect(pick()).toBe('t2');
      endSwipe(true);
      expect(useStore.getState().panel).toBe('git');
      expect(shownTab()).toBe('t2');
      pause();
      move(7);
      slide(20);
      expect(useSwipe.getState().target).toBe('panel');
      expect(pick()).toBe('files');
      endSwipe(true);
      expect(shownTab()).toBe('t2');
      pause();
      tabs(1);
      expect(sideways(40).taken).toBe(false);
      expect(useSwipe.getState().target).toBeUndefined();
    });

    it('goes on to the settings tab, the bar’s last, and back from it to any tab, the one selected under it too', () => {
      tabs(2);
      useStore.setState({ settingsTab: { view: {}, active: false } });
      slide(6 + 10);
      expect(useSwipe.getState()).toMatchObject({ target: 'tab', ids: ['t1', 't2', SETTINGS_TAB_ID] });
      expect(pick()).toBe(SETTINGS_TAB_ID);
      window.dispatchEvent(new KeyboardEvent('keyup', { key }));
      expect(useStore.getState().settingsTab?.active).toBe(true);
      expect(selected).toEqual([]);
      // From the settings tab shown, back to the layout's tab it lies over.
      pause();
      slide(6 + 10, -1);
      expect(pick()).toBe('t1');
      window.dispatchEvent(new KeyboardEvent('keyup', { key }));
      expect(selected).toEqual([0]);
      // One tab of the layout and the settings tab make two.
      pause();
      tabs(1);
      useStore.setState({ settingsTab: { view: {}, active: true } });
      slide(7, -1);
      expect(pick()).toBe('t1');
    });
  });
  describe('through the workspaces, up and down over the left sidebar', () => {
    /** The left sidebar's list: rows of the workspaces of machines a and b,
     * a's second shown; selectWorkspace is recorded. */
    function sidebar(
      rows: [string, string][] = [
        ['a', 'w1'],
        ['a', 'w2'],
        ['b', 'w3'],
      ],
      shown = 'w2',
      agents: [string, string][] = [],
    ) {
      const side = document.createElement('aside');
      side.className = 'sidebar';
      // The Agents section's rows, above the list.
      for (const [m, pane] of agents) {
        const r = document.createElement('div');
        r.className = 'inbox-item st-done';
        r.dataset.m = m;
        r.dataset.pane = pane;
        side.append(r);
      }
      for (const [m, ws] of rows) {
        const r = document.createElement('div');
        r.className = `ws-item${ws === shown ? ' selected' : ''}`;
        r.dataset.m = m;
        r.dataset.wsId = ws;
        side.append(r);
      }
      document.body.append(side);
      const picks: string[] = [];
      vi.spyOn(actions, 'selectWorkspace').mockImplementation((m, ws) => void picks.push(`${m}/${ws}`));
      return { side, picks };
    }
    /** A wheel event over el with the modifier held, 16 ms after the last. */
    const over = (el: Element, deltaY: number) => {
      const ev = new WheelEvent('wheel', { deltaY, cancelable: true, ...mod });
      Object.defineProperty(ev, 'target', { value: el });
      return { ev, taken: onSwipeWheel(ev, (now += 16)) };
    };
    const scroll = (el: Element, n: number, dir = 1) => {
      for (let i = 0; i < n; i++) over(el, 4 * dir);
    };

    it('picks the workspaces of the list across machines from the one shown, and selects the last one on release', () => {
      const { side, picks } = sidebar();
      const row = side.firstElementChild!;
      const first = over(row, 2);
      expect(first.taken).toBe(true);
      expect(first.ev.defaultPrevented).toBe(true);
      expect(useSwipe.getState()).toMatchObject({ target: 'workspace', ids: ['a\nw1', 'a\nw2', 'b\nw3'], index: 1, open: true });
      scroll(row, 6);
      expect(pick()).toBe('b\nw3');
      expect(haptic).toHaveBeenCalledTimes(1);
      scroll(row, 10);
      expect(pick()).toBe('b\nw3');
      scroll(row, 6 + 10, -1);
      expect(pick()).toBe('a\nw1');
      expect(picks).toEqual([]);
      window.dispatchEvent(new KeyboardEvent('keyup', { key }));
      expect(picks).toEqual(['a/w1']);
      // The right sidebar's tool stays as it was.
      expect(useStore.getState().panel).toBe('git');
    });

    it('back to the one shown, or Escape, selects nothing; elsewhere the swipe picks a tool, and a list of one is no swipe', () => {
      const { side, picks } = sidebar();
      scroll(side, 7);
      scroll(side, 7, -1);
      expect(pick()).toBe('a\nw2');
      endSwipe(true);
      pause();
      scroll(side, 7);
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
      expect(picks).toEqual([]);
      pause();
      move(7);
      expect(useSwipe.getState().target).toBe('panel');
      endSwipe(false);
      pause();
      side.remove();
      const one = sidebar([['a', 'w1']], 'w1').side;
      expect(over(one, 40).taken).toBe(false);
      expect(useSwipe.getState().target).toBeUndefined();
    });

    it("goes up from the workspaces into the Agents section's agents, and only the key's release goes to one", () => {
      vi.useFakeTimers();
      const focused = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
      const focusPane = vi.spyOn(actions, 'focusPane').mockImplementation(() => {});
      const agents: [string, string][] = [
        ['a', 'd1'],
        ['b', 'view:v2'],
      ];
      const { side, picks } = sidebar(undefined, 'w1', agents);
      over(side, -2);
      expect(useSwipe.getState()).toMatchObject({
        target: 'workspace',
        ids: [agentKey('a', 'd1'), agentKey('b', 'view:v2'), workspaceKey('a', 'w1'), workspaceKey('a', 'w2'), workspaceKey('b', 'w3')],
        index: 2,
        open: true,
      });
      scroll(side, 6, -1);
      expect(pick()).toBe(agentKey('b', 'view:v2'));
      scroll(side, 10, -1);
      expect(pick()).toBe(agentKey('a', 'd1'));
      expect(agentOfKey(pick())).toEqual({ m: 'a', pane: 'd1' });
      // A pause while the key is held, even where the page cannot see the
      // key, goes nowhere: the agent stays picked.
      focused.mockReturnValue(false);
      vi.advanceTimersByTime(IDLE_MS * 3);
      expect(pick()).toBe(agentKey('a', 'd1'));
      // Nor does the window losing the focus: the pick is dropped.
      window.dispatchEvent(new Event('blur'));
      expect(useSwipe.getState().target).toBeUndefined();
      expect(picks).toEqual([]);
      // The release goes to the agent picked, when its row is an agent's
      // still (attentionList: nothing here), and selects no workspace.
      pause();
      scroll(side, 7, -1);
      expect(pick()).toBe(agentKey('b', 'view:v2'));
      window.dispatchEvent(new KeyboardEvent('keyup', { key }));
      expect(useSwipe.getState().target).toBeUndefined();
      expect(picks).toEqual([]);
      expect(focusPane).not.toHaveBeenCalled();
      // Down again from an agent to a workspace, which the blur takes.
      pause();
      scroll(side, 7, -1);
      scroll(side, 16, 1);
      expect(pick()).toBe(workspaceKey('a', 'w2'));
      window.dispatchEvent(new Event('blur'));
      expect(picks).toEqual(['a/w2']);
      // Agents and one workspace are a list to go through too.
      side.remove();
      pause();
      const one = sidebar([['a', 'w1']], 'w1', [['a', 'd1']]).side;
      expect(over(one, -40).taken).toBe(true);
      expect(pick()).toBe(agentKey('a', 'd1'));
      endSwipe(false);
    });

    it('goes the way of layout.swipeTools', () => {
      const { side, picks } = sidebar();
      directions('reversed', 'standard');
      scroll(side, 7);
      expect(pick()).toBe('a\nw1');
      endSwipe(true);
      expect(picks).toEqual(['a/w1']);
    });
  });

  describe('its direction', () => {
    it('is standard or reversed as set, and automatic is standard on macOS only', () => {
      expect([swipeSign('standard'), swipeSign('reversed')]).toEqual([1, -1]);
      expect([swipeSign('auto', true), swipeSign('auto', false)]).toEqual([1, -1]);
      expect(swipeSign('auto')).toBe(isMac ? 1 : -1);
    });

    it('reversed, down picks the tool above and right the tab to the left; each direction by its own setting', () => {
      useStore.setState({ panel: 'files', lastPanel: 'files' });
      directions('reversed', 'standard');
      move(7);
      expect(pick()).toBe('git');
      move(6 + 10 + 10 + 10, -1);
      expect(pick()).toBe('search');
      endSwipe(true);
      expect(useStore.getState().panel).toBe('search');
      pause();
      tabs(3);
      slide(7);
      expect(pick()).toBe('t2');
      endSwipe(true);
      pause();
      directions('reversed', 'reversed');
      slide(7);
      expect(pick()).toBe('t1');
      slide(6 + 10 + 10, -1);
      expect(pick()).toBe('t3');
      endSwipe(true);
      expect(shownTab()).toBe('t3');
    });

    it('is read when a swipe starts: a change during one applies to the next', () => {
      move(7);
      expect(pick()).toBe('files');
      directions('reversed', 'reversed');
      move(6 + 10);
      expect(pick()).toBe('search');
      endSwipe(true);
      pause();
      move(7);
      expect(pick()).toBe('files');
    });
  });
});
