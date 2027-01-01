// Unit tests for PresenceArbitrator, HubPushNotifier's desktopHeld queue,
// Pages /ws presence wiring, and implicit desktop input renewal.
// Uses injectable virtual clock and fake timer scheduler (zero real timers).
import { describe, expect, test } from 'bun:test';
import { generateX25519KeyPair } from '#shared/proto/hublink/crypto.ts';
import { generateHpkeKeyPair } from '#shared/push/index.ts';
import { channelPair, type Message } from '../channel.ts';
import { Pages, type Page } from '../pages.ts';
import { memoryAudit, waitFor } from '../testing.ts';
import { PairedDevices } from './index.ts';
import {
  DEFAULT_ACTIVE_LEASE_MS,
  FOREGROUND_LEASE_MS,
  normalizeDesktopUser,
  normalizeMobilePushPolicy,
  PresenceArbitrator,
  type PresenceTimer,
} from './presence.ts';
import { DESKTOP_HELD_MAX_AGE_MS, HELD_TTL_MS, HubPushNotifier } from './push.ts';

const RELAY = { url: 'https://cloud.example.test/v1/push/relay', token: 'hub-token' };

interface Sent {
  readonly routingId: string;
  readonly eventId: string;
}

/** Deterministic virtual clock + timer scheduler for PresenceArbitrator tests. */
function fakeClock(start = 1_700_000_000_000) {
  let now = start;
  let nextId = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const setTimer: PresenceTimer = (fn, ms) => {
    const id = ++nextId;
    timers.set(id, { at: now + Math.max(0, ms), fn });
    return () => {
      timers.delete(id);
    };
  };
  const advance = (ms: number) => {
    const target = now + ms;
    while (true) {
      let earliestId: number | undefined;
      let earliestAt = Infinity;
      for (const [id, t] of timers) {
        if (t.at <= target && t.at < earliestAt) {
          earliestAt = t.at;
          earliestId = id;
        }
      }
      if (earliestId === undefined) break;
      const t = timers.get(earliestId)!;
      timers.delete(earliestId);
      now = t.at;
      t.fn();
    }
    now = target;
  };
  return {
    now: () => now,
    setTimer,
    advance,
    pendingTimers: () => timers.size,
  };
}

async function createRig(opts: { users?: string[] } = {}) {
  const clock = fakeClock();
  const users = opts.users ?? ['owner'];
  const devices = new PairedDevices({ now: clock.now });
  const phones = new Map<string, ReturnType<PairedDevices['register']>>();
  for (const user of users) {
    const keys = await generateHpkeKeyPair();
    const phone = devices.register({
      pubkey: Buffer.from(generateX25519KeyPair().publicKey).toString('hex'),
      name: `${user}-phone`,
      user,
      deviceClass: 'mobile',
    });
    devices.setPushKey(phone.id, keys.publicKeyB64Url);
    devices.setPushRoute(phone.id, `rt_${user}`);
    phones.set(user, phone);
  }
  const presence = new PresenceArbitrator({
    activeLeaseMs: DEFAULT_ACTIVE_LEASE_MS,
    now: clock.now,
    setTimer: clock.setTimer,
  });
  const sent: Sent[] = [];
  const notifier = new HubPushNotifier({
    hubId: 'hub_1',
    hubName: () => 'studio',
    devices,
    relay: () => RELAY,
    inUse: () => [],
    presence,
    machineLabel: () => 'GPU Box',
    logger: () => {},
    now: clock.now,
    fetchImpl: async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as Sent;
      sent.push({ routingId: body.routingId, eventId: body.eventId });
      return new Response(JSON.stringify({ accepted: true }), { status: 202 });
    },
  });
  const chatNote = (chat: string, status: string, seq?: number, seen?: number) => {
    if (seq !== undefined) notifier.chatStates('m1', [{ id: chat, seq, ...(seen !== undefined ? { seen } : {}), status }]);
    notifier.agent({
      m: 'm1',
      data: { agent: 'claude', agent_status: status, chat, display_agent: 'Claude Code', terminal: '', title: 't' },
    });
  };
  const termNote = (terminal: string, status: string) => {
    notifier.agent({ m: 'm1', data: { agent: 'codex', agent_status: status, display_agent: 'codex', terminal, title: 'zsh' } });
  };
  return { clock, devices, phones, presence, notifier, sent, chatNote, termNote };
}

describe('PresenceArbitrator helpers', () => {
  test('normalizes built-in desktop to owner and isolates remote users', () => {
    expect(normalizeDesktopUser('desktop', undefined)).toBe('owner');
    expect(normalizeDesktopUser('local', undefined)).toBe('owner');
    expect(normalizeDesktopUser('desktop', '')).toBe('owner');
    expect(normalizeDesktopUser('remote', 'alice')).toBe('alice');
    expect(normalizeDesktopUser('remote', undefined)).toBeUndefined();
    expect(normalizeDesktopUser('remote', '   ')).toBeUndefined();
  });

  test('normalizes UI setting and wire MobilePushPolicy strings', () => {
    expect(normalizeMobilePushPolicy('suppress_active')).toBe('suppress_when_desktop_active');
    expect(normalizeMobilePushPolicy('suppress_when_desktop_active')).toBe('suppress_when_desktop_active');
    expect(normalizeMobilePushPolicy('suppress_open')).toBe('never_when_desktop_open');
    expect(normalizeMobilePushPolicy('never_when_desktop_open')).toBe('never_when_desktop_open');
    expect(normalizeMobilePushPolicy('always')).toBe('always');
    expect(normalizeMobilePushPolicy('bogus')).toBeUndefined();
  });
});

describe('PresenceArbitrator & HubPushNotifier', () => {
  test('1. built-in desktop (user: undefined) suppresses owner phone; multi-user hub strictly isolates Alice vs Bob', async () => {
    const r = await createRig({ users: ['owner', 'alice', 'bob'] });
    try {
      const ownerPhone = r.phones.get('owner')!;
      const alicePhone = r.phones.get('alice')!;
      const bobPhone = r.phones.get('bob')!;

      // Built-in stdio desktop has user: undefined -> normalized to 'owner'.
      r.presence.reportDesktop({
        sessionId: 'local-main',
        client: 'desktop',
        user: undefined,
        deviceClass: 'desktop',
        idleMs: 0,
        focused: true,
      });
      expect(r.presence.decideMobilePush(ownerPhone)).toBe('hold_desktop_active');
      expect(r.presence.decideMobilePush(alicePhone)).toBe('deliver_now');
      expect(r.presence.decideMobilePush(bobPhone)).toBe('deliver_now');

      // Anonymous remote session (no user) never suppresses anyone.
      r.presence.reportDesktop({
        sessionId: 'anon-remote',
        client: 'remote',
        user: undefined,
        idleMs: 0,
        focused: true,
      });
      // Mobile deviceClass never counts as desktop presence.
      r.presence.reportDesktop({
        sessionId: 'bob-phone-ws',
        client: 'remote',
        user: 'bob',
        deviceClass: 'mobile',
        idleMs: 0,
        focused: true,
      });
      expect(r.presence.decideMobilePush(bobPhone)).toBe('deliver_now');

      // Alice is active on her paired remote desktop: suppresses Alice's phone only, never Bob's.
      r.presence.reportDesktop({
        sessionId: 'alice-laptop',
        client: 'remote',
        user: 'alice',
        deviceClass: 'desktop',
        idleMs: 500,
        focused: true,
      });
      expect(r.presence.decideMobilePush(alicePhone)).toBe('hold_desktop_active');
      expect(r.presence.decideMobilePush(bobPhone)).toBe('deliver_now');

      r.chatNote('c1', 'blocked', 1, 0);
      await r.notifier.idle();
      // Only Bob receives the push; Owner and Alice are held while active at desktop.
      expect(r.sent).toEqual([{ routingId: 'rt_bob', eventId: 'chat.hub_1.m1.c1.blocked.1' }]);
    } finally {
      r.notifier.close();
      r.presence.close();
    }
  });

  test('2. active desktop holds blocked alerts; read on desktop drops them; a long idle or screenLocked flushes unread alerts', async () => {
    const r = await createRig();
    try {
      r.presence.reportDesktop({
        sessionId: 'main',
        client: 'desktop',
        idleMs: 0,
        focused: true,
      });

      // Two blocked chats and two blocked terminals arrive while active at desktop.
      r.chatNote('c_read', 'blocked', 10, 0);
      r.chatNote('c_unread', 'blocked', 20, 0);
      r.termNote('%handled', 'blocked');
      r.termNote('%unhandled', 'blocked');
      await r.notifier.idle();
      expect(r.sent).toEqual([]);

      // User reads c_read and handles %handled on desktop while still active.
      r.clock.advance(20_000);
      r.notifier.chatStates('m1', [{ id: 'c_read', seq: 10, seen: 10, status: 'blocked' }]);
      r.termNote('%handled', 'working');

      // The app is in front: reading it without input still counts as being there.
      r.clock.advance(FOREGROUND_LEASE_MS - 21_000);
      await r.notifier.idle();
      expect(r.sent).toEqual([]);

      // The lease expires -> only unhandled items flush to phone.
      r.clock.advance(1_000);
      await r.notifier.idle();
      expect(r.sent.map((s) => s.eventId)).toEqual([
        'chat.hub_1.m1.c_unread.blocked.20',
        expect.stringMatching(/^term\.hub_1\.m1\._unhandled\.blocked\./),
      ]);

      // Now verify screenLocked: true flushes IMMEDIATELY without waiting 90s.
      r.presence.reportDesktop({
        sessionId: 'main',
        client: 'desktop',
        idleMs: 0,
        focused: true,
        screenLocked: false,
      });
      r.chatNote('c_lock', 'blocked', 30, 0);
      await r.notifier.idle();
      expect(r.sent).toHaveLength(2);

      // Only 2 seconds later, OS locks the screen -> immediate flush!
      r.clock.advance(2_000);
      r.presence.reportDesktop({
        sessionId: 'main',
        client: 'desktop',
        idleMs: 0,
        focused: false,
        screenLocked: true,
      });
      await r.notifier.idle();
      expect(r.sent).toHaveLength(3);
      expect(r.sent[2]!.eventId).toBe('chat.hub_1.m1.c_lock.blocked.30');
    } finally {
      r.notifier.close();
      r.presence.close();
    }
  });

  test('3. using the app drops what waits; input elsewhere only puts it off; the next block is told again', async () => {
    const r = await createRig({ users: ['owner', 'alice'] });
    const report = (o: Partial<Parameters<typeof r.presence.reportDesktop>[0]> = {}) =>
      r.presence.reportDesktop({ sessionId: 'main', client: 'desktop', idleMs: 0, focused: true, ...o });
    const owner = () => r.sent.filter((s) => s.routingId === 'rt_owner').map((s) => s.eventId);
    try {
      report();
      r.presence.reportDesktop({ sessionId: 'alice', client: 'remote', user: 'alice', idleMs: 0, focused: true });
      r.clock.advance(1000);
      r.chatNote('c1', 'blocked', 1, 0);
      await r.notifier.idle();

      // A poll that tells of the input before the block, and input in another
      // app, drop nothing.
      r.clock.advance(1000);
      report({ idleMs: 2000 });
      report({ focused: false });
      r.clock.advance(DEFAULT_ACTIVE_LEASE_MS - 1);
      await r.notifier.idle();
      expect(r.sent).toEqual([]);
      r.clock.advance(1);
      await r.notifier.idle();
      expect(owner()).toEqual(['chat.hub_1.m1.c1.blocked.1']);

      // Used after the block: dropped for this user, whatever becomes of the desktop.
      report();
      r.clock.advance(1000);
      r.chatNote('c2', 'blocked', 1, 0);
      await r.notifier.idle();
      r.clock.advance(1000);
      report();
      report({ focused: false, screenLocked: true });
      await r.notifier.idle();
      expect(owner()).toHaveLength(1);
      // Alice did not touch hers since: she is told of both.
      r.clock.advance(FOREGROUND_LEASE_MS);
      await r.notifier.idle();
      expect(r.sent.filter((s) => s.routingId === 'rt_alice').map((s) => s.eventId)).toEqual([
        'chat.hub_1.m1.c1.blocked.1',
        'chat.hub_1.m1.c2.blocked.1',
      ]);

      // Dropped is looked at: c2's next block is told, not throttled.
      r.chatNote('c2', 'blocked', 2, 0);
      await r.notifier.idle();
      expect(owner()).toEqual(['chat.hub_1.m1.c1.blocked.1', 'chat.hub_1.m1.c2.blocked.2']);

      // Typing in a terminal is using the app.
      report();
      r.clock.advance(1000);
      r.chatNote('c3', 'done', 1, 0);
      await r.notifier.idle();
      r.clock.advance(1000);
      r.presence.touchImplicitDesktopInput({ client: 'desktop', sessionId: 'term' });
      r.clock.advance(FOREGROUND_LEASE_MS);
      await r.notifier.idle();
      expect(owner()).toHaveLength(2);
    } finally {
      r.notifier.close();
      r.presence.close();
    }
  });

  test('3b. what waits longer than a day is not told', async () => {
    const r = await createRig();
    const elsewhere = () => r.presence.reportDesktop({ sessionId: 'main', client: 'desktop', idleMs: 0, focused: false });
    try {
      elsewhere();
      r.chatNote('c_stale', 'blocked', 1, 0);
      await r.notifier.idle();
      for (let i = 0; i <= DESKTOP_HELD_MAX_AGE_MS / 60_000; i++) {
        r.clock.advance(60_000);
        elsewhere();
      }
      r.presence.reportDesktop({ sessionId: 'main', client: 'desktop', idleMs: 0, focused: false, screenLocked: true });
      await r.notifier.idle();
      expect(r.sent).toEqual([]);
    } finally {
      r.notifier.close();
      r.presence.close();
    }
  });

  test('4. never_when_desktop_open drops without deferred flush; always delivers immediately; policy switch takes effect live', async () => {
    const r = await createRig();
    try {
      // Policy: never_when_desktop_open
      r.presence.reportDesktop({
        sessionId: 'main',
        client: 'desktop',
        idleMs: 0,
        focused: true,
        mobilePolicy: 'never_when_desktop_open',
      });
      r.chatNote('c_drop', 'blocked', 1, 0);
      await r.notifier.idle();
      expect(r.sent).toEqual([]);

      // Even after 90s idle, screen lock, AND disconnecting desktop -> dropped item is NEVER flushed.
      r.clock.advance(DEFAULT_ACTIVE_LEASE_MS);
      r.presence.reportDesktop({
        sessionId: 'main',
        client: 'desktop',
        idleMs: DEFAULT_ACTIVE_LEASE_MS,
        focused: false,
        screenLocked: true,
        mobilePolicy: 'never_when_desktop_open',
      });
      r.presence.removeDesktopSession('main');
      await r.notifier.idle();
      expect(r.sent).toEqual([]);

      // Once desktop is closed, new alerts deliver normally.
      r.chatNote('c_after_close', 'blocked', 2, 0);
      await r.notifier.idle();
      expect(r.sent.map((s) => s.eventId)).toEqual(['chat.hub_1.m1.c_after_close.blocked.2']);

      // Policy: always -> delivers immediately even while desktop is active and focused.
      r.presence.reportDesktop({
        sessionId: 'main',
        client: 'desktop',
        idleMs: 0,
        focused: true,
        mobilePolicy: 'always',
      });
      r.chatNote('c_always', 'blocked', 3, 0);
      await r.notifier.idle();
      expect(r.sent.map((s) => s.eventId)).toEqual(['chat.hub_1.m1.c_after_close.blocked.2', 'chat.hub_1.m1.c_always.blocked.3']);

      // Switching mid-session from suppress_when_desktop_active -> always flushes held items immediately.
      r.presence.reportDesktop({
        sessionId: 'main',
        client: 'desktop',
        idleMs: 0,
        focused: true,
        mobilePolicy: 'suppress_when_desktop_active',
      });
      r.chatNote('c_switch', 'blocked', 4, 0);
      await r.notifier.idle();
      expect(r.sent).toHaveLength(2);

      r.presence.reportDesktop({
        sessionId: 'main',
        client: 'desktop',
        idleMs: 0,
        focused: true,
        mobilePolicy: 'always',
      });
      await r.notifier.idle();
      expect(r.sent).toHaveLength(3);
      expect(r.sent[2]!.eventId).toBe('chat.hub_1.m1.c_switch.blocked.4');
    } finally {
      r.notifier.close();
      r.presence.close();
    }
  });

  test('5. mobile foreground hold still enforces 10-minute HELD_TTL_MS', async () => {
    const r = await createRig();
    try {
      const phone = r.phones.get('owner')!;
      // Phone in foreground (no desktop open).
      r.presence.reportMobileForeground(phone.id, true);
      expect(r.presence.decideMobilePush(phone)).toBe('hold_mobile_foreground');
      r.chatNote('c_fg_ok', 'blocked', 1, 0);
      await r.notifier.idle();
      expect(r.sent).toEqual([]);

      // Hidden after 5 minutes (< 10m TTL): delivered.
      r.clock.advance(5 * 60_000);
      r.presence.reportMobileForeground(phone.id, false);
      await r.notifier.idle();
      expect(r.sent.map((s) => s.eventId)).toEqual(['chat.hub_1.m1.c_fg_ok.blocked.1']);

      // Held past 10-minute HELD_TTL_MS: expired, NOT delivered.
      r.presence.reportMobileForeground(phone.id, true);
      r.chatNote('c_fg_expired', 'blocked', 2, 0);
      await r.notifier.idle();
      r.clock.advance(HELD_TTL_MS);
      r.presence.reportMobileForeground(phone.id, false);
      await r.notifier.idle();
      expect(r.sent).toHaveLength(1);
    } finally {
      r.notifier.close();
      r.presence.close();
    }
  });

  test('6. implicit desktop input renews 90s lease; same-deviceId lock locks sibling channels without affecting other computers', async () => {
    const r = await createRig();
    try {
      const phone = r.phones.get('owner')!;

      // Implicit terminal/chat input without any /ws page suppresses mobile push for 90s.
      r.presence.touchImplicitDesktopInput({ client: 'desktop', deviceClass: 'desktop' });
      expect(r.presence.decideMobilePush(phone)).toBe('hold_desktop_active');
      r.chatNote('c_imp', 'blocked', 1, 0);
      await r.notifier.idle();
      expect(r.sent).toEqual([]);

      // Mobile implicit input is ignored.
      r.clock.advance(DEFAULT_ACTIVE_LEASE_MS);
      r.presence.touchImplicitDesktopInput({ client: 'remote', user: 'owner', deviceClass: 'mobile' });
      await r.notifier.idle();
      expect(r.sent.map((s) => s.eventId)).toEqual(['chat.hub_1.m1.c_imp.blocked.1']);

      // Two sessions on the same paired device (e.g. main window + background notification /ws):
      // locking one immediately locks both; a separate computer stays active.
      r.presence.reportDesktop({
        sessionId: 'mac-win',
        client: 'remote',
        user: 'owner',
        deviceClass: 'desktop',
        deviceId: 'dev_mac',
        idleMs: 0,
        focused: true,
      });
      r.presence.reportDesktop({
        sessionId: 'mac-bg',
        client: 'remote',
        user: 'owner',
        deviceClass: 'desktop',
        deviceId: 'dev_mac',
        idleMs: 0,
        focused: false,
      });
      r.presence.reportDesktop({
        sessionId: 'linux-win',
        client: 'remote',
        user: 'owner',
        deviceClass: 'desktop',
        deviceId: 'dev_linux',
        idleMs: 0,
        focused: true,
      });
      // Locking Mac does NOT unlock Linux workstation.
      r.presence.reportDesktop({
        sessionId: 'mac-bg',
        client: 'remote',
        user: 'owner',
        deviceClass: 'desktop',
        deviceId: 'dev_mac',
        idleMs: 0,
        focused: false,
        screenLocked: true,
      });
      expect(r.presence.decideMobilePush(phone)).toBe('hold_desktop_active');

      // Remove Linux workstation -> Mac's both sessions were locked together -> deliver_now immediately!
      r.presence.removeDesktopSession('linux-win');
      expect(r.presence.decideMobilePush(phone)).toBe('deliver_now');
    } finally {
      r.notifier.close();
      r.presence.close();
    }
  });

  test('7. Pages /ws active messages feed PresenceArbitrator and unify soundPage()', async () => {
    const clock = fakeClock();
    const presence = new PresenceArbitrator({ now: clock.now, setTimer: clock.setTimer });
    const pages = new Pages({ logger: () => {}, audit: memoryAudit().audit, presence });
    const inactiveUsers: string[] = [];
    presence.onDesktopInactive((u) => inactiveUsers.push(u));

    const connectPage = (info: Parameters<Pages['connect']>[1]) => {
      const { a, b } = channelPair();
      let page: Page | undefined;
      pages.onOpen((p) => {
        page ??= p;
      });
      a.adopt((ch) => pages.connect(ch, info));
      b.adopt(() => ({ message: (_m: Message) => {} }));
      return { send: (m: object) => b.send(JSON.stringify(m)), close: () => b.close(), page: () => page! };
    };

    const desk = connectPage({ client: 'desktop', who: {}, deviceClass: 'desktop' });
    const mobile = connectPage({ client: 'remote', who: { user: 'owner' }, deviceClass: 'mobile' });

    desk.send({ t: 'active', idle: 0, focused: true, screenLocked: false, mobilePolicy: 'suppress_when_desktop_active' });
    mobile.send({ t: 'active', idle: 0, focused: true });

    const ownerPhone = {
      id: 'p1',
      pubkey: 'a'.repeat(64),
      name: 'iPhone',
      user: 'owner',
      deviceClass: 'mobile' as const,
      createdAt: 0,
      lastSeen: 0,
    };
    await waitFor('desktop active reported via /ws', () => presence.decideMobilePush(ownerPhone) === 'hold_desktop_active');
    expect(pages.soundPage()?.id).toBe(desk.page().id);

    // Lock screen via /ws active message immediately triggers inactivity.
    desk.send({ t: 'active', idle: 0, focused: false, screenLocked: true, mobilePolicy: 'suppress_when_desktop_active' });
    await waitFor('desktop inactive after lock-screen', () => inactiveUsers.includes('owner'));
    expect(presence.decideMobilePush(ownerPhone)).toBe('deliver_now');

    // Unlock then disconnect /ws removes session cleanly.
    desk.send({ t: 'active', idle: 0, focused: true, screenLocked: false, mobilePolicy: 'never_when_desktop_open' });
    await waitFor('policy updated to never_when_desktop_open', () => presence.decideMobilePush(ownerPhone) === 'drop_desktop_open');
    desk.close();
    await waitFor('desktop session removed on ws close', () => presence.decideMobilePush(ownerPhone) === 'deliver_now');
    mobile.close();
    presence.close();
  });

  test('8. implicit desktop input is scoped per device/connection: last desktop disconnect clears suppression and cross-device lock preserves other device activity', async () => {
    const r = await createRig();
    try {
      const phone = r.phones.get('owner')!;
      const inactiveUsers: string[] = [];
      r.presence.onDesktopInactive((u) => inactiveUsers.push(u));

      // (a) Single desktop open + implicit terminal/chat input on same computer ->
      // disconnecting that last desktop immediately ends mobile suppression (does NOT linger 90s).
      r.presence.reportDesktop({
        sessionId: 'desk-1',
        client: 'desktop',
        deviceClass: 'desktop',
        idleMs: 0,
        focused: true,
      });
      r.presence.touchImplicitDesktopInput({
        client: 'desktop',
        deviceClass: 'desktop',
        sessionId: 'term-desk-1',
      });
      expect(r.presence.decideMobilePush(phone)).toBe('hold_desktop_active');

      r.presence.removeDesktopSession('desk-1');
      expect(r.presence.decideMobilePush(phone)).toBe('deliver_now');
      expect(inactiveUsers).toContain('owner');

      // (b) Cross-device screen lock: Linux has implicit input (deviceId: dev_linux) while Mac (deviceId: dev_mac) locks.
      // Locking Mac MUST NOT wipe Linux's implicit input; only locking/disconnecting Linux ends suppression.
      r.presence.reportDesktop({
        sessionId: 'mac-win',
        client: 'remote',
        user: 'owner',
        deviceClass: 'desktop',
        deviceId: 'dev_mac',
        idleMs: 0,
        focused: false,
      });
      r.presence.touchImplicitDesktopInput({
        client: 'remote',
        user: 'owner',
        deviceClass: 'desktop',
        deviceId: 'dev_linux',
        sessionId: 'term-linux-1',
      });
      expect(r.presence.decideMobilePush(phone)).toBe('hold_desktop_active');

      // Mac locks its screen -> Linux's implicit input remains active!
      r.presence.reportDesktop({
        sessionId: 'mac-win',
        client: 'remote',
        user: 'owner',
        deviceClass: 'desktop',
        deviceId: 'dev_mac',
        idleMs: 0,
        focused: false,
        screenLocked: true,
      });
      expect(r.presence.decideMobilePush(phone)).toBe('hold_desktop_active');

      // Closing the standalone Linux terminal connection immediately releases suppression.
      r.presence.removeDesktopSession('term-linux-1');
      expect(r.presence.decideMobilePush(phone)).toBe('deliver_now');
    } finally {
      r.notifier.close();
      r.presence.close();
    }
  });
});
