// @vitest-environment jsdom
//
// P1 terminal view performance checks (PLAN.md §3 items 7 & 9):
// - TerminalView subscribes ONLY to visual appearance settings; unrelated
//   setting changes trigger zero React re-renders and zero setAppearance calls.
// - Scrollback growth updates the scrollbar DOM imperatively with zero React
//   re-renders.
// - TerminalView renders no per-terminal <canvas> element in WebGL2 mode.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Profiler, act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';

const { panes } = vi.hoisted(() => ({
  panes: [] as Array<{
    scrollOffsetCss: number;
    canvas: HTMLCanvasElement | null;
    o: Record<string, (...a: unknown[]) => void>;
    setAppearance: ReturnType<typeof vi.fn>;
    setScrollback: ReturnType<typeof vi.fn>;
    setOptionIsMeta: ReturnType<typeof vi.fn>;
    scrollTo: ReturnType<typeof vi.fn>;
  }>,
}));

vi.mock('@workspace/terminal/vt/pane', () => ({
  TermPane: class {
    attached = false;
    scrollOffsetCss = 0;
    canvas: HTMLCanvasElement | null;
    o: Record<string, (...a: unknown[]) => void>;
    setAppearance = vi.fn();
    setScrollback = vi.fn();
    setOptionIsMeta = vi.fn();
    scrollTo = vi.fn();
    off: () => void;
    constructor(_h: HTMLElement, c: HTMLCanvasElement | null, _t: HTMLTextAreaElement, o: Record<string, (...a: unknown[]) => void>) {
      this.canvas = c;
      this.o = o;
      panes.push(this);
      const onProgram = o.onProgram as unknown as (fn: (pid: number | undefined) => void) => () => void;
      this.off = onProgram(() => {});
    }
    focus() {}
    setShown() {}
    type() {}
    paste() {}
    send() {}
    openFind() {}
    screenText() {
      return '';
    }
    dispose() {
      this.off();
    }
  },
}));

import { TerminalView } from '../TerminalView';
import { usePrefs } from '@host/preferences';
import { fakeSettingsApi } from '@test/settings';
import { FakeHub, settle } from '@test/hub';

describe('TerminalView P1 render isolation & imperative scrollbar', () => {
  const ui = withTestRoot();
  let renderCount: number;
  let hub: FakeHub;

  beforeEach(async () => {
    panes.length = 0;
    renderCount = 0;
    fakeSettingsApi();
    hub = new FakeHub();
    hub.machine('a', [FakeHub.term('t1', { pid: 100 })], {
      version: 2,
      workspaces: [{ id: 'w1', name: '', cwd: '/home/u', tabs: [{ root: { terminal: 't1' }, focused: 't1' }], selected: 0 }],
      selected: 0,
    });
    hub.install().subscribe('a');
    await settle();

    await act(async () => {
      ui.draw(
        createElement(
          Profiler,
          {
            id: 'term',
            onRender: () => {
              renderCount++;
            },
          },
          createElement(TerminalView, { m: 'a', terminal: 't1', focused: true, onActivate: () => {} }),
        ),
      );
    });
  });

  it('mounts no per-terminal <canvas> element (shared WebGL2 mode passes null canvas to TermPane)', () => {
    expect(panes).toHaveLength(1);
    expect(panes[0].canvas).toBeNull();
    expect(ui.host.querySelector('canvas')).toBeNull();
  });

  it('ignores unrelated setting changes (0 re-renders, 0 setAppearance calls) and updates only on visual appearance changes', async () => {
    const pane = panes[0];
    const rendersBefore = renderCount;
    pane.setAppearance.mockClear();

    // Toggle numerous non-appearance prefs.
    await act(async () => {
      const set = usePrefs.getState().setPref;
      set('notifySound', false);
      set('bell', 'visual');
      set('copyOnSelect', true);
      set('mathHover', false);
      set('uiFontSize', 15);
      set('keptTerminals', 8);
      set('undoClose', 10);
      set('scrollback', 20000);
      set('optionIsMeta', true);
    });

    // Zero React re-renders and zero setAppearance / atlas flush calls.
    expect(renderCount).toBe(rendersBefore);
    expect(pane.setAppearance).not.toHaveBeenCalled();
    // Non-visual terminal prefs still propagated imperatively.
    expect(pane.setScrollback).toHaveBeenCalledWith(20000);
    expect(pane.setOptionIsMeta).toHaveBeenCalledWith(true);

    // Visual appearance changes DO trigger setAppearance.
    await act(async () => {
      usePrefs.getState().setPref('termFontSize', 16);
    });
    expect(pane.setAppearance).toHaveBeenCalledTimes(1);

    const nextCursor = usePrefs.getState().prefs.cursorStyle === 'underline' ? 'block' : 'underline';
    await act(async () => {
      usePrefs.getState().setPref('cursorStyle', nextCursor);
    });
    expect(pane.setAppearance).toHaveBeenCalledTimes(2);
  });

  it('updates scrollbar and renderer attribute imperatively with zero React re-renders, and renders link titles via kit Tooltip', async () => {
    const pane = panes[0];
    const rendersBefore = renderCount;
    const termHost = ui.host.querySelector('.term-host') as HTMLDivElement;
    const track = ui.host.querySelector('.term-scrollbar') as HTMLDivElement;
    const thumb = ui.host.querySelector('.term-scrollbar-thumb') as HTMLDivElement;
    expect(track.style.display).toBe('none');

    // Simulate 100 frames of continuous scrollback growth.
    for (let i = 1; i <= 100; i++) {
      pane.o.onScroll({ total: 25 + i * 10, offset: i * 10, len: 25 });
    }
    expect(renderCount).toBe(rendersBefore);
    expect(track.style.display).toBe('');
    expect(parseFloat(thumb.style.top)).toBeCloseTo((1000 / 1025) * 100, 2);
    expect(thumb.style.height).toBe('3%');

    // Shrink back to single screen -> hides scrollbar imperatively.
    pane.o.onScroll({ total: 25, offset: 0, len: 25 });
    expect(track.style.display).toBe('none');

    // Renderer attribute updates also cause zero React re-renders.
    pane.o.onRenderer('webgl');
    expect(termHost.dataset.renderer).toBe('webgl');
    expect(renderCount).toBe(rendersBefore);

    // Link hover title uses the kit ControlledTooltip (never native host.title),
    // repositions when moving across adjacent links, and retains its anchor box during exit.
    await act(async () => {
      pane.o.setTitle('https://example.com', [{ y: 2, from: 4, to: 12 }]);
    });
    expect(termHost.hasAttribute('title')).toBe(false);
    const firstTip = document.querySelector('[role="tooltip"]');
    expect(firstTip?.textContent).toBe('https://example.com');
    const anchor = termHost.querySelector('.term-link-anchor') as HTMLSpanElement;
    expect(anchor?.style.top).toBe('32px');

    await act(async () => {
      pane.o.setTitle('https://example.com', [{ y: 6, from: 4, to: 12 }]);
    });
    const secondTip = document.querySelector('[role="tooltip"]');
    expect(secondTip).not.toBe(firstTip);
    expect(secondTip?.textContent).toBe('https://example.com');
    expect((termHost.querySelector('.term-link-anchor') as HTMLSpanElement)?.style.top).toBe('96px');

    await act(async () => {
      pane.o.setTitle('');
    });
    expect((termHost.querySelector('.term-link-anchor') as HTMLSpanElement)?.style.top).toBe('96px');

    // Sub-pixel scrollOffsetCss shifts link tooltip anchor upward and scrollbar drag passes fractional offsets.
    pane.scrollOffsetCss = 6;
    await act(async () => {
      pane.o.setTitle('https://example.com/sub', [{ y: 6, from: 4, to: 12 }]);
    });
    expect((termHost.querySelector('.term-link-anchor') as HTMLSpanElement)?.style.top).toBe('90px');

    pane.o.onScroll({ total: 100, offset: 40.25, len: 20 });
    expect(parseFloat(thumb.style.top)).toBeCloseTo(40.25, 2);
    vi.spyOn(track, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 10,
      bottom: 200,
      width: 10,
      height: 200,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);
    pane.scrollTo.mockClear();
    track.dispatchEvent(new MouseEvent('mousedown', { clientY: 67, bubbles: true, cancelable: true }));
    window.dispatchEvent(new MouseEvent('mouseup'));
    // f = 67 / 200 = 0.335 -> 0.335 * 100 - 20 / 2 = 23.5 (fractional, not rounded to 24!).
    expect(pane.scrollTo).toHaveBeenCalledWith(23.5);
  });
});
