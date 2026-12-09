// The hub's lock-screen notifications of its Cloud-paired phones
// (kernel/devices/push.ts): one relay request per notifying transition, to
// the phones that may see it, encrypted to each phone's key; nothing without
// a signed-in Cloud, to a revoked phone, about a turn seen, about a session
// only in muted panes of its machine's layout or about the done turn of one
// in none of its panes (a block of one is told). A phone in use is told
// nothing; what it was not told is held for it and told once it is no longer
// in use, as far as it still holds.
import { describe, expect, test } from 'bun:test';
import { generateX25519KeyPair } from '#shared/proto/hublink/crypto.ts';
import { generateHpkeKeyPair, openPushNotification, type HpkeGeneratedKeyPair, type PushNotificationPayload } from '#shared/push/index.ts';
import { Access } from '../access/index.ts';
import { PairedDevices } from './index.ts';
import { HubPushNotifier } from './push.ts';

const RELAY = { url: 'https://cloud.example.test/v1/push/relay', token: 'hub-token' };

interface Sent {
  url: string;
  auth: string | null;
  body: { routingId: string; eventId: string; ciphertext: string };
}

async function rig(opts: { grants?: ConstructorParameters<typeof Access>[0]; layout?: unknown; presence?: boolean } = {}) {
  let now = 1_700_000_000_000;
  const sent: Sent[] = [];
  let reply: (body: Sent['body']) => Response | Promise<Response> = () => new Response(JSON.stringify({ accepted: true }), { status: 202 });
  const state = { relay: RELAY as typeof RELAY | null, inUse: [] as string[] };
  // The hublink server's presence events (HublinkServer.onPresence).
  let presence: ((deviceId: string) => void) | undefined;
  // Machine m1's layout document, as its terminal core answers doc.get.
  const layout = { doc: { name: 'layout', version: 1, value: opts.layout } as unknown, fail: null as Error | null, reads: 0 };
  let changed: ((m?: string) => void) | undefined;
  const logs: string[] = [];
  const access = new Access(opts.grants ?? [{ subject: 'owner', tag: '*', level: 'operate' }]);
  const devices = new PairedDevices();
  const phoneKeys: HpkeGeneratedKeyPair = await generateHpkeKeyPair();
  const phone = devices.register({
    pubkey: Buffer.from(generateX25519KeyPair().publicKey).toString('hex'),
    name: 'iPhone',
    user: 'owner',
    deviceClass: 'mobile',
  });
  devices.setPushKey(phone.id, phoneKeys.publicKeyB64Url);
  devices.setPushRoute(phone.id, 'rt_phone');
  const notifier = new HubPushNotifier({
    hubId: 'hub_1',
    hubName: () => 'studio',
    devices,
    access,
    relay: () => state.relay,
    inUse: () => state.inUse,
    ...(opts.presence === false
      ? {}
      : {
          onPresence: (fn: (deviceId: string) => void) => {
            presence = fn;
            return () => (presence = undefined);
          },
        }),
    machineLabel: (m) => (m === 'm1' ? 'GPU Box' : undefined),
    ...(opts.layout === undefined
      ? {}
      : {
          layouts: {
            read: async () => {
              layout.reads++;
              if (layout.fail) throw layout.fail;
              return { doc: layout.doc, watched: true };
            },
            onChange: (fn: (m?: string) => void) => {
              changed = fn;
              return () => (changed = undefined);
            },
          },
        }),
    logger: (l) => void logs.push(l),
    now: () => now,
    fetchImpl: async (input, init) => {
      const body = JSON.parse(String(init?.body)) as Sent['body'];
      sent.push({ url: String(input), auth: new Headers(init?.headers).get('authorization'), body });
      return reply(body);
    },
  });
  const open = (s: Sent): Promise<PushNotificationPayload> =>
    openPushNotification({
      recipient: { privateKey: phoneKeys.privateKey, publicKey: phoneKeys.publicKeyRaw },
      eventId: s.body.eventId,
      ciphertext: s.body.ciphertext,
    });
  const chatNote = (chat: string, status: string, title = 'Fix the build') =>
    notifier.agent({ m: 'm1', data: { agent: 'claude', agent_status: status, chat, display_agent: 'Claude Code', terminal: '', title } });
  const term = (terminal: string, status: string | null) =>
    notifier.agent({
      m: 'm1',
      data: { agent: status ? 'codex' : null, agent_status: status, display_agent: 'codex', terminal, title: 'zsh' },
    });
  /** Another Cloud-paired phone of the same user. */
  const addPhone = async (routingId: string) => {
    const keys = await generateHpkeKeyPair();
    const p = devices.register({
      pubkey: Buffer.from(generateX25519KeyPair().publicKey).toString('hex'),
      name: 'iPad',
      user: 'owner',
      deviceClass: 'mobile',
    });
    devices.setPushKey(p.id, keys.publicKeyB64Url);
    devices.setPushRoute(p.id, routingId);
    return p;
  };
  return {
    notifier,
    devices,
    access,
    phone,
    addPhone,
    sent,
    state,
    open,
    chatNote,
    term,
    layout,
    logs,
    /** The phone is in use (a session that shows the app) or not, as the
     * hublink server tells it: inUse() changes, then the event comes. */
    use: (inUse: boolean, id = phone.id) => {
      state.inUse = inUse ? [...new Set([...state.inUse, id])] : state.inUse.filter((d) => d !== id);
      presence?.(id);
    },
    presenceStopped: () => presence === undefined,
    /** The user changes m1's layout to value: its core tells of it. */
    relayout: (value: unknown) => {
      layout.doc = { name: 'layout', version: 2, value };
      changed?.('m1');
    },
    unsubscribed: () => changed === undefined,
    advance: (ms: number) => (now += ms),
    reply: (fn: typeof reply) => (reply = fn),
  };
}

/** A layout of machine m1: a workspace with a tab of each pane, one of
 * which may be muted, and a muted workspace. */
const chatPane = (chat: string) => ({ view: { id: `v_${chat}`, plugin: 'chat', kind: 'chat', chat } });
const layoutOf = (o: { mutedTab?: boolean } = {}) => ({
  version: 2,
  selected: 0,
  workspaces: [
    {
      id: 'w1',
      name: '',
      cwd: '',
      selected: 0,
      tabs: [
        { root: chatPane('c1'), focused: 'view:v_c1' },
        {
          root: { split: 'vertical', ratio: 0.5, children: [chatPane('c2'), { terminal: '%2' }] },
          focused: '%2',
          ...(o.mutedTab ? { muted: true } : {}),
        },
        { root: { terminal: '%1' }, focused: '%1' },
      ],
    },
    { id: 'w2', name: 'quiet', cwd: '', selected: 0, muted: true, tabs: [{ root: chatPane('c3'), focused: 'view:v_c3' }] },
  ],
});

describe('HubPushNotifier', () => {
  test('a blocked chat makes exactly one relay request, to the phone, readable with its key only', async () => {
    const r = await rig();
    r.notifier.chatStates('m1', [{ id: 'c1', seq: 7 }]);
    r.chatNote('c1', 'blocked');
    await r.notifier.idle();
    expect(r.sent).toHaveLength(1);
    const [s] = r.sent;
    expect(s!.url).toBe(RELAY.url);
    expect(s!.auth).toBe('Bearer hub-token');
    expect(Object.keys(s!.body).sort()).toEqual(['ciphertext', 'eventId', 'routingId']);
    expect(s!.body.routingId).toBe('rt_phone');
    expect(JSON.stringify(s!.body)).not.toContain('Fix the build');
    const p = await r.open(s!);
    expect(p).toMatchObject({
      eventId: s!.body.eventId,
      hubId: 'hub_1',
      hubName: 'studio',
      machineId: 'm1',
      machineLabel: 'GPU Box',
      kind: 'blocked',
      agent: 'claude',
      displayAgent: 'Claude Code',
      chatId: 'c1',
      title: 'Fix the build',
    });
    expect(s!.body.eventId).toBe('chat.hub_1.m1.c1.blocked.7');

    // The same note again (a watch read the states anew) is not sent twice.
    r.chatNote('c1', 'blocked');
    await r.notifier.idle();
    expect(r.sent).toHaveLength(1);

    // The turn ends: done at a later sequence number is a new notification.
    r.notifier.chatStates('m1', [{ id: 'c1', seq: 9 }]);
    r.chatNote('c1', 'done');
    await r.notifier.idle();
    expect(r.sent).toHaveLength(2);
    expect((await r.open(r.sent[1]!)).kind).toBe('done');
  });

  test('a done turn seen before its notification left the queue is not sent', async () => {
    const r = await rig();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    r.reply(async () => {
      started.resolve();
      await release.promise;
      return new Response('{}', { status: 202 });
    });
    r.notifier.chatStates('m1', [
      { id: 'c1', seq: 3 },
      { id: 'c2', seq: 5 },
    ]);
    r.chatNote('c1', 'blocked');
    r.chatNote('c2', 'done');
    // The user reads chat c2 (on the desktop, say) while c1's request is in flight.
    r.notifier.chatStates('m1', [{ id: 'c2', seq: 5, seen: 5 }]);
    await started.promise;
    release.resolve();
    await r.notifier.idle();
    expect(r.sent.map((s) => s.body.eventId)).toEqual(['chat.hub_1.m1.c1.blocked.3']);
  });

  test("a terminal's blocked agent re-alerts only after its terminal was seen or 10 minutes passed", async () => {
    const r = await rig();
    r.term('%1', 'blocked');
    await r.notifier.idle();
    expect(r.sent).toHaveLength(1);
    const first = await r.open(r.sent[0]!);
    expect(first).toMatchObject({ kind: 'blocked', terminal: '%1', machineId: 'm1', title: 'zsh' });

    // Blocked again within the throttle: quiet.
    r.advance(30_000);
    r.term('%1', 'working');
    r.term('%1', 'blocked');
    await r.notifier.idle();
    expect(r.sent).toHaveLength(1);

    // Its turn ends, a client focuses it (done becomes idle): looked at.
    r.advance(1_000);
    r.term('%1', 'done');
    await r.notifier.idle();
    expect(r.sent).toHaveLength(2);
    r.term('%1', 'idle');
    r.term('%1', 'working');
    r.term('%1', 'blocked');
    await r.notifier.idle();
    expect(r.sent).toHaveLength(3);
    // Each transition has its own eventId.
    expect(new Set(r.sent.map((s) => s.body.eventId)).size).toBe(3);
  });

  test('sends nothing without a signed-in Cloud, to a revoked phone, to one in use, or about machines its user may not view', async () => {
    const r = await rig({ grants: [{ subject: 'owner', tag: 'machine:m2', level: 'view' }] });
    r.chatNote('c1', 'blocked');
    await r.notifier.idle();
    expect(r.sent).toHaveLength(0);

    r.access.setGrant({ subject: 'owner', tag: '*', level: 'view' });
    r.state.relay = null;
    r.chatNote('c2', 'blocked');
    await r.notifier.idle();
    expect(r.sent).toHaveLength(0);

    r.state.relay = RELAY;
    r.state.inUse = [r.phone.id];
    r.chatNote('c3', 'blocked');
    await r.notifier.idle();
    expect(r.sent).toHaveLength(0);

    r.state.inUse = [];
    r.chatNote('c4', 'blocked');
    await r.notifier.idle();
    expect(r.sent).toHaveLength(1);

    r.devices.revoke(r.phone.id);
    r.chatNote('c5', 'blocked');
    await r.notifier.idle();
    expect(r.sent).toHaveLength(1);
  });

  test('a subscription the Cloud reports gone is disabled until the phone reports one again', async () => {
    const r = await rig();
    r.reply(() => new Response(JSON.stringify({ error: 'push_subscription_disabled' }), { status: 410 }));
    r.chatNote('c1', 'blocked');
    await r.notifier.idle();
    expect(r.sent).toHaveLength(1);
    expect(r.devices.pushOf(r.phone.id)?.enabled).toBe(false);

    r.chatNote('c2', 'blocked');
    await r.notifier.idle();
    expect(r.sent).toHaveLength(1);

    r.reply(() => new Response('{}', { status: 202 }));
    r.devices.setPushRoute(r.phone.id, 'rt_fresh');
    r.chatNote('c3', 'blocked');
    await r.notifier.idle();
    expect(r.sent.map((s) => s.body.routingId)).toEqual(['rt_phone', 'rt_fresh']);
  });

  test('what waits for a slow relay is bounded', async () => {
    const r = await rig();
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    r.reply(async () => {
      await gate;
      return new Response('{}', { status: 202 });
    });
    for (let i = 0; i < 200; i++) r.chatNote(`c${i}`, 'blocked');
    release();
    await r.notifier.idle();
    // The first one in flight, and the queue's last 64.
    expect(r.sent).toHaveLength(65);
    expect(r.sent.at(-1)!.body.eventId).toContain('.c199.');
  });

  test('close drops what waits and sends nothing more', async () => {
    const r = await rig({ layout: layoutOf() });
    r.notifier.close();
    expect(r.unsubscribed()).toBe(true);
    expect(r.presenceStopped()).toBe(true);
    r.chatNote('c1', 'blocked');
    await r.notifier.idle();
    expect(r.sent).toHaveLength(0);
  });
});

describe('HubPushNotifier and a phone in use', () => {
  const ids = (r: { sent: Sent[] }) => r.sent.map((s) => s.body.eventId);

  test('what a phone in use is not told is held, and told at once when it says its app is hidden; later ones go out directly', async () => {
    const r = await rig();
    const ipad = await r.addPhone('rt_ipad');
    r.use(true);
    r.notifier.chatStates('m1', [{ id: 'c1', seq: 7, status: 'blocked' }]);
    r.chatNote('c1', 'blocked');
    r.term('%1', 'blocked');
    await r.notifier.idle();
    // The phone not in use is told at once, the one in use nothing.
    expect(r.sent.map((s) => s.body.routingId)).toEqual(['rt_ipad', 'rt_ipad']);
    const first = ids(r);

    // Shown again (a presence event while still in use) changes nothing.
    r.use(true);
    await r.notifier.idle();
    expect(r.sent).toHaveLength(2);

    // Hidden: both told, with the transitions' own event ids, so the Cloud drops one it relayed.
    r.use(false);
    await r.notifier.idle();
    expect(r.sent.slice(2).map((s) => s.body.routingId)).toEqual(['rt_phone', 'rt_phone']);
    expect(ids(r).slice(2)).toEqual(first);
    expect(first[0]).toBe('chat.hub_1.m1.c1.blocked.7');
    expect((await r.open(r.sent[3]!)).terminal).toBe('%1');

    // In the background now: a new transition goes out directly; nothing held is told twice.
    r.notifier.chatStates('m1', [{ id: 'c2', seq: 3, status: 'blocked' }]);
    r.chatNote('c2', 'blocked');
    r.use(false);
    await r.notifier.idle();
    expect(
      r.sent
        .slice(4)
        .map((s) => [s.body.routingId, s.body.eventId])
        .sort(),
    ).toEqual([
      ['rt_ipad', 'chat.hub_1.m1.c2.blocked.3'],
      ['rt_phone', 'chat.hub_1.m1.c2.blocked.3'],
    ]);
    expect(r.devices.get(ipad.id)).toBeDefined();
  });

  test('a phone that never says it is hidden (an earlier release) is told nothing while its session is open, and what was held once it ends', async () => {
    const r = await rig();
    r.use(true);
    r.notifier.chatStates('m1', [{ id: 'c1', seq: 4, status: 'blocked' }]);
    r.chatNote('c1', 'blocked');
    await r.notifier.idle();
    expect(r.sent).toHaveLength(0);
    // Its last session ends (it went away, or the hub's probes ended it).
    r.advance(90_000);
    r.use(false);
    await r.notifier.idle();
    expect(ids(r)).toEqual(['chat.hub_1.m1.c1.blocked.4']);
  });

  test('without presence (a host that does not tell it), a phone in use is not told, and nothing is held', async () => {
    const r = await rig({ presence: false });
    r.state.inUse = [r.phone.id];
    r.chatNote('c1', 'blocked');
    await r.notifier.idle();
    r.state.inUse = [];
    r.notifier.presence(r.phone.id);
    await r.notifier.idle();
    expect(r.sent).toHaveLength(0);
  });

  test('a block answered or looked at, or a done turn seen, meanwhile is not told; one still as it was is', async () => {
    const r = await rig();
    r.use(true);
    r.notifier.chatStates('m1', [
      { id: 'c1', seq: 10, seen: 2, status: 'blocked' },
      { id: 'c2', seq: 20, seen: 2, status: 'blocked' },
      { id: 'c3', seq: 30, seen: 2, status: 'done' },
      { id: 'c4', seq: 40, seen: 2, status: 'done' },
      { id: 'c5', seq: 50, seen: 2, status: 'blocked' },
    ]);
    for (const c of ['c1', 'c2', 'c5']) r.chatNote(c, 'blocked');
    for (const c of ['c3', 'c4']) r.chatNote(c, 'done');
    for (const t of ['%1', '%2']) r.term(t, 'blocked');
    for (const t of ['%3', '%4']) r.term(t, 'done');
    await r.notifier.idle();
    expect(r.sent).toHaveLength(0);

    r.notifier.chatStates('m1', [
      // Answered: working again.
      { id: 'c1', seq: 11, seen: 2, status: 'working' },
      // Looked at (on the desktop, or the phone's own chat page), still waiting.
      { id: 'c2', seq: 20, seen: 21, status: 'blocked' },
      // Seen: no longer done.
      { id: 'c3', seq: 30, seen: 30, status: 'idle' },
    ]);
    r.term('%1', 'working'); // answered
    r.term('%3', 'idle'); // a client saw the ended turn
    r.use(false);
    await r.notifier.idle();
    expect(ids(r)).toEqual([
      'chat.hub_1.m1.c5.blocked.50',
      'chat.hub_1.m1.c4.done.40',
      expect.stringMatching(/^term\.hub_1\.m1\._2\.blocked\./),
      expect.stringMatching(/^term\.hub_1\.m1\._4\.done\./),
    ]);
  });

  test('a session keeps only its latest transition held, a phone at most 32, each for 10 minutes', async () => {
    const r = await rig();
    r.use(true);
    // A block, then the turn done: only the done turn is held.
    r.notifier.chatStates('m1', [{ id: 'c0', seq: 5, status: 'blocked' }]);
    r.chatNote('c0', 'blocked');
    r.notifier.chatStates('m1', [{ id: 'c0', seq: 6, status: 'done' }]);
    r.chatNote('c0', 'done');
    for (let i = 1; i <= 40; i++) r.term(`%${i}`, 'blocked');
    await r.notifier.idle();
    r.use(false);
    await r.notifier.idle();
    // The 32 latest: c0's turn and the first terminals dropped.
    expect(r.sent).toHaveLength(32);
    expect(ids(r)[0]).toMatch(/^term\.hub_1\.m1\._9\.blocked\./);
    expect(ids(r).at(-1)).toMatch(/^term\.hub_1\.m1\._40\.blocked\./);

    // Held past 10 minutes: no longer told.
    r.use(true);
    r.notifier.chatStates('m1', [{ id: 'c9', seq: 1, status: 'blocked' }]);
    r.chatNote('c9', 'blocked');
    await r.notifier.idle();
    r.advance(10 * 60_000);
    r.use(false);
    await r.notifier.idle();
    expect(r.sent).toHaveLength(32);

    // The latest of a session, when it alone was held.
    r.use(true);
    r.notifier.chatStates('m1', [{ id: 'c8', seq: 3, status: 'blocked' }]);
    r.chatNote('c8', 'blocked');
    r.notifier.chatStates('m1', [{ id: 'c8', seq: 4, status: 'done' }]);
    r.chatNote('c8', 'done');
    await r.notifier.idle();
    r.use(false);
    await r.notifier.idle();
    expect(ids(r).slice(32)).toEqual(['chat.hub_1.m1.c8.done.4']);
  });

  test('a phone back in use before what was held left keeps it held', async () => {
    const r = await rig();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    r.reply(async () => {
      started.resolve();
      await release.promise;
      return new Response('{}', { status: 202 });
    });
    const ipad = await r.addPhone('rt_ipad');
    r.use(true);
    r.notifier.chatStates('m1', [
      { id: 'c1', seq: 1, status: 'blocked' },
      { id: 'c2', seq: 2, status: 'blocked' },
    ]);
    r.chatNote('c1', 'blocked'); // to the iPad, in flight
    r.chatNote('c2', 'blocked'); // held for the phone, queued for the iPad
    await started.promise;
    // Hidden, and shown again before the queue reached what was held.
    r.use(false);
    r.use(true);
    release.resolve();
    await r.notifier.idle();
    expect(r.sent.map((s) => s.body.routingId)).toEqual(['rt_ipad', 'rt_ipad']);
    r.use(false);
    await r.notifier.idle();
    expect(
      r.sent
        .slice(2)
        .map((s) => [s.body.routingId, s.body.eventId])
        .sort(),
    ).toEqual([
      ['rt_phone', 'chat.hub_1.m1.c1.blocked.1'],
      ['rt_phone', 'chat.hub_1.m1.c2.blocked.2'],
    ]);
    expect(r.devices.get(ipad.id)).toBeDefined();
  });

  test('what was held is told only where the layout, the mutes and the grants still let it', async () => {
    const r = await rig({ layout: layoutOf() });
    r.use(true);
    r.notifier.chatStates('m1', [
      { id: 'c1', seq: 1, status: 'blocked' },
      { id: 'c2', seq: 2, status: 'blocked' },
    ]);
    r.chatNote('c1', 'blocked'); // in a pane of the first tab
    r.chatNote('c2', 'blocked'); // in the second tab
    r.term('%2', 'blocked'); // in the second tab
    r.term('%1', 'blocked'); // in the third tab
    await r.notifier.idle();
    expect(r.sent).toHaveLength(0);

    // The user mutes the second tab meanwhile.
    r.relayout(layoutOf({ mutedTab: true }));
    r.use(false);
    await r.notifier.idle();
    expect(ids(r)).toEqual(['chat.hub_1.m1.c1.blocked.1', expect.stringMatching(/^term\.hub_1\.m1\._1\.blocked\./)]);

    // The user loses the machine meanwhile: a block in no pane, told otherwise, is not.
    r.use(true);
    r.notifier.chatStates('m1', [{ id: 'c7', seq: 7, status: 'blocked' }]);
    r.chatNote('c7', 'blocked');
    await r.notifier.idle();
    r.access.setGrant({ subject: 'owner', tag: 'machine:m2', level: 'view' });
    r.access.deleteGrant('owner', '*');
    r.use(false);
    await r.notifier.idle();
    expect(r.sent).toHaveLength(2);

    // With the grant back, the same kind of block is told.
    r.access.setGrant({ subject: 'owner', tag: '*', level: 'view' });
    r.use(true);
    r.notifier.chatStates('m1', [{ id: 'c6', seq: 6, status: 'blocked' }]);
    r.chatNote('c6', 'blocked');
    await r.notifier.idle();
    r.use(false);
    await r.notifier.idle();
    expect(ids(r).slice(2)).toEqual(['chat.hub_1.m1.c6.blocked.6']);
  });
});

describe("HubPushNotifier and the machines' layouts", () => {
  const ids = (r: { sent: Sent[] }) => r.sent.map((s) => s.body.eventId);

  test('a block is told in an unmuted pane or in none, a done turn in an unmuted pane only, neither only in muted ones', async () => {
    const r = await rig({ layout: layoutOf({ mutedTab: true }) });
    const states = (base: number) =>
      r.notifier.chatStates(
        'm1',
        [1, 2, 3, 4].map((i) => ({ id: `c${i}`, seq: base + i })),
      );
    states(10);
    r.chatNote('c1', 'blocked'); // in a pane
    r.chatNote('c2', 'blocked'); // in a muted tab
    r.chatNote('c3', 'blocked'); // in a muted workspace
    r.chatNote('c4', 'blocked'); // in no pane: waits on the user, as the phone's Needs you lists it
    r.term('%1', 'blocked'); // in a pane
    r.term('%2', 'blocked'); // in a muted tab
    r.term('%3', 'blocked'); // in no pane
    await r.notifier.idle();
    expect(ids(r)).toEqual([
      'chat.hub_1.m1.c1.blocked.11',
      'chat.hub_1.m1.c4.blocked.14',
      expect.stringMatching(/^term\.hub_1\.m1\._1\.blocked\./),
      expect.stringMatching(/^term\.hub_1\.m1\._3\.blocked\./),
    ]);

    // The turns end: a done turn is told only in an unmuted pane.
    r.advance(1_000);
    states(20);
    for (const c of ['c1', 'c2', 'c3', 'c4']) r.chatNote(c, 'done');
    for (const t of ['%1', '%2', '%3']) r.term(t, 'done');
    await r.notifier.idle();
    expect(ids(r).slice(4)).toEqual(['chat.hub_1.m1.c1.done.21', expect.stringMatching(/^term\.hub_1\.m1\._1\.done\./)]);
    // Read once for all of them.
    expect(r.layout.reads).toBe(1);
    expect(r.logs).toEqual([]);
  });

  test('unmuted, a session is told of again at its next transition', async () => {
    const r = await rig({ layout: layoutOf({ mutedTab: true }) });
    r.notifier.chatStates('m1', [{ id: 'c2', seq: 3 }]);
    r.chatNote('c2', 'blocked');
    r.term('%2', 'blocked');
    await r.notifier.idle();
    expect(r.sent).toHaveLength(0);

    // The user unmutes the tab: the layout is read anew.
    r.relayout(layoutOf());
    r.advance(1_000);
    r.notifier.chatStates('m1', [{ id: 'c2', seq: 5 }]);
    r.chatNote('c2', 'done');
    // Blocked again within the re-alert throttle: the muted block was never told.
    r.term('%2', 'working');
    r.term('%2', 'blocked');
    await r.notifier.idle();
    expect(ids(r)).toEqual(['chat.hub_1.m1.c2.done.5', expect.stringMatching(/^term\.hub_1\.m1\._2\.blocked\./)]);
    expect(r.layout.reads).toBe(2);

    // Closing the pane: its done turns are no more told, its blocks still are.
    r.relayout({ version: 2, selected: 0, workspaces: [] });
    r.notifier.chatStates('m1', [{ id: 'c2', seq: 7 }]);
    r.chatNote('c2', 'done');
    r.notifier.chatStates('m1', [{ id: 'c2', seq: 8 }]);
    r.chatNote('c2', 'blocked');
    await r.notifier.idle();
    expect(ids(r).slice(2)).toEqual(['chat.hub_1.m1.c2.blocked.8']);
  });

  test('a layout that cannot be read, or of a shape this version does not know, is logged and the notification goes out', async () => {
    const r = await rig({ layout: layoutOf() });
    r.layout.fail = new Error('terminal core is not connected');
    r.notifier.chatStates('m1', [
      { id: 'c9', seq: 1 },
      { id: 'c8', seq: 2 },
    ]);
    r.chatNote('c9', 'blocked');
    r.chatNote('c8', 'done');
    await r.notifier.idle();
    expect(ids(r)).toEqual(['chat.hub_1.m1.c9.blocked.1', 'chat.hub_1.m1.c8.done.2']);
    expect(r.logs).toEqual([expect.stringContaining('machine m1: its layout cannot be read (terminal core is not connected)')]);

    r.layout.fail = null;
    r.relayout({ version: 9, grid: [[{ terminal: '%9' }]] });
    r.term('%9', 'blocked');
    r.term('%8', 'done');
    await r.notifier.idle();
    expect(r.sent).toHaveLength(4);
    expect(r.logs[1]).toContain('machine m1: its layout is of a shape this version does not read');
  });
});
