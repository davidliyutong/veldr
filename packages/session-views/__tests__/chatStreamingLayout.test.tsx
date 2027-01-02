// @vitest-environment jsdom
//
// Regression tests for Wave 2B Chat incremental layout, O(1) streaming path,
// Minimap/Find streaming guards, and open fenced code block fast-path parity.

import { act, createElement, useRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  blockingWaitingItemSet,
  conversationUserPrompts,
  deliveredClientIds,
  emptyConversation,
  hasAgentReply,
  inProgressToolItems,
  itemsChangeIndex,
  lastUserSeqOf,
  questionSourceItemsOf,
  reduce,
  reduceAll,
  waitingItemSet,
  type Item,
  type MessageItem,
} from '@workspace/conversation/model';
import * as domFind from '@workspace/client-core/domFind';
import { withTestRoot } from '@workspace/ui/testing/teardown';
import { activeBackgroundTasks } from '@workspace/session-views/conversation/BackgroundTasksBar';
import { Minimap } from '@workspace/session-views/conversation/Minimap';
import { buildVirtualLayout, estimateItemHeight, updateTailVirtualLayout } from '@workspace/session-views/conversation/virtual';
import { loadMarkdownPackages } from '@workspace/session-views/markdown/packages';
import { Markdown } from '@workspace/session-views/markdown/Markdown';
import { StreamMarkdown } from '@workspace/session-views/markdown/StreamMarkdown';
import { parseOpenFencedCode, streamBlocks, streamBlocksIncremental } from '@workspace/session-views/markdown/streaming';
import { highlightCached, highlightIncrementalSync, lookupStreamingHandoff } from '@workspace/session-views/highlight/highlighter';
import { useVirtualLayoutCache } from '../src/conversation/view/useItemHeightObserver';
import {
  FIND_STREAM_THROTTLE_MS,
  itemSearchText,
  matchConversationItems,
  useConversationFind,
} from '../src/conversation/view/useConversationFind';

const ui = withTestRoot();
const txt = (text: string) => ({ type: 'text' as const, text });

afterEach(async () => {
  await ui.unmount();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('estimateItemHeight WeakMap cache & O(1) updateTailVirtualLayout', () => {
  it('memoizes estimateItemHeight per immutable Item instance', () => {
    let getterCalls = 0;
    const content = [
      {
        type: 'text' as const,
        get text() {
          getterCalls++;
          return 'line 1\nline 2\nline 3\nline 4';
        },
      },
    ];
    const item: MessageItem = { kind: 'message', id: 'm:0', role: 'agent', content };
    const first = estimateItemHeight(item);
    const readsAfterFirst = getterCalls;
    expect(readsAfterFirst).toBeGreaterThan(0);

    for (let i = 0; i < 50; i++) {
      expect(estimateItemHeight(item)).toBe(first);
    }
    // Cached in WeakMap: content text was never re-read on repeat calls.
    expect(getterCalls).toBe(readsAfterFirst);

    // A new immutable Item instance recomputes accurately.
    const nextItem: MessageItem = { kind: 'message', id: 'm:0', role: 'agent', content: [txt('a\nb\nc\nd\ne\nf\ng\nh')] };
    expect(estimateItemHeight(nextItem)).toBeGreaterThan(first);
  });

  it('uses copy-on-write Float64Array on tail growth, keeps prefixVersion stable on pure tail updates, and matches full buildVirtualLayout', () => {
    const items: Item[] = Array.from({ length: 120 }, (_, i) => ({
      kind: 'message',
      id: `m:${i}`,
      role: i % 2 === 0 ? 'user' : 'agent',
      content: [txt(`message ${i}\nsecond line`)],
    }));
    const measured = new Map<string, number>([
      ['m:0', 77],
      ['m:50', 90],
      ['m:119', 110],
    ]);

    const initial = buildVirtualLayout(items, measured);
    const offsetsRef = initial.offsets;
    const initialTotal = initial.totalHeight;
    const initialLastOffset = initial.offsets[120];

    // Stream token into last item while its measured height hasn't changed yet:
    // returns the EXACT same VirtualLayout reference with zero allocations.
    const tailUpdated = [...items.slice(0, -1), { ...items[119], content: [txt('message 119\nmore streaming text')] } as Item];
    const unchanged = updateTailVirtualLayout(initial, tailUpdated, measured, 119);
    expect(unchanged).toBe(initial);
    expect(unchanged.offsets).toBe(offsetsRef);
    expect(unchanged.prefixVersion).toBe(initial.prefixVersion);

    // Tail grows via ResizeObserver measurement: copy-on-write leaves initial.offsets untouched
    // and keeps prefixVersion stable because only the trailing item changed.
    measured.set('m:119', 260);
    const grown = updateTailVirtualLayout(initial, tailUpdated, measured, 119);
    expect(grown).not.toBe(initial);
    expect(grown.offsets).not.toBe(offsetsRef);
    expect(initial.offsets[120]).toBe(initialLastOffset);
    expect(initial.totalHeight).toBe(initialTotal);
    expect(grown.prefixVersion).toBe(initial.prefixVersion);
    expect(grown.totalHeight).toBe(initialTotal + 150);

    // Full parity with buildVirtualLayout across every single prefix offset.
    const expected = buildVirtualLayout(tailUpdated, measured);
    expect(grown.totalHeight).toBe(expected.totalHeight);
    expect(Array.from(grown.offsets)).toEqual(Array.from(expected.offsets));

    // Non-tail item height change (index 50 < 119) clones offsets and bumps prefixVersion.
    measured.set('m:50', 120);
    const midGrown = updateTailVirtualLayout(grown, tailUpdated, measured, 50);
    expect(midGrown.offsets).not.toBe(grown.offsets);
    expect(midGrown.prefixVersion).not.toBe(grown.prefixVersion);
    expect(Array.from(midGrown.offsets)).toEqual(Array.from(buildVirtualLayout(tailUpdated, measured).offsets));

    // Appending a new item copies prefix, computes suffix accurately, and bumps prefixVersion.
    const appended: Item[] = [...tailUpdated, { kind: 'tool', id: 'tool:1', title: 'bash', content: [], locations: [] }];
    const withAppended = updateTailVirtualLayout(midGrown, appended, measured, 120);
    const expectedAppended = buildVirtualLayout(appended, measured);
    expect(withAppended.prefixVersion).not.toBe(midGrown.prefixVersion);
    expect(withAppended.totalHeight).toBe(expectedAppended.totalHeight);
    expect(Array.from(withAppended.offsets)).toEqual(Array.from(expectedAppended.offsets));
  });

  it('useVirtualLayoutCache uses incremental copy-on-write tail updates for reducer live streaming ticks', async () => {
    let conv = reduceAll(emptyConversation(), [
      { seq: 1, t: 'user', content: [txt('write code')] },
      { seq: 2, t: 'turn', state: 'start' },
      { t: 'update', live: true, item: 'a1', update: { sessionUpdate: 'agent_message_chunk', content: txt('line 1') } },
    ]);

    let cacheRef!: ReturnType<typeof useVirtualLayoutCache>;
    function Harness({ state }: { state: typeof conv }) {
      const ref = useRef(state);
      ref.current = state;
      cacheRef = useVirtualLayoutCache(ref);
      return null;
    }

    await act(async () => ui.draw(createElement(Harness, { state: conv })));
    const layout0 = cacheRef.getLayout();
    const initialPrefix = layout0.prefixVersion;
    const initialLastOffset = layout0.offsets[2];

    // Stream 10 live chunks into the trailing agent message:
    // itemsChangeIndex reports index 1, prefixVersion stays stable, and prior layout0 is never mutated.
    for (let i = 2; i <= 11; i++) {
      const prevItems = conv.items;
      conv = reduce(conv, {
        t: 'update',
        live: true,
        item: 'a1',
        update: { sessionUpdate: 'agent_message_chunk', content: txt(`\nline ${i}`) },
      });
      expect(itemsChangeIndex(prevItems, conv.items)).toBe(1);
      await act(async () => ui.draw(createElement(Harness, { state: conv })));
      const nextLayout = cacheRef.getLayout();
      expect(nextLayout.prefixVersion).toBe(initialPrefix);
      expect(layout0.offsets[2]).toBe(initialLastOffset);
      expect(nextLayout.totalHeight).toBe(buildVirtualLayout(conv.items, cacheRef.measuredRef.current).totalHeight);
    }

    // Recording a tail measurement preserves prefixVersion while leaving prior layouts immutable.
    cacheRef.recordMeasured('message:agent:item:a1', 420);
    const afterMeasure = cacheRef.getLayout();
    expect(afterMeasure.prefixVersion).toBe(initialPrefix);
    expect(layout0.offsets[2]).toBe(initialLastOffset);
    expect(afterMeasure.totalHeight).toBe(buildVirtualLayout(conv.items, cacheRef.measuredRef.current).totalHeight);

    // Recording an earlier item measurement bumps prefixVersion.
    cacheRef.recordMeasured('message:user:1', 150);
    const afterEarlierMeasure = cacheRef.getLayout();
    expect(afterEarlierMeasure.prefixVersion).not.toBe(initialPrefix);
    expect(afterEarlierMeasure.totalHeight).toBe(buildVirtualLayout(conv.items, cacheRef.measuredRef.current).totalHeight);
  });
});

describe('O(1) structural conversation derivations during streaming', () => {
  it('keeps reference-identical derived sets/arrays across live text/thought/usage ticks and invalidates on structural changes', () => {
    let conv = reduceAll(emptyConversation(), [
      { seq: 1, t: 'user', clientId: 'c1', content: [txt('first prompt')] },
      { seq: 2, t: 'turn', state: 'start' },
      { t: 'update', live: true, item: 'a1', update: { sessionUpdate: 'agent_message_chunk', content: txt('hello') } },
    ]);

    const waiting0 = waitingItemSet(conv);
    const blocking0 = blockingWaitingItemSet(conv);
    const prompts0 = conversationUserPrompts(conv);
    const lastSeq0 = lastUserSeqOf(conv);
    const qSources0 = questionSourceItemsOf(conv);
    const delivered0 = deliveredClientIds(conv);
    const reply0 = hasAgentReply(conv);
    const tasks0 = activeBackgroundTasks(conv, 'claude');

    expect(prompts0).toEqual(['first prompt']);
    expect(lastSeq0).toBe(1);
    expect(delivered0.has('c1')).toBe(true);
    expect(reply0).toBe(true);
    expect(waiting0.size).toBe(0);
    expect(blocking0.size).toBe(0);
    expect(qSources0.size).toBe(0);
    expect(inProgressToolItems(conv)).toEqual([]);
    expect(tasks0).toEqual([]);

    // 50 live streaming chunks + usage updates must keep EVERY derived reference identical.
    for (let i = 0; i < 50; i++) {
      conv = reduceAll(conv, [
        { t: 'update', live: true, item: 'a1', update: { sessionUpdate: 'agent_message_chunk', content: txt(` tok${i}`) } },
        { t: 'update', update: { sessionUpdate: 'usage_update', used: 100 + i, size: 100000 } },
      ]);
      expect(waitingItemSet(conv)).toBe(waiting0);
      expect(blockingWaitingItemSet(conv)).toBe(blocking0);
      expect(conversationUserPrompts(conv)).toBe(prompts0);
      expect(lastUserSeqOf(conv)).toBe(1);
      expect(questionSourceItemsOf(conv)).toBe(qSources0);
      expect(deliveredClientIds(conv)).toBe(delivered0);
      expect(hasAgentReply(conv)).toBe(true);
      expect(activeBackgroundTasks(conv, 'claude')).toBe(tasks0);
    }

    // Structural change: permission arrives -> ONLY waiting/blocking update; prompts & delivered stay identical!
    conv = reduce(conv, { seq: 3, t: 'permission', id: 'p1', kind: 'command' });
    expect(waitingItemSet(conv).has('permission:p1')).toBe(true);
    expect(blockingWaitingItemSet(conv).has('permission:p1')).toBe(true);
    expect(conversationUserPrompts(conv)).toBe(prompts0);
    expect(deliveredClientIds(conv)).toBe(delivered0);

    // Structural change: question with sourceItem arrives -> questionSourceItems updates.
    conv = reduce(conv, {
      seq: 4,
      t: 'question',
      id: 'q1',
      item: 'a1',
      async: true,
      questions: [{ id: 'f1', question: 'Continue?' }],
    });
    expect(questionSourceItemsOf(conv).has('message:agent:item:a1')).toBe(true);
    expect(waitingItemSet(conv).has('question:q1')).toBe(true);
    expect(blockingWaitingItemSet(conv).has('question:q1')).toBe(false);

    // Structural change: queued message arrives -> delivered updates, prompts still identical until taken.
    conv = reduce(conv, { seq: 5, t: 'queued', message: 'm2', clientId: 'c2', state: 'queued', content: [txt('second')] });
    expect(deliveredClientIds(conv).has('c2')).toBe(true);
    expect(conversationUserPrompts(conv)).toBe(prompts0);

    // Taken -> user message added -> prompts and lastUserSeq update.
    conv = reduce(conv, { seq: 6, t: 'queued', message: 'm2', clientId: 'c2', state: 'taken', content: [txt('second')] });
    expect(conversationUserPrompts(conv)).toEqual(['first prompt', 'second']);
    expect(lastUserSeqOf(conv)).toBe(6);
  });
});

describe('Minimap streaming throttle', () => {
  it('skips re-renders during live streaming within height threshold and updates on threshold crossing or settle', async () => {
    let conv = reduceAll(emptyConversation(), [
      { seq: 1, t: 'user', content: [txt('prompt 1')] },
      { seq: 2, t: 'turn', state: 'start' },
      { t: 'update', live: true, item: 'a1', update: { sessionUpdate: 'agent_message_chunk', content: txt('First line\nline 2') } },
    ]);
    const scrollRef = { current: document.createElement('div') };
    const onLoadEarlier = vi.fn();
    const onJump = vi.fn();
    // Minimap's useEffect(update) calls root.toggleAttribute('data-fits', ...) on every commit.
    const toggleSpy = vi.spyOn(HTMLElement.prototype, 'toggleAttribute');

    let prevLayout: ReturnType<typeof buildVirtualLayout> | undefined;
    const draw = (c: typeof conv, tailH: number, userH = 500, fromIndex = 1) =>
      act(async () => {
        const measured = new Map([
          ['message:user:1', userH],
          ['message:agent:item:a1', tailH],
        ]);
        const layout = prevLayout
          ? updateTailVirtualLayout(prevLayout, c.items, measured, fromIndex)
          : buildVirtualLayout(c.items, measured);
        prevLayout = layout;
        ui.draw(
          createElement(Minimap, {
            items: c.items,
            layout,
            scrollRef,
            agent: 'Claude',
            onLoadEarlier,
            onJump,
          }),
        );
      });

    await draw(conv, 500);
    expect(toggleSpy).toHaveBeenCalledTimes(1);

    // 20 streaming frames (well past 8 reducer hops!) with small height growth (< 80px / 2%):
    // ZERO Minimap re-renders!
    toggleSpy.mockClear();
    for (let i = 1; i <= 20; i++) {
      conv = reduce(conv, {
        t: 'update',
        live: true,
        item: 'a1',
        update: { sessionUpdate: 'agent_message_chunk', content: txt(`\nmore ${i}`) },
      });
      await draw(conv, 500 + i * 3);
    }
    expect(toggleSpy).toHaveBeenCalledTimes(0);

    // Small height change (< 80px) on an EARLIER item (index 0) bumps prefixVersion
    // and MUST re-render Minimap even while tail is still live.
    await draw(conv, 560, 530, 0);
    expect(toggleSpy).toHaveBeenCalledTimes(1);

    // Crossing height threshold (>= 80px) triggers a Minimap update.
    toggleSpy.mockClear();
    conv = reduce(conv, {
      t: 'update',
      live: true,
      item: 'a1',
      update: { sessionUpdate: 'agent_message_chunk', content: txt('\nbig jump') },
    });
    await draw(conv, 700, 530, 1);
    expect(toggleSpy).toHaveBeenCalledTimes(1);

    // Settling the message (live -> false) always triggers a final Minimap render even with 0 height change.
    toggleSpy.mockClear();
    conv = reduce(conv, {
      seq: 3,
      t: 'update',
      item: 'a1',
      update: { sessionUpdate: 'agent_message_chunk', content: txt('First line\nsettled') },
    });
    await draw(conv, 700, 530, 1);
    expect(toggleSpy).toHaveBeenCalledTimes(1);
  });
});

describe('useConversationFind caching & streaming highlight throttle', () => {
  it('memoizes itemSearchText per immutable Item instance', () => {
    let reads = 0;
    const toolItem: Item = {
      kind: 'tool',
      id: 'tool:t1',
      title: 'edit',
      locations: [{ path: 'src/a.ts' }],
      content: [
        {
          type: 'diff',
          path: 'src/a.ts',
          get oldText() {
            reads++;
            return 'old content';
          },
          newText: 'new content',
        },
      ],
    };
    const first = itemSearchText(toolItem);
    expect(first).toContain('old content');
    const readsAfterFirst = reads;
    expect(readsAfterFirst).toBeGreaterThan(0);
    for (let i = 0; i < 20; i++) {
      expect(itemSearchText(toolItem)).toBe(first);
    }
    expect(reads).toBe(readsAfterFirst);
  });

  it('throttles DOM highlightDomMatches during rapid live streaming and avoids duplicating text', async () => {
    vi.useFakeTimers();
    const highlightSpy = vi.spyOn(domFind, 'highlightDomMatches');

    let conv = reduceAll(emptyConversation(), [
      { seq: 1, t: 'user', content: [txt('find needle here')] },
      { seq: 2, t: 'turn', state: 'start' },
      { t: 'update', live: true, item: 'a1', update: { sessionUpdate: 'agent_message_chunk', content: txt('streaming needle 0') } },
    ]);

    let findApi!: ReturnType<typeof useConversationFind>;
    function Harness({ items }: { items: readonly Item[] }) {
      const convRootRef = useRef<HTMLDivElement>(null);
      const scrollRef = useRef<HTMLDivElement>(null);
      const listRef = useRef<HTMLDivElement>(null);
      const jumpToItem = useRef(() => {}).current;
      findApi = useConversationFind({
        items,
        rangeStart: 0,
        rangeEnd: items.length,
        isShown: true,
        sourceId: 's1',
        convRootRef,
        scrollRef,
        listRef,
        jumpToItem,
      });
      return createElement(
        'div',
        { ref: convRootRef },
        createElement(
          'div',
          { ref: scrollRef },
          createElement(
            'div',
            { ref: listRef },
            items.map((it) =>
              createElement(
                'div',
                { key: it.id, 'data-item': it.id },
                it.kind === 'message' ? (it.content[0]?.type === 'text' ? it.content[0].text : '') : '',
              ),
            ),
          ),
        ),
      );
    }

    await act(async () => ui.draw(createElement(Harness, { items: conv.items })));
    await act(async () => {
      findApi.setFindQuery('needle');
      // Open find via stepping (empty -> openConvFind).
      findApi.stepConvFind(1);
    });
    // Opening find highlights settled item + tail item once immediately.
    const callsAfterOpen = highlightSpy.mock.calls.length;
    expect(callsAfterOpen).toBe(2);
    expect(ui.host.querySelectorAll('mark.preview-find-mark')).toHaveLength(2);

    // Stream 10 live chunks within 100ms (< FIND_STREAM_THROTTLE_MS = 200ms):
    // ZERO additional highlightDomMatches calls, and tail text has NO duplication!
    highlightSpy.mockClear();
    for (let i = 1; i <= 10; i++) {
      vi.advanceTimersByTime(10);
      conv = reduce(conv, {
        t: 'update',
        live: true,
        item: 'a1',
        update: { sessionUpdate: 'agent_message_chunk', content: txt(` needle ${i}`) },
      });
      await act(async () => ui.draw(createElement(Harness, { items: conv.items })));
    }
    expect(highlightSpy).toHaveBeenCalledTimes(0);
    const tailNode = ui.host.querySelector<HTMLElement>('[data-item="message:agent:item:a1"]')!;
    expect(tailNode.textContent).toBe(
      'streaming needle 0 needle 1 needle 2 needle 3 needle 4 needle 5 needle 6 needle 7 needle 8 needle 9 needle 10',
    );
    // Settled item's mark stayed intact untouched!
    const settledNode = ui.host.querySelector<HTMLElement>('[data-item="message:user:1"]')!;
    expect(settledNode.querySelectorAll('mark.preview-find-mark')).toHaveLength(1);

    // Once the throttle window elapses, ONLY the live tail item is re-highlighted (1 call, not 2!).
    await act(async () => {
      vi.advanceTimersByTime(FIND_STREAM_THROTTLE_MS);
    });
    expect(highlightSpy).toHaveBeenCalledTimes(1);
    expect(tailNode.querySelectorAll('mark.preview-find-mark')).toHaveLength(11);
  });
});

describe('StreamMarkdown open fenced code block fast-path', () => {
  it('parses open fenced code blocks accurately and bails out for closed/special/invalid/prose blocks', () => {
    expect(parseOpenFencedCode('```ts\nconst a = 1;')).toEqual({ info: 'ts', code: 'const a = 1;', lineCount: 2 });
    expect(parseOpenFencedCode('```ts title="demo.ts"\nconst a = 1;\n')).toEqual({ info: 'ts', code: 'const a = 1;', lineCount: 3 });
    expect(parseOpenFencedCode('```\nplain\n\nline')).toEqual({ info: '', code: 'plain\n\nline', lineCount: 4 });
    expect(parseOpenFencedCode('~~~python\nprint(1)\n```')).toEqual({ info: 'python', code: 'print(1)\n```', lineCount: 3 });
    expect(parseOpenFencedCode('````ts\n```\ncode')).toEqual({ info: 'ts', code: '```\ncode', lineCount: 3 });
    // Indented fence (0-3 spaces) strips up to N leading spaces per CommonMark §4.5.
    expect(parseOpenFencedCode('  ```js\n  const a = 1;\n    const b = 2;\n const c = 3;')).toEqual({
      info: 'js',
      code: 'const a = 1;\n  const b = 2;\nconst c = 3;',
      lineCount: 4,
    });
    // Closed fences bail out to Markdown (including standalone \r line endings).
    expect(parseOpenFencedCode('```ts\nconst a = 1;\n```')).toBeUndefined();
    expect(parseOpenFencedCode('```ts\nconst a = 1;\n```\r')).toBeUndefined();
    expect(parseOpenFencedCode('```ts\rconst a = 1;\r```')).toBeUndefined();
    expect(parseOpenFencedCode('~~~ts\nconst a = 1;\n~~~~')).toBeUndefined();
    // Space-then-tab indent under an indented fence bails out to remark's tab expansion.
    expect(parseOpenFencedCode('  ```js\n \tconst a = 1;')).toBeUndefined();
    expect(parseOpenFencedCode('   ```js\n  \tconst a = 1;')).toBeUndefined();
    // 4-space indented code block, blockquotes, prose-before-fence, single-line fence, backtick in backtick info, mermaid & math bail out.
    expect(parseOpenFencedCode('    ```ts\n    const a = 1;')).toBeUndefined();
    expect(parseOpenFencedCode('> ```ts\n> const a = 1;')).toBeUndefined();
    expect(parseOpenFencedCode('Here is code:\n```ts\nconst a = 1;')).toBeUndefined();
    expect(parseOpenFencedCode('```ts')).toBeUndefined();
    expect(parseOpenFencedCode('```foo`bar\ncode')).toBeUndefined();
    expect(parseOpenFencedCode('```mermaid\ngraph TD\n  A --> B')).toBeUndefined();
    expect(parseOpenFencedCode('```math\nx^2 + y^2')).toBeUndefined();
  });

  it('produces identical DOM structure, language tag, and code text as settled Markdown', async () => {
    await loadMarkdownPackages();
    const cases = [
      '```typescript\nconst x = 1;\nconst y = 2;',
      '```ts title="app.ts"\nexport function hi() {\n  return 42;\n}\n',
      '```\nplain text\n\nwith blank line',
      '  ```python\n  def f():\n      return 1\n  ',
      '~~~rust\nfn main() {}\n```not-closing',
    ];

    for (const md of cases) {
      await act(async () => ui.draw(createElement(StreamMarkdown, { text: md, live: true, variant: 'compact' })));
      const liveCode = ui.host.querySelector('.md-code')!;
      expect(liveCode, md).not.toBeNull();
      const liveLang = liveCode.querySelector('.md-code-lang')?.textContent ?? '';
      const liveText = liveCode.querySelector('pre')?.textContent ?? '';
      const liveCopyBtn = !!liveCode.querySelector('[data-action="copy"]');
      const liveWrapperClass = ui.host.querySelector('.markdown')?.className ?? '';

      await act(async () => ui.draw(createElement(Markdown, { text: md, live: false, variant: 'compact' })));
      const settledCode = ui.host.querySelector('.md-code')!;
      expect(settledCode, md).not.toBeNull();
      expect(liveLang, md).toBe(settledCode.querySelector('.md-code-lang')?.textContent ?? '');
      expect(liveText, md).toBe(settledCode.querySelector('pre')?.textContent ?? '');
      expect(liveCopyBtn, md).toBe(!!settledCode.querySelector('[data-action="copy"]'));
      expect(liveWrapperClass, md).toBe(ui.host.querySelector('.markdown')?.className ?? '');
    }

    // Closing the fence transitions seamlessly to settled Markdown without losing content.
    const full = 'Intro paragraph.\n\n```ts\nconst a = 1;\nconst b = 2;\n```';
    await act(async () =>
      ui.draw(createElement(StreamMarkdown, { text: 'Intro paragraph.\n\n```ts\nconst a = 1;', live: true, variant: 'compact' })),
    );
    expect(ui.host.querySelector('.md-code-lang')?.textContent).toBe('ts');
    expect(ui.host.querySelector('.md-code pre')?.textContent).toBe('const a = 1;');

    await act(async () => ui.draw(createElement(StreamMarkdown, { text: full, live: true, variant: 'compact' })));
    expect(ui.host.querySelector('.md-code pre')?.textContent).toBe('const a = 1;\nconst b = 2;');

    await act(async () => ui.draw(createElement(StreamMarkdown, { text: full, live: false, variant: 'compact' })));
    expect(ui.host.querySelector('.md-stream')).toBeNull();
    expect(ui.host.querySelector('.md-code pre')?.textContent).toBe('const a = 1;\nconst b = 2;');
  });
});

describe('streamBlocksIncremental & StreamMarkdown zero-unmount completion', () => {
  it('scans incrementally from tailStart, preserves settled string refs, holds back setext/list continuations, and detects cross-block defs', () => {
    const s1 = streamBlocksIncremental('First para\n\nSecond');
    expect(s1.blocks).toEqual(['First para', 'Second']);
    expect(s1.settledCount).toBe(1);
    expect(s1.tailStart).toBe('First para\n\n'.length);
    expect(s1.hasCrossBlock).toBe(false);

    // Appending preserves the exact string reference of settled block 0.
    const s2 = streamBlocksIncremental('First para\n\nSecond para\n\nThird', s1);
    expect(s2.blocks).toEqual(['First para', 'Second para', 'Third']);
    expect(s2.blocks[0]).toBe(s1.blocks[0]);
    expect(s2.settledCount).toBe(2);
    expect(s2.tailStart).toBe('First para\n\nSecond para\n\n'.length);
    expect(s2.hasCrossBlock).toBe(false);

    // Identical text returns the exact same state object.
    expect(streamBlocksIncremental(s2.text, s2)).toBe(s2);

    // Trailing setext underline holds back the preceding block too.
    const setext = streamBlocksIncremental('Intro\n\nHeading\n\n---');
    expect(setext.blocks).toEqual(['Intro', 'Heading', '---']);
    expect(setext.settledCount).toBe(1);
    expect(setext.tailStart).toBe('Intro\n\n'.length);

    // Trailing indented list continuation holds back the list item block.
    const listCont = streamBlocksIncremental('Intro\n\n- item 1\n\n  continuation');
    expect(listCont.blocks).toEqual(['Intro', '- item 1', '  continuation']);
    expect(listCont.settledCount).toBe(1);
    expect(listCont.tailStart).toBe('Intro\n\n'.length);

    // Trailing sibling list item holds back the preceding list item block.
    const listSib = streamBlocksIncremental('Intro\n\n- item 1\n\n- item 2');
    expect(listSib.blocks).toEqual(['Intro', '- item 1', '- item 2']);
    expect(listSib.settledCount).toBe(1);

    // Cross-block reference-link & footnote definitions set hasCrossBlock = true,
    // while lines inside fenced code blocks do NOT false-trigger.
    const refLink = streamBlocksIncremental('See [docs][1].\n\n[1]: https://example.com');
    expect(refLink.hasCrossBlock).toBe(true);
    const footnote = streamBlocksIncremental('Note[^a].\n\n[^a]: Footnote body');
    expect(footnote.hasCrossBlock).toBe(true);
    const inFence = streamBlocksIncremental('Code:\n\n```\n[1]: not-a-ref\n```\n\nDone');
    expect(inFence.hasCrossBlock).toBe(false);

    // Non-prefix edit falls back to a clean full scan and matches streamBlocks().
    const edited = streamBlocksIncremental('Replaced\n\nBody', refLink);
    expect(edited.blocks).toEqual(streamBlocks('Replaced\n\nBody'));
    expect(edited.hasCrossBlock).toBe(false);

    // Parity with streamBlocks across fences, math, HTML comments, and <details>.
    const complex = [
      'Para 1',
      '',
      '```ts',
      'const a = 1;',
      '',
      'const b = 2;',
      '```',
      '',
      '$$',
      'x = 1',
      '',
      'y = 2',
      '$$',
      '',
      '<!--',
      'hidden',
      '',
      'comment',
      '-->',
      '',
      '<details>',
      '<summary>More</summary>',
      '',
      'Inner',
      '</details>',
      '',
      'Final',
    ].join('\n');
    let inc = streamBlocksIncremental('');
    for (let i = 1; i <= complex.length; i += 17) {
      inc = streamBlocksIncremental(complex.slice(0, i), inc);
      expect(inc.blocks).toEqual(streamBlocks(complex.slice(0, i)));
    }
    inc = streamBlocksIncremental(complex, inc);
    expect(inc.blocks).toEqual(streamBlocks(complex));
  });

  it('keeps wrapper and block DOM nodes mounted on live -> false without cross-block defs, and collapses via startTransition when hasCrossBlock is true', async () => {
    await loadMarkdownPackages();

    // 1. Cold historical mount renders <Markdown> directly (no .md-stream / .md-settled wrapper).
    await act(async () =>
      ui.draw(
        createElement(StreamMarkdown, {
          text: 'Cold para 1\n\nCold para 2',
          live: false,
          variant: 'compact',
        }),
      ),
    );
    expect(ui.host.querySelector('.md-stream')).toBeNull();
    expect(ui.host.querySelector('.md-settled')).toBeNull();
    expect(ui.host.querySelectorAll('.markdown')).toHaveLength(1);
    await ui.unmount();

    // 2. Normal streamed message settles in place with ZERO DOM unmount.
    await act(async () =>
      ui.draw(
        createElement(StreamMarkdown, {
          text: 'Block zero\n\nBlock one',
          live: true,
          variant: 'compact',
          streamClassName: 'conv-stream',
        }),
      ),
    );
    const liveWrap = ui.host.querySelector<HTMLElement>('.md-stream.conv-stream')!;
    expect(liveWrap).not.toBeNull();
    expect(liveWrap.hasAttribute('data-live')).toBe(true);
    const block0Node = liveWrap.children[0];
    const block1Node = liveWrap.children[1];

    await act(async () =>
      ui.draw(
        createElement(StreamMarkdown, {
          text: 'Block zero\n\nBlock one final',
          live: false,
          variant: 'compact',
          streamClassName: 'conv-stream',
        }),
      ),
    );
    expect(ui.host.querySelector('.md-stream')).toBeNull();
    const settledWrap = ui.host.querySelector<HTMLElement>('.md-settled.conv-stream')!;
    expect(settledWrap).toBe(liveWrap);
    expect(settledWrap.hasAttribute('data-live')).toBe(false);
    expect(settledWrap.children[0]).toBe(block0Node);
    expect(settledWrap.children[1]).toBe(block1Node);

    // Non-append static message swap on the same mounted StreamMarkdown resets
    // wasLiveRef and renders <Markdown> directly without .md-settled.
    await act(async () =>
      ui.draw(
        createElement(StreamMarkdown, {
          text: 'Completely different historical message',
          live: false,
          variant: 'compact',
          streamClassName: 'conv-stream',
        }),
      ),
    );
    expect(ui.host.querySelector('.md-stream')).toBeNull();
    expect(ui.host.querySelector('.md-settled')).toBeNull();
    expect(ui.host.querySelectorAll('.markdown')).toHaveLength(1);
    await ui.unmount();

    // Custom streamClassName is preserved on .md-settled after settling.
    await act(async () =>
      ui.draw(
        createElement(StreamMarkdown, {
          text: 'First\n\nSecond',
          live: true,
          variant: 'compact',
          streamClassName: 'custom-stream',
        }),
      ),
    );
    expect(ui.host.querySelector('.md-stream.custom-stream')).not.toBeNull();
    await act(async () =>
      ui.draw(
        createElement(StreamMarkdown, {
          text: 'First\n\nSecond',
          live: false,
          variant: 'compact',
          streamClassName: 'custom-stream',
        }),
      ),
    );
    expect(ui.host.querySelector('.md-stream')).toBeNull();
    expect(ui.host.querySelector('.md-settled.custom-stream')).not.toBeNull();
    await ui.unmount();

    // 3. Cross-block reference-link definition transitions to whole <Markdown> via startTransition,
    //    resolving the link and preserving Shiki highlighting across the handoff.
    const refMd = 'See [docs][ref].\n\n```ts\nconst answer = 42;\n```\n\n[ref]: https://example.com/docs';
    await act(async () =>
      ui.draw(
        createElement(StreamMarkdown, {
          text: refMd,
          live: true,
          variant: 'compact',
          streamClassName: 'conv-stream',
        }),
      ),
    );
    // Warm Shiki tokenizer if not loaded yet.
    for (
      let i = 0;
      i < 10 &&
      !highlightIncrementalSync('const answer = 42;', 'typescript', undefined, {
        cache: false,
      });
      i++
    ) {
      await act(async () => void (await Promise.resolve()));
    }
    expect(ui.host.querySelector('a[href="https://example.com/docs"]')).toBeNull();

    await act(async () =>
      ui.draw(
        createElement(StreamMarkdown, {
          text: refMd,
          live: false,
          variant: 'compact',
          streamClassName: 'conv-stream',
        }),
      ),
    );
    await vi.waitFor(() => expect(ui.host.querySelector('a[href="https://example.com/docs"]')).not.toBeNull());
    expect(ui.host.querySelector('.md-stream')).toBeNull();
    expect(ui.host.querySelector('.md-settled')).toBeNull();
    expect(highlightCached('const answer = 42;', 'typescript') ?? lookupStreamingHandoff('const answer = 42;', 'typescript')).toBeDefined();

    // 4. Starting a new live session on the same mounted StreamMarkdown after a
    //    cross-block collapse resets synchronously on frame 1 (renders .md-stream).
    await act(async () =>
      ui.draw(
        createElement(StreamMarkdown, {
          text: 'Fresh live chunk',
          live: true,
          variant: 'compact',
          streamClassName: 'conv-stream',
        }),
      ),
    );
    expect(ui.host.querySelector('.md-stream.conv-stream')).not.toBeNull();
    await ui.unmount();
  });

  it('detects loose lists, indented continuations, and blockquoted link defs as hasCrossBlock and collapses cleanly on settle', async () => {
    const cases: Array<{ name: string; md: string; verify: () => void }> = [
      {
        name: 'loose ordered list',
        md: '1. First item\n\n1. Second item\n\n1. Third item',
        verify: () => {
          const ols = ui.host.querySelectorAll('ol');
          expect(ols).toHaveLength(1);
          expect(ols[0].querySelectorAll('li')).toHaveLength(3);
        },
      },
      {
        name: 'indented list continuation',
        md: '- List item\n\n    Nested paragraph inside item',
        verify: () => {
          expect(ui.host.querySelector('li p:nth-of-type(2)')?.textContent).toContain('Nested paragraph inside item');
          expect(ui.host.querySelector('pre code')).toBeNull();
        },
      },
      {
        name: 'blockquoted reference-link definition',
        md: 'Read [the spec][bqref].\n\n> [bqref]: https://example.com/bq',
        verify: () => {
          expect(ui.host.querySelector('a[href="https://example.com/bq"]')).not.toBeNull();
        },
      },
    ];

    for (const c of cases) {
      let inc = streamBlocksIncremental('');
      for (let i = 4; i <= c.md.length; i += 4) inc = streamBlocksIncremental(c.md.slice(0, i), inc);
      inc = streamBlocksIncremental(c.md, inc);
      expect(inc.hasCrossBlock, c.name).toBe(true);

      await act(async () => ui.draw(createElement(StreamMarkdown, { text: c.md, live: true, variant: 'compact' })));
      await act(async () => ui.draw(createElement(StreamMarkdown, { text: c.md, live: false, variant: 'compact' })));
      await vi.waitFor(() => {
        expect(ui.host.querySelector('.md-settled')).toBeNull();
        c.verify();
      });
      await ui.unmount();
    }
  });
});

describe('incremental useConversationFind matching', () => {
  it('re-matches only items >= changeIdx and returns the exact previous ids reference when matches do not change', () => {
    let conv = reduceAll(emptyConversation(), [
      { seq: 1, t: 'user', content: [txt('alpha needle')] },
      { seq: 2, t: 'user', content: [txt('beta other')] },
      { seq: 3, t: 'turn', state: 'start' },
      {
        t: 'update',
        live: true,
        item: 'a1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: txt('gamma needle'),
        },
      },
    ]);

    const re = /needle/gi;
    const state0 = matchConversationItems(conv.items, re, undefined)!;
    expect(state0.ids).toEqual(['message:user:1', 'message:agent:item:a1']);

    // Spy on re.test to confirm ONLY the changed tail item (index 2) is tested.
    const testSpy = vi.spyOn(re, 'test');

    // Tail chunk still contains 'needle': only 1 test call and EXACT same ids array reference!
    conv = reduce(conv, {
      t: 'update',
      live: true,
      item: 'a1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: txt(' more text'),
      },
    });
    const state1 = matchConversationItems(conv.items, re, state0)!;
    expect(testSpy).toHaveBeenCalledTimes(1);
    expect(state1.ids).toBe(state0.ids);

    // Appending a non-matching item: only 1 test call and EXACT same ids array reference!
    testSpy.mockClear();
    conv = reduce(conv, { seq: 4, t: 'user', content: [txt('delta plain')] });
    const state2 = matchConversationItems(conv.items, re, state1)!;
    expect(testSpy).toHaveBeenCalledTimes(1);
    expect(state2.ids).toBe(state0.ids);

    // Appending a matching item updates ids without re-testing prefix items.
    testSpy.mockClear();
    conv = reduce(conv, {
      seq: 5,
      t: 'user',
      content: [txt('epsilon needle')],
    });
    const state3 = matchConversationItems(conv.items, re, state2)!;
    expect(testSpy).toHaveBeenCalledTimes(1);
    expect(state3.ids).toEqual(['message:user:1', 'message:agent:item:a1', 'message:user:5']);
  });
});
