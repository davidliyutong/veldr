// Which machines the hub observes for its remote devices
// (kernel/devices/watch.ts): those whose terminals the user of a phone with
// an enabled push target may view, while notifications can leave, and of a
// device with an open session; none once neither holds; each machine once.
import { describe, expect, test } from 'bun:test';
import { discard } from '#shared/lib/log.ts';
import { generateX25519KeyPair } from '#shared/proto/hublink/crypto.ts';
import { generateHpkeKeyPair } from '#shared/push/index.ts';
import { Access } from '../access/index.ts';
import { Machines } from '../machines/manager.ts';
import { Registry } from '../machines/registry.ts';
import { PairedDevices } from './index.ts';
import { AgentWatch } from './watch.ts';

const key = () => Buffer.from(generateX25519KeyPair().publicKey).toString('hex');

async function rig() {
  const access = new Access([{ subject: 'owner', tag: 'machine:m1', level: 'view' }]);
  const devices = new PairedDevices();
  const phone = devices.register({ pubkey: key(), name: 'iPhone', user: 'owner', deviceClass: 'mobile' });
  devices.setPushKey(phone.id, (await generateHpkeKeyPair()).publicKeyB64Url);
  const laptop = devices.register({ pubkey: key(), name: 'Laptop', user: 'owner', deviceClass: 'desktop' });
  const machines = new Machines({
    specs: ['m1', 'm2'].map((id) => ({ id, label: id, kind: 'ssh' as const, target: id, enabled: true })),
    registry: Registry.memory(),
    logger: discard,
    dial: () => Promise.reject(new Error('offline')),
  });
  const state = { online: [] as string[], canNotify: true };
  let sessions: (() => void) | undefined;
  /** How many observers each machine has. */
  const observers = new Map<string, number>();
  const watch = new AgentWatch({
    devices,
    access,
    machines,
    online: () => state.online,
    onSessions: (fn) => {
      sessions = fn;
      return () => (sessions = undefined);
    },
    canNotify: () => state.canNotify,
    observe: (m) => {
      observers.set(m, (observers.get(m) ?? 0) + 1);
      return () => observers.set(m, observers.get(m)! - 1);
    },
    logger: discard,
  });
  const observed = () => [...observers].filter(([, n]) => n > 0).map(([m]) => m);
  return { access, devices, phone, laptop, machines, state, sessions: () => sessions!(), observers, watch, observed };
}

describe('AgentWatch', () => {
  test('a phone with an enabled push target, while notifications can leave', async () => {
    const r = await rig();
    expect(r.observed()).toEqual([]);
    r.devices.setPushRoute(r.phone.id, 'rt_phone');
    // Its user may view m1's terminals, not m2's.
    expect([r.observed(), r.watch.observed()]).toEqual([['m1'], ['m1']]);
    r.access.setGrant({ subject: 'owner', tag: '*', level: 'view' });
    expect(r.observed()).toEqual(['m1', 'm2']);
    // A disabled machine is not observed.
    r.machines.setEnabled('m2', false);
    expect(r.observed()).toEqual(['m1']);
    r.machines.setEnabled('m2', true);
    // The Cloud signs the hub out: told via access.notify('remote').
    r.state.canNotify = false;
    r.access.notify('remote');
    expect(r.observed()).toEqual([]);
    r.state.canNotify = true;
    r.access.notify('remote');
    // The Cloud reports the subscription gone.
    r.devices.disablePush(r.phone.id, 'rt_phone');
    expect(r.observed()).toEqual([]);
    r.devices.setPushRoute(r.phone.id, 'rt_phone2');
    expect(r.observed()).toEqual(['m1', 'm2']);
    // Revoked, it needs nothing.
    r.devices.revoke(r.phone.id);
    expect(r.observed()).toEqual([]);
    // Each machine was observed once at a time.
    expect([...r.observers.values()].every((n) => n === 0)).toBe(true);
    r.watch.close();
  });

  test('a device with an open session, as its class', async () => {
    const r = await rig();
    r.state.online = [r.laptop.id];
    r.sessions();
    expect(r.observed()).toEqual(['m1']);
    r.state.online = [r.laptop.id, r.phone.id];
    r.sessions();
    expect(r.observed()).toEqual(['m1']);
    // Gone: nothing is observed.
    r.state.online = [];
    r.sessions();
    expect(r.observed()).toEqual([]);
    // Closed: every machine let go.
    r.state.online = [r.laptop.id];
    r.sessions();
    expect(r.observed()).toEqual(['m1']);
    r.watch.close();
    expect(r.observed()).toEqual([]);
    r.access.setGrant({ subject: 'owner', tag: '*', level: 'view' });
    expect(r.observed()).toEqual([]);
  });

  test('a user who may view no terminal needs none observed', async () => {
    const r = await rig();
    r.access.deleteGrant('owner', 'machine:m1');
    r.devices.setPushRoute(r.phone.id, 'rt_phone');
    r.state.online = [r.laptop.id];
    r.sessions();
    expect(r.observed()).toEqual([]);
    r.watch.close();
  });
});
