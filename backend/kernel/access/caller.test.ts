// A caller's level on a machine for a channel: what a request to that
// machine's routes would get, current after every change of the grants.
import { describe, expect, test } from 'bun:test';
import { Caller } from './caller.ts';
import { Access } from './index.ts';

const alice = { user: 'alice' };

describe('Caller', () => {
  test('a machine, a plugin on it, a device class', () => {
    const access = new Access([
      { subject: 'alice', tag: 'machine:a', level: 'operate' },
      { subject: 'alice', tag: 'machine:b,plugin:chat', level: 'view' },
      { subject: 'bob', tag: 'plugin:chat', level: 'view' },
    ]);
    const c = new Caller(access, alice, 'browser', 'desktop');
    expect([c.machineLevel('a', 'terminal'), c.machineLevel('b', 'terminal'), c.machineLevel('z', 'terminal')]).toEqual([
      'operate',
      undefined,
      undefined,
    ]);
    // A plugin's grant counts on its routes of every machine, as the HTTP
    // front has it; a conjunction needs both.
    expect([c.machineLevel('a', 'chat', 'chat'), c.machineLevel('b', 'chat', 'chat')]).toEqual(['operate', 'view']);
    const bob = new Caller(access, { user: 'bob' }, 'browser', 'desktop');
    expect([bob.machineLevel('z', 'chat', 'chat'), bob.machineLevel('z', 'terminal')]).toEqual(['view', undefined]);
    // A phone may use terminals and chats, not files, whatever its level.
    const phone = new Caller(access, alice, 'browser', 'mobile');
    expect([phone.machineLevel('a', 'terminal'), phone.machineLevel('a', 'files')]).toEqual(['operate', undefined]);
    // The desktop app's own windows are admin.
    expect(new Caller(access, {}, 'desktop', 'desktop').machineLevel('z', 'terminal')).toBe('admin');
  });

  test('current after each change, which it is told of', () => {
    const access = new Access([{ subject: 'alice', tag: 'machine:a', level: 'operate' }]);
    const c = new Caller(access, alice, 'browser', 'desktop');
    let told = 0;
    const off = c.onChange(() => told++);
    expect(c.machineLevel('a', 'terminal')).toBe('operate');
    access.setGrant({ subject: 'alice', tag: 'machine:a', level: 'view' });
    expect([told, c.machineLevel('a', 'terminal')]).toEqual([1, 'view']);
    access.setResourceTags('machine', 'b', ['gpu']);
    access.setGrant({ subject: 'alice', tag: 'gpu', level: 'operate' });
    expect(c.machineLevel('b', 'terminal')).toBe('operate');
    access.createUser({ id: 'alice', disabled: true });
    expect([c.machineLevel('a', 'terminal'), c.machineLevel('b', 'terminal')]).toEqual([undefined, undefined]);
    off();
    access.deleteGrant('alice', 'gpu');
    expect(told).toBe(4);
  });
});
