// @vitest-environment jsdom
//
// What the command palette lists (paletteItems.ts), without drawing it:
// the registry's commands that can run now (names, keys), the palette's
// own items in their order, the workspaces' palette, what was run last
// first,'s.

import { beforeEach, describe, expect, it } from 'vitest';
import { readPersistent, writePersistent } from '@workspace/ui/persistentState';

import { useStore } from '../../state/store';
import { FakeHub, settle } from '../fakeTerms';
import type { MachineState } from '../../lib/machine';
import { notePaletteRun, paletteItems } from '../../commands/paletteItems';
import { commandEnabled, commandLabel, keyHint } from '../../commands/keymap';
import { useKeys } from '../../commands/keybindings';
import { locales } from '../../i18n';
import '../../commands/commands';

beforeEach(async () => {
  localStorage.clear();
  const hub = new FakeHub();
  hub.machine('m', [FakeHub.term('t1', { cwd: '/src' })], {
    version: 2,
    workspaces: [
      { id: 'w1w1w1w1', name: 'one', cwd: '/src', tabs: [{ root: { terminal: 't1' }, focused: 't1' }], selected: 0 },
      { id: 'w2w2w2w2', name: 'two', cwd: '', tabs: [], selected: 0 },
    ],
    selected: 0,
  });
  hub.install();
  useStore.getState().setMachines([{ id: 'm', label: 'box', kind: 'local', status: 'ready' } as unknown as MachineState]);
  useStore.getState().selectMachine('m');
  hub.model.subscribe('m');
  await settle();
});

const ids = (mode: 'commands' | 'workspaces' = 'commands') => paletteItems(mode).map((i) => i.id);

describe('paletteItems', () => {
  it('lists the commands that can run, named and keyed as the registry has them, then its own items, then the workspaces', () => {
    const items = paletteItems('commands');
    const cmds = items.filter((i) => i.id.startsWith('cmd:'));
    // Every command that can run, but those that open the palette, the tabs
    // by number and those held down.
    const expected = useKeys
      .getState()
      .commands.filter((c) => !/^(app\.commandPalette|workspace\.switch|tab\.select\d)$/.test(c.id) && !c.gestures && commandEnabled(c.id))
      .map((c) => `cmd:${c.id}`);
    expect(cmds.map((i) => i.id)).toEqual(expected);
    expect(expected).toContain('cmd:tab.new');
    expect(expected).not.toContain('cmd:app.commandPalette');
    expect(expected).not.toContain('cmd:tab.select1');
    const newTab = items.find((i) => i.id === 'cmd:tab.new')!;
    expect(newTab.label).toBe(commandLabel('tab.new'));
    expect(newTab.hint).toBe(keyHint('tab.new') || undefined);
    // After the commands: starting agents, the languages, the themes; the
    // workspaces last.
    const kinds = items.map((i) => i.id.split(':')[0]);
    const firstOf = (k: string) => kinds.indexOf(k);
    const lastOf = (k: string) => kinds.lastIndexOf(k);
    expect(lastOf('cmd')).toBeLessThan(firstOf('locale'));
    expect(lastOf('locale')).toBeLessThan(firstOf('theme'));
    expect(lastOf('theme')).toBeLessThan(firstOf('ws'));
    expect(items.filter((i) => i.id.startsWith('locale:'))).toHaveLength(locales.length);
    expect(items.filter((i) => i.id.startsWith('theme:')).map((i) => i.id)).toEqual(['theme:system', 'theme:dark', 'theme:light']);
    expect(items.filter((i) => i.id.startsWith('ws:'))).toMatchObject([
      { id: 'ws:m:w1w1w1w1', hint: 'box' },
      { id: 'ws:m:w2w2w2w2', hint: 'box' },
    ]);
    expect(items.every((i) => !i.recent)).toBe(true);
  });

  it('lists the workspaces and agents alone for the workspaces’ palette', () => {
    expect(ids('workspaces')).toEqual(['ws:m:w1w1w1w1', 'ws:m:w2w2w2w2']);
  });

  it('lists what was run last first, the newest first', () => {
    const key = 'palette.recent';
    writePersistent(key, { id: 'theme:light' });
    expect(paletteItems('commands').some((item) => item.recent)).toBe(false);
    notePaletteRun('theme:dark');
    expect(readPersistent(key, [])).toEqual(['theme:dark']);
    writePersistent(key, [null, 'theme:dark', 1, 'cmd:tab.new', 'theme:dark', 'a', 'b', 'c', 'd', 'theme:light']);
    expect(
      paletteItems('commands')
        .filter((item) => item.recent)
        .map((item) => item.id),
    ).toEqual(['theme:dark', 'cmd:tab.new']);
    notePaletteRun('cmd:tab.new');
    expect(readPersistent(key, [])).toEqual(['cmd:tab.new', 'theme:dark', 'a', 'b', 'c', 'd']);
    const items = paletteItems('commands');
    expect(items.slice(0, 2).map((i) => [i.id, i.recent])).toEqual([
      ['cmd:tab.new', true],
      ['theme:dark', true],
    ]);
    // Once each.
    expect(items.filter((i) => i.id === 'cmd:tab.new')).toHaveLength(1);
    expect(ids('workspaces')[0]).toBe('ws:m:w1w1w1w1');
  });
});
