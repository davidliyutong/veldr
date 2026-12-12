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
      { subject: 'bob', tag: 'plugin:agents', level: 'view' },
      { subject: 'carol', tag: '*', level: 'admin' },
      { subject: 'dave', tag: '*', level: 'view' },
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
    // A level of view hears a plugin only of an operation a viewer may use
    // (the agents' attention, the chats): nothing of usage, whatever its
    // grant.
    const bob = new Caller(access, { user: 'bob' }, 'remote', 'desktop');
    expect([
      bob.pluginLevel('usage'),
      bob.mayHear('usage', ''),
      bob.mayHear('usage', 'a'),
      bob.pluginLevel('agents'),
      bob.mayHear('agents', ''),
      bob.mayHear('agents', 'a'),
      bob.mayHear('chat', 'a'),
    ]).toEqual([undefined, false, false, 'view', true, true, false]);
    // An administrator's phone: chats, the agents' attention and the
    // terminals' layouts, of every machine; nothing of the categories a phone does not reach, nor of a
    // plugin of none.
    const phone = new Caller(access, { user: 'carol' }, 'remote', 'mobile');
    const heard = [
      'chat',
      'agents',
      'terminals',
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
    expect(heard.filter((p) => phone.mayHear(p, 'a'))).toEqual(['chat', 'agents', 'terminals']);
    expect(heard.filter((p) => phone.mayHear(p, ''))).toEqual(['chat', 'agents', 'terminals']);
    expect(heard.filter((p) => new Caller(access, { user: 'carol' }, 'remote', 'desktop').mayHear(p, 'a'))).toEqual(heard);
    // A viewer of everything on a desktop: the chats, the agents' attention
    // and the terminals' layouts alone, as an administrator's phone.
    const viewer = new Caller(access, { user: 'dave' }, 'remote', 'desktop');
    expect(heard.filter((p) => viewer.mayHear(p, 'a'))).toEqual(['chat', 'agents', 'terminals']);
    expect(heard.filter((p) => viewer.mayHear(p, ''))).toEqual(['chat', 'agents', 'terminals']);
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

  test('allMachinesLevel requires hub-wide, machine:*, or plugin access', () => {
    const access = new Access([
      { subject: 'scoped', tag: 'plugin:ai', level: 'operate' },
      { subject: 'scoped', tag: 'machine:a', level: 'operate' },
      { subject: 'viewerAll', tag: 'machine:*', level: 'view' },
      { subject: 'allMachines', tag: 'machine:*', level: 'operate' },
      { subject: 'gitWide', tag: 'plugin:git', level: 'operate' },
      { subject: 'globalOp', tag: '*', level: 'operate' },
    ]);
    // Custom tags on a literal machine id "*" never elevate allMachinesLevel.
    access.setResourceTags('machine', '*', ['special']);
    access.setGrant({ subject: 'scoped', tag: 'special', level: 'operate' });

    const scoped = new Caller(access, { user: 'scoped' }, 'remote', 'desktop');
    expect(scoped.machineLevel('a', 'git', 'git')).toBe('operate');
    expect(scoped.allMachinesLevel('git', 'git')).toBeUndefined();

    const viewerAll = new Caller(access, { user: 'viewerAll' }, 'remote', 'desktop');
    expect(viewerAll.allMachinesLevel('git', 'git')).toBeUndefined();
    expect(viewerAll.allMachinesLevel('terminal')).toBe('view');

    const allMachines = new Caller(access, { user: 'allMachines' }, 'remote', 'desktop');
    expect(allMachines.allMachinesLevel('git', 'git')).toBe('operate');

    const gitWide = new Caller(access, { user: 'gitWide' }, 'remote', 'desktop');
    expect(gitWide.allMachinesLevel('git', 'git')).toBe('operate');
    expect(gitWide.allMachinesLevel('terminal')).toBeUndefined();

    const globalOp = new Caller(access, { user: 'globalOp' }, 'remote', 'desktop');
    expect(globalOp.allMachinesLevel('git', 'git')).toBe('operate');

    const mobile = new Caller(access, { user: 'globalOp' }, 'remote', 'mobile');
    expect(mobile.allMachinesLevel('git', 'git')).toBeUndefined();

    expect(new Caller(access, {}, 'desktop', 'desktop').allMachinesLevel('git', 'git')).toBe('admin');
  });
});
