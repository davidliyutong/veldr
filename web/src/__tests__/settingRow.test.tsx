// @vitest-environment jsdom
//
// One setting row (components/settings/SettingRow.tsx, SettingItem.tsx):
// the control is chosen by whether the set of options grows (a growing set
// is a dropdown however few it has,
// docs/features/52-ui-components.md#choosing-a-control), the display language
// lists each language in itself then in the UI's language after "Auto
// (system: …)", a changed setting has a dot and a Reset to Default, the row's
// menu offers reset, a machine's own value, its id and settings.json, a view
// only row says why on its control, and settings.json is opened at the
// setting's line.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {} } }));

import registry from '../../../spec/generated/registry.json';
import { enumControl } from '../components/settings/helpers';
import { languageItems } from '../components/settings/language';
import { SectionView } from '../components/settings/SectionView';
import { wideControl } from '../components/settings/SettingRow';
import { useMenu } from '../contextMenu';
import { localeName, locales, systemLocale, t } from '../i18n';
import type { MachineState } from '../lib/machine';
import { builtinSettingHints, useSettings, type SettingDef } from '../settings';
import { lineOfSetting } from '../settingsFile';
import { useStore } from '../state/store';
import { tooltipText } from './tooltipText';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const defs: SettingDef[] = [
  {
    key: 'appearance.theme',
    type: 'enum',
    enum: ['system', 'light', 'dark'],
    default: 'system',
    scope: 'app',
    section: 'appearance',
    order: 1,
  },
  {
    key: 'appearance.language',
    type: 'enum',
    enum: ['auto', 'en', 'zh-CN'],
    default: 'auto',
    scope: 'app',
    section: 'appearance',
    order: 2,
    growing: true,
  },
  {
    key: 'appearance.density',
    type: 'enum',
    enum: ['compact', 'comfortable'],
    default: 'compact',
    scope: 'app',
    section: 'appearance',
    order: 3,
  },
  { key: 'appearance.wheelSteps', type: 'bool', default: true, scope: 'app', section: 'appearance', order: 4 },
  {
    key: 'appearance.uiFontSize',
    type: 'number',
    default: 13,
    min: 11,
    max: 20,
    integer: true,
    scope: 'app',
    section: 'appearance',
    order: 5,
  },
  { key: 'gui.enabled', type: 'bool', default: true, scope: 'remote-machine', section: 'appearance', order: 6, owner: 'backend' },
];

const machines: MachineState[] = [
  { id: 'gpu', label: 'gpu-box', kind: 'ssh', target: 'u@gpu', status: 'ready', enabled: true, updated_at: 0 },
];

let host: HTMLDivElement;
let root: Root;
const row = (key: string) => host.querySelector<HTMLElement>(`.setting[data-key="${key}"]`)!;
const menuLabels = () => (useMenu.getState().menu?.entries ?? []).flatMap((e) => (e === 'sep' ? [] : [e.label]));
const menuItem = (label: string) =>
  (useMenu.getState().menu?.entries ?? []).find((e) => e !== 'sep' && e.label === label) as Exclude<
    NonNullable<ReturnType<typeof useMenu.getState>['menu']>['entries'][number],
    'sep'
  >;
const render = (viewOnly = false, machine?: MachineState) =>
  act(async () => root.render(createElement(SectionView, { id: 'appearance', defs, viewOnly, machine })));

beforeEach(() => {
  useSettings.setState({ loaded: true, defs, values: {}, file: '/home/u/.config/app/settings.json', uiFile: '' });
  useStore.getState().setMachines(machines);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  useMenu.setState({ menu: undefined });
  vi.unstubAllGlobals();
});

describe('choosing a control', () => {
  it('draws a growing set as a dropdown however few it has, a fixed one of up to three side by side', () => {
    expect(enumControl({ enum: ['a', 'b'], growing: true })).toBe('select');
    expect(enumControl({ enum: ['a', 'b'] })).toBe('segmented');
    expect(enumControl({ enum: ['a', 'b', 'c', 'd'] })).toBe('select');
    // A growing set is a dropdown even where a control is named.
    expect(enumControl({ enum: ['a', 'b'], growing: true, control: 'segmented' })).toBe('select');
  });

  it('never draws a setting of the build whose options grow side by side', () => {
    const growing = Object.entries(registry.settingHints).filter(([, h]) => (h as { growing?: boolean }).growing);
    expect(growing.map(([k]) => k)).toEqual(expect.arrayContaining(['appearance.language', 'terminal.fontFamily', 'purpose.ai.commit']));
    for (const [key, h] of growing) {
      expect(enumControl({ enum: ['a', 'b'], ...(h as Partial<SettingDef>) }), key).toBe('select');
      expect((h as Partial<SettingDef>).control, key).not.toBe('segmented');
    }
    // What the build knows of a setting completes the hub's definition.
    expect(builtinSettingHints['appearance.language']).toMatchObject({ growing: true });
  });

  it('draws the rows: a dropdown for the language, a segmented theme and density, a switch, a number field', async () => {
    await render();
    expect(row('appearance.language').querySelector('[role=radiogroup]')).toBeNull();
    expect(row('appearance.language').querySelector('.picker-button')).not.toBeNull();
    expect(row('appearance.theme').querySelectorAll('[role=radio]')).toHaveLength(3);
    expect(row('appearance.density').querySelectorAll('[role=radio]')).toHaveLength(2);
    expect(row('appearance.wheelSteps').querySelector('[role=switch]')).not.toBeNull();
    expect(row('appearance.uiFontSize').querySelector('.ui-number-field')).not.toBeNull();
    // Name and description on the left, the control at the row's end.
    expect(row('appearance.theme').querySelector('.setting-main > .setting-end [role=radiogroup]')).not.toBeNull();
    expect(row('appearance.theme').querySelector('.setting-text .setting-title')?.textContent).toBe(t('settings.appearance.theme'));
  });

  it('puts a control that needs the width on its own line', () => {
    expect(wideControl({ key: 'notifications.mutedAgents', type: 'list' })).toBe(true);
    expect(wideControl({ key: 'x.template', type: 'string', multiline: true })).toBe(true);
    expect(wideControl({ key: 'terminal.fontFamily', type: 'string' })).toBe(true);
    expect(wideControl({ key: 'terminal.fontFamily', type: 'string' }, true)).toBe(false);
    expect(wideControl({ key: 'appearance.colorTheme', type: 'enum' })).toBe(true);
    expect(wideControl({ key: 'appearance.theme', type: 'enum' })).toBe(false);
  });
});

describe('the display language', () => {
  it('lists each language in itself then in the UI language, after Auto naming the system’s', () => {
    const items = languageItems(['auto', 'en', 'zh-CN']);
    const own = (id: string) => locales.find((l) => l.id === id)!.label;
    expect(items[0]).toMatchObject({
      value: 'auto',
      label: t('settings.appearance.language.autoSystem', { language: own(systemLocale()) }),
    });
    expect(items.slice(1).map((i) => i.label)).toEqual(['English', '简体中文']);
    // In English, Chinese is named in English after its own name; English needs no second name.
    expect(items[1]!.description).toBeUndefined();
    expect(items[2]!.description).toBe(localeName('zh-CN'));
    expect(localeName('zh-CN')).toBe('Simplified Chinese');
    expect(localeName('en')).toBe('English');
  });

  it('is a dropdown of those items', async () => {
    await render();
    await act(async () => row('appearance.language').querySelector<HTMLButtonElement>('.picker-button')!.click());
    const rows = [...document.body.querySelectorAll<HTMLElement>('.picker-row')].map((r) => r.textContent);
    expect(rows).toEqual([expect.stringContaining('Auto (system: '), 'English', '简体中文Simplified Chinese']);
    await act(async () => void document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  });
});

describe('a setting row', () => {
  it('has a dot and Reset to Default once changed, which puts the default back', async () => {
    const requests: { method: string; url: string }[] = [];
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      requests.push({ method: init?.method ?? 'GET', url: String(url) });
      return new Response(JSON.stringify({ values: {}, problems: [] }), { status: 200 });
    });
    await render();
    expect(row('appearance.theme').querySelector('[data-modified]')).toBeNull();
    expect(row('appearance.theme').querySelector('[data-setting-reset]')).toBeNull();
    await act(async () => useSettings.setState({ values: { 'appearance.theme': { value: 'dark', source: 'global' } } }));
    const dot = row('appearance.theme').querySelector<HTMLElement>('[data-modified]')!;
    expect(dot.getAttribute('aria-label')).toBe(t('settings.modified'));
    const reset = row('appearance.theme').querySelector<HTMLButtonElement>('[data-setting-reset]')!;
    expect(reset.getAttribute('aria-label')).toBe(t('settings.resetToDefault'));
    await act(async () => reset.click());
    expect(requests.at(-1)).toMatchObject({ method: 'DELETE', url: '/api/settings?key=appearance.theme' });
  });

  it('offers its menu on a right click: reset, one machine only, its id, settings.json', async () => {
    await act(async () => useSettings.setState({ values: { 'gui.enabled': { value: false, source: 'global' } } }));
    await render();
    await act(async () => {
      row('gui.enabled').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 5 }));
    });
    expect(menuLabels()).toEqual([
      t('settings.resetToDefault'),
      t('settings.forMachine'),
      t('settings.copyId'),
      t('settings.copyJson'),
      t('settings.showInFile', { file: 'settings.json' }),
    ]);
    expect(menuItem(t('settings.resetToDefault')).disabled).toBe(false);
    expect(menuItem(t('settings.resetToDefault')).disabledReason).toBeUndefined();
    // No editor to open it in here: it says why.
    expect(menuItem(t('settings.showInFile', { file: 'settings.json' })).disabled).toBe(true);
    expect(menuItem(t('settings.showInFile', { file: 'settings.json' })).disabledReason).toEqual({
      text: t('settings.reason.fileElsewhere'),
    });
    // One machine only: that machine's scope, at this row.
    const open = vi.spyOn(useStore.getState(), 'openSettings');
    useStore.setState({ openSettings: open });
    await act(async () => menuItem(t('settings.forMachine')).run!());
    expect(open).toHaveBeenCalledWith({ machine: 'gpu', page: 'appearance', row: 'gui.enabled' });
    // A setting at its default says so on Reset; one of the app alone has no machine to set it for.
    await act(async () => {
      row('appearance.theme').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    expect(menuItem(t('settings.resetToDefault'))).toMatchObject({
      disabled: true,
      disabledReason: { text: t('settings.reason.default') },
    });
    expect(menuLabels()).not.toContain(t('settings.forMachine'));
  });

  it('in a machine’s scope says what it inherits, and overrides it there', async () => {
    const requests: { method: string; body?: unknown }[] = [];
    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
      requests.push({ method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return new Response(JSON.stringify({ values: useSettings.getState().values, problems: [] }), { status: 200 });
    });
    await act(async () => useSettings.setState({ values: { 'gui.enabled': { value: false, source: 'global' } } }));
    await render(false, machines[0]);
    const r = row('gui.enabled');
    expect(r.querySelector('[data-inherited]')?.textContent).toContain(t('settings.inheritedValue', { value: t('settings.off') }));
    await act(async () => r.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
    expect(menuLabels()).toContain(t('settings.overrideHere'));
    expect(menuItem(t('settings.followUser'))).toMatchObject({
      disabled: true,
      disabledReason: { text: t('settings.reason.followsUser') },
    });
    await act(async () => r.querySelector<HTMLButtonElement>('[data-override]')!.click());
    expect(requests.at(-1)).toMatchObject({ method: 'PUT', body: { key: 'gui.enabled', value: false, machine: 'gpu' } });
  });

  it('view only: every control says why it cannot change', async () => {
    await render(true);
    const why = t('ui.disabled.viewOnly');
    const sw = row('appearance.wheelSteps').querySelector<HTMLElement>('[role=switch]')!;
    expect(sw.getAttribute('aria-disabled')).toBe('true');
    expect(tooltipText(sw)).toContain(why);
    const radio = row('appearance.theme').querySelector<HTMLElement>('[role=radio]')!;
    expect(radio.getAttribute('aria-disabled')).toBe('true');
    expect(tooltipText(radio)).toContain(why);
    const pick = row('appearance.language').querySelector<HTMLElement>('.picker-button')!;
    expect(pick.getAttribute('aria-disabled')).toBe('true');
    expect(tooltipText(pick)).toContain(why);
    // A press changes nothing.
    await act(async () => sw.click());
    expect(sw.getAttribute('aria-checked')).toBe('true');
    // No Reset to Default for what cannot change.
    await act(async () => useSettings.setState({ values: { 'appearance.theme': { value: 'dark', source: 'global' } } }));
    expect(row('appearance.theme').querySelector('[data-setting-reset]')).toBeNull();
  });
});

describe('settings.json', () => {
  const text = [
    '{',
    '  // the theme',
    '  "appearance.theme": "dark",',
    '  "[machine:gpu]": {',
    '    "gui.enabled": false',
    '  },',
    '  "gui.enabled": true',
    '}',
  ].join('\n');

  it('finds a setting’s line, a machine’s own in its block', () => {
    expect(lineOfSetting(text, 'appearance.theme')).toBe(3);
    expect(lineOfSetting(text, 'gui.enabled')).toBe(7);
    expect(lineOfSetting(text, 'gui.enabled', 'gpu')).toBe(5);
    expect(lineOfSetting(text, 'terminal.fontSize')).toBeUndefined();
    expect(lineOfSetting(text, 'gui.enabled', 'other')).toBeUndefined();
  });
});
