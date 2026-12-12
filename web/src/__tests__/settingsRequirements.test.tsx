// @vitest-environment jsdom
//
// A setting that matters only while another has a value (SettingDef.requires)
// is greyed out and says which setting it waits for, with a way there; rows
// next to each other that wait on the same setting say it once, above them.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {} } }));

import { SectionView } from '../components/settings/SectionView';
import { t } from '../i18n';
import { invalidWhy, useSettings, type SettingDef } from '../settings';
import { useStore } from '../state/store';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const capture = { key: 'history.capture', values: [true] };
const defs: SettingDef[] = [
  { key: 'history.capture', type: 'bool', default: false, scope: 'machine', section: 'history', order: 10 },
  {
    key: 'history.interval',
    type: 'number',
    default: 30,
    min: 10,
    max: 600,
    scope: 'machine',
    section: 'history',
    order: 20,
    requires: [capture],
  },
  {
    key: 'history.lines',
    type: 'number',
    default: 2000,
    min: 100,
    max: 10_000,
    scope: 'machine',
    section: 'history',
    order: 30,
    requires: [capture],
  },
  {
    key: 'history.days',
    type: 'number',
    default: 7,
    min: 1,
    max: 30,
    scope: 'machine',
    section: 'history',
    order: 60,
    requires: [capture],
  },
];

let host: HTMLDivElement;
let root: Root;

const render = async () => {
  await act(async () => root.render(createElement(SectionView, { id: 'history', defs, viewOnly: false })));
};
const notes = () => [...host.querySelectorAll('[role="note"]')];

beforeEach(() => {
  useSettings.setState({ loaded: true, defs, values: { 'history.capture': { value: false, source: 'default' } } });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe('requirements', () => {
  it('greys out the rows that wait on another setting and says so once above them', async () => {
    await render();
    expect([...host.querySelectorAll('.setting.unmet')].map((r) => r.getAttribute('data-key'))).toEqual([
      'history.interval',
      'history.lines',
      'history.days',
    ]);
    expect(notes()).toHaveLength(1);
    expect(notes()[0]!.textContent).toContain(t('settings.requires.on', { setting: t('settings.history.capture') }));
    // The note comes before the first row it is about.
    const first = host.querySelector('[data-key="history.interval"]')!;
    expect(notes()[0]!.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // Its link opens the setting it waits for.
    const open = vi.spyOn(useStore.getState(), 'openSettings');
    useStore.setState({ openSettings: open });
    await act(async () => notes()[0]!.querySelector('button')!.click());
    expect(open).toHaveBeenCalledWith({ page: 'history', row: 'history.capture' });
  });

  it('keeps a number at most another, and says the hub’s reason in words', async () => {
    const limits: SettingDef[] = [
      {
        key: 'vault.runTimeout',
        type: 'number',
        default: 120,
        min: 5,
        max: 3600,
        scope: 'app',
        section: 'vault',
        order: 1,
        atMost: 'vault.runMaxTimeout',
      },
      { key: 'vault.runMaxTimeout', type: 'number', default: 600, min: 5, max: 3600, scope: 'app', section: 'vault', order: 2 },
    ];
    useSettings.setState({
      defs: limits,
      values: { 'vault.runTimeout': { value: 600, source: 'global' }, 'vault.runMaxTimeout': { value: 600, source: 'global' } },
    });
    await act(async () => root.render(createElement(SectionView, { id: 'vault', defs: limits, viewOnly: false })));
    const row = (k: string) => host.querySelector(`[data-key="${k}"]`)!;
    // The kit's number field: its steppers, the one that adds first.
    const button = (k: string, which: 'more' | 'less') =>
      row(k).querySelectorAll<HTMLButtonElement>('.ui-number-step')[which === 'more' ? 0 : 1]!;
    // At the longest timeout: it cannot go higher, and says why.
    expect(button('vault.runTimeout', 'more').disabled).toBe(true);
    expect(row('vault.runTimeout').textContent).toContain(
      t('settings.atMostOf', { setting: t('settings.vault.runMaxTimeout'), value: '600' }),
    );
    // The longest cannot go below the timeout.
    expect(button('vault.runMaxTimeout', 'less').disabled).toBe(true);
    expect(invalidWhy('invalid value: vault.runTimeout: must be at most vault.runMaxTimeout (600)')).toBe(
      t('settings.why.atMost', { setting: t('settings.vault.runMaxTimeout'), value: '600' }),
    );
  });

  it('says nothing once the requirement is met', async () => {
    useSettings.setState({ values: { 'history.capture': { value: true, source: 'global' } } });
    await render();
    expect(host.querySelector('.setting.unmet')).toBeNull();
    expect(notes()).toHaveLength(0);
  });
});
