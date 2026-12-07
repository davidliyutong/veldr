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
    const c = new Caller(access, alice, 'remote', 'desktop');
    expect([c.machineLevel('a', 'terminal'), c.machineLevel('b', 'terminal'), c.machineLevel('z', 'terminal')]).toEqual([
      'operate',
      undefined,
      undefined,
    ]);
    // A plugin's grant counts on its routes of every machine, as the HTTP
    // front has it; a conjunction needs both.
    expect([c.machineLevel('a', 'chat', 'chat'), c.machineLevel('b', 'chat', 'chat')]).toEqual(['operate', 'view']);
    const bob = new Caller(access, { user: 'bob' }, 'remote', 'desktop');
    expect([bob.machineLevel('z', 'chat', 'chat'), bob.machineLevel('z', 'terminal')]).toEqual(['view', undefined]);
    // A phone may use terminals and chats, not files, whatever its level.
    const phone = new Caller(access, alice, 'remote', 'mobile');
    expect([phone.machineLevel('a', 'terminal'), phone.machineLevel('a', 'files')]).toEqual(['operate', undefined]);
    // The desktop app's own windows are admin.
    expect(new Caller(access, {}, 'desktop', 'desktop').machineLevel('z', 'terminal')).toBe('admin');
  });

  // What a page may hear of a plugin (its /ws messages, kernel/hub.ts): of a
  // machine, what a read of the plugin's routes there would get; of the hub's
  // own, what a read of its routes of the hub would get; on a phone, only the
  // categories its device class reaches.
  test('a plugin of the hub, and what a page may hear of a plugin', () => {
    const access = new Access([
      { subject: 'alice', tag: 'machine:a', level: 'operate' },
      { subject: 'bob', tag: 'plugin:usage', level: 'view' },
      { subject: 'carol', tag: '*', level: 'admin' },
    ]);
    const alice = new Caller(access, { user: 'alice' }, 'remote', 'desktop');
    expect([
      alice.mayHear('chat', 'a'),
      alice.mayHear('git', 'a'),
      alice.mayHear('chat', 'b'),
      alice.mayHear('usage', ''),
      alice.mayHear('whiteboard', ''),
    ]).toEqual([true, true, false, false, false]);
    expect(alice.pluginLevel('usage')).toBeUndefined();
    const bob = new Caller(access, { user: 'bob' }, 'remote', 'desktop');
    expect([bob.pluginLevel('usage'), bob.mayHear('usage', ''), bob.mayHear('usage', 'a'), bob.mayHear('chat', 'a')]).toEqual([
      'view',
      true,
      true,
      false,
    ]);
    // An administrator's phone: chats and the agents' attention, of every
    // machine; nothing of the categories a phone does not reach, nor of a
    // plugin of none.
    const phone = new Caller(access, { user: 'carol' }, 'remote', 'mobile');
    const heard = [
      'chat',
      'agents',
      'git',
      'files',
      'vault',
      'usage',
      'whiteboard',
      'collab',
      'gui',
      'vscode',
      'browser',
      'ai',
      'nameless',
    ];
    expect(heard.filter((p) => phone.mayHear(p, 'a'))).toEqual(['chat', 'agents']);
    expect(heard.filter((p) => phone.mayHear(p, ''))).toEqual(['chat', 'agents']);
    expect(heard.filter((p) => new Caller(access, { user: 'carol' }, 'remote', 'desktop').mayHear(p, 'a'))).toEqual(heard);
  });

  test('current after each change, which it is told of', () => {
    const access = new Access([{ subject: 'alice', tag: 'machine:a', level: 'operate' }]);
    const c = new Caller(access, alice, 'remote', 'desktop');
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
