// @vitest-environment jsdom
//
// Regression tests for Chat streaming performance invariants:
// 1. Streaming `live: true` never writes into or evicts settled `parseCache` or `highlightCache` entries.
// 2. `<Pieces>` memoizes each line (`CodeLine`) so unchanged prefix lines skip reconciliation.
// 3. `useObserveMountedItems` does not re-measure unchanged items or call `getComputedStyle` on streaming tail updates.

import { act, createElement, useRef } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { Conversation as State, Item } from '@workspace/conversation/model';
import { withTestRoot } from '@workspace/ui/testing/teardown';
import { Code, Pieces } from '@workspace/session-views/highlight/Code';
import { highlight, highlightCached, highlightIncrementalSync, type Piece } from '@workspace/session-views/highlight/highlighter';
import { markdownBody } from '@workspace/session-views/markdown/MarkdownBody';
import { useObserveMountedItems, useVirtualLayoutCache } from '../src/conversation/view/useItemHeightObserver';
import type { VirtualRange } from '../src/conversation/virtual';

const ui = withTestRoot();

describe('streaming cache eviction guards', () => {
  it('does not write or evict settled parseCache entries while live === true', async () => {
    const calls: string[] = [];
    const SpyRenderer = ((props: { children?: string | null }) => {
      const text = props.children ?? '';
      calls.push(text);
      return createElement('p', { 'data-rendered': text }, text);
    }) as unknown as Parameters<typeof markdownBody>[0];

    const Body = markdownBody(SpyRenderer, [], []);
    const settled = 'settled block that must stay cached';

    await act(async () => ui.draw(createElement(Body, { text: settled, variant: 'compact' })));
    expect(calls).toEqual([settled]);

    // Stream 270 transient live prefixes (> MAX_PARSE_CACHE = 256).
    for (let i = 0; i < 270; i++) {
      await act(async () => ui.draw(createElement(Body, { text: `live streaming prefix ${i}`, variant: 'compact', live: true })));
    }
    expect(calls).toHaveLength(271);

    // Remounting the settled block hits parseCache without re-running Renderer.
    calls.length = 0;
    await act(async () => ui.draw(createElement(Body, { text: settled, variant: 'compact' })));
    expect(calls).toEqual([]);

    // Live prefixes were never stored in parseCache, so rendering one settled parses fresh.
    await act(async () => ui.draw(createElement(Body, { text: 'live streaming prefix 0', variant: 'compact', live: false })));
    expect(calls).toEqual(['live streaming prefix 0']);
  });

  it('does not write or evict settled highlightCache entries while live === true, and caches on settle', async () => {
    const settledCode = 'const settledValue = 42;';
    const settledLines = await highlight(settledCode, 'typescript');
    expect(settledLines).toBeDefined();
    expect(highlightCached(settledCode, 'typescript')).toBe(settledLines);

    // Warm the incremental line tokenizer via a live render, then stream 270 live prefixes (> max 256).
    await act(async () => {
      ui.draw(createElement(Code, { text: 'const x = 0;', lang: 'typescript', live: true }));
    });

    // Ensure tokenizer is ready for synchronous streaming updates.
    for (let i = 0; i < 10 && !highlightIncrementalSync('const y = 0;', 'typescript', undefined, { cache: false }); i++) {
      await act(async () => {
        await Promise.resolve();
      });
    }

    let finalPrefix = '';
    for (let i = 0; i < 270; i++) {
      finalPrefix = `const streamingLine_${i} = ${i};`;
      await act(async () => ui.draw(createElement(Code, { text: finalPrefix, lang: 'typescript', live: true })));
    }

    // Settled entry was NOT evicted by 270 live prefixes, and live prefixes were NOT cached.
    expect(highlightCached(settledCode, 'typescript')).toBe(settledLines);
    expect(highlightCached('const streamingLine_0 = 0;', 'typescript')).toBeUndefined();
    expect(highlightCached(finalPrefix, 'typescript')).toBeUndefined();

    // Once the block settles (live -> false), the final text IS cached.
    await act(async () => ui.draw(createElement(Code, { text: finalPrefix, lang: 'typescript', live: false })));
    expect(highlightCached(finalPrefix, 'typescript')).toBeDefined();
  });
});

describe('Pieces per-line memoization', () => {
  it('skips reconciling unchanged prefix lines when new lines or tokens stream in', async () => {
    const line0: Piece[] = [{ text: 'const', role: 'keyword' }, { text: ' a = 1;' }];
    const line1: Piece[] = [{ text: 'const', role: 'keyword' }, { text: ' b = 2;' }];
    const line2: Piece[] = [{ text: 'const', role: 'keyword' }, { text: ' c = ' }];
    const map0 = vi.spyOn(line0, 'map');
    const map1 = vi.spyOn(line1, 'map');

    await act(async () => ui.draw(createElement(Pieces, { lines: [line0, line1] })));
    expect(map0).toHaveBeenCalledTimes(1);
    expect(map1).toHaveBeenCalledTimes(1);

    // Append line2: line0 already had newline=true and identical array ref -> skipped!
    // line1 flips newline false->true once (under React Compiler, line.map itself is
    // memoized on [line] independently of newline, so calls stay at 1 or 2).
    await act(async () => ui.draw(createElement(Pieces, { lines: [line0, line1, line2] })));
    expect(map0).toHaveBeenCalledTimes(1);
    const map1CallsAfterAppend = map1.mock.calls.length;
    expect(map1CallsAfterAppend).toBeGreaterThanOrEqual(1);
    expect(map1CallsAfterAppend).toBeLessThanOrEqual(2);

    // Stream more tokens on line2: BOTH line0 and line1 are completely skipped!
    for (let k = 0; k < 5; k++) {
      const nextLine2: Piece[] = [{ text: 'const', role: 'keyword' }, { text: ` c = ${k};` }];
      await act(async () => ui.draw(createElement(Pieces, { lines: [line0, line1, nextLine2] })));
    }
    expect(map0).toHaveBeenCalledTimes(1);
    expect(map1).toHaveBeenCalledTimes(map1CallsAfterAppend);
    expect(ui.host.textContent).toBe('const a = 1;\nconst b = 2;\nconst c = 4;');
  });
});

describe('useObserveMountedItems', () => {
  it('does not re-measure unchanged items or call getComputedStyle on streaming tail updates', async () => {
    const observed = new Set<Element>();
    const observeCalls: Element[] = [];
    const unobserveCalls: Element[] = [];
    let roCallback: ResizeObserverCallback | undefined;
    class FakeResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        roCallback = cb;
      }
      observe(el: Element) {
        observed.add(el);
        observeCalls.push(el);
      }
      unobserve(el: Element) {
        observed.delete(el);
        unobserveCalls.push(el);
      }
      disconnect() {
        observed.clear();
      }
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);

    const bcrSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const h = Number(this.dataset.h ?? 40);
      return { top: 0, bottom: h, left: 0, right: 400, width: 400, height: h, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    });
    const csSpy = vi.spyOn(window, 'getComputedStyle').mockImplementation(() => ({ marginTop: '12px' }) as unknown as CSSStyleDeclaration);

    try {
      const makeItems = (n: number, tailText = 'v0'): Item[] =>
        Array.from({ length: n }, (_, i) => ({
          id: `m:${i}`,
          kind: 'agent',
          text: i === n - 1 ? tailText : `msg ${i}`,
          live: i === n - 1,
        })) as unknown as Item[];

      let measuredRefOut: Map<string, number> | undefined;
      function Harness({ items, range }: { items: Item[]; range: VirtualRange }) {
        const scrollRef = useRef<HTMLDivElement>(null);
        const listRef = useRef<HTMLDivElement>(null);
        const convRef = useRef<State>({ items, byId: new Map(items.map((it) => [it.id, it])), unknown: false } as unknown as State);
        convRef.current = { items, byId: new Map(items.map((it) => [it.id, it])), unknown: false } as unknown as State;
        const shownRef = useRef(true);
        const atEndRef = useRef(true);
        const restoreRef = useRef(undefined);
        const cache = useVirtualLayoutCache(convRef);
        measuredRefOut = cache.measuredRef.current;
        useObserveMountedItems({
          cache,
          scrollRef,
          listRef,
          convRef,
          shownRef,
          atEndRef,
          restoreActiveRef: restoreRef,
          items,
          range,
        });
        return createElement(
          'div',
          {
            ref: (el: HTMLDivElement | null) => {
              scrollRef.current = el;
              if (el) Object.defineProperty(el, 'clientHeight', { value: 600, configurable: true });
            },
          },
          createElement(
            'div',
            { ref: listRef },
            items.slice(range.start, range.end).map((it) =>
              createElement('div', {
                key: it.id,
                className: 'conv-item conv-agent',
                'data-item': it.id,
                'data-h': '40',
              }),
            ),
          ),
        );
      }

      const initialItems = makeItems(30, 'chunk 0');
      await act(async () => ui.draw(createElement(Harness, { items: initialItems, range: { start: 0, end: 30 } })));
      expect(observeCalls).toHaveLength(30);
      expect(bcrSpy).toHaveBeenCalledTimes(30);
      // Only 2 distinct (prevClass, ownClass) signatures: ("", "conv-item conv-agent") and ("conv-item conv-agent", "conv-item conv-agent").
      expect(csSpy).toHaveBeenCalledTimes(2);
      expect(measuredRefOut?.get('m:29')).toBe(52);

      // Simulate 10 streaming tail frames: new `items` array each frame, same visible IDs & range.
      observeCalls.length = 0;
      bcrSpy.mockClear();
      csSpy.mockClear();
      for (let frame = 1; frame <= 10; frame++) {
        await act(async () => ui.draw(createElement(Harness, { items: makeItems(30, `chunk ${frame}`), range: { start: 0, end: 30 } })));
      }
      expect(observeCalls).toHaveLength(0);
      expect(bcrSpy).toHaveBeenCalledTimes(0);
      expect(csSpy).toHaveBeenCalledTimes(0);

      // ResizeObserver notifies tail item grew to 120px (with borderBoxSize while atEnd=true):
      // zero getBoundingClientRect calls and zero getComputedStyle calls!
      const tailEl = ui.host.querySelector<HTMLElement>('[data-item="m:29"]')!;
      act(() => {
        roCallback!(
          [{ target: tailEl, borderBoxSize: [{ blockSize: 120, inlineSize: 400 }] } as unknown as ResizeObserverEntry],
          {} as ResizeObserver,
        );
      });
      expect(measuredRefOut?.get('m:29')).toBe(132);
      expect(bcrSpy).toHaveBeenCalledTimes(0);
      expect(csSpy).toHaveBeenCalledTimes(0);

      // Sliding virtual window by 1 item observes & measures ONLY the 1 newly mounted item.
      const expandedItems = makeItems(31, 'chunk 10');
      await act(async () => ui.draw(createElement(Harness, { items: expandedItems, range: { start: 1, end: 31 } })));
      expect(unobserveCalls).toHaveLength(1);
      expect(observeCalls).toHaveLength(1);
      expect(bcrSpy).toHaveBeenCalledTimes(1);
      expect(csSpy).toHaveBeenCalledTimes(0);
      expect(measuredRefOut?.get('m:30')).toBe(52);
    } finally {
      bcrSpy.mockRestore();
      csSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});
