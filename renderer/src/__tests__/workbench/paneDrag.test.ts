// @vitest-environment jsdom
//
// Where a pane dragged by its header lands on the tab bar: a tab takes it
// beside its focused pane, and anywhere else on the bar (not only the
// new-tab button) gives it a tab of its own.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { FakeHub, settle } from '../fakeTerms';
import { dropped, dropTargetAt } from '../../workbench/paneDrag';

let hub: FakeHub;

/** A tab bar as Workspace.tsx draws it, for machine m. */
function bar(m: string, withNewTab = true) {
  const el = document.createElement('div');
  el.className = 'tabbar';
  el.innerHTML = `
    <button class="icon sidebar-toggle"></button>
    <div class="tabbar-tabs" data-m="${m}" data-ws="w1">
      <div class="tab" data-tab="0" data-tab-pane="s1" data-ws="w1" data-m="${m}"><span class="tab-label">1</span></div>
      <div class="tab" data-tab="1" data-tab-pane="s3" data-ws="w1" data-m="${m}"><span class="tab-label">2</span></div>
      ${withNewTab ? `<button class="icon new-tab" data-new-tab="w1" data-m="${m}"><svg></svg></button>` : ''}
    </div>`;
  document.body.append(el);
  return el;
}

/** The target of a drop on el. */
function dropOn(el: Element, skip: { pane?: string } = { pane: 's1' }) {
  document.elementFromPoint = () => el;
  return dropTargetAt('a', 0, 0, skip);
}

beforeEach(async () => {
  hub = new FakeHub();
  hub.machine('a', [FakeHub.term('s1'), FakeHub.term('s2'), FakeHub.term('s3')], {
    version: 2,
    workspaces: [
      {
        id: 'w1',
        name: '',
        cwd: '',
        tabs: [
          { root: { split: 'horizontal', ratio: 0.5, children: [{ terminal: 's1' }, { terminal: 's2' }] }, focused: 's1' },
          { root: { terminal: 's3' }, focused: 's3' },
        ],
        selected: 0,
      },
    ],
    selected: 0,
  });
  hub.install();
  hub.model.subscribe('a');
  await settle();
});

afterEach(() => {
  document.body.innerHTML = '';
});

describe('dropping a pane on the tab bar', () => {
  it('opens a new tab from anywhere on the bar but a tab, marked at the new-tab button', () => {
    const el = bar('a');
    const add = el.querySelector('[data-new-tab]')!;
    for (const at of [el, el.querySelector('.tabbar-tabs')!, el.querySelector('.sidebar-toggle')!, add, add.querySelector('svg')!]) {
      const tg = dropOn(at);
      expect(tg?.kind).toBe('newTab');
      expect(tg?.kind === 'newTab' && tg.ws).toBe('w1');
    }
  });

  it('moves it into another tab, and nowhere on its own tab', () => {
    const el = bar('a');
    const other = dropOn(el.querySelector('[data-tab="1"] .tab-label')!);
    if (other?.kind !== 'tab') throw new Error('Expected a tab target');
    const l = hub.model.layout('a')!;
    const reordered = { ...l, workspaces: l.workspaces.map((w) => ({ ...w, tabs: [...w.tabs].reverse() })) };
    const moved = dropped(reordered, 's1', other);
    expect(moved.workspaces[0].tabs[0].root).toMatchObject({ children: [{ terminal: 's3' }, { terminal: 's1' }] });
    expect(dropped(moved, 's2', other)).toBe(moved);
    // The tab holding the pane is no target, and no new tab either.
    expect(dropOn(el.querySelector('[data-tab="0"]')!)).toBeUndefined();
  });

  it('takes nothing on another machine’s bar or a bar without a new-tab button', () => {
    expect(dropOn(bar('b'))).toBeUndefined();
    document.body.innerHTML = '';
    expect(dropOn(bar('a', false))).toBeUndefined();
  });
});
