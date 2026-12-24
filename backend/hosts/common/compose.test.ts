// What both hosts compose: which machines a run connects, and the phones'
// notifications of the machines' agents, with the terminal agents the hub
// observes for them.
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_STAGED_TEMP_MAX_AGE_MS } from '#shared/host/bundle.ts';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { discard } from '#shared/lib/log.ts';
import { generateX25519KeyPair } from '#shared/proto/hublink/crypto.ts';
import { generateHpkeKeyPair } from '#shared/push/index.ts';
import { Access } from '#kernel/access/index.ts';
import { PairedDevices } from '#kernel/devices/index.ts';
import { Guard } from '#kernel/http/guard.ts';
import type { Spec } from '#kernel/machines/spec.ts';
import { memoryAudit, sshSpec, testHub, testMachines, waitFor } from '#kernel/testing.ts';
import { settingsPath } from '#kernel/config/paths.ts';
import { defineHubPlugin } from '#kernel/plugins/plugin.ts';
import { states } from '../../../plugins/chat/hub/contract.ts';
import { layouts, type Layouts } from '../../../plugins/terminals/hub/contract.ts';
import { restartRequest } from '../../../packages/hub-contract/src/plugins.ts';
import { payloads as payloadsOf } from '#kernel/payloads.ts';
import { rig } from '../../../plugins/terminals/tests/fixtures/testing.ts';
import { composeHub, phoneNotifications, selectSpecs } from '#hosts/common/compose.ts';
import type { StateWorkerPool } from '#shared/lib/state-worker-pool.ts';
import { hubDBBeside } from '#shared/store/hubdb.ts';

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
  type Options = Parameters<typeof phoneNotifications>[0];

  async function phoneRelay() {
    const devices = new PairedDevices();
    const phone = devices.register({ pubkey: generateX25519KeyPair().publicKey, name: 'iPhone', deviceClass: 'mobile' });
    devices.setPushKey(phone.id, (await generateHpkeKeyPair()).publicKeyB64Url);
    const sent: string[] = [];
    const start = (options: Pick<Options, 'machines' | 'plugins' | 'now' | 'online'>) =>
      phoneNotifications({
        hubId: 'hub_1',
        hubName: () => 'studio',
        access: new Access({ devices }),
        relay: () => ({ url: 'https://cloud.example.test/v1/push/relay', token: 't' }),
        inUse: () => [],
        logger: discard,
        fetchImpl: async (_url, init) => {
          sent.push((JSON.parse(String(init?.body)) as { eventId: string }).eventId);
          return new Response('{}', { status: 202 });
        },
        ...options,
      });
    return { devices, phone, sent, start };
  }

  async function chatNotes(terminals?: Omit<Layouts, 'observe'>) {
    const { devices, phone, sent, start } = await phoneRelay();
    devices.setPushRoute(phone.id, 'rt_1');
    const machines = testMachines([sshSpec('m1', 'gpu', 'GPU Box')]);
    let statesListener: ((m: string, states: readonly { id: string; seq: number }[]) => void) | undefined;
    const chat = defineHubPlugin({ id: 'chat', order: 1, hub: { provides: ['states'] } }, { id: 'chat', routes: [] }, (ctx) => {
      ctx.provide(states, {
        onStates(fn) {
          statesListener = fn as typeof statesListener;
          return () => {
            statesListener = undefined;
          };
        },
      });
    });
    const terms = defineHubPlugin(
      { id: 'terminals', order: 2, hub: { toggle: false, provides: ['layouts'] } },
      { id: 'terminals', toggle: false, routes: [] },
      (ctx) => {
        ctx.provide(layouts, { ...terminals!, observe: () => () => {} });
      },
    );
    const t = testHub({ machines, catalog: terminals ? [chat, terms] : [chat] });
    await t.hub.ready;
    const plugins = t.hub.plugins;
    const stop = start({ machines, plugins, now: () => 1_700_000_000_000 });
    return {
      get listener() {
        return statesListener;
      },
      toggle: (on: boolean) => t.setSetting('plugins.chat.enabled', on),
      async restart() {
        expect(plugins.restart(restartRequest(plugins.document()))).toHaveProperty('restart');
        await plugins.idle();
      },
      note(chat: string, seq: number, status: string) {
        statesListener!('m1', [{ id: chat, seq }]);
        machines.publishAgent({
          m: 'm1',
          data: { agent: 'claude', agent_status: status, chat, display_agent: 'Claude Code', terminal: '', title: 't' },
        });
      },
      // Notifications leave in order, so all earlier decisions are final.
      async sentUntil(n: number) {
        await waitFor(`${n} notifications`, () => sent.length >= n);
        return sent;
      },
      async stop() {
        stop();
        await plugins.shutdown(AbortSignal.timeout(1000));
        t.hub.presence.close();
        expect(statesListener).toBeUndefined();
      },
    };
  }

  test("a chat note of a machine's agents reaches the relay, named by the chat state told before it", async () => {
    const { note, sentUntil, stop } = await chatNotes();
    try {
      note('c1', 4, 'blocked');
      expect(await sentUntil(1)).toEqual(['chat.hub_1.m1.c1.blocked.4']);
    } finally {
      await stop();
    }
  });

  test("no chat only in a muted workspace of the machine's layout, read from its terminal core until the layout changes", async () => {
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
    const { note, sentUntil, stop } = await chatNotes({
      readDoc: async (m, name) => {
        reads.push(`${m}/${name}`);
        return { doc: { name, version: reads.length, value }, watched: true };
      },
      onDocChange: (fn) => {
        docListener = fn;
        return () => (docListener = undefined);
      },
    });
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
      await stop();
    }
    expect(docListener).toBeUndefined();
  });

  test('chat can leave independently, then both providers rebind on restart', async () => {
    let layoutsListener: ((m: string, name?: string) => void) | undefined;
    const t = await chatNotes({
      readDoc: async () => ({ doc: {}, watched: true }),
      onDocChange(fn) {
        layoutsListener = fn;
        return () => {
          layoutsListener = undefined;
        };
      },
    });
    try {
      const original = layoutsListener;
      const chat = t.listener;
      expect(original).toBeFunction();
      expect(chat).toBeFunction();
      await t.toggle(false);
      expect(t.listener).toBeUndefined();
      expect(layoutsListener).toBe(original);
      await t.toggle(true);
      expect(t.listener).not.toBe(chat);
      const rebound = t.listener;
      expect(rebound).toBeFunction();
      await t.restart();
      expect(t.listener).not.toBe(rebound);
      expect(layoutsListener).not.toBe(original);
      expect(layoutsListener).toBeFunction();
      t.note('rebound', 6, 'done');
      expect(await t.sentUntil(1)).toEqual(['chat.hub_1.m1.rebound.done.6']);
    } finally {
      await t.stop();
    }
    expect(layoutsListener).toBeUndefined();
  });

  // A phone's lock-screen notifications need a terminal agent detected while
  // no client follows its machine: the hub observes the machine itself while
  // the phone's push target is enabled, and lets it go when it is not; its
  // connection's end tells nobody that the agent left.
  test('a terminal agent no client follows reaches the phone, observed while its target is enabled', async () => {
    const { devices, phone, sent, start } = await phoneRelay();
    const r = await rig({
      options: { timing: { idleMs: 5 } },
      sim: (s) => (s.onDetect = () => [{ terminal: 't1', agent: 'claude', status: 'working' }]),
    });
    const stop = start({ online: () => [], machines: r.machines, plugins: r.tc.hub.plugins });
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
      await waitFor('the detect stream closes', () => r.sim.openDetects().length === 0);
      await new Promise((r) => setTimeout(r, 0));
      expect(r.ws).toHaveLength(2);
    } finally {
      stop();
      await r.stop();
    }
  });
});

test('composeHub prunes aged unreferenced staged temp files on startup', async () => {
  const home = tempDir('compose-prune-');
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    const settings = settingsPath(home, 'dev');
    const dataDir = join(settings, '..');
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const oldStaged = join(dataDir, '.ai-credentials.json-0123456789ab');
    const freshStaged = join(dataDir, '.hub-identity.json-abcdef012345');
    fs.writeFileSync(oldStaged, 'old-secret', { mode: 0o600 });
    fs.writeFileSync(freshStaged, 'fresh-secret', { mode: 0o600 });
    if (process.platform !== 'win32') {
      fs.chmodSync(oldStaged, 0o600);
      fs.chmodSync(freshStaged, 0o600);
    }
    const oldDate = new Date(Date.now() - DEFAULT_STAGED_TEMP_MAX_AGE_MS - 60_000);
    fs.utimesSync(oldStaged, oldDate, oldDate);

    const logs: string[] = [];
    const composed = composeHub({
      nodeInstance: 'dev',
      catalog: [],
      payloads: payloadsOf({ files: { get: async () => null } }),
      controlDir: '',
      localMachineOnly: true,
      only: ['__none__'],
      guard: new Guard(),
      audit: memoryAudit().audit,
      maintenanceDelayMs: 60_000,
      logger: (msg) => logs.push(msg),
    });
    const ac = new AbortController();
    ac.abort();
    await composed.run(ac.signal);

    expect(fs.existsSync(oldStaged)).toBe(false);
    expect(fs.existsSync(freshStaged)).toBe(true);
    expect(logs.some((m) => m.includes('.ai-credentials.json-0123456789ab'))).toBe(true);
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
  }
});

test('composeHub creates a hub-db StateWorkerPool for built-in stores and closes it on shutdown', async () => {
  const home = tempDir('compose-pool-');
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    let observedPool: StateWorkerPool | undefined;
    const probe = defineHubPlugin({ id: 'probe', order: 1, hub: {} }, { id: 'probe', routes: [] }, (ctx) => {
      observedPool = ctx.host.stateWorkerPool;
    });
    const composed = composeHub({
      nodeInstance: 'dev',
      catalog: [probe],
      inputs: { verifyKey: '', stateWorkerPool: undefined },
      payloads: payloadsOf({ files: { get: async () => null } }),
      controlDir: '',
      localMachineOnly: true,
      only: ['__none__'],
      guard: new Guard(),
      audit: memoryAudit().audit,
      maintenanceDelayMs: 60_000,
      logger: discard,
    });
    await composed.hub.ready;
    expect(observedPool).toBeDefined();
    const expectedDb = hubDBBeside(settingsPath(home, 'dev'), 'settings');
    expect(observedPool!.ownsDomain(expectedDb)).toBe(true);
    expect(observedPool!.ownsDomain(join(home, 'other-plugin.db'))).toBe(false);

    const ac = new AbortController();
    ac.abort();
    await composed.run(ac.signal);
    expect(() => observedPool!.open({ kind: 'providers', path: expectedDb })).toThrow('closed');
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
  }
});
