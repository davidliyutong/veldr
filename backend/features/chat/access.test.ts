// What a chat page's WebSocket may do is its user's level on the chats of
// the machine each attach and command names, not one level of the WebSocket
// fixed when it opened, and a change of the grants applies to pages already
// open (docs/features/37-agent-chats.md, 08-web-access-and-security.md).
import { afterEach, describe, expect, test } from 'bun:test';
import * as chat from '#shared/proto/chatproto/index.ts';
import type { DeviceClass } from '#kernel/access/index.ts';
import { channelPair } from '#kernel/channel.ts';
import { waitFor } from '#kernel/testing.ts';
import { errCode, rig, testChat, type Msg, type Rig, type RigOptions, type TestPage } from './testing.ts';

const rigs: Rig[] = [];
const start = async (o: RigOptions) => {
  const r = await rig(o);
  rigs.push(r);
  return r;
};
afterEach(async () => {
  for (const r of rigs.splice(0)) await r.stop();
});

const newChat = (r: Rig) => {
  const id = chat.newChatID();
  r.host.chats.set(id, testChat({ id, state: chat.State.Idle }));
  return id;
};

const prompt = (id: string, m: string, chatID: string) => ({
  op: 'command',
  id,
  m,
  chat: chatID,
  cmd: { op: 'prompt', id: 'x', clientId: id, content: [{ type: 'text', text: 'hi' }] },
});

/** The next message of the page that is not an event. */
async function nextOf(pg: TestPage, t: string): Promise<Msg> {
  for (;;) {
    const m = await pg.next();
    if (m.t === t) return m;
    if (m.t !== 'event') throw new Error(`got ${JSON.stringify(m)}, not ${t}`);
  }
}

describe('per machine', () => {
  // A grant on one machine opens the page's WebSocket (a discovery read)
  // and that machine's chats only: another machine's are refused before
  // anything reaches its chat host; on the machine of the grant the page
  // operates.
  test('operate on one machine, nothing on the other', async () => {
    const r = await start({ grants: [{ subject: 'alice', tag: 'machine:gpu', level: 'operate' }] });
    await r.setEnabled('box', true);
    const id = newChat(r);
    const pg = await r.page('alice');
    pg.send({ op: 'attach', sub: 'b1', m: 'box', chat: id });
    const refused = await pg.expect('detached');
    expect([refused.sub, errCode(refused)]).toEqual(['b1', 'forbidden']);
    pg.send(prompt('p0', 'box', id));
    expect(errCode(await pg.expect('ack'))).toBe('forbidden');
    expect([r.host.opens, r.host.commands]).toEqual([[], []]);
    expect(r.audit.records()).toEqual(
      expect.arrayContaining([expect.objectContaining({ event: 'denied.chat', user: 'alice', machine: 'box', error: 'forbidden' })]),
    );

    pg.send({ op: 'attach', sub: 'g1', m: 'gpu', chat: id });
    await pg.expect('attached');
    expect(r.host.requests.at(-1)).toEqual({ op: 'attach', chat: id });
    pg.send(prompt('p1', 'gpu', id));
    expect(await pg.expect('ack')).toEqual({ t: 'ack', id: 'p1' });
    expect(r.host.commands.map((c) => c.op)).toEqual(['prompt']);
  });

  // View on one machine and operate on another, over one WebSocket.
  test('view on one machine, operate on the other', async () => {
    const r = await start({
      grants: [
        { subject: 'alice', tag: 'machine:gpu', level: 'view' },
        { subject: 'alice', tag: 'machine:box', level: 'operate' },
      ],
    });
    await r.setEnabled('box', true);
    const id = newChat(r);
    const pg = await r.page('alice');
    pg.send({ op: 'attach', sub: 'g1', m: 'gpu', chat: id });
    await pg.expect('attached');
    expect(r.host.requests.at(-1)).toEqual({ op: 'attach', chat: id, noCatchUp: true });
    pg.send({ op: 'attach', sub: 'b1', m: 'box', chat: id });
    await pg.expect('attached');
    expect(r.host.requests.at(-1)).toEqual({ op: 'attach', chat: id });
    pg.send(prompt('p1', 'gpu', id));
    expect(errCode(await pg.expect('ack'))).toBe('forbidden');
    pg.send(prompt('p2', 'box', id));
    expect(await pg.expect('ack')).toEqual({ t: 'ack', id: 'p2' });
    expect(r.host.commands.map((c) => c.op)).toEqual(['prompt']);
  });
});

describe('a change of the grants', () => {
  // operate -> view -> none on a live page: the subscription ends as lost
  // and attaches again as a viewer's (no catch-up, redacted), commands are
  // refused from then on; without view the subscription ends forbidden and
  // nothing more of the chat arrives.
  test('applies to the open page', async () => {
    const r = await start({ grants: [{ subject: 'alice', tag: 'machine:gpu', level: 'operate' }] });
    const id = newChat(r);
    const pg = await r.page('alice');
    pg.send({ op: 'attach', sub: 's1', m: 'gpu', chat: id });
    await pg.expect('attached');
    pg.send(prompt('p1', 'gpu', id));
    expect(await pg.expect('ack')).toEqual({ t: 'ack', id: 'p1' });

    r.access.setGrant({ subject: 'alice', tag: 'machine:gpu', level: 'view' });
    const lost = await nextOf(pg, 'detached');
    expect([lost.sub, errCode(lost)]).toEqual(['s1', 'lost']);
    pg.send(prompt('p2', 'gpu', id));
    expect(errCode(await pg.expect('ack'))).toBe('forbidden');
    expect(r.host.commands.length).toBe(1);
    pg.send({ op: 'attach', sub: 's1', m: 'gpu', chat: id });
    await pg.expect('attached');
    expect(r.host.requests.at(-1)).toEqual({ op: 'attach', chat: id, noCatchUp: true });
    await waitFor('one attach', () => r.host.attached.size === 1);
    await r.host.emit(id, { seq: 2, t: 'state', state: 'failed', error: { code: 'failed', message: 'm', stderr: 'TOKEN=1' } });
    expect(JSON.stringify(await pg.expect('event'))).not.toContain('TOKEN');
    expect(r.audit.records()).toEqual(
      expect.arrayContaining([expect.objectContaining({ event: 'chat.access', user: 'alice', machine: 'gpu', level: 'view' })]),
    );

    r.access.deleteGrant('alice', 'machine:gpu');
    const gone = await nextOf(pg, 'detached');
    expect([gone.sub, errCode(gone)]).toEqual(['s1', 'forbidden']);
    await waitFor('no attach', () => r.host.attached.size === 0);
    await r.host.emit(id, { seq: 3, t: 'state', state: 'idle' });
    pg.send({ op: 'attach', sub: 's2', m: 'gpu', chat: id });
    const refused = await pg.expect('detached');
    expect([refused.sub, errCode(refused)]).toEqual(['s2', 'forbidden']);
  });

  // A command whose answer had not come when the page lost operate is told
  // lost (it may have been carried out); the page attaches again.
  test('a command under way', async () => {
    const r = await start({ grants: [{ subject: 'alice', tag: '*', level: 'operate' }], host: (h) => (h.holdAcks = true) });
    const id = newChat(r);
    const pg = await r.page('alice');
    pg.send({ op: 'attach', sub: 's1', m: 'gpu', chat: id });
    await pg.expect('attached');
    pg.send(prompt('p1', 'gpu', id));
    await waitFor('the command', () => r.host.commands.length === 1);
    r.access.setGrant({ subject: 'alice', tag: '*', level: 'view' });
    const [a, b] = [await pg.next(), await pg.next()];
    expect([a, b].map((m) => [m.t, errCode(m)])).toEqual([
      ['detached', 'lost'],
      ['ack', 'lost'],
    ]);
  });

  // view -> operate: a viewer's subscription ends as lost, so that the
  // page attaches again as an operator's and its commands go through.
  test('an upgrade', async () => {
    const r = await start({ grants: [{ subject: 'alice', tag: 'machine:gpu', level: 'view' }] });
    const id = newChat(r);
    const pg = await r.page('alice');
    pg.send({ op: 'attach', sub: 's1', m: 'gpu', chat: id });
    await pg.expect('attached');
    r.access.setGrant({ subject: 'alice', tag: 'machine:gpu', level: 'operate' });
    expect(errCode(await nextOf(pg, 'detached'))).toBe('lost');
    pg.send({ op: 'attach', sub: 's1', m: 'gpu', chat: id });
    await pg.expect('attached');
    expect(r.host.requests.at(-1)).toEqual({ op: 'attach', chat: id });
    pg.send(prompt('p1', 'gpu', id));
    expect(await pg.expect('ack')).toEqual({ t: 'ack', id: 'p1' });
  });
});

// The chats' states on the pages' event channel (/ws) and their snapshot
// (GET /api/p/chat/states): each machine's to the users who may view its
// chats, as its routes would let them, a phone's among them; a grant taken
// away stops them on the page already open.
describe('the chats’ states', () => {
  /** A /ws page of user: the machines of the chats' states it heard. */
  async function events(r: Rig, user: string, deviceClass: DeviceClass = 'desktop') {
    const got: Array<Record<string, unknown>> = [];
    const { a, b } = channelPair();
    const res = await r.request('GET', '/ws', {
      user,
      deviceClass,
      upgrade: (open) => {
        b.adopt(open);
        return new Response(null);
      },
    });
    expect(res.status).toBe(200);
    a.adopt(() => ({ message: (m) => void got.push(JSON.parse(m as string) as Record<string, unknown>) }));
    return () => got.filter((m) => m.t === 'plugin' && m.plugin === 'chat').map((m) => m.m as string);
  }
  const snapshot = async (r: Rig, user: string, deviceClass: DeviceClass = 'desktop') => {
    const res = await r.request('GET', '/api/p/chat/states', { user, deviceClass });
    expect(res.status).toBe(200);
    return Object.keys(((await res.json()) as { machines: Record<string, unknown> }).machines).sort();
  };

  test('by the machines whose chats a page may view, live', async () => {
    const r = await start({
      grants: [
        { subject: 'owner', tag: '*', level: 'admin' },
        { subject: 'alice', tag: 'machine:gpu', level: 'operate' },
        { subject: 'alice', tag: 'machine:box', level: 'view' },
        { subject: 'bob', tag: 'machine:box', level: 'operate' },
      ],
    });
    await r.setEnabled('box', true);
    newChat(r);
    const alice = await events(r, 'alice');
    const bob = await events(r, 'bob');
    const phone = await events(r, 'owner', 'mobile');
    r.start();
    await waitFor('the states of both machines', () => new Set(r.broadcasts.map((b) => b.m)).size === 2);
    await waitFor('the pages to hear them', () => new Set(phone()).size === 2);
    expect([[...new Set(alice())].sort(), [...new Set(bob())], [...new Set(phone())].sort()]).toEqual([
      ['box', 'gpu'],
      ['box'],
      ['box', 'gpu'],
    ]);
    // The snapshot a page starts from: the same machines, for a user granted
    // machines only too (a discovery read, as the chats' WebSocket).
    expect([await snapshot(r, 'alice'), await snapshot(r, 'bob'), await snapshot(r, 'owner', 'mobile')]).toEqual([
      ['box', 'gpu'],
      ['box'],
      ['box', 'gpu'],
    ]);
    expect((await r.request('GET', '/api/p/chat/states', { user: 'nobody' })).status).toBe(403);

    // Alice may no longer view box's chats: nothing more of them reaches her
    // open page, nor her snapshot.
    r.access.deleteGrant('alice', 'machine:box');
    const [before, phoneBefore] = [alice().length, phone().length];
    for (const m of ['box', 'gpu']) r.board.o.broadcast({ t: 'states', states: [], full: false, rev: 1_000_000 }, m);
    await waitFor('the phone to hear both', () => phone().length >= phoneBefore + 2);
    expect([alice().slice(before).includes('gpu'), alice().slice(before).includes('box')]).toEqual([true, false]);
    expect(await snapshot(r, 'alice')).toEqual(['gpu']);
  });
});
