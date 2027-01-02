// Whether the phone shows its app, as its Hub hears it: the page hidden and
// shown again is told at once over the phone's session to a real Hub, which
// holds back the phone's lock-screen notifications while it is shown; a new
// session hears the page's state when it starts hidden; nothing is queued
// for a session to come; a Hub of an earlier release that refuses it is not
// asked again on that session, and a Hub that sends no notifications is not
// told. A page still running hidden that tells of a transition the Hub tells
// too shows one notification: both carry the same tag.
import { afterEach, describe, expect, it } from 'vitest';
import { AgentPushDeduplicator } from '../../../backend/shared/push/dedup.ts';
import { HubOpsLink, MobileOpsClient } from '../ops/index.ts';
import { followPresence, type PresencePage } from '../push/index.ts';
import { sessionNotificationTag } from '../push/localNotify.ts';
import { generateMobileDeviceKeyBundle } from '../storage/index.ts';
import { createFakeLink } from './fakeLink.ts';
import { hubRig as makeHubRig, type Cleanups } from './hubRig.ts';
import { nextTurn } from './screens.ts';

async function waitUntil(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!check()) {
    if (performance.now() > deadline) throw new Error('timed out waiting for condition');
    await nextTurn();
  }
}

const cleanups: Cleanups = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

/** A page whose visibility the test sets, telling its listeners as a browser does. */
function fakePage(): PresencePage & { show(visible: boolean): void } {
  const fns = new Set<() => void>();
  const page = {
    visibilityState: 'visible',
    addEventListener: (_type: 'visibilitychange', fn: () => void) => void fns.add(fn),
    removeEventListener: (_type: 'visibilitychange', fn: () => void) => void fns.delete(fn),
    show(visible: boolean) {
      page.visibilityState = visible ? 'visible' : 'hidden';
      for (const fn of [...fns]) fn();
    },
  };
  return page;
}

describe("the phone's presence on its Hub", () => {
  it('is told at once when the page is hidden and shown, and by a session that starts hidden; never queued for one to come', async () => {
    const rig = makeHubRig(cleanups);
    const keys = await generateMobileDeviceKeyBundle('acc_1');
    const device = rig.devices.register({ pubkey: keys.noisePublicKeyRaw, name: 'Phone', user: 'owner', deviceClass: 'mobile' });
    const ops = new MobileOpsClient();
    const page = fakePage();
    const stop = followPresence(ops, { page });
    cleanups.push(stop);

    const first = await rig.connect(keys);
    ops.attachLink(new HubOpsLink(first, { hubId: rig.identity.hubId }));
    // A session starts shown: a page shown tells nothing.
    expect(ops.inFlightCount).toBe(0);
    expect(rig.server.foregroundDeviceIds()).toEqual([device.id]);

    // Hidden: sent in the handler itself, before anything else runs.
    page.show(false);
    expect(ops.inFlightOf('control')).toBe(1);
    await waitUntil(() => rig.server.foregroundDeviceIds().length === 0);
    expect(rig.server.foregroundDeviceIds()).toEqual([]);
    expect(rig.server.onlineDeviceIds()).toEqual([device.id]);

    page.show(true);
    await waitUntil(() => rig.server.foregroundDeviceIds().includes(device.id));
    expect(rig.server.foregroundDeviceIds()).toEqual([device.id]);

    // The session drops; the page is hidden meanwhile: nothing waits for the next session.
    ops.detachLink('network lost');
    page.show(false);
    expect(ops.controlQueueStats.size).toBe(0);
    expect(ops.inFlightCount).toBe(0);

    // The next session starts hidden, and says so as it starts.
    const second = await rig.connect(keys);
    ops.attachLink(new HubOpsLink(second, { hubId: rig.identity.hubId }));
    expect(ops.inFlightOf('control')).toBe(1);
    await waitUntil(() => rig.server.foregroundDeviceIds().length === 0);
    expect(rig.server.foregroundDeviceIds()).toEqual([]);
    expect(rig.server.onlineDeviceIds()).toEqual([device.id]);

    // The server changes its state before the acknowledgement reaches the phone.
    await waitUntil(() => ops.inFlightCount === 0);
    // Stopped: nothing more is told.
    stop();
    page.show(true);
    expect(ops.inFlightCount).toBe(0);
  });

  it('is not asked again of a Hub that refuses it (an earlier release) until the next session, and not told a Hub without notifications', async () => {
    const ops = new MobileOpsClient();
    const page = fakePage();
    let wanted = true;
    cleanups.push(followPresence(ops, { page, wanted: () => wanted }));

    const old = createFakeLink();
    ops.attachLink(old.link);
    page.show(false);
    expect(old.sent.map((s) => [s.op, s.params])).toEqual([['push.presence', { foreground: false }]]);
    old.sent[0]!.refuse('push_unavailable');
    await waitUntil(() => ops.inFlightCount === 0);
    page.show(true);
    page.show(false);
    expect(old.sent).toHaveLength(1);
    // Nothing of it is kept as an action of unknown outcome.
    expect(ops.getUncertainActions()).toEqual([]);

    // A session lost while it was in flight: nothing kept, nothing sent again.
    const next = createFakeLink();
    ops.attachLink(next.link);
    expect(next.sent.map((s) => s.params)).toEqual([{ foreground: false }]);
    next.disconnect('network lost');
    await waitUntil(() => ops.inFlightCount === 0);
    expect(ops.getUncertainActions()).toEqual([]);

    // A Hub that sends this phone no notifications is told nothing.
    wanted = false;
    const quiet = createFakeLink();
    ops.attachLink(quiet.link);
    page.show(true);
    page.show(false);
    expect(quiet.sent).toEqual([]);
  });

  it('tags a local notification as the Hub tags its lock-screen notification of the same session', () => {
    const hub = new AgentPushDeduplicator();
    const base = { hubId: 'hub_1', machineId: 'm1', agent: 'claude', status: 'blocked' } as const;
    const chat = hub.evaluate({ ...base, source: 'chat', chatId: 'c7', seq: 3 });
    const term = hub.evaluate({ ...base, source: 'terminal', terminal: '%2' });
    expect(chat.shouldNotify && term.shouldNotify).toBe(true);
    if (!chat.shouldNotify || !term.shouldNotify) return;
    expect(sessionNotificationTag({ hubId: 'hub_1', source: 'chat', machineId: 'm1', chatId: 'c7' })).toBe(chat.tag);
    expect(sessionNotificationTag({ hubId: 'hub_1', source: 'terminal', machineId: 'm1', terminal: '%2' })).toBe(term.tag);
  });
});
