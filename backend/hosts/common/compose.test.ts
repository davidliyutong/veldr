// What both hosts compose: which machines a run connects, and the phones'
// notifications of the machines' agents, with the terminal agents the hub
// observes for them.
import { describe, expect, test } from 'bun:test';
import { discard } from '#shared/lib/log.ts';
import { generateX25519KeyPair } from '#shared/proto/hublink/crypto.ts';
import { generateHpkeKeyPair } from '#shared/push/index.ts';
import { Access } from '#kernel/access/index.ts';
import { PairedDevices } from '#kernel/devices/index.ts';
import { Machines } from '#kernel/machines/manager.ts';
import { Registry } from '#kernel/machines/registry.ts';
import type { Spec } from '#kernel/machines/spec.ts';
import { testHub, waitFor } from '#kernel/testing.ts';
import { hubModules } from '#kernel/config/registry.ts';
import type { FeatureDef } from '#kernel/feature.ts';
import { payloads as payloadsOf } from '#kernel/payloads.ts';
import { rig } from '#features/terminals/testing.ts';
import { hubFeatures, phoneNotifications, selectSpecs } from '#hosts/common/compose.ts';

describe('selectSpecs', () => {
  const ssh = (id: string, label = id, target = id): Spec => ({ id, label, kind: 'ssh', target, enabled: true });
  const specs: Spec[] = [
    { id: 'local', label: 'Mac (local)', kind: 'local', enabled: true },
    ssh('a1', 'GPU', 'me@gpu'),
    ssh('b2', 'box', 'box'),
    ssh('x@y'),
  ];
  const ids = (l: Spec[]) => l.map((s) => s.id);

  test('every machine by default', () => {
    expect(ids(selectSpecs(specs, false, [], []))).toEqual(['local', 'a1', 'b2', 'x@y']);
  });

  test('local machine only keeps the local machine and the --ssh ones of this run', () => {
    expect(ids(selectSpecs(specs, true, [], []))).toEqual(['local']);
    expect(ids(selectSpecs(specs, true, ['x@y'], []))).toEqual(['local', 'x@y']);
  });

  test('--machine selects by id, label or target', () => {
    expect(ids(selectSpecs(specs, false, [], ['a1']))).toEqual(['a1']);
    expect(ids(selectSpecs(specs, false, [], ['box', 'me@gpu']))).toEqual(['a1', 'b2']);
    expect(ids(selectSpecs(specs, false, [], ['Mac (local)']))).toEqual(['local']);
  });
});

describe('phoneNotifications', () => {
  test("a chat note of a machine's agents reaches the relay, named by the chat state told before it", async () => {
    const devices = new PairedDevices();
    const phone = devices.register({
      pubkey: Buffer.from(generateX25519KeyPair().publicKey).toString('hex'),
      name: 'iPhone',
      deviceClass: 'mobile',
    });
    devices.setPushKey(phone.id, (await generateHpkeKeyPair()).publicKeyB64Url);
    devices.setPushRoute(phone.id, 'rt_1');
    const machines = new Machines({
      specs: [{ id: 'm1', label: 'GPU Box', kind: 'ssh', target: 'gpu', enabled: true }],
      registry: Registry.memory(),
      logger: discard,
      dial: () => Promise.reject(new Error('offline')),
    });
    let statesListener: ((m: string, states: readonly { id: string; seq: number }[]) => void) | undefined;
    const sent: Array<{ eventId: string }> = [];
    const stop = phoneNotifications({
      hubId: 'hub_1',
      hubName: () => 'studio',
      devices,
      access: new Access(),
      relay: () => ({ url: 'https://cloud.example.test/v1/push/relay', token: 't' }),
      inUse: () => [],
      machines,
      chat: {
        onStates: (fn) => {
          statesListener = fn as typeof statesListener;
          return () => (statesListener = undefined);
        },
      },
      logger: discard,
      fetchImpl: async (_url, init) => {
        sent.push(JSON.parse(String(init?.body)) as { eventId: string });
        return new Response('{}', { status: 202 });
      },
    });
    try {
      statesListener!('m1', [{ id: 'c1', seq: 4 }]);
      machines.publishAgent({
        m: 'm1',
        data: { agent: 'claude', agent_status: 'blocked', chat: 'c1', display_agent: 'Claude Code', terminal: '', title: 't' },
      });
      await waitFor('notification sent', () => sent.length > 0);
      expect(sent.map((s) => s.eventId)).toEqual(['chat.hub_1.m1.c1.blocked.4']);
    } finally {
      stop();
    }
    expect(statesListener).toBeUndefined();
  });

  test("no chat only in a muted workspace of the machine's layout, read from its terminal core until the layout changes", async () => {
    const devices = new PairedDevices();
    const phone = devices.register({
      pubkey: Buffer.from(generateX25519KeyPair().publicKey).toString('hex'),
      name: 'iPhone',
      deviceClass: 'mobile',
    });
    devices.setPushKey(phone.id, (await generateHpkeKeyPair()).publicKeyB64Url);
    devices.setPushRoute(phone.id, 'rt_1');
    const machines = new Machines({
      specs: [{ id: 'm1', label: 'GPU Box', kind: 'ssh', target: 'gpu', enabled: true }],
      registry: Registry.memory(),
      logger: discard,
      dial: () => Promise.reject(new Error('offline')),
    });
    const pane = (chat: string) => ({ view: { id: `v_${chat}`, plugin: 'chat', kind: 'chat', chat } });
    const layout = (muted: boolean) => ({
      version: 2,
      selected: 0,
      workspaces: [
        { id: 'w1', name: '', cwd: '', selected: 0, tabs: [{ root: pane('c1'), focused: 'view:v_c1' }] },
        { id: 'w2', name: '', cwd: '', selected: 0, ...(muted ? { muted: true } : {}), tabs: [{ root: pane('c2'), focused: 'view:v_c2' }] },
      ],
    });
    let value: unknown = layout(true);
    const reads: string[] = [];
    let docListener: ((m: string, name?: string) => void) | undefined;
    let statesListener: ((m: string, states: readonly { id: string; seq: number }[]) => void) | undefined;
    const sent: string[] = [];
    const stop = phoneNotifications({
      hubId: 'hub_1',
      hubName: () => 'studio',
      devices,
      access: new Access(),
      relay: () => ({ url: 'https://cloud.example.test/v1/push/relay', token: 't' }),
      inUse: () => [],
      machines,
      chat: {
        onStates: (fn) => {
          statesListener = fn as typeof statesListener;
          return () => (statesListener = undefined);
        },
      },
      terminals: {
        readDoc: async (m, name) => {
          reads.push(`${m}/${name}`);
          return { doc: { name, version: reads.length, value }, watched: true };
        },
        onDocChange: (fn) => {
          docListener = fn;
          return () => (docListener = undefined);
        },
      },
      logger: discard,
      now: () => 1_700_000_000_000,
      fetchImpl: async (_url, init) => {
        sent.push((JSON.parse(String(init?.body)) as { eventId: string }).eventId);
        return new Response('{}', { status: 202 });
      },
    });
    const note = (chat: string, seq: number, status: string) => {
      statesListener!('m1', [{ id: chat, seq }]);
      machines.publishAgent({ m: 'm1', data: { agent: 'claude', agent_status: status, chat, display_agent: 'Claude Code', terminal: '' } });
    };
    // The notifications leave in order: once the last is sent, those before it were decided.
    const sentUntil = async (n: number) => {
      await waitFor(`${n} notifications`, () => sent.length >= n);
      return sent;
    };
    try {
      note('c2', 5, 'blocked');
      note('c1', 4, 'blocked');
      expect(await sentUntil(1)).toEqual(['chat.hub_1.m1.c1.blocked.4']);
      expect(reads).toEqual(['m1/layout']);

      // Another document changes: the layout read stands.
      value = layout(false);
      docListener!('m1', 'other');
      note('c2', 6, 'blocked');
      note('c1', 8, 'done');
      expect(await sentUntil(2)).toEqual(['chat.hub_1.m1.c1.blocked.4', 'chat.hub_1.m1.c1.done.8']);
      // The layout changes (the workspace is unmuted): read anew.
      docListener!('m1', 'layout');
      note('c2', 9, 'blocked');
      expect((await sentUntil(3)).at(-1)).toBe('chat.hub_1.m1.c2.blocked.9');
      expect(reads).toEqual(['m1/layout', 'm1/layout']);
    } finally {
      stop();
    }
    expect(docListener).toBeUndefined();
  });

  // A phone's lock-screen notifications need a terminal agent detected while
  // no client follows its machine: the hub observes the machine itself while
  // the phone's push target is enabled, and lets it go when it is not; its
  // connection's end tells nobody that the agent left.
  test('a terminal agent no client follows reaches the phone, observed while its target is enabled', async () => {
    const r = await rig({
      options: { timing: { idleMs: 5 } },
      sim: (s) => (s.onDetect = () => [{ terminal: 't1', agent: 'claude', status: 'working' }]),
    });
    const devices = new PairedDevices();
    const phone = devices.register({
      pubkey: Buffer.from(generateX25519KeyPair().publicKey).toString('hex'),
      name: 'iPhone',
      deviceClass: 'mobile',
    });
    devices.setPushKey(phone.id, (await generateHpkeKeyPair()).publicKeyB64Url);
    const sent: string[] = [];
    const stop = phoneNotifications({
      hubId: 'hub_1',
      hubName: () => 'studio',
      devices,
      access: new Access(),
      relay: () => ({ url: 'https://cloud.example.test/v1/push/relay', token: 't' }),
      inUse: () => [],
      online: () => [],
      machines: r.machines,
      terminals: r.feature,
      logger: discard,
      fetchImpl: async (_url, init) => {
        sent.push((JSON.parse(String(init?.body)) as { eventId: string }).eventId);
        return new Response('{}', { status: 202 });
      },
    });
    try {
      // No target: the machine is not followed.
      await new Promise((r) => setTimeout(r, 0));
      expect(r.feature.existing('x')).toBeUndefined();
      devices.setPushRoute(phone.id, 'rt_1');
      await waitFor('the detect stream', () => r.sim.openDetects().length === 1);
      // The hub asked whether a core runs, and started none.
      expect(r.sim.actions).toEqual(['status']);
      r.sim.openDetects()[0].send({ terminal: 't1', agent: 'claude', status: 'blocked' });
      await waitFor('the notification', () => sent.length === 1);
      expect(r.ws).toEqual([
        expect.objectContaining({ agent: 'claude', agent_status: 'working' }),
        expect.objectContaining({ agent: 'claude', agent_status: 'blocked' }),
      ]);

      // The phone turns notifications off: the machine is let go, its
      // connection closes, and nobody is told that the agent left.
      devices.setPushRoute(phone.id, null);
      await waitFor('the connection closes', () => r.feature.existing('x')!.connection() === null);
      expect(r.sim.openDetects()).toHaveLength(0);
      await new Promise((r) => setTimeout(r, 0));
      expect(r.ws).toHaveLength(2);
    } finally {
      stop();
      await r.stop();
    }
  });
});

// A headless hub is the built-in one without windows (docs/architecture.md):
// whatever a host passes for resources of its own (the desktop app's AI
// runtime and its proofs' key), the features, their settings and their
// routes are the same, so no feature reaches one kind of hub alone.
test('a headless hub has every feature, setting and route of the built-in one', () => {
  const payloads = payloadsOf({ files: { get: async () => null } });
  const shape = (features: FeatureDef[]) => ({
    features: features.map((f) => f.id),
    settings: hubModules(features).flatMap((m) => Object.keys(m.settings ?? {})),
    routes: testHub({ features })
      .hub.http.app.routes.map((r) => `${r.method} ${r.path}`)
      .sort(),
  });
  const codeServer = { seedDirs: [], offline: false, idle: 0 };
  const headless = hubFeatures({
    payloads,
    controlDir: '/nonexistent',
    verifyKey: '',
    codeServer,
    chatSdk: { seedDirs: [] },
    ai: { seedDirs: [] },
  });
  const builtIn = hubFeatures({
    payloads,
    controlDir: '/nonexistent',
    verifyKey: 'desktop-proof-key',
    codeServer: { ...codeServer, idle: 20 * 60_000 },
    chatSdk: { seedDirs: [] },
    ai: { runtimeDir: '/nonexistent/ai-runtime', seedDirs: [] },
  });
  expect(shape(headless)).toEqual(shape(builtIn));
});
