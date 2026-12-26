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
import { parseOpenFencedCode } from '@workspace/session-views/markdown/streaming';
import { useVirtualLayoutCache } from '../src/conversation/view/useItemHeightObserver';
import { FIND_STREAM_THROTTLE_MS, itemSearchText, useConversationFind } from '../src/conversation/view/useConversationFind';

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

  it('reuses Float64Array in place for same-length tail updates and matches full buildVirtualLayout', () => {
    const items: Item[] = Array.from({ length: 120 }, (_, i) => ({
      kind: 'message',
      id: `m:${i}`,
      role: i % 2 === 0 ? 'user' : 'agent',
      content: [txt(`message ${i}\nsecond line`)],
    }));
    const measured = new Map<string, number>([
      ['m:0', 77],
      ['m:119', 110],
    ]);

    const initial = buildVirtualLayout(items, measured);
    const offsetsRef = initial.offsets;

    // Stream token into last item while its measured height hasn't changed yet:
    // returns the EXACT same VirtualLayout reference with zero allocations.
    const tailUpdated = [...items.slice(0, -1), { ...items[119], content: [txt('message 119\nmore streaming text')] } as Item];
    const unchanged = updateTailVirtualLayout(initial, tailUpdated, measured, 119);
    expect(unchanged).toBe(initial);
    expect(unchanged.offsets).toBe(offsetsRef);

    // Tail grows via ResizeObserver measurement: updates offsets[120] in place without reallocating Float64Array.
    measured.set('m:119', 260);
    const grown = updateTailVirtualLayout(initial, tailUpdated, measured, 119);
    expect(grown).not.toBe(initial);
    expect(grown.offsets).toBe(offsetsRef);
    expect(grown.totalHeight).toBe(initial.totalHeight + 150);

    // Full parity with buildVirtualLayout across every single prefix offset.
    const expected = buildVirtualLayout(tailUpdated, measured);
    expect(grown.totalHeight).toBe(expected.totalHeight);
    expect(Array.from(grown.offsets)).toEqual(Array.from(expected.offsets));

    // Appending a new item copies prefix and computes only the suffix accurately.
    const appended: Item[] = [...tailUpdated, { kind: 'tool', id: 'tool:1', title: 'bash', content: [], locations: [] }];
    const withAppended = updateTailVirtualLayout(grown, appended, measured, 120);
    const expectedAppended = buildVirtualLayout(appended, measured);
    expect(withAppended.totalHeight).toBe(expectedAppended.totalHeight);
    expect(Array.from(withAppended.offsets)).toEqual(Array.from(expectedAppended.offsets));
  });

  it('useVirtualLayoutCache uses incremental tail updates for reducer live streaming ticks', async () => {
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
    const offsets0 = layout0.offsets;

    // Stream 10 live chunks into the trailing agent message:
    // itemsChangeIndex reports index 1, so Float64Array is reused in place!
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
      expect(nextLayout.offsets).toBe(offsets0);
      expect(nextLayout.totalHeight).toBe(buildVirtualLayout(conv.items, cacheRef.measuredRef.current).totalHeight);
    }

    // Recording a tail measurement also reuses Float64Array in place.
    cacheRef.recordMeasured('message:agent:item:a1', 420);
    const afterMeasure = cacheRef.getLayout();
    expect(afterMeasure.offsets).toBe(offsets0);
    expect(afterMeasure.totalHeight).toBe(buildVirtualLayout(conv.items, cacheRef.measuredRef.current).totalHeight);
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

    const draw = (c: typeof conv, tailH: number) =>
      act(async () => {
        const layout = buildVirtualLayout(
          c.items,
          new Map([
            ['message:user:1', 500],
            ['message:agent:item:a1', tailH],
          ]),
        );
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

    // Crossing height threshold (>= 80px) triggers a Minimap update.
    conv = reduce(conv, {
      t: 'update',
      live: true,
      item: 'a1',
      update: { sessionUpdate: 'agent_message_chunk', content: txt('\nbig jump') },
    });
    await draw(conv, 700);
    expect(toggleSpy).toHaveBeenCalledTimes(1);

    // Settling the message (live -> false) always triggers a final Minimap render even with 0 height change.
    toggleSpy.mockClear();
    conv = reduce(conv, {
      seq: 3,
      t: 'update',
      item: 'a1',
      update: { sessionUpdate: 'agent_message_chunk', content: txt('First line\nsettled') },
    });
    await draw(conv, 700);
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
    // Closed fences bail out to Markdown.
    expect(parseOpenFencedCode('```ts\nconst a = 1;\n```')).toBeUndefined();
    expect(parseOpenFencedCode('~~~ts\nconst a = 1;\n~~~~')).toBeUndefined();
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
