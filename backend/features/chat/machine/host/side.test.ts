// Side chats (`/btw`, Op.Fork with Request.side): a fork of the chat through
// its newest finished turn, made beside a turn that runs, by the agent's
// own fork or not at all; a chat of its own that says which chat it is
// beside, also after the host started again; nothing of it in the chat it
// forked.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { Notice, noticeMethod } from '#shared/proto/agentproto/index.ts';
import * as chat from '#shared/proto/chatproto/index.ts';
import { TestHost, startHost, text } from './testing.ts';

setDefaultTimeout(30_000);

let hosts: TestHost[] = [];
async function host(change?: (h: TestHost) => void): Promise<TestHost> {
  const h = await startHost(change);
  hosts.push(h);
  return h;
}
afterEach(async () => {
  for (const h of hosts) {
    await h.stop();
    h.cleanup();
  }
  hosts = [];
});

const idle = (e: chat.Event) => e.t === chat.EventType.State && e.state === chat.State.Idle;
const U1 = '11111111-1111-4111-8111-111111111111';

describe('a side chat', () => {
  test('forks through the newest finished turn beside a turn that runs, which goes on; it is a chat of its own', async () => {
    const h = await host((t) => {
      t.fake.caps.fork = true;
    });
    const { chat: c, s } = await h.newChat();
    const a = await h.attach(c.id, 0);
    await a.until(idle);

    // No turn has finished: nothing to fork through.
    expect((await h.request({ op: chat.Op.Fork, chat: c.id, side: true })).error?.code).toBe(chat.Code.Busy);
    expect(h.fake.forkCalls).toHaveLength(0);

    await a.command({ op: chat.CommandOp.Prompt, content: text('turn one') });
    await s.expect('prompt:turn one');
    s.sink.event({
      t: chat.EventType.Update,
      item: 'msg_1/0',
      entryUuid: U1,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply one' } },
    });
    s.sink.event({ t: chat.EventType.Turn, item: 'turn-1', state: chat.TurnState.End, stopReason: 'end_turn' });
    s.turn = false;
    await a.until(idle);
    const end1 = h.host.chats.get(c.id)!.r.turnEnd;
    expect(end1).toBeGreaterThan(0);

    // A second turn runs: an ordinary fork is refused, a side chat is not.
    await a.command({ op: chat.CommandOp.Prompt, content: text('turn two') });
    await s.expect('prompt:turn two');
    s.sink.event({ t: chat.EventType.Turn, item: 'turn-2', state: chat.TurnState.Start });
    s.say('a2', 'half of reply two');
    expect((await h.request({ op: chat.Op.Fork, chat: c.id })).error?.code).toBe(chat.Code.Busy);

    h.fake.forkSessionId = 'side-sess-1';
    // The host says where a side chat forks: a client's bound is not taken.
    const res = await h.request({ op: chat.Op.Fork, chat: c.id, side: true, title: 'why that file?' });
    expect(res.error).toBeUndefined();
    const sideChat = res.chat!;
    expect(sideChat.sideOf).toBe(c.id);
    expect(sideChat.title).toBe('why that file?');
    expect(sideChat.sessionId).toBe('side-sess-1');
    expect(sideChat.kind).toBe(c.kind);
    expect(sideChat.cwd).toBe(c.cwd);
    // The agent's fork was cut at the finished turn, before the one that runs.
    expect(h.fake.forkCalls.at(-1)).toMatchObject({ partial: true, upToMessageId: U1, lastTurnId: 'turn-1', beforeTurnId: 'turn-2' });

    // The chat it forked is untouched: still in its turn, not held, with no event of the fork.
    const src = h.host.chats.get(c.id)!;
    expect(src.busy()).toBe(true);
    expect(src.held).toBe(false);
    await src.flush();
    const seqBefore = src.r.chat.seq;
    const exported = JSON.stringify((await h.request({ op: chat.Op.Export, chat: c.id, format: 'json' })).data);
    expect(exported).toContain('turn two');
    expect(exported).not.toContain(noticeMethod(Notice.Forked));
    expect(src.r.chat.sideOf).toBeUndefined();

    // The side chat has the conversation up to the finished turn, and no more.
    const ss = await h.fake.session();
    const sa = await h.attach(sideChat.id, 0);
    const forked = await sa.until((e) => e.t === chat.EventType.Notice && e.method === noticeMethod(Notice.Forked));
    expect(forked.params).toMatchObject({ fromChat: c.id, native: true, side: true, upToSeq: end1 });
    await sa.until(idle);
    const texts = (await h.request({ op: chat.Op.Export, chat: sideChat.id })).markdown ?? '';
    expect(texts).toContain('turn one');
    expect(texts).toContain('reply one');
    expect(texts).not.toContain('turn two');
    expect(texts).not.toContain('half of reply two');

    // It is a conversation of its own, turn after turn, while the first one's turn still runs.
    await sa.command({ op: chat.CommandOp.Prompt, content: text('why that file?') });
    await ss.expect('prompt:why that file?');
    ss.say('b1', 'because');
    ss.endTurn('end_turn');
    await sa.until((e) => e.t === chat.EventType.Turn && e.state === chat.TurnState.End);
    await sa.command({ op: chat.CommandOp.Prompt, content: text('and then?') });
    await ss.expect('prompt:and then?');
    ss.endTurn('end_turn');
    expect(src.busy()).toBe(true);
    expect(src.r.chat.seq).toBe(seqBefore);

    // The first chat's turn ends as it would have.
    s.endTurn('end_turn');
    await a.until((e) => e.t === chat.EventType.Turn && e.state === chat.TurnState.End && (e.seq ?? 0) > seqBefore);
    expect((await h.request({ op: chat.Op.Export, chat: c.id })).markdown).not.toContain('why that file?');

    // Both are listed, the side chat as one; the watch's states say it too.
    const listed = ((await h.request({ op: chat.Op.Chats })).chats ?? []) as unknown as chat.Chat[];
    expect(listed.find((x) => x.id === sideChat.id)?.sideOf).toBe(c.id);
    expect(chat.stateOf(h.host.chats.get(sideChat.id)!.r.chat).sideOf).toBe(c.id);
    expect(chat.stateOf(src.r.chat).sideOf).toBeUndefined();

    // Kept by the journal: the host that starts again knows whose side chat it is.
    a.close();
    sa.close();
    await h.restart();
    const again = ((await h.request({ op: chat.Op.Chats })).chats ?? []) as unknown as chat.Chat[];
    expect(again.find((x) => x.id === sideChat.id)?.sideOf).toBe(c.id);
    expect(again.find((x) => x.id === c.id)?.sideOf).toBeUndefined();

    // Deleting it leaves the chat it forked.
    expect((await h.request({ op: chat.Op.Delete, chat: sideChat.id })).error).toBeUndefined();
    const left = ((await h.request({ op: chat.Op.Chats })).chats ?? []) as unknown as chat.Chat[];
    expect(left.map((x) => x.id)).toEqual([c.id]);
  });

  test('of an idle chat forks the whole conversation; without the agent’s own fork there is none', async () => {
    const h = await host((t) => {
      t.fake.caps.fork = true;
    });
    const { chat: c, s } = await h.newChat();
    const a = await h.attach(c.id, 0);
    await a.until(idle);
    await a.command({ op: chat.CommandOp.Prompt, content: text('turn one') });
    await s.expect('prompt:turn one');
    s.say('a1', 'reply one');
    s.endTurn('end_turn');
    await a.until(idle);

    h.fake.forkSessionId = 'side-sess-2';
    const res = await h.request({ op: chat.Op.Fork, chat: c.id, side: true, upToSeq: 1 });
    expect(res.error).toBeUndefined();
    expect(res.chat!.sideOf).toBe(c.id);
    expect(res.chat!.title).toMatch(/\(side\)$|^$/);
    expect(h.fake.forkCalls.at(-1)!.partial).toBeUndefined();
    await h.fake.session();
    expect(h.host.chats.get(c.id)!.held).toBe(false);

    // The agent forks no session: no side chat, and no chat seeded with a digest in its place.
    const before = ((await h.request({ op: chat.Op.Chats })).chats ?? []).length;
    h.fake.forkErr = { code: chat.Code.Unsupported, message: 'no native fork' };
    expect((await h.request({ op: chat.Op.Fork, chat: c.id, side: true })).error?.code).toBe(chat.Code.Unsupported);
    expect(((await h.request({ op: chat.Op.Chats })).chats ?? []).length).toBe(before);
    expect(h.host.chats.get(c.id)!.held).toBe(false);
    a.close();
  });
});
