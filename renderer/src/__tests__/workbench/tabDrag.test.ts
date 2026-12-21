// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { FakeHub, settle } from '../fakeTerms';
import { useDetachedTabs } from '../../workbench/detachedWindow';
import { edgeBox } from '../../workbench/drag';
import { nearestEdge } from '../../core/layout';
import { otherTab, SPRING_MS, startTabDrag } from '../../workbench/tabDrag';

describe('dragging a tab onto a pane', () => {
  it('takes the edge nearest to the pointer, also in the middle', () => {
    expect(nearestEdge(0.45, 0.5)).toBe('left');
    expect(nearestEdge(0.55, 0.52)).toBe('right');
  });

  it('marks the half of the pane the tab would fill', () => {
    const r = { left: 100, top: 50, width: 400, height: 200 };
    expect(edgeBox(r, 'left')).toEqual({ left: 100, top: 50, width: 200, height: 200 });
    expect(edgeBox(r, 'right')).toEqual({ left: 300, top: 50, width: 200, height: 200 });
    expect(edgeBox(r, 'top')).toEqual({ left: 100, top: 50, width: 400, height: 100 });
    expect(edgeBox(r, 'bottom')).toEqual({ left: 100, top: 150, width: 400, height: 100 });
  });

  // While a tab is dragged, the tab shown before the press comes back; when
  // that was the dragged one, its neighbor is shown.
  it('shows another tab to drop beside', () => {
    expect(otherTab(1, 0, [0, 1, 2])).toBe(0);
    expect(otherTab(0, 0, [0, 1, 2])).toBe(1);
    expect(otherTab(2, 2, [0, 1, 2])).toBe(1);
    expect(otherTab(0, 0, [0])).toBeUndefined();
    expect(otherTab(1, 5, [0, 1])).toBe(0);
  });

  it('keeps the pressed tabs and hover target bound to the original visible order', async () => {
    const hub = new FakeHub();
    const ids = ['p1', 'p2', 'p3'];
    const tabs = ids.map((focused) => ({ id: focused, focused, root: { terminal: focused } }));
    hub.machine(
      'm',
      ids.map((id) => FakeHub.term(id)),
      {
        version: 2,
        selected: 0,
        workspaces: [{ id: 'w', name: '', cwd: '', tabs, selected: 0 }],
      },
    );
    const model = hub.install();
    model.subscribe('m');
    await settle();
    const layout = () => model.layout('m')!;
    const initial = layout();
    const strip = document.createElement('div');
    strip.className = 'tabbar-tabs';
    strip.innerHTML = ids.map((id, i) => `<div class="tab" data-m="m" data-ws="w" data-tab="${i}" data-nav="${id}"></div>`).join('');
    document.body.append(strip);
    const previous = document.elementFromPoint;
    document.elementFromPoint = () => strip.lastElementChild;
    const records = useDetachedTabs.getState().records;
    const pointer = (type: string) =>
      window.dispatchEvent(Object.assign(new MouseEvent(type, { clientX: 40, screenX: 40 }), { pointerId: 1 }));
    const start = (block?: string[]) => {
      startTabDrag(
        { currentTarget: strip.firstElementChild, pointerId: 1, clientX: 0, clientY: 0, screenX: 0, screenY: 0 },
        { m: 'm', ws: 'w', index: 0, shown: 0, label: 'one', block },
      );
      pointer('pointermove');
    };
    vi.useFakeTimers();
    try {
      start();
      expect(layout().workspaces[0].selected).toBe(1);
      model.mutate('m', (l) => ({ ...l, workspaces: l.workspaces.map((w) => ({ ...w, tabs: [...w.tabs].reverse() })) }));
      const reordered = layout();
      vi.advanceTimersByTime(SPRING_MS);
      pointer('pointerup');
      expect(layout()).toBe(reordered);

      model.mutate('m', () => initial);
      start(ids.slice(0, 2));
      useDetachedTabs.setState({ records: { other: { winId: 'other', m: 'm', panes: ['p2'] } } });
      pointer('pointerup');
      expect(layout()).toBe(initial);

      useDetachedTabs.setState({ records });
      start(['p1', 'p3']);
      pointer('pointerup');
      expect(layout().workspaces[0].tabs.map((tab) => tab.focused)).toEqual(['p2', 'p1', 'p3']);
      expect(layout().workspaces[0].selected).toBe(1);

      model.mutate('m', () => initial);
      start();
      vi.advanceTimersByTime(SPRING_MS);
      expect(layout().workspaces[0].selected).toBe(2);
      pointer('pointerup');
      expect(layout().workspaces[0].tabs.map((tab) => tab.focused)).toEqual(['p2', 'p3', 'p1']);
    } finally {
      pointer('pointercancel');
      vi.advanceTimersByTime(0);
      vi.useRealTimers();
      useDetachedTabs.setState({ records });
      document.elementFromPoint = previous;
      strip.remove();
    }
  });
});
