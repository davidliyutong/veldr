// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { create } from 'zustand';
import { withTestRoot } from '@workspace/ui/testing/teardown';
import { useWhenShown, type SubscribableStore } from '@workspace/ui';

const ui = withTestRoot();

describe('useWhenShown', () => {
  it('unsubscribes and freezes snapshot while hidden, then reconciles synchronously in 1 render on show', async () => {
    let state = { count: 1, tag: 'init' };
    const listeners = new Set<() => void>();
    const store: SubscribableStore<typeof state> = {
      getState: () => state,
      subscribe: (fn) => {
        listeners.add(fn);
        return () => void listeners.delete(fn);
      },
    };
    const update = (next: Partial<typeof state>) => {
      state = { ...state, ...next };
      for (const fn of [...listeners]) fn();
    };

    const renders: Array<{ shown: boolean; count: number }> = [];
    function View({ shown }: { shown: boolean }) {
      const count = useWhenShown(store, (s) => s.count, shown);
      renders.push({ shown, count });
      return createElement('div', { 'data-count': count }, String(count));
    }

    await ui.renderAsync(createElement(View, { shown: true }));
    expect(listeners.size).toBe(1);
    expect(renders).toEqual([{ shown: true, count: 1 }]);

    // Updates while shown render immediately.
    await act(async () => update({ count: 2 }));
    expect(renders).toEqual([
      { shown: true, count: 1 },
      { shown: true, count: 2 },
    ]);

    // Hiding unsubscribes completely and preserves DOM + scrollTop.
    const node = ui.host.querySelector('div')!;
    node.scrollTop = 123;
    renders.length = 0;
    await ui.renderAsync(createElement(View, { shown: false }));
    expect(listeners.size).toBe(0);
    expect(renders).toEqual([{ shown: false, count: 2 }]);

    // 50 store mutations while hidden trigger 0 re-renders and keep DOM intact.
    renders.length = 0;
    await act(async () => {
      for (let i = 3; i <= 52; i++) update({ count: i });
    });
    expect(renders).toEqual([]);
    expect(ui.host.querySelector('div')).toBe(node);
    expect(node.scrollTop).toBe(123);
    expect(node.textContent).toBe('2');

    // Showing reconciles synchronously to latest state (52) in a single render.
    await ui.renderAsync(createElement(View, { shown: true }));
    expect(listeners.size).toBe(1);
    expect(renders).toEqual([{ shown: true, count: 52 }]);
    expect(node.textContent).toBe('52');
    expect(node.scrollTop).toBe(123);

    // Subsequent updates resume live tracking.
    renders.length = 0;
    await act(async () => update({ count: 53 }));
    expect(renders).toEqual([{ shown: true, count: 53 }]);
  });

  it('supports mounting initially hidden, undefined snapshots, and custom equality', async () => {
    const useBox = create<{ a: number; b?: string }>(() => ({ a: 1, b: undefined }));
    const selector = vi.fn((s: { a: number; b?: string }) => ({ val: s.a, opt: s.b }));
    const equals = (x: { val: number; opt?: string }, y: { val: number; opt?: string }) => x.val === y.val && x.opt === y.opt;

    const seen: Array<{ val: number; opt?: string }> = [];
    function Probe({ shown }: { shown: boolean }) {
      const snap = useWhenShown(useBox, selector, shown, equals);
      seen.push(snap);
      return createElement('span', null, `${snap.val}:${snap.opt ?? ''}`);
    }

    await ui.renderAsync(createElement(Probe, { shown: false }));
    expect(seen).toEqual([{ val: 1, opt: undefined }]);

    // Store updates while mounted hidden trigger zero renders.
    seen.length = 0;
    await act(async () => useBox.setState({ a: 10, b: 'ready' }));
    expect(seen).toEqual([]);

    // Flipping shown=true reconciles in 1 render.
    await ui.renderAsync(createElement(Probe, { shown: true }));
    expect(seen).toEqual([{ val: 10, opt: 'ready' }]);

    // Custom equality suppresses re-render when selected fields are equal.
    seen.length = 0;
    await act(async () => useBox.setState({ a: 10, b: 'ready' }));
    expect(seen).toEqual([]);
  });

  it('invalidates cached snapshot immediately when store prop changes while hidden', async () => {
    const storeA = create<{ count: number }>(() => ({ count: 10 }));
    const storeB = create<{ count: number }>(() => ({ count: 99 }));

    const seen: number[] = [];
    function Probe({ store, shown }: { store: SubscribableStore<{ count: number }>; shown: boolean }) {
      const count = useWhenShown(store, (s) => s.count, shown);
      seen.push(count);
      return createElement('span', null, String(count));
    }

    await ui.renderAsync(createElement(Probe, { store: storeA, shown: true }));
    expect(seen).toEqual([10]);

    // Hide on storeA, then switch to storeB while still hidden: must NOT leak storeA's 10.
    await ui.renderAsync(createElement(Probe, { store: storeA, shown: false }));
    seen.length = 0;
    await ui.renderAsync(createElement(Probe, { store: storeB, shown: false }));
    expect(seen).toEqual([99]);

    // Mutations on storeB while still hidden trigger 0 renders; showing reconciles to latest storeB state.
    seen.length = 0;
    await act(async () => storeB.setState({ count: 123 }));
    expect(seen).toEqual([]);

    await ui.renderAsync(createElement(Probe, { store: storeB, shown: true }));
    expect(seen).toEqual([123]);
  });
});
