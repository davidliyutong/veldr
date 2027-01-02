// @vitest-environment jsdom
//
// Regression tests for Chat streaming performance invariants:
// 1. Streaming `live: true` never writes into or evicts settled `parseCache` or `highlightCache` entries.
// 2. `<Pieces>` memoizes each line (`CodeLine`) so unchanged prefix lines skip reconciliation.
// 3. `useObserveMountedItems` does not re-measure unchanged items or call `getComputedStyle` on streaming tail updates.

import { act, createElement, createRef, StrictMode, useRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Conversation as State, ImageContent, Item, ToolDiff, ToolItem } from '@workspace/conversation/model';
import type { WindowState } from '@workspace/conversation/source';
import { clearSavedScrolls, peekSavedScroll } from '@workspace/conversation/scrollState';
import { FakeSource, prompt } from '@workspace/conversation/testing/fakeSource';
import { withTestRoot } from '@workspace/ui/testing/teardown';
import { Conversation, type ConversationHandle } from '@workspace/session-views/conversation/Conversation';
import * as convDiff from '@workspace/session-views/conversation/diff';
import { Blocks, clearBlobUrlPool, MAX_BLOB_URLS, type ItemContext } from '@workspace/session-views/conversation/parts';
import { readDiff, ToolCallView } from '@workspace/session-views/conversation/ToolCall';
import { Code, Pieces } from '@workspace/session-views/highlight/Code';
import {
  COLD_SYNC_MAX_CHARS,
  highlight,
  highlightCached,
  highlightIncrementalSync,
  lookupStreamingHandoff,
  stashStreamingHandoff,
  type Piece,
} from '@workspace/session-views/highlight/highlighter';
import { markdownBody } from '@workspace/session-views/markdown/MarkdownBody';
import { useObserveMountedItems, useVirtualLayoutCache } from '../src/conversation/view/useItemHeightObserver';
import { SCROLL_SAVE_DEBOUNCE_MS } from '../src/conversation/view/useVirtualSelection';
import type { VirtualRange } from '../src/conversation/virtual';

const ui = withTestRoot();

afterEach(async () => {
  await ui.unmount();
  clearBlobUrlPool();
  clearSavedScrolls();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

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

  it('disconnects ResizeObserver when hidden and re-observes & re-measures when shown again', async () => {
    let disconnects = 0;
    const observed = new Set<Element>();
    class FakeResizeObserver {
      observe(el: Element) {
        observed.add(el);
      }
      unobserve(el: Element) {
        observed.delete(el);
      }
      disconnect() {
        disconnects++;
        observed.clear();
      }
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    let itemHeight = 40;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      () =>
        ({
          top: 0,
          bottom: itemHeight,
          left: 0,
          right: 400,
          width: 400,
          height: itemHeight,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        }) as DOMRect,
    );
    vi.spyOn(window, 'getComputedStyle').mockImplementation(() => ({ marginTop: '10px' }) as unknown as CSSStyleDeclaration);

    const items = [{ id: 'm:0', kind: 'agent', text: 'hello' }] as unknown as Item[];
    let measuredOut: Map<string, number> | undefined;
    function Harness({ isShown }: { isShown: boolean }) {
      const scrollRef = useRef<HTMLDivElement>(null);
      const listRef = useRef<HTMLDivElement>(null);
      const convRef = useRef<State>({
        items,
        byId: new Map(items.map((it) => [it.id, it])),
        unknown: false,
      } as unknown as State);
      const shownRef = useRef(isShown);
      shownRef.current = isShown;
      const atEndRef = useRef(true);
      const restoreRef = useRef(undefined);
      const cache = useVirtualLayoutCache(convRef);
      measuredOut = cache.measuredRef.current;
      useObserveMountedItems({
        cache,
        scrollRef,
        listRef,
        convRef,
        shownRef,
        isShown,
        atEndRef,
        restoreActiveRef: restoreRef,
        items,
        range: { start: 0, end: 1 },
      });
      return createElement(
        'div',
        {
          ref: (el: HTMLDivElement | null) => {
            scrollRef.current = el;
            if (el)
              Object.defineProperty(el, 'clientHeight', {
                value: 600,
                configurable: true,
              });
          },
        },
        createElement('div', { ref: listRef }, createElement('div', { className: 'conv-item', 'data-item': 'm:0' })),
      );
    }

    await act(async () => ui.draw(createElement(Harness, { isShown: true })));
    expect(observed.size).toBe(1);
    expect(measuredOut?.get('m:0')).toBe(50);

    // Hide: ResizeObserver disconnects and clears observed nodes.
    await act(async () => ui.draw(createElement(Harness, { isShown: false })));
    expect(disconnects).toBe(1);
    expect(observed.size).toBe(0);

    // Item resized while hidden; showing again re-observes and re-measures immediately.
    itemHeight = 95;
    await act(async () => ui.draw(createElement(Harness, { isShown: true })));
    expect(observed.size).toBe(1);
    expect(measuredOut?.get('m:0')).toBe(105);
  });
});

describe('byte-capped parseCache & highlightCache', () => {
  it('evicts oldest parseCache entries once the 12 MiB byte cap is exceeded even well under 256 entries', async () => {
    const calls: string[] = [];
    const SpyRenderer = ((props: { children?: string | null }) => {
      const text = props.children ?? '';
      calls.push(text);
      return createElement('p', null, text);
    }) as unknown as Parameters<typeof markdownBody>[0];

    const Body = markdownBody(SpyRenderer, [], []);
    // Each 160,000-char block estimates ~1.6 MiB in parseCache; 10 blocks (~16 MiB) exceed 12 MiB with count 10 << 256.
    const blocks = Array.from({ length: 10 }, (_, i) => `block-${i}-${'x'.repeat(160_000)}`);
    for (const b of blocks) {
      await act(async () => ui.draw(createElement(Body, { text: b, variant: 'compact' })));
    }
    expect(calls).toHaveLength(10);

    // Newest block is still cached (0 new Renderer calls).
    calls.length = 0;
    await act(async () => ui.draw(createElement(Body, { text: blocks[9], variant: 'compact' })));
    expect(calls).toHaveLength(0);

    // Oldest block was evicted by the 12 MiB byte ceiling (forces re-parse).
    await act(async () => ui.draw(createElement(Body, { text: blocks[0], variant: 'compact' })));
    expect(calls).toHaveLength(1);
  });

  it('evicts oldest highlightCache entries once the 8 MiB byte cap is exceeded even well under 256 entries', async () => {
    // Each ~90 KiB block has ~2,500 lines and ~1.5 MiB estimated Piece[][] footprint; 8 blocks (~12 MiB) exceed 8 MiB.
    const makeBigCode = (tag: number) => Array.from({ length: 2400 }, (_, i) => `const v_${tag}_${i} = "${i}"; // note`).join('\n');
    const codes = Array.from({ length: 8 }, (_, idx) => makeBigCode(idx));
    for (const c of codes) {
      const lines = await highlight(c, 'typescript');
      expect(lines).toBeDefined();
    }
    expect(highlightCached(codes[7], 'typescript')).toBeDefined();
    expect(highlightCached(codes[0], 'typescript')).toBeUndefined();
  });
});

describe('async cold large Code rendering & abort-on-unmount', () => {
  it('renders plain <code data-plain> synchronously with 0 CLS, highlights asynchronously, and aborts on unmount', async () => {
    // Ensure the TypeScript line tokenizer is already loaded so sync path WOULD run if not gated.
    await act(async () => {
      ui.draw(createElement(Code, { text: 'const warm = 1;', lang: 'typescript' }));
    });
    for (
      let i = 0;
      i < 15 &&
      !highlightIncrementalSync('const warm = 1;', 'typescript', undefined, {
        cache: false,
      });
      i++
    ) {
      await act(async () => void (await Promise.resolve()));
    }
    expect(
      highlightIncrementalSync('const warm = 1;', 'typescript', undefined, {
        cache: false,
      }),
    ).toBeDefined();

    // 1. Cold large block (> 4,000 chars) renders plain synchronously in identical <pre><code> geometry.
    const largeCode = Array.from({ length: 220 }, (_, i) => `export const value_${i}: number = ${i} * 2;`).join('\n');
    expect(largeCode.length).toBeGreaterThan(COLD_SYNC_MAX_CHARS);
    expect(highlightCached(largeCode, 'typescript')).toBeUndefined();

    // Synchronous act commits render + useEffect without flushing the async MessageChannel slice yet.
    act(() => {
      ui.draw(createElement(Code, { text: largeCode, lang: 'typescript' }));
    });
    expect(ui.host.querySelector('pre code[data-plain]')?.textContent).toBe(largeCode);
    expect(ui.host.querySelector('pre code span.syn-keyword')).toBeNull();
    expect(highlightCached(largeCode, 'typescript')).toBeUndefined();

    const nextMacrotask = () =>
      new Promise<void>((resolve) => {
        const ch = new MessageChannel();
        ch.port1.onmessage = () => {
          ch.port1.close();
          ch.port2.close();
          resolve();
        };
        ch.port2.postMessage(null);
      });

    // Slice queue drains asynchronously and commits highlighted spans via startTransition.
    for (let i = 0; i < 60 && !highlightCached(largeCode, 'typescript'); i++) {
      await act(async () => {
        await nextMacrotask();
      });
    }
    await act(async () => {
      await nextMacrotask();
    });
    expect(ui.host.querySelector('pre code span.syn-keyword')).not.toBeNull();
    expect(ui.host.querySelector('code[data-plain]')).toBeNull();
    expect(ui.host.querySelector('pre code')?.textContent).toBe(largeCode);
    expect(highlightCached(largeCode, 'typescript')).toBeDefined();

    // 2. Remounting the now-cached large block hits highlightCache synchronously on frame 1 (no data-plain).
    await ui.unmount();
    act(() => {
      ui.draw(createElement(Code, { text: largeCode, lang: 'typescript' }));
    });
    expect(ui.host.querySelector('code[data-plain]')).toBeNull();
    expect(ui.host.querySelector('pre code span.syn-keyword')).not.toBeNull();

    // 3. Unmounting a fresh cold large block immediately aborts its queued slice job (never populates highlightCache).
    const abortedCode = Array.from({ length: 600 }, (_, i) => `const aborted_${i}: string = "line_${i}";`).join('\n');
    expect(abortedCode.length).toBeGreaterThan(COLD_SYNC_MAX_CHARS);
    expect(highlightCached(abortedCode, 'typescript')).toBeUndefined();

    await ui.unmount();
    act(() => {
      ui.draw(createElement(Code, { text: abortedCode, lang: 'typescript' }));
    });
    expect(ui.host.querySelector('pre code[data-plain]')?.textContent).toBe(abortedCode);
    await ui.unmount();
    for (let i = 0; i < 5; i++) await nextMacrotask();
    expect(highlightCached(abortedCode, 'typescript')).toBeUndefined();
  });

  it('never stashes stale incremental handoff state under a wrong language or unhighlighted suffix on unmount', async () => {
    await act(async () => {
      ui.draw(createElement(Code, { text: 'const seed = 1;', lang: 'typescript' }));
    });
    for (let i = 0; i < 15 && !highlightIncrementalSync('const seed = 1;', 'typescript', undefined, { cache: false }); i++) {
      await act(async () => void (await Promise.resolve()));
    }
    const tsState = highlightIncrementalSync('const a = 1;', 'typescript', undefined, { cache: false })!;
    expect(tsState).toBeDefined();

    // Direct guard: stashStreamingHandoff ignores mismatched state.lang vs id, and removes prevLang key on switch.
    stashStreamingHandoff('const a = 1;', 'python', tsState);
    expect(lookupStreamingHandoff('const a = 1;', 'python')).toBeUndefined();
    stashStreamingHandoff('const a = 1;', 'typescript', tsState);
    expect(lookupStreamingHandoff('const a = 1;', 'typescript')).toBe(tsState);

    // 1. Live <Code> starts with 5 lines of TS, then grows past COLD_SYNC_MAX_CHARS & >40 new lines
    //    (async slice pending) and unmounts immediately.
    const shortTs = Array.from({ length: 5 }, (_, i) => `const k${i} = ${i};`).join('\n');
    const longTs = `${shortTs}\n${Array.from({ length: 120 }, (_, i) => `export const extra_long_identifier_${i}: string = "value_${i}";`).join('\n')}`;
    expect(longTs.length).toBeGreaterThan(COLD_SYNC_MAX_CHARS);
    await act(async () => ui.draw(createElement(Code, { text: shortTs, lang: 'typescript', live: true })));
    act(() => ui.draw(createElement(Code, { text: longTs, lang: 'typescript', live: true })));
    await ui.unmount();

    // Handoff must be keyed by the 5-line tokenized prefix, NOT falsely mapped as an exact match for the 70-line text.
    const prefixHandoff = lookupStreamingHandoff(shortTs, 'typescript');
    expect(prefixHandoff?.rawLines).toHaveLength(5);
    const longLookup = lookupStreamingHandoff(longTs, 'typescript');
    expect(longLookup?.rawLines).toHaveLength(5);

    // 2. Live <Code> switches lang from typescript to python and unmounts before python tokenizes:
    //    TS incRef must NOT be stashed under python.
    const switchCode = 'const onlyTs = 99;';
    await act(async () => ui.draw(createElement(Code, { text: switchCode, lang: 'typescript', live: true })));
    act(() => ui.draw(createElement(Code, { text: switchCode, lang: 'python', live: true })));
    await ui.unmount();
    const pyEntry = lookupStreamingHandoff(switchCode, 'python');
    expect(pyEntry === undefined || pyEntry.lang === 'python').toBe(true);
  });
});

describe('ToolCall WeakMap diff cache across remount', () => {
  it('caches readDiff and collapsed diffStat across virtualized unmount and remount', async () => {
    const diffObj: ToolDiff = {
      type: 'diff',
      path: '/repo/src/app.ts',
      oldText: 'const a = 1;\nconst b = 2;\n',
      newText: 'const a = 1;\nconst b = 3;\nconst c = 4;\n',
    };
    const item: ToolItem = {
      kind: 'tool',
      id: 'tool:edit-cache',
      title: 'Edit app.ts',
      toolKind: 'edit',
      status: 'completed',
      locations: [{ path: '/repo/src/app.ts' }],
      content: [diffObj],
    };
    const ctx: ItemContext = { agent: 'Claude' };
    const statSpy = vi.spyOn(convDiff, 'diffStat');

    // readDiff returns identical Change reference across repeated calls.
    const c1 = readDiff(diffObj);
    const c2 = readDiff(diffObj);
    expect(c2).toBe(c1);

    // Mount -> unmount -> remount ToolCallView: diffStat runs ONCE total!
    await act(async () => ui.draw(createElement(ToolCallView, { item, ctx })));
    expect(ui.host.querySelector('.conv-stat')?.textContent).toBe('+2 −1');
    expect(statSpy).toHaveBeenCalledTimes(1);

    await ui.unmount();
    await act(async () => ui.draw(createElement(ToolCallView, { item, ctx })));
    expect(ui.host.querySelector('.conv-stat')?.textContent).toBe('+2 −1');
    expect(statSpy).toHaveBeenCalledTimes(1);
  });
});

describe('Base64Image ref-counted Blob URL pool', () => {
  const ctx: ItemContext = { agent: 'Claude' };
  const makeImgBlock = (i: number): ImageContent => ({
    type: 'image',
    mimeType: 'image/png',
    data: btoa(`fake-png-bytes-${i}`),
  });

  it('caches base64 validation, uses ref-counted LRU Blob URLs, never revokes mounted images, and falls back to data URLs', async () => {
    vi.useFakeTimers();
    const created: string[] = [];
    const revoked: string[] = [];
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => {
      const url = `blob:pool/${created.length}`;
      created.push(url);
      return url;
    });
    URL.revokeObjectURL = vi.fn((url: string) => {
      revoked.push(url);
    });
    try {
      // 1. WeakMap caches base64 validation per ImageContent instance; img has decoding="async" loading="lazy".
      let dataReads = 0;
      const trackedImg: ImageContent = {
        type: 'image',
        mimeType: 'image/png',
        get data() {
          dataReads++;
          return btoa('cached-img');
        },
      };
      await act(async () => ui.draw(createElement(Blocks, { blocks: [trackedImg], ctx })));
      const imgEl = ui.host.querySelector<HTMLImageElement>('img.conv-image')!;
      expect(imgEl.getAttribute('src')).toBe('blob:pool/0');
      expect(imgEl.getAttribute('decoding')).toBe('async');
      expect(imgEl.getAttribute('loading')).toBe('lazy');
      // First render reads data for validation + render; subsequent renders skip regex validation.
      const readsAfterFirst = dataReads;
      await act(async () => ui.draw(createElement(Blocks, { blocks: [trackedImg], ctx })));
      expect(dataReads - readsAfterFirst).toBe(1);
      await ui.unmount();
      clearBlobUrlPool();
      created.length = 0;
      revoked.length = 0;

      // 2. Mounting > MAX_BLOB_URLS (35) images simultaneously revokes ZERO while all are mounted!
      const manyBlocks = Array.from({ length: MAX_BLOB_URLS + 3 }, (_, i) => makeImgBlock(i));
      await act(async () => ui.draw(createElement(Blocks, { blocks: manyBlocks, ctx })));
      vi.advanceTimersByTime(0);
      expect(created).toHaveLength(MAX_BLOB_URLS + 3);
      expect(revoked).toHaveLength(0);

      // Unmounting all 35 defers eviction to a macrotask (protecting StrictMode) and trims unreferenced down to MAX_BLOB_URLS (32).
      await ui.unmount();
      expect(revoked).toHaveLength(0);
      vi.advanceTimersByTime(0);
      expect(revoked).toEqual(['blob:pool/0', 'blob:pool/1', 'blob:pool/2']);

      // Mounting a 36th distinct image keeps 32 unreferenced entries intact while active; once unmounted, evicts blob:pool/3.
      await act(async () => ui.draw(createElement(Blocks, { blocks: [makeImgBlock(999)], ctx })));
      vi.advanceTimersByTime(0);
      expect(revoked).toEqual(['blob:pool/0', 'blob:pool/1', 'blob:pool/2']);
      await ui.unmount();
      vi.advanceTimersByTime(0);
      expect(revoked).toEqual(['blob:pool/0', 'blob:pool/1', 'blob:pool/2', 'blob:pool/3']);

      // 3. Fallback to data: URL when URL.createObjectURL is unavailable.
      (URL as unknown as { createObjectURL?: unknown }).createObjectURL = undefined;
      const fallbackBlock = makeImgBlock(500);
      await act(async () => ui.draw(createElement(Blocks, { blocks: [fallbackBlock], ctx })));
      expect(ui.host.querySelector('img.conv-image')?.getAttribute('src')).toBe(`data:image/png;base64,${fallbackBlock.data}`);
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  it('survives React StrictMode with >= MAX_BLOB_URLS mounted images without revoking or double-decoding', async () => {
    vi.useFakeTimers();
    const created: string[] = [];
    const revoked: string[] = [];
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => {
      const url = `blob:strict/${created.length}`;
      created.push(url);
      return url;
    });
    URL.revokeObjectURL = vi.fn((url: string) => {
      revoked.push(url);
    });
    try {
      const blocks = Array.from({ length: MAX_BLOB_URLS + 3 }, (_, i) => makeImgBlock(2000 + i));
      await act(async () => ui.draw(createElement(StrictMode, null, createElement(Blocks, { blocks, ctx }))));
      vi.advanceTimersByTime(0);
      // Every image created exactly once despite StrictMode double-invoke, and zero revocations!
      expect(created).toHaveLength(MAX_BLOB_URLS + 3);
      expect(revoked).toHaveLength(0);

      // Adding a 36th image while 35 are mounted never revokes its syncUrl before retention.
      const expanded = [...blocks, makeImgBlock(2999)];
      await act(async () => ui.draw(createElement(StrictMode, null, createElement(Blocks, { blocks: expanded, ctx }))));
      vi.advanceTimersByTime(0);
      expect(created).toHaveLength(MAX_BLOB_URLS + 4);
      expect(revoked).toHaveLength(0);
      const imgs = [...ui.host.querySelectorAll<HTMLImageElement>('img.conv-image')];
      expect(imgs).toHaveLength(MAX_BLOB_URLS + 4);
      expect(imgs.at(-1)?.getAttribute('src')).toBe(`blob:strict/${MAX_BLOB_URLS + 3}`);
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });
});

describe('useVirtualSelection virtual-offset debounced scroll & hidden listener detachment', () => {
  it('computes scroll anchor with 0 getBoundingClientRect calls, debounces setSavedScroll 120ms, flushes on hide/toEnd/unmount, and detaches listeners when hidden', async () => {
    vi.useFakeTimers();
    const observedEls = new Set<Element>();
    class TrackingResizeObserver {
      readonly own = new Set<Element>();
      observe(el: Element) {
        this.own.add(el);
        observedEls.add(el);
      }
      unobserve(el: Element) {
        this.own.delete(el);
        observedEls.delete(el);
      }
      disconnect() {
        for (const el of this.own) observedEls.delete(el);
        this.own.clear();
      }
    }
    vi.stubGlobal('ResizeObserver', TrackingResizeObserver);

    const winAdd = vi.spyOn(window, 'addEventListener');
    const winRemove = vi.spyOn(window, 'removeEventListener');
    const docAdd = vi.spyOn(document, 'addEventListener');
    const docRemove = vi.spyOn(document, 'removeEventListener');

    const source = new FakeSource('chat-debounced-scroll');
    for (let i = 0; i < 30; i++) source.emit(prompt(`turn ${i}`));
    const handleRef = createRef<ConversationHandle>();

    await act(async () =>
      ui.draw(
        createElement(Conversation, {
          ref: handleRef,
          source,
          kind: 'claude',
          shown: true,
        }),
      ),
    );
    const log = ui.host.querySelector<HTMLElement>('[role="log"]')!;
    let scrollTop = 320;
    Object.defineProperties(log, {
      scrollHeight: { configurable: true, get: () => 2400 },
      clientHeight: { configurable: true, get: () => 500 },
      scrollTop: {
        configurable: true,
        get: () => scrollTop,
        set: (v: number) => {
          scrollTop = v;
        },
      },
    });

    // Scroll away into the browsing slice, then verify active scrolling invokes ZERO getBoundingClientRect() calls!
    await act(async () => void log.dispatchEvent(new Event('scroll')));
    const bcrSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect');
    scrollTop = 340;
    await act(async () => void log.dispatchEvent(new Event('scroll')));
    scrollTop = 360;
    await act(async () => void log.dispatchEvent(new Event('scroll')));
    expect(bcrSpy).toHaveBeenCalledTimes(0);

    // Debounced 120ms: NOT persisted at 50ms, persisted at 120ms with virtual anchorItemId.
    vi.advanceTimersByTime(50);
    expect(peekSavedScroll('chat-debounced-scroll')).toBeUndefined();
    vi.advanceTimersByTime(SCROLL_SAVE_DEBOUNCE_MS);
    const saved = peekSavedScroll('chat-debounced-scroll');
    expect(saved).toMatchObject({ atEnd: false, scrollTop: 360 });
    expect(saved?.anchorItemId).toBeTruthy();

    // New scroll flushed immediately on shown: true -> false (before 120ms debounce!).
    scrollTop = 640;
    await act(async () => void log.dispatchEvent(new Event('scroll')));
    expect(peekSavedScroll('chat-debounced-scroll')?.scrollTop).toBe(360);

    const list = ui.host.querySelector<HTMLElement>('.conv-list')!;
    expect(observedEls.has(log)).toBe(true);
    expect(observedEls.has(list)).toBe(true);
    expect([...observedEls].some((el) => el.hasAttribute('data-item'))).toBe(true);
    winRemove.mockClear();
    docRemove.mockClear();
    await act(async () =>
      ui.draw(
        createElement(Conversation, {
          ref: handleRef,
          source,
          kind: 'claude',
          shown: false,
        }),
      ),
    );
    expect(peekSavedScroll('chat-debounced-scroll')?.scrollTop).toBe(640);
    // Scroll/list/item ResizeObservers disconnected and window/document listeners removed while hidden!
    expect(observedEls.has(log)).toBe(false);
    expect(observedEls.has(list)).toBe(false);
    expect([...observedEls].some((el) => el.hasAttribute('data-item'))).toBe(false);
    expect(winRemove.mock.calls.map((c) => c[0])).toEqual(expect.arrayContaining(['pointerup', 'pointercancel', 'blur']));
    expect(docRemove.mock.calls.map((c) => c[0])).toContain('selectionchange');

    // Showing again re-attaches listeners and ResizeObservers; toEnd() flushes immediately.
    winAdd.mockClear();
    docAdd.mockClear();
    await act(async () =>
      ui.draw(
        createElement(Conversation, {
          ref: handleRef,
          source,
          kind: 'claude',
          shown: true,
        }),
      ),
    );
    expect(observedEls.has(log)).toBe(true);
    expect(observedEls.has(list)).toBe(true);
    expect([...observedEls].some((el) => el.hasAttribute('data-item'))).toBe(true);
    expect(winAdd.mock.calls.map((c) => c[0])).toEqual(expect.arrayContaining(['pointerup', 'pointercancel', 'blur']));
    expect(docAdd.mock.calls.map((c) => c[0])).toContain('selectionchange');

    await act(async () => handleRef.current!.scrollToEnd());
    expect(peekSavedScroll('chat-debounced-scroll')?.atEnd).toBe(true);

    // Pending scroll change flushes immediately on unmount without waiting 120ms.
    scrollTop = 180;
    await act(async () => void log.dispatchEvent(new Event('scroll')));
    expect(peekSavedScroll('chat-debounced-scroll')?.atEnd).toBe(true);
    await ui.unmount();
    expect(peekSavedScroll('chat-debounced-scroll')).toMatchObject({
      atEnd: false,
      scrollTop: 180,
    });
  });

  it('refines DOM anchor via findAnchorItem on idle/hide so unhide restores with 0 px jump, and cancels pending save on hasLater toEnd', async () => {
    vi.useFakeTimers();
    class WindowFakeSource extends FakeSource {
      private winState: WindowState = { hasEarlier: false, hasLater: false, loading: false };
      private winSubs = new Set<(state: WindowState) => void>();
      jumpToLatest?: () => Promise<void>;
      subscribeWindow(fn: (state: WindowState) => void) {
        this.winSubs.add(fn);
        fn(this.winState);
        return () => void this.winSubs.delete(fn);
      }
      setWindow(patch: Partial<WindowState>) {
        this.winState = { ...this.winState, ...patch };
        for (const fn of this.winSubs) fn(this.winState);
      }
    }
    const source = new WindowFakeSource('chat-dom-anchor');
    const emittedIds: string[] = [];
    for (let i = 0; i < 20; i++) {
      const ev = prompt(`item ${i}`);
      emittedIds.push(`message:user:${ev.seq}`);
      source.emit(ev);
    }
    const indexById = new Map(emittedIds.map((id, i) => [id, i]));
    const handleRef = createRef<ConversationHandle>();

    await act(async () => ui.draw(createElement(Conversation, { ref: handleRef, source, kind: 'claude', shown: true })));
    const log = ui.host.querySelector<HTMLElement>('[role="log"]')!;
    const list = ui.host.querySelector<HTMLElement>('.conv-list')!;
    let scrollTop = 410;
    const LIST_PADDING_TOP = 36;
    const ITEM_HEIGHT = 80;
    const VIEW_TOP = 100;
    Object.defineProperties(log, {
      scrollHeight: { configurable: true, get: () => LIST_PADDING_TOP + 20 * ITEM_HEIGHT },
      clientHeight: { configurable: true, get: () => 500 },
      scrollTop: {
        configurable: true,
        get: () => scrollTop,
        set: (v: number) => {
          scrollTop = v;
        },
      },
    });
    const rectOf = (top: number, height: number): DOMRect =>
      ({ top, bottom: top + height, left: 0, right: 400, width: 400, height, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
    const origBcr = HTMLElement.prototype.getBoundingClientRect;
    const bcrSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === log) return rectOf(VIEW_TOP, 500);
      const id = this.getAttribute('data-item');
      const idx = id ? indexById.get(id) : undefined;
      if (idx !== undefined && list.contains(this)) {
        const top = VIEW_TOP + LIST_PADDING_TOP + idx * ITEM_HEIGHT - scrollTop;
        return rectOf(top, ITEM_HEIGHT);
      }
      return origBcr.call(this);
    });

    // Enter browsing state and settle measured virtual range, then verify active scroll ticks read 0 DOM rects.
    scrollTop = 410;
    await act(async () => void log.dispatchEvent(new Event('scroll')));
    scrollTop = 412;
    await act(async () => void log.dispatchEvent(new Event('scroll')));
    bcrSpy.mockClear();
    scrollTop = 414;
    await act(async () => void log.dispatchEvent(new Event('scroll')));
    scrollTop = 410;
    await act(async () => void log.dispatchEvent(new Event('scroll')));
    expect(bcrSpy).toHaveBeenCalledTimes(0);

    // Hide captures exact DOM-relative anchorOffset via findAnchorItem (accounting for LIST_PADDING_TOP).
    await act(async () => ui.draw(createElement(Conversation, { ref: handleRef, source, kind: 'claude', shown: false })));
    const savedOnHide = peekSavedScroll('chat-dom-anchor');
    // At scrollTop=410 with LIST_PADDING_TOP=36 and ITEM_HEIGHT=80: item index 4 has
    // top = VIEW_TOP + 36 + 320 - 410 = VIEW_TOP - 54, bottom = VIEW_TOP + 26 > VIEW_TOP + 1 -> anchorOffset = -54.
    expect(savedOnHide?.anchorItemId).toBe(emittedIds[4]);
    expect(savedOnHide?.anchorOffset).toBe(-54);

    // Unhide restores via applySavedScroll with ZERO scroll jump (scrollTop stays 410, not shifted by LIST_PADDING_TOP!).
    await act(async () => ui.draw(createElement(Conversation, { ref: handleRef, source, kind: 'claude', shown: true })));
    expect(scrollTop).toBe(410);

    // When hasLater is true, toEnd() calls jumpToLatest() AND cancels any pending 120ms debounced scroll save!
    const jumpToLatest = vi.fn(async () => {
      source.setWindow({ hasLater: false });
    });
    source.jumpToLatest = jumpToLatest;
    await act(async () => source.setWindow({ hasLater: true }));
    clearSavedScrolls();
    scrollTop = 250;
    await act(async () => void log.dispatchEvent(new Event('scroll')));
    expect(peekSavedScroll('chat-dom-anchor')).toBeUndefined();

    await act(async () => handleRef.current!.scrollToEnd());
    expect(jumpToLatest).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(SCROLL_SAVE_DEBOUNCE_MS * 2);
    expect(peekSavedScroll('chat-dom-anchor')).toBeUndefined();
  });
});
