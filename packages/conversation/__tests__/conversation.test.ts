// Conversation reducer model (@workspace/conversation/model).
import { describe, expect, it } from 'vitest';
import { extended } from '@workspace/ui/testing/extended';
import {
  asText,
  blocksText,
  emptyConversation,
  isDiffV2,
  isUpdate,
  itemById,
  itemSeq,
  NOTABLE_STOPS,
  NOTICES,
  noticeMethod,
  prepend,
  reduce,
  reduceAll,
  STOPPED,
  take,
  toolItemId,
  type ChatEvent,
  type Conversation,
  type MessageItem,
  type PermissionItem,
  type PlanItem,
  type SessionUpdate,
  type SourceEvent,
  type ToolItem,
} from '@workspace/conversation/model';
import { APP_SLUG } from '@workspace/client-core/brand';

const text = (t: string) => ({ type: 'text' as const, text: t });
const update = (seq: number, update: unknown, extra: Partial<ChatEvent> = {}): ChatEvent => ({
  seq,
  t: 'update',
  update: update as ChatEvent['update'],
  ...extra,
});
const run = (events: SourceEvent[]) => events.reduce(reduce, emptyConversation());

describe('the conversation', () => {
  it('joins an agent’s message chunks and keeps thoughts apart', () => {
    const c = run([
      { seq: 0, t: 'user', content: [text('a table, please')], at: '2026-11-02T09:30:00Z' },
      { seq: 256, t: 'turn', state: 'start' },
      update(512, { sessionUpdate: 'agent_thought_chunk', content: text('Rows ') }),
      update(513, { sessionUpdate: 'agent_thought_chunk', content: text('and columns.') }),
      update(768, { sessionUpdate: 'agent_message_chunk', content: text('| a |') }),
      update(769, { sessionUpdate: 'agent_message_chunk', content: text('\n| 1 |') }),
    ]);
    expect(c.turn).toBe('working');
    expect(c.items).toStrictEqual([
      { kind: 'message', id: 'message:user:0', role: 'user', content: [text('a table, please')], seq: 0, at: '2026-11-02T09:30:00Z' },
      { kind: 'thought', id: 'thought:agent:512', content: [text('Rows and columns.')] },
      { kind: 'message', id: 'message:agent:768', role: 'agent', content: [text('| a |\n| 1 |')] },
    ]);
    expect(c.byId).toEqual({ 'message:user:0': 0, 'thought:agent:512': 1, 'message:agent:768': 2 });
    const done = reduce(c, { seq: 1024, t: 'turn', state: 'end', stopReason: 'end_turn' });
    expect(done.turn).toBe('idle');
    expect(c.turn).toBe('working');
  });

  it('puts chunks of one message together by its id, other blocks after the text', () => {
    const image = { type: 'image' as const, data: 'AAAA', mimeType: 'image/png' };
    const c = run([
      update(1, { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: text('Hello') }),
      update(2, { sessionUpdate: 'agent_thought_chunk', messageId: 'm2', content: text('hm') }),
      update(3, { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: text(', world') }),
      update(4, { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: image }),
      update(5, { sessionUpdate: 'user_message_chunk', content: text('more') }),
    ]);
    expect(c.items.map((i) => i.id)).toEqual(['message:agent:id:m1', 'thought:agent:id:m2', 'message:user:5']);
    expect(c.items[0]).toMatchObject({ role: 'agent', content: [text('Hello, world'), image] });
    expect(c.items[2]).toMatchObject({ role: 'user', content: [text('more')] });
  });

  it('starts over on a reset, takes the session’s title and counts what it does not show', () => {
    const c = run([
      update(1, { sessionUpdate: 'agent_message_chunk', content: text('x') }),
      update(2, { sessionUpdate: 'session_info_update', title: 'Tables' }),
      update(3, { sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'Read' }),
      update(4, { sessionUpdate: 'some_future_update', x: 1 }),
      update(5, { sessionUpdate: 'agent_message_chunk', content: 'not a block' }),
      { seq: 6, t: 'notice', method: NOTICES.compacted },
      { seq: 7, t: 'notice', method: noticeMethod('some_future_notice') },
      { seq: 8, t: 'some_future_type' } as unknown as ChatEvent,
      // Known kinds the view has nothing to show for are not unknown.
      update(9, { sessionUpdate: 'available_commands_update', availableCommands: [] }),
      update(10, { sessionUpdate: 'current_mode_update', currentModeId: 'plan' }),
      { t: 'ack', id: 'c1' },
      // A permission without an id is none; with one, it is shown (with
      // no option to choose, it can be dismissed).
      { t: 'permission' },
      { t: 'permission', id: 'p1' },
      { t: 'state', state: 'idle' },
    ]);
    expect(c.title).toBe('Tables');
    expect(c.items.map((i) => i.kind)).toEqual(['message', 'tool', 'notice', 'permission']);
    expect(c.unknown).toBe(5);
    expect(c.state).toBe('idle');
    expect(reduce(c, { seq: 11, t: 'update', update: { sessionUpdate: 'session_info_update', title: null } }).title).toBeUndefined();
    expect(reduce(c, { t: 'reset' })).toEqual(emptyConversation());
  });

  it('tells updates apart by their kind', () => {
    const u: SessionUpdate = { sessionUpdate: 'agent_message_chunk', content: text('x') };
    expect(isUpdate(u, 'agent_message_chunk') && u.content.type).toBe('text');
    expect(isUpdate(u, 'agent_thought_chunk')).toBe(false);
    expect(isUpdate({ sessionUpdate: 'some_future_update' }, 'tool_call')).toBe(false);
    expect(isUpdate(undefined, 'plan')).toBe(false);
  });

  it('names notices after the product and tells diffs of both versions apart', () => {
    expect(noticeMethod('cleared')).toBe(`_${APP_SLUG}/cleared`);
    expect(NOTICES.compacted).toBe(`_${APP_SLUG}/compacted`);
    expect(isDiffV2({ type: 'diff', path: '/a', oldText: null, newText: 'x' })).toBe(false);
    expect(isDiffV2({ type: 'diff', changes: [{ operation: 'modify', path: '/a' }], patch: { format: 'git_patch', text: '' } })).toBe(true);
  });
});

const turn = (seq: number, state: string, extra: Partial<ChatEvent> = {}): ChatEvent => ({ seq, t: 'turn', state, ...extra });
const prompt = (seq: number, s: string): ChatEvent => ({ seq, t: 'user', content: [text(s)] });
const say = (seq: number, s: string, messageId?: string) =>
  update(seq, { sessionUpdate: 'agent_message_chunk', content: text(s), messageId });
const think = (seq: number, s: string, messageId?: string) =>
  update(seq, { sessionUpdate: 'agent_thought_chunk', content: text(s), messageId });
const call = (seq: number, u: Record<string, unknown>) => update(seq, { sessionUpdate: 'tool_call', ...u });
const callUpdate = (seq: number, u: Record<string, unknown>) => update(seq, { sessionUpdate: 'tool_call_update', ...u });
const planOf = (seq: number, ...entries: [string, string][]) =>
  update(seq, { sessionUpdate: 'plan', entries: entries.map(([content, status]) => ({ content, status, priority: 'medium' })) });
const tool = (c: Conversation, id: string) => itemById(c, toolItemId(id)) as ToolItem;
const texts = (c: Conversation) =>
  c.items.map((i) =>
    i.kind === 'message' || i.kind === 'thought'
      ? `${i.kind === 'thought' ? 'thought' : i.role}:${i.content.map((b) => (b.type === 'text' ? b.text : `[${b.type}]`)).join('')}`
      : i.kind === 'plan'
        ? `plan:${i.entries.map((e) => e.content).join(',')}`
        : i.kind === 'tool'
          ? i.id
          : i.kind === 'notice'
            ? `notice:${i.method.split('/')[1]}`
            : `${i.kind}:${i.request}`,
  );

describe('the conversation’s prompts and messages', () => {
  it('takes the same prompt again in one turn as one, and in the next turn as another', () => {
    const c = run([
      turn(1, 'start'),
      prompt(2, 'go on'),
      prompt(3, 'go on'),
      say(4, 'ok'),
      prompt(5, 'go on'),
      turn(6, 'end'),
      turn(7, 'start'),
      prompt(8, 'go on'),
      prompt(9, 'stop'),
    ]);
    expect(texts(c)).toEqual(['user:go on', 'agent:ok', 'user:go on', 'user:go on', 'user:stop']);
  });

  it('joins chunks of one message by its id or, without one, adjacent ones; another kind between starts a new item', () => {
    const c = run([
      say(1, 'a'),
      say(2, 'b'),
      think(3, 'hm'),
      say(4, 'c'),
      say(5, 'd', 'm1'),
      call(6, { toolCallId: 't1', title: 'Run', kind: 'execute' }),
      say(7, 'e', 'm1'),
      say(8, 'f'),
    ]);
    expect(texts(c)).toEqual(['agent:ab', 'thought:hm', 'agent:c', 'agent:de', 'tool:t1', 'agent:f']);
  });

  it('keeps a block marked cut short apart, with its mark', () => {
    const cut = { _meta: { [APP_SLUG]: { truncated: true } } };
    const c = run([say(1, 'a', 'm'), update(2, { sessionUpdate: 'agent_message_chunk', content: text('b'), messageId: 'm', ...cut })]);
    expect((c.items[0] as MessageItem).content).toEqual([text('a'), { ...text('b'), ...cut }]);
  });
});

describe('the conversation’s tool calls', () => {
  it('upsert by their id: present members replace, content replaces, an update may come first', () => {
    const loc = [{ path: '/p/a.ts', line: 3 }];
    let c = run([
      callUpdate(1, { toolCallId: 'x', status: 'in_progress' }),
      call(2, { toolCallId: 'x', title: 'Edit a.ts', kind: 'edit', status: 'pending', locations: loc, rawInput: { file_path: '/p/a.ts' } }),
    ]);
    expect(c.items).toHaveLength(1);
    expect(tool(c, 'x')).toMatchObject({ title: 'Edit a.ts', toolKind: 'edit', status: 'pending', locations: loc });
    const diff = { type: 'diff', path: '/p/a.ts', oldText: 'a\n', newText: 'b\n' };
    c = reduceAll(c, [
      callUpdate(3, {
        toolCallId: 'x',
        status: 'completed',
        content: [diff, { type: 'bogus' }],
        title: null,
        _meta: { [APP_SLUG]: { exitCode: 0 } },
      }),
      callUpdate(4, { toolCallId: 'x', content: [{ type: 'content', content: text('done') }] }),
    ]);
    const t = tool(c, 'x');
    expect(t).toMatchObject({ title: 'Edit a.ts', status: 'completed', locations: loc, rawInput: { file_path: '/p/a.ts' } });
    expect(t.content).toEqual([{ type: 'content', content: text('done') }]);
    expect(t.meta).toEqual({ [APP_SLUG]: { exitCode: 0 } });
    // A call for an id an update settled keeps the settled status.
    const late = run([callUpdate(1, { toolCallId: 'y', status: 'failed' }), call(2, { toolCallId: 'y', title: 'Run', status: 'pending' })]);
    expect(tool(late, 'y')).toMatchObject({ title: 'Run', status: 'failed' });
  });

  it('pass over calls without an id; a call whose id another item’s looks like is an item of its own', () => {
    const c = run([
      say(1, 'x', 'm'),
      call(2, { title: 'no id' }),
      call(3, { toolCallId: 'message:agent:id:m', title: 'clash' }),
      call(4, { toolCallId: 'permission:p1', title: 'clash too' }),
      { seq: 5, t: 'permission', id: 'p1', kind: 'command', toolCall: { toolCallId: 'c', title: 'Run' }, options: [] },
      say(6, 'y', 'm'),
    ]);
    expect(c.items.map((i) => i.id)).toEqual(['message:agent:id:m', 'tool:message:agent:id:m', 'tool:permission:p1', 'permission:p1']);
    expect(c.unknown).toBe(1);
    expect(texts(c)[0]).toBe('agent:xy');
    expect(tool(c, 'permission:p1').title).toBe('clash too');
    expect((itemById(c, 'permission:p1') as PermissionItem).call).toMatchObject({ id: 'tool:c', title: 'Run' });
  });
});

describe('the conversation’s plan, usage, turns and notices', () => {
  it('keeps one plan a turn, replaced whole where it first came', () => {
    const c = run([
      turn(1, 'start'),
      prompt(2, 'do it'),
      planOf(3, ['a', 'in_progress'], ['b', 'pending']),
      say(4, 'working on a'),
      planOf(5, ['a', 'completed'], ['b', 'in_progress'], ['c', 'bogus']),
      turn(6, 'end'),
      turn(7, 'start'),
      planOf(8, ['d', 'pending']),
    ]);
    expect(texts(c)).toEqual(['user:do it', 'plan:a,b,c', 'agent:working on a', 'plan:d']);
    expect((c.items[1] as PlanItem).entries.map((e) => e.status)).toEqual(['completed', 'in_progress', 'pending']);
  });

  it('takes the context’s usage, keeping a size it knew', () => {
    let c = run([update(1, { sessionUpdate: 'usage_update', used: 1000, size: 200000, cost: { amount: 0.5, currency: 'USD' } })]);
    expect(c.usage).toEqual({ used: 1000, size: 200000, cost: { amount: 0.5, currency: 'USD' } });
    c = reduce(c, update(2, { sessionUpdate: 'usage_update', used: 5000 }));
    expect(c.usage).toEqual({ used: 5000, size: 200000, cost: { amount: 0.5, currency: 'USD' } });
    expect(reduce(c, update(3, { sessionUpdate: 'usage_update', used: 'many' })).unknown).toBe(1);
    expect(run([update(1, { sessionUpdate: 'usage_update', used: 7 })]).usage).toEqual({ used: 7, size: 0 });
  });

  it('tells of a turn that failed or stopped short, not of one that ended', () => {
    const c = run([
      turn(1, 'start'),
      turn(2, 'end', { stopReason: 'end_turn' }),
      turn(3, 'start'),
      turn(4, 'end', { stopReason: 'cancelled' }),
      turn(5, 'start'),
      turn(6, 'error', { error: { code: 'x', message: 'overloaded' } }),
      turn(7, 'bogus'),
    ]);
    expect(c.turn).toBe('idle');
    expect(c.items).toEqual([
      { kind: 'notice', id: 'notice:4', method: STOPPED, params: { stopReason: 'cancelled' } },
      { kind: 'notice', id: 'notice:6', method: NOTICES.error, params: { message: 'overloaded' } },
    ]);
    expect(c.unknown).toBe(1);
    expect(NOTABLE_STOPS).toContain('max_tokens');
  });

  it('shows each notice of a transcript', () => {
    const c = run(Object.values(NOTICES).map((method, i) => ({ seq: i + 1, t: 'notice' as const, method, params: { name: 'x' } })));
    expect(c.items.map((i) => (i.kind === 'notice' ? i.method : ''))).toEqual(Object.values(NOTICES));
    expect(c.unknown).toBe(0);
  });
});

type CpuUsage = { user: number; system: number };
declare const process: { threadCpuUsage?(): CpuUsage; cpuUsage(): CpuUsage };

// Vitest workers can be descheduled during a parallel suite. Charge this
// thread's CPU time (the worker process's on older supported Node versions).
function cpuMs(): number {
  const { user, system } = process.threadCpuUsage?.() ?? process.cpuUsage();
  return (user + system) / 1_000;
}

function conversationEvents(turns: number): ChatEvent[] {
  const events: ChatEvent[] = [];
  let seq = 0;
  const next = () => (seq += 256);
  for (let i = 0; i < turns; i++) {
    const message = `m${i}`;
    const toolCallId = `t${i}`;
    events.push(
      prompt(next(), `prompt ${i}`),
      say(next(), `answer ${i}`, message),
      call(next(), { toolCallId, title: 'Run', kind: 'execute', status: 'pending' }),
      callUpdate(next(), { toolCallId, status: 'completed', content: [{ type: 'content', content: text('ok') }] }),
      say(next(), ' more', message),
    );
  }
  return events;
}

describe('the conversation’s events taken twice', () => {
  it('passes over an event whose seq is not above the highest taken, and is then the same state', () => {
    const events = [prompt(1, 'a'), say(2, 'b'), say(3, 'c')];
    const c = run(events);
    expect(reduceAll(c, events)).toBe(c);
    expect(reduce(c, say(2, 'again'))).toBe(c);
    expect(texts(reduce(c, say(4, 'd')))).toEqual(['user:a', 'agent:bcd']);
    // Events without a seq (an ACP client's) are all taken.
    expect(
      texts(
        run([
          { t: 'user', content: [text('x')] },
          { t: 'user', content: [text('y')] },
        ]),
      ),
    ).toEqual(['user:x', 'user:y']);
  });

  it('leaves states it was given as they were, and their index right for their own items', () => {
    const a = run([prompt(1, 'a'), call(2, { toolCallId: 't', title: 'Run' })]);
    const before = JSON.stringify(a.items);
    const b = reduceAll(a, [call(3, { toolCallId: 'u', title: 'Read' }), callUpdate(4, { toolCallId: 't', status: 'completed' })]);
    // Another branch from a: its own item at the index b gave u.
    const c = reduceAll(a, [call(3, { toolCallId: 'v', title: 'Search' }), call(4, { toolCallId: 'u', title: 'Fetch' })]);
    expect(JSON.stringify(a.items)).toBe(before);
    expect(itemById(a, toolItemId('u'))).toBeUndefined();
    expect(tool(a, 't').status).toBeUndefined();
    expect(tool(b, 't').status).toBe('completed');
    expect(tool(b, 'u').title).toBe('Read');
    expect(itemById(b, toolItemId('v'))).toBeUndefined();
    expect(tool(c, 'v').title).toBe('Search');
    expect(tool(c, 'u').title).toBe('Fetch');
    expect(c.items.map((i) => i.id)).toEqual(['message:user:1', 'tool:t', 'tool:v', 'tool:u']);
    expect(b.items.map((i) => i.id)).toEqual(['message:user:1', 'tool:t', 'tool:u']);
    // Items an event did not change stay the same objects.
    expect(b.items[0]).toBe(a.items[0]);
  });

  it('keeps each branch’s first stored event through live updates, reattachment and replay', () => {
    const reply = (seq: number, live = false) => ({ ...say(seq, 'reply'), item: 'm', live });
    const waiting = run([prompt(1, 'ask'), reply(2, true)]);
    const id = waiting.items[1].id;
    const a = reduce(waiting, reply(3));
    const b = reduce(waiting, reply(4));
    const resumed = reduceAll(a, [reply(5, true), { t: 'reattach' }, prompt(6, 'next')]);
    expect([waiting, a, b, resumed].map((s) => itemSeq(s, id))).toEqual([1, 3, 4, 3]);
    expect(resumed.items[0]).toBe(waiting.items[0]);
    expect(reduceAll(resumed, [reply(3), prompt(6, 'next')])).toBe(resumed);
    // Journal anchors are internal. A JSON copy still uses the public prompt
    // sequence and falls back to the last event for an unmarked reply.
    const restored: Conversation = JSON.parse(JSON.stringify(resumed));
    expect(itemSeq(restored, restored.items[0].id)).toBe(1);
    expect(itemSeq(restored, id)).toBe(6);
  });

  it('reduces events identically one at a time or as a batch', () => {
    const events = conversationEvents(40);
    const one = run(events);
    const all = reduceAll(emptyConversation(), events);
    expect(one.items).toHaveLength(120);
    expect(all.items).toEqual(one.items);
    const anchors = events.filter((_, i) => i % 5 < 3).map((e) => e.seq);
    for (const state of [one, all]) expect(state.items.map(({ id }) => itemSeq(state, id))).toEqual(anchors);
  });

  extended(
    'reduces thousands of events briskly, one at a time or as a batch',
    () => {
      const events = conversationEvents(1_000);
      const start = cpuMs();
      const one = run(events);
      const mid = cpuMs();
      const all = reduceAll(emptyConversation(), events);
      const single = mid - start;
      const batch = cpuMs() - mid;
      expect(one.items).toHaveLength(3000);
      expect(all.items).toEqual(one.items);
      expect(single).toBeLessThan(1500);
      expect(batch).toBeLessThan(300);
    },
    15_000,
  );
});

describe('an earlier page of the conversation', () => {
  it('goes before the items, its overlap passed over', () => {
    const later = run([prompt(10, 'c'), say(11, 'd')]);
    const c = prepend(later, [prompt(1, 'a'), say(2, 'b'), prompt(10, 'c'), say(11, 'd')]);
    expect(texts(c)).toEqual(['user:a', 'agent:b', 'user:c', 'agent:d']);
    expect(c.first).toBe(1);
    expect(c.last).toBe(11);
    expect(itemById(c, 'message:user:10')).toBe(c.items[2]);
    expect(prepend(c, [prompt(5, 'x')])).toBe(c);
  });

  it('takes a tool call’s update, a message’s chunk and a plan from the later page into its items', () => {
    const later = run([
      callUpdate(20, { toolCallId: 't', status: 'completed', content: [{ type: 'content', content: text('out') }] }),
      say(21, ' world', 'm'),
      planOf(22, ['a', 'completed']),
      say(23, 'done', 'n'),
      turn(24, 'start'),
      prompt(25, 'next'),
    ]);
    const c = prepend(later, [
      turn(1, 'start'),
      prompt(2, 'go'),
      planOf(3, ['a', 'in_progress']),
      say(4, 'hello', 'm'),
      call(5, { toolCallId: 't', title: 'Run', kind: 'execute', status: 'pending', rawInput: { command: 'ls' } }),
    ]);
    expect(texts(c)).toEqual(['user:go', 'plan:a', 'agent:hello world', 'tool:t', 'agent:done', 'user:next']);
    expect(c.items.map(({ id }) => itemSeq(c, id))).toEqual([2, 3, 4, 5, 23, 25]);
    expect(itemSeq(later, 'tool:t')).toBe(20);
    expect((c.items[1] as PlanItem).entries[0].status).toBe('completed');
    expect(tool(c, 't')).toMatchObject({ title: 'Run', toolKind: 'execute', status: 'completed', rawInput: { command: 'ls' } });
    expect(tool(c, 't').content).toEqual([{ type: 'content', content: text('out') }]);
    expect(c.turnStart).toBe(5);
    expect(c.turn).toBe('working');
    // The turn's plan is the later page's.
    expect(texts(reduce(c, planOf(26, ['z', 'pending'])))).toContain('plan:z');
  });

  it('continues its last message with the later page’s chunks that have no id, and drops the prompt again', () => {
    const later = run([say(10, ' more'), say(11, '!')]);
    expect(texts(prepend(later, [say(1, 'some')]))).toEqual(['agent:some more!']);
    const again = run([prompt(10, 'go'), say(11, 'ok')]);
    expect(texts(prepend(again, [turn(1, 'start'), prompt(2, 'go')]))).toEqual(['user:go', 'agent:ok']);
    expect(texts(prepend(again, [turn(1, 'start'), prompt(2, 'go'), turn(3, 'end')]))).toEqual(['user:go', 'agent:ok']);
  });

  it('is told apart from new events in a batch by its seq', () => {
    const c = run([prompt(100, 'b')]);
    const d = take(c, [say(101, 'c'), prompt(5, 'a'), say(6, 'a2')]);
    expect(texts(d)).toEqual(['user:a', 'agent:a2', 'user:b', 'agent:c']);
    expect(texts(take(d, [{ t: 'reset' }, prompt(1, 'new')]))).toEqual(['user:new']);
    expect(take(d, [])).toBe(d);
  });

  it('tracks the first stored journal seq for every item, including across prepend', () => {
    const later = run([
      prompt(20, 'second'),
      think(21, 'hmm'),
      say(22, 'hello', 'm2'),
      say(23, ' world', 'm2'),
      call(24, { toolCallId: 't2', title: 'Read', kind: 'read' }),
      callUpdate(25, { toolCallId: 't2', status: 'completed' }),
      planOf(26, ['step', 'pending']),
      { seq: 27, t: 'notice', method: NOTICES.compacted },
      { seq: 28, t: 'permission', id: 'p2', kind: 'command', options: [] },
    ]);
    expect(itemSeq(later, 'message:user:20')).toBe(20);
    expect(itemSeq(later, 'thought:agent:21')).toBe(21);
    expect(itemSeq(later, 'message:agent:id:m2')).toBe(22);
    expect(itemSeq(later, 'tool:t2')).toBe(24);
    expect(itemSeq(later, later.items.find((i) => i.kind === 'plan')!.id)).toBe(26);
    expect(itemSeq(later, 'notice:27')).toBe(27);
    expect(itemSeq(later, 'permission:p2')).toBe(28);
    expect(itemSeq(later, 'missing')).toBeUndefined();

    const joined = prepend(later, [prompt(5, 'first'), say(6, 'reply', 'm1')]);
    expect(itemSeq(joined, 'message:user:5')).toBe(5);
    expect(itemSeq(joined, 'message:agent:id:m1')).toBe(6);
    expect(itemSeq(joined, 'message:user:20')).toBe(20);
    expect(itemSeq(joined, 'tool:t2')).toBe(24);
  });
});

describe('events of shapes no parser makes', () => {
  it('are passed over or counted as unknown, and never give an object as text', () => {
    const obj = { a: 1 };
    const c = reduceAll(emptyConversation(), [
      null,
      7,
      'text',
      { seq: 1, t: 'user', content: [null, { type: 'text', text: obj }, { type: 'text', text: 'hi' }], at: obj },
      { seq: 2, t: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: obj } } },
      { seq: 3, t: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } },
      { seq: 4, t: 'turn', state: 'error', error: { message: obj } },
    ] as unknown as SourceEvent[]);
    const user = c.items[0] as MessageItem;
    expect(user.content).toEqual([{ type: 'text', text: 'hi' }]);
    expect(user.at).toBeUndefined();
    expect(blocksText((c.items[1] as MessageItem).content)).toBe('ok');
    expect(c.items[2]).toMatchObject({ kind: 'notice', method: NOTICES.error });
    expect((c.items[2] as { params?: unknown }).params).toBeUndefined();
    expect(c.unknown).toBe(4);
    expect(take(emptyConversation(), [null, { t: 'reset' }] as unknown as SourceEvent[]).items).toEqual([]);
    expect(prepend(c, [null] as unknown as SourceEvent[])).toBe(c);
    expect(blocksText([null, { type: 'text', text: obj }, { type: 'text', text: 'x' }] as never)).toBe('x');
    expect([asText('a'), asText(obj), asText(1), asText(undefined)]).toEqual(['a', undefined, undefined, undefined]);
  });
});
