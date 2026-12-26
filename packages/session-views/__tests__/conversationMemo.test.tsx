// @vitest-environment jsdom
//
// The conversation view draws an item again only when it changed: a new
// chunk of the agent's last message renders that message's Markdown, not
// the earlier ones', and a change of the view's state renders none; a
// message that streams draws only its last block for each frame of
// increments, and whole once its stored event came.

import { beforeEach, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { FakeSource, say, text } from '@workspace/conversation/testing/fakeSource';
import { emit, q, qa, render, show, useConversation } from './conversationFixture';

const rendered: string[] = [];
vi.mock('@workspace/session-views/markdown/Markdown', () => ({
  Markdown: ({ text }: { text: string }) => {
    rendered.push(text);
    return createElement('div', { className: 'md-mock' }, text);
  },
}));

import { Conversation } from '@workspace/session-views/conversation/Conversation';
import type { ChatEvent } from '@workspace/conversation/model';

useConversation();
beforeEach(() => {
  rendered.length = 0;
});

const messages = () => qa('.md-mock').map((e) => e.textContent);

it('draws only the message a chunk changed', async () => {
  const source = new FakeSource();
  await show(source, { kind: 'codex' });
  await emit(source, say('first', 'a'), say('second', 'b'));
  expect(rendered).toEqual(['first', 'second']);
  await emit(source, say(' and more', 'b'));
  expect(rendered).toEqual(['first', 'second', 'second and more']);
  await render(<Conversation source={source} kind="codex" viewOnly />);
  expect(rendered).toHaveLength(3);
  expect(messages()).toEqual(['first', 'second and more']);
});

it('draws a message that streams a block at a time, once a frame, and settles in place without remounting block 0', async () => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame', 'queueMicrotask'],
  });
  try {
    const source = new FakeSource();
    await render(<Conversation source={source} kind="claude" />);
    const live = (text: string): ChatEvent => ({
      t: 'update',
      live: true,
      item: 'm:0',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
    });
    const frame = () => act(async () => void vi.advanceTimersToNextFrame());
    await act(async () => source.emit(live('One.\n\nTw'), live('o')));
    // Nothing before the frame; then both increments at once.
    expect(rendered).toEqual([]);
    await frame();
    expect(rendered).toEqual(['One.', 'Two']);
    expect(q('.conv-stream')).not.toBeNull();
    const block0El = qa('.md-mock')[0];
    await act(async () => source.emit(live(' and')));
    await frame();
    // The first block is not drawn again.
    expect(rendered).toEqual(['One.', 'Two', 'Two and']);
    // Completion without cross-block definitions settles in place: block 0 is
    // NOT re-rendered or unmounted, and .md-stream/.conv-stream disappear.
    await act(async () => {
      source.emit({
        seq: 1,
        t: 'update',
        item: 'm:0',
        update: { sessionUpdate: 'agent_message_chunk', content: text('One.\n\nTwo and three.') },
      });
      await vi.runAllTimersAsync();
    });
    expect(rendered).toEqual(['One.', 'Two', 'Two and', 'Two and three.']);
    expect(qa('.md-mock')[0]).toBe(block0El);
    expect(q('.md-stream')).toBeNull();
    expect(q('.conv-stream')).toBeNull();
    expect(q('.md-settled.md-settled-compact')).not.toBeNull();
    expect(messages()).toEqual(['One.', 'Two and three.']);
  } finally {
    vi.useRealTimers();
  }
});

it('fast-paths open fenced code blocks while streaming without invoking Markdown on every token', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame', 'queueMicrotask'] });
  try {
    const source = new FakeSource();
    await render(<Conversation source={source} kind="claude" />);
    const live = (text: string): ChatEvent => ({
      t: 'update',
      live: true,
      item: 'm:code',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
    });
    const frame = () => act(async () => void vi.advanceTimersToNextFrame());

    await act(async () => source.emit(live('Intro.\n\n```ts\nconst a = 1;')));
    await frame();
    // Only the prose block invoked Markdown; the open code fence rendered directly via CodeBlock!
    expect(rendered).toEqual(['Intro.']);
    expect(q('.md-code-lang')?.textContent).toBe('ts');
    expect(q('.md-code pre')?.textContent).toBe('const a = 1;');

    // Streaming 5 more lines into the open code fence invokes Markdown 0 additional times.
    for (let i = 2; i <= 6; i++) {
      await act(async () => source.emit(live(`\nconst x${i} = ${i};`)));
      await frame();
    }
    expect(rendered).toEqual(['Intro.']);
    expect(q('.md-code pre')?.textContent).toContain('const x6 = 6;');

    // Once the fence closes, Markdown renders the settled block.
    await act(async () => source.emit(live('\n```')));
    await frame();
    expect(rendered).toHaveLength(2);
  } finally {
    vi.useRealTimers();
  }
});
