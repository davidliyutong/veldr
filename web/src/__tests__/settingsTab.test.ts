// @vitest-environment jsdom
// The settings tab as a user meets it: a tab of this browser's own in the
// tab bar (never in the machine's shared layout), kept across reloads and
// machine switches and in the empty workspace, closed by Close Tab and
// Close Pane (cmd+w), stepped through by Next and Previous Tab; and its
// page: scopes (the user's, a machine's), controls per type that save
// through the API without losing the page, the app's own pages, terminal
// colors from schemes, and the keyboard shortcuts page.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const connMock = vi.hoisted(() => ({ setTheme: () => {}, api: () => Promise.resolve({}), retry: vi.fn(), stop: vi.fn() }));
vi.mock('../lib/conn', () => ({ conn: connMock }));
// The panes are not what this is about.
vi.mock('../components/TerminalView', () => ({ TerminalView: () => null }));
vi.mock('../components/PaneHeader', () => ({ PaneHeader: () => null }));

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import registry from '../../../spec/generated/registry.json';
import { SettingsPage, formatNumber, machineScoped } from '../components/SettingsPage';
import { activeFindTarget, SETTINGS_FIND_KEY } from '../findTarget';
import { registerCorePage } from '../components/settings/pages';
import { Workspace } from '../components/Workspace';
import { applySettings, builtinDefaults, useSettings, type SettingDef, type SettingState } from '../settings';
import { resetAccessForTests, useAccess } from '../access';
import { useKeys } from '../commands/keybindings';
import { allPlugins, definePlugins } from '../plugins/registry';
import { Globe } from 'lucide-react';
import { colors } from '../prefs';
import { schemeColors, schemes } from '../terminal/schemes';
import { useStore } from '../state/store';
import { useTerms } from '../state/terms';
import { registerPane } from '../state/panes';
import type { MachineState } from '../lib/machine';
import { matchScore } from '../components/Palette';
import { useDialog } from '../dialog';
import { closeMenu, useMenu } from '../contextMenu';
import { commandEnabled, runCommand } from '../commands/keymap';
import { storage } from '../brand';
import { FakeHub, settle } from './fakeTerms';
import '../commands/commands';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** Definitions as the hub serves them, for the settings the tests use. */
const defs: SettingDef[] = [
  {
    key: 'terminal.fontSize',
    type: 'number',
    default: 13,
    min: 6,
    max: 40,
    step: 1,
    scope: 'app',
    section: 'terminal',
    group: 'text',
    order: 20,
  },
  { key: 'terminal.cursorBlink', type: 'bool', default: true, scope: 'app', section: 'terminal', group: 'cursor', order: 60 },
  {
    key: 'terminal.scrollback',
    type: 'number',
    default: 10000,
    min: 0,
    max: 100000,
    step: 1000,
    integer: true,
    scope: 'app',
    section: 'terminal',
    group: 'behavior',
    order: 70,
  },
  {
    key: 'notifications.mutedAgents',
    type: 'list',
    item: 'string',
    options: ['claude', 'codex', 'droid'],
    default: ['droid'],
    scope: 'app',
    section: 'notifications',
    order: 20,
  },
  {
    key: 'codeServer.install',
    type: 'enum',
    enum: ['push', 'download', 'existing'],
    default: 'push',
    scope: 'machine',
    section: 'codeServer',
    order: 10,
  },
  { key: 'gui.enabled', type: 'bool', default: true, scope: 'remote-machine', section: 'gui', order: 10 },
];

const state = (over: Record<string, Partial<SettingState>> = {}): Record<string, SettingState> => {
  const out: Record<string, SettingState> = {};
  for (const [k, v] of Object.entries(builtinDefaults)) out[k] = { value: v, source: 'default' };
  for (const [k, v] of Object.entries(over)) out[k] = { ...out[k], ...v } as SettingState;
  return out;
};

const machines: MachineState[] = [
  { id: 'local', label: 'mac', kind: 'local', status: 'ready', enabled: true, updated_at: 0 },
  { id: 'gpu', label: 'gpu-box', kind: 'ssh', target: 'u@gpu', status: 'ready', enabled: true, updated_at: 0 },
];

let host: HTMLElement;
let root: Root;
let requests: { method: string; url: string; body?: unknown }[];

beforeEach(async () => {
  requests = [];
  connMock.retry.mockClear();
  connMock.stop.mockClear();
  useDialog.setState({ current: undefined });
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ method: init?.method ?? 'GET', url: String(url), body });
    const values = { ...useSettings.getState().values };
    if (init?.method === 'PUT' && body) {
      const cur = values[body.key];
      values[body.key] = body.machine
        ? { ...cur, machines: { ...cur.machines, [body.machine]: body.value } }
        : { ...cur, value: body.value, source: 'global' };
    }
    return new Response(JSON.stringify({ values, problems: [] }), { status: 200 });
  });
  useSettings.setState({
    loaded: true,
    defs,
    sections: [
      { id: 'terminal', order: 30, domain: 'terminal' },
      { id: 'notifications', order: 50, domain: 'general' },
      { id: 'codeServer', order: 65, domain: 'plugins' },
      { id: 'gui', order: 66, domain: 'plugins' },
    ],
    values: state(),
    problems: [],
    file: '/home/u/.config/app/settings.json',
  });
  useStore.getState().setMachines(machines);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(SettingsPage)));
});

afterEach(async () => {
  await act(async () => useStore.getState().openSettings(false));
  await act(async () => root.unmount());
  host.remove();
  resetAccessForTests();
  applySettings({ values: state(), problems: [] });
  vi.unstubAllGlobals();
});

const q = <T extends Element = HTMLElement>(sel: string) => host.querySelector<T>(sel);
const qa = (sel: string) => [...host.querySelectorAll<HTMLElement>(sel)];
const byText = (sel: string, text: string) => qa(sel).find((e) => e.textContent === text)!;
/** The rows of the picker open (in a portal on the body), and a click on one. */
const pickerRows = () => [...document.body.querySelectorAll<HTMLElement>('.picker-row')];
const pickRow = (text: string) =>
  act(async () =>
    pickerRows()
      .find((r) => r.textContent === text)!
      .click(),
  );
/** The scope selector: Me (All Machines), or a machine's own. */
const scope = () => q<HTMLButtonElement>('.settings-head .settings-scope')!;
/** The labels of the menu open. */
const menuLabels = () => (useMenu.getState().menu?.entries ?? []).flatMap((e) => (e === 'sep' ? [] : [e.label]));
const until = async (cond: () => boolean) => {
  for (let i = 0; i < 60 && !cond(); i++) {
    await act(async () => void (await settle()));
  }
  expect(cond()).toBe(true);
};

describe('settings page', () => {
  it('offers its pages in a searchable list, which a phone shows instead of the navigation', async () => {
    await act(async () => useStore.getState().openSettings({ page: 'terminal' }));
    const button = q<HTMLButtonElement>('.settings-nav-pick .picker-button')!;
    expect(button.textContent).toBe('Terminal');
    await act(async () => button.click());
    expect([...document.body.querySelectorAll<HTMLElement>('.picker-row, .picker-group')].map((r) => r.textContent)).toEqual([
      'General & Appearance',
      'Keyboard Shortcuts',
      'Notifications',
      'Terminal',
      'Terminal',
      'Plugins & Tools',
      'Plugins',
      'VS Code',
      'Program Windows',
    ]);
    await pickRow('Keyboard Shortcuts');
    expect(q('.settings-nav button.on')?.textContent).toBe('Keyboard Shortcuts');
    expect(q('.settings-nav-pick .picker-button')?.textContent).toBe('Keyboard Shortcuts');
  });

  it('clears its search with Escape, and stays open', async () => {
    await act(async () => useStore.getState().openSettings({ page: 'terminal' }));
    const search = q<HTMLInputElement>('.settings-search input')!;
    // Shown, it gives the keyboard to its search.
    expect(document.activeElement).toBe(search);
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      set.call(search, 'scroll');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(useStore.getState().settingsTab?.view.query).toBe('scroll');
    expect(qa('.setting').map((r) => r.dataset.key)).toContain('terminal.scrollback');
    expect(qa('.setting').map((r) => r.dataset.key)).not.toContain('terminal.fontSize');
    await act(async () => search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    expect(search.value).toBe('');
    expect(useStore.getState().settingsTab).toMatchObject({ active: true, view: { page: 'terminal', query: '' } });
    // Escape again closes nothing either: Close Tab does.
    await act(async () => search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    expect(q('.settings-page')).not.toBeNull();
  });

  it('offers the search again after one of its results was opened', async () => {
    await act(async () => useStore.getState().openSettings({ page: 'terminal' }));
    const search = q<HTMLInputElement>('.settings-search input')!;
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      set.call(search, 'scroll');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(q('[data-settings-back]')).toBeNull();
    // A result's page opened: the search is gone, a way back to it is not.
    await act(async () => q<HTMLButtonElement>('.settings-section h3 button')!.click());
    expect(useStore.getState().settingsTab?.view.query).toBe('');
    const back = q<HTMLButtonElement>('[data-settings-back]')!;
    expect(back.textContent).toContain('scroll');
    await act(async () => back.click());
    expect(useStore.getState().settingsTab?.view.query).toBe('scroll');
    // A page chosen in the navigation ends it.
    await act(async () => q<HTMLButtonElement>('.settings-section h3 button')!.click());
    await act(async () => byText('.settings-nav button', 'Notifications').click());
    expect(q('[data-settings-back]')).toBeNull();
  });

  it('registers FindTarget that focuses and selects the settings search input', async () => {
    await act(async () => useStore.getState().openSettings({ page: 'terminal' }));
    const search = q<HTMLInputElement>('.settings-search input')!;
    search.blur();
    expect(document.activeElement).not.toBe(search);
    const target = activeFindTarget();
    expect(target?.id).toBe(SETTINGS_FIND_KEY);
    await act(async () => target!.open('font'));
    expect(document.activeElement).toBe(search);
    expect(useStore.getState().settingsTab?.view.query).toBe('font');
  });

  it('opens again where it was asked to, or as it was when asked for nothing in particular', async () => {
    const s = useStore.getState();
    await act(async () => s.openSettings({ page: 'terminal' }));
    await act(async () => byText('.settings-nav button', 'Notifications').click());
    expect(useStore.getState().settingsTab?.view.page).toBe('notifications');
    await act(async () => s.showSettingsTab(false));
    await act(async () => s.openSettings({}));
    expect(useStore.getState().settingsTab).toEqual({ view: { page: 'notifications', query: '' }, active: true });
    expect(q('.settings-nav button.on')?.textContent).toBe('Notifications');
    await act(async () => s.openSettings({ machine: 'gpu' }));
    expect(useStore.getState().settingsTab?.view).toEqual({ machine: 'gpu' });
    expect(q('.settings-nav button.on')?.textContent).toBe('Overview');
  });

  it("lists the app's own pages among the sections, with the sections they show", async () => {
    let off!: () => void;
    await act(async () => {
      off = registerCorePage({
        id: 'assistant',
        order: 40,
        label: () => 'Assistant',
        sections: ['notifications'],
        component: ({ section, visit }) =>
          createElement('div', { className: 'assistant-page', 'data-visit': visit }, section('notifications')),
      });
    });
    try {
      await act(async () => useStore.getState().openSettings({ page: 'terminal' }));
      expect(qa('.settings-nav button').map((b) => b.textContent)).toEqual([
        'Keyboard Shortcuts',
        'Assistant',
        'Terminal',
        'Plugins',
        'VS Code',
        'Program Windows',
      ]);
      await act(async () => byText('.settings-nav button', 'Assistant').click());
      expect(q('.assistant-page .setting[data-key="notifications.mutedAgents"]')).not.toBeNull();
      // Chosen again, it starts over.
      const visit = q('.assistant-page')!.dataset.visit;
      await act(async () => byText('.settings-nav button', 'Assistant').click());
      expect(q('.assistant-page')!.dataset.visit).not.toBe(visit);
      // Not in a machine's scope.
      await act(async () => useStore.getState().openSettings({ machine: 'gpu' }));
      expect(qa('.settings-nav button').map((b) => b.textContent)).not.toContain('Assistant');
    } finally {
      await act(async () => off());
    }
  });

  it('lists sections grouped into logical domains, and one scope per machine', async () => {
    await act(async () => useStore.getState().openSettings({ page: 'terminal' }));
    expect(qa('.settings-nav button').map((b) => b.textContent)).toEqual([
      'Keyboard Shortcuts',
      'Notifications',
      'Terminal',
      'Plugins',
      'VS Code',
      'Program Windows',
    ]);
    expect(qa('.settings-nav-heading').map((h) => h.textContent)).toEqual(['General & Appearance', 'Terminal', 'Plugins & Tools']);
    // One scope selector: Me (all machines), then the machines in a
    // searchable list, whatever their number.
    expect(scope().textContent).toBe('Me (All Machines)');
    expect(scope().getAttribute('aria-label')).toBe('Settings of');
    await act(async () => scope().click());
    expect([...document.body.querySelectorAll<HTMLElement>('.picker-row, .picker-group')].map((r) => r.textContent)).toEqual([
      'Me (All Machines)Settings for every machine',
      'Machines',
      'macThis computer',
      'gpu-boxu@gpu',
    ]);
    await pickRow('gpu-boxu@gpu');
    expect(scope().textContent).toBe('Machine: gpu-box');
    // A page the machine has none of shows its overview.
    expect(q('.settings-nav button.on')?.textContent).toBe('Overview');
    await act(async () => scope().click());
    await pickRow('Me (All Machines)Settings for every machine');
    expect(scope().textContent).toBe('Me (All Machines)');
    await act(async () => byText('.settings-nav button', 'Terminal').click());
    // Groups head their settings; no setting shows its id.
    expect(qa('.settings-group').map((h) => h.textContent)).toEqual(['Text', 'Cursor', 'Behavior']);
    expect(host.textContent).not.toContain('terminal.fontSize');
  });

  it('steps a number, keeps the field focused and marks the setting modified', async () => {
    await act(async () => useStore.getState().openSettings({ page: 'terminal' }));
    const row = q('.setting[data-key="terminal.scrollback"]')!;
    // The kit's number field, its unit after it and its range under it.
    expect(row.querySelector('.ui-number-field')).not.toBeNull();
    expect(row.textContent).toContain('lines');
    expect(row.textContent).toContain(`${formatNumber(0)}–${formatNumber(100000)}`);
    expect(row.textContent).not.toContain('e+');
    expect(row.querySelector('[data-modified]')).toBeNull();
    const input = row.querySelector<HTMLInputElement>('.ui-number-input')!;
    await act(async () => input.focus());
    await act(async () => void input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true })));
    expect(requests.at(-1)).toMatchObject({ method: 'PUT', body: { key: 'terminal.scrollback', value: 11000 } });
    // Changed: a dot after its name.
    expect(q('.setting[data-key="terminal.scrollback"] [data-modified]')).not.toBeNull();
    // The same element keeps the keyboard: the page was not rebuilt.
    expect(document.activeElement).toBe(input);
    // A typed value out of range is brought into it when committed.
    await act(async () => {
      const e = new InputEvent('beforeinput', { data: '0', inputType: 'insertText', bubbles: true, cancelable: true });
      input.dispatchEvent(e);
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, input.value + '0');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => input.blur());
    expect(requests.at(-1)?.body, JSON.stringify(requests)).toMatchObject({ key: 'terminal.scrollback', value: 100000 });
  });

  it('edits a list with its offered values and free ones', async () => {
    await act(async () => useStore.getState().openSettings({ page: 'notifications' }));
    const button = q<HTMLButtonElement>('.setting[data-key="notifications.mutedAgents"] .picker-button')!;
    expect(button.textContent).toBe('droid');
    await act(async () => button.click());
    const checked = () => pickerRows().map((r) => r.getAttribute('aria-selected'));
    expect(pickerRows().map((r) => r.textContent)).toEqual(['claude', 'codex', 'droid']);
    expect(checked()).toEqual(['false', 'false', 'true']);
    await pickRow('codex');
    // In the offered values' order.
    expect(requests.at(-1)?.body).toMatchObject({ key: 'notifications.mutedAgents', value: ['codex', 'droid'] });
    // The list stays open; a value it does not offer is added from the search.
    const search = document.body.querySelector<HTMLInputElement>('.picker-search')!;
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      set.call(search, 'my-agent');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(document.body.querySelector('.picker-row')?.textContent).toBe('Add “my-agent”');
    await act(async () => search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
    expect(requests.at(-1)?.body).toMatchObject({ value: ['codex', 'droid', 'my-agent'] });
    expect(checked()).toEqual(['false', 'true', 'true', 'true']);
    await act(async () => search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    // Escape closed the list, not the tab.
    expect(pickerRows()).toHaveLength(0);
    expect(q('.settings-page')).not.toBeNull();
    // Every value is a chip that removes it.
    expect(qa('.list-chip').map((c) => c.textContent)).toEqual(['codex', 'droid', 'my-agent']);
    await act(async () => qa('.list-chip button')[0].click());
    expect(requests.at(-1)?.body).toMatchObject({ value: ['droid', 'my-agent'] });
  });

  it('edits a string of several lines in a text area, saved with Cmd/Ctrl+Enter or when left', async () => {
    await act(async () =>
      useSettings.setState({
        defs: [
          ...defs,
          {
            key: 'notifications.template',
            type: 'string',
            multiline: true,
            default: '',
            scope: 'app',
            section: 'notifications',
            order: 30,
          },
        ],
      }),
    );
    await act(async () => useStore.getState().openSettings({ page: 'notifications' }));
    const area = q<HTMLTextAreaElement>('.setting[data-key="notifications.template"] textarea')!;
    expect(area).not.toBeNull();
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    await act(async () => {
      set.call(area, 'one\ntwo\n');
      area.dispatchEvent(new Event('input', { bubbles: true }));
      // Enter alone starts a line.
      area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(requests.filter((r) => r.method === 'PUT')).toEqual([]);
    await act(async () => area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true })));
    expect(requests.at(-1)).toMatchObject({ method: 'PUT', body: { key: 'notifications.template', value: 'one\ntwo' } });
  });

  it("shows a machine's own settings, which follow the user's until set", async () => {
    await act(async () => useStore.getState().openSettings({ machine: 'gpu' }));
    expect(scope().textContent).toBe('Machine: gpu-box');
    expect(qa('.settings-nav button').map((b) => b.textContent)).toEqual(['Overview', 'VS Code', 'Program Windows']);
    expect(q('.settings-body')?.textContent).toContain('u@gpu');
    await act(async () => byText('.settings-nav button', 'VS Code').click());
    // The same control as the user's, showing the value it follows, marked so.
    const row = () => q('.setting[data-key="codeServer.install"]')!;
    expect(row().querySelector('select')).toBeNull();
    expect(row().querySelector('[role=radiogroup]')?.classList.contains('inherited')).toBe(true);
    // It says what it inherits, and offers to override it here.
    expect(row().querySelector('[data-inherited]')?.textContent).toMatch(/^Inherited from user: /);
    expect(row().querySelector('[data-modified]')).toBeNull();
    expect(row().querySelector('[role=radio][aria-checked=true]')?.getAttribute('data-value')).toBe('push');
    await act(async () => row().querySelector<HTMLButtonElement>('[role=radio][data-value=existing]')!.click());
    expect(requests.at(-1)).toMatchObject({ method: 'PUT', body: { key: 'codeServer.install', value: 'existing', machine: 'gpu' } });
    // Shown at once as the machine's own (its dot), with a way back to the user's.
    expect(row().querySelector('[role=radiogroup]')?.classList.contains('inherited')).toBe(false);
    expect(row().querySelector('[data-inherited]')).toBeNull();
    expect(row().querySelector('[data-modified]')?.getAttribute('aria-label')).toBe('Set for this machine');
    const back = row().querySelector<HTMLButtonElement>('[data-setting-reset]')!;
    expect(back.getAttribute('aria-label')).toBe('Use the User setting');
    await act(async () => back.click());
    expect(requests.at(-1)).toMatchObject({ method: 'DELETE', url: '/api/settings?key=codeServer.install&machine=gpu' });
    // Override on This Machine makes the value it follows its own.
    await act(async () => row().querySelector<HTMLButtonElement>('[data-override]')!.click());
    expect(requests.at(-1)).toMatchObject({ method: 'PUT', body: { key: 'codeServer.install', value: 'push', machine: 'gpu' } });
    // On and Off is a switch here as everywhere, its description shown.
    await act(async () => byText('.settings-nav button', 'Program Windows').click());
    expect(q('.setting[data-key="gui.enabled"] select')).toBeNull();
    expect(q('.setting[data-key="gui.enabled"] [role=switch]')).not.toBeNull();
    // The local machine has no program windows of its own.
    expect(machineScoped(defs[5], machines[0])).toBe(false);
    expect(machineScoped(defs[4], machines[0])).toBe(true);
  });

  it('shows Stop while connecting, Retry/Stop/Disable while retrying, and Retry/Disable once stopped on the machine page', async () => {
    const statusButtons = () => {
      const settings = qa('.setting');
      const statusSetting = settings.find((el) => el.querySelector('.setting-title')?.textContent === 'Connection')!;
      return Array.from(statusSetting.querySelectorAll<HTMLButtonElement>('button')).map((b) => b.textContent);
    };
    const setGpu = (patch: Partial<MachineState>) =>
      act(async () => useStore.getState().setMachines([machines[0], { ...machines[1], ...patch }]));

    await act(async () => useStore.getState().openSettings({ machine: 'gpu' }));
    expect(statusButtons()).toEqual(['Disable Machine…']);

    await setGpu({ status: 'connecting' });
    expect(statusButtons()).toEqual(['Stop']);
    await act(async () => {
      const statusSetting = qa('.setting').find((el) => el.querySelector('.setting-title')?.textContent === 'Connection')!;
      statusSetting.querySelector<HTMLButtonElement>('button')!.click();
    });
    expect(connMock.stop).toHaveBeenCalledWith('gpu');

    await setGpu({ status: 'error', retrying: true, error: 'timed out' });
    expect(statusButtons()).toEqual(['Retry', 'Stop', 'Disable Machine…']);
    expect(q('.settings-body')?.textContent).toContain('Retrying automatically…');

    await setGpu({ status: 'error', stopped: true, retrying: undefined, error: 'timed out' });
    expect(q('.settings-body')?.textContent).toContain('Stopped');
    expect(statusButtons()).toEqual(['Retry', 'Disable Machine…']);
    await act(async () => {
      const statusSetting = qa('.setting').find((el) => el.querySelector('.setting-title')?.textContent === 'Connection')!;
      statusSetting.querySelectorAll<HTMLButtonElement>('button')[0].click();
    });
    expect(connMock.retry).toHaveBeenCalledWith('gpu');
  });

  it('edits an SSH machine target in place via atomic replacement and keeps the settings tab on the new machine', async () => {
    const created: MachineState = {
      id: 'gpu-new-id',
      label: 'gpu-box',
      kind: 'ssh',
      target: 'u@gpu-new',
      status: 'connecting',
      enabled: true,
      updated_at: 1,
    };
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ method: init?.method ?? 'GET', url: String(url), body });
      if (String(url) === '/api/ssh/hosts')
        return new Response(JSON.stringify([{ alias: 'lab', hostname: '10.0.0.5', user: 'u' }]), { status: 200 });
      if (String(url) === '/api/m/gpu/target' && init?.method === 'PUT') return new Response(JSON.stringify(created), { status: 200 });
      return new Response(JSON.stringify({ values: useSettings.getState().values, problems: [] }), { status: 200 });
    });

    await act(async () => useStore.getState().openSettings({ machine: 'gpu' }));
    const targetSetting = () => qa('.setting').find((el) => el.querySelector('.setting-title')?.textContent === 'SSH host')!;
    const editBtn = Array.from(targetSetting().querySelectorAll('button')).find((b) => b.textContent === 'Edit')!;
    await act(async () => editBtn.click());

    const input = targetSetting().querySelector<HTMLInputElement>('input')!;
    expect(input.value).toBe('u@gpu');
    // Escape cancels editing, and the tab stays.
    await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    expect(targetSetting().querySelector('input')).toBeNull();
    expect(q('.settings-page')).not.toBeNull();

    // Open again, reject invalid target locally.
    await act(async () =>
      Array.from(targetSetting().querySelectorAll('button'))
        .find((b) => b.textContent === 'Edit')!
        .click(),
    );
    const setVal = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    const input2 = () => targetSetting().querySelector<HTMLInputElement>('input')!;
    await act(async () => {
      setVal.call(input2(), '-oProxyCommand=x');
      input2().dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () =>
      Array.from(targetSetting().querySelectorAll('button'))
        .find((b) => b.textContent === 'Save')!
        .click(),
    );
    expect(targetSetting().querySelector('.error')).not.toBeNull();
    expect(requests.some((r) => r.url === '/api/m/gpu/target')).toBe(false);

    // Valid target opens confirmation; confirming replaces machine and switches settings scope cleanly.
    await act(async () => {
      setVal.call(input2(), 'u@gpu-new');
      input2().dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () =>
      Array.from(targetSetting().querySelectorAll('button'))
        .find((b) => b.textContent === 'Save')!
        .click(),
    );
    const dlg = useDialog.getState().current;
    expect(dlg?.kind).toBe('confirm');
    if (dlg?.kind === 'confirm') {
      expect(dlg.message).toContain('u@gpu-new');
      await act(async () => dlg.resolve(true));
    }
    await until(() => requests.some((r) => r.method === 'PUT' && r.url === '/api/m/gpu/target'));
    expect(requests.find((r) => r.url === '/api/m/gpu/target')?.body).toEqual({ target: 'u@gpu-new' });
    // Settings stayed on the replaced machine overview with the new id and target.
    expect(useStore.getState().order).toEqual(['local', 'gpu-new-id']);
    expect(scope().textContent).toBe('Machine: gpu-box');
    expect(targetSetting().querySelector('code')?.textContent).toBe('u@gpu-new');
  });
  it('shows Local vs Hub owner badges on setting rows and dual file buttons when uiFile and file differ', async () => {
    await act(async () =>
      useSettings.setState({
        file: '/remote/settings.json',
        uiFile: '/local/settings.json',
        defs: [
          ...defs,
          {
            key: 'chat.lastModel.claude',
            type: 'string',
            default: '',
            owner: 'backend',
            scope: 'app',
            section: 'notifications',
            order: 99,
          },
        ],
      }),
    );
    await act(async () => useStore.getState().openSettings({ page: 'terminal' }));
    // One line says where the page's settings are saved: its rows carry no
    // badge of their own.
    expect(q('[data-page-owner]')?.textContent).toBe('These settings are saved on this computer.');
    expect(q('.setting[data-key="terminal.fontSize"] [data-owner]')).toBeNull();
    await act(async () => byText('.settings-nav button', 'VS Code').click());
    expect(q('[data-page-owner]')?.textContent).toBe('These settings are saved on the Hub and shared by every device connected to it.');
    expect(q('.setting[data-key="codeServer.install"] [data-owner]')).toBeNull();

    // Both settings files in the head's "⋯", each with its own items.
    const files = q<HTMLButtonElement>('[data-settings-files]')!;
    expect(files.getAttribute('aria-label')).toBe('Settings Files');
    await act(async () => files.click());
    expect(menuLabels()).toEqual(['UI settings.json', 'Hub settings.json']);
    await act(async () => closeMenu(false));

    // Matching files: one file's items.
    await act(async () => useSettings.setState({ uiFile: '/remote/settings.json' }));
    await act(async () => q<HTMLButtonElement>('[data-settings-files]')!.click());
    expect(menuLabels()).toEqual(['Open settings.json', 'Copy Path']);
    await act(async () => closeMenu(false));

    // Internal chat.lastModel.* MRU keys stay hidden from generic rows and search.
    const search = q<HTMLInputElement>('.settings-search input')!;
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      set.call(search, 'lastModel');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(q('[data-key="chat.lastModel.claude"]')).toBeNull();
  });

  it('expands unified search across pages/domains, plugins, and keyboard shortcuts', async () => {
    const prevPlugins = [...allPlugins()];
    const prevKeys = useKeys.getState();
    await act(async () => {
      definePlugins([
        {
          id: 'browser',
          title: 'browser.title',
          description: 'browser.description',
          icon: Globe,
          settings: { section: 'browser' },
        },
      ]);
      useSettings.setState((s) => ({
        defs: [
          ...s.defs,
          {
            key: 'browser.openLinks',
            type: 'enum',
            enum: ['loopback', 'all', 'external'],
            default: 'loopback',
            owner: 'ui',
            scope: 'app',
            section: 'browser',
            order: 10,
          },
        ],
        sections: [...s.sections, { id: 'browser', order: 65, plugin: 'browser' }],
      }));
      useKeys.setState({
        sections: [{ id: 'pane', order: 10 }],
        commands: [{ id: 'pane.splitRight', section: 'pane', when: 'terminal' }],
        effective: [{ key: 'cmd+d', command: 'pane.splitRight', when: 'terminal' }],
        user: [],
        defaults: [{ key: 'cmd+d', command: 'pane.splitRight', when: 'terminal' }],
        conflicts: [],
        problems: [],
      });
    });
    try {
      await act(async () => useStore.getState().openSettings({ page: 'terminal' }));
      const search = q<HTMLInputElement>('.settings-search input')!;
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      const typeSearch = (v: string) =>
        act(async () => {
          set.call(search, v);
          search.dispatchEvent(new Event('input', { bubbles: true }));
        });

      // 1. Matching Pages/Domains + Plugins appear with quick-jump & gear/toggle.
      await typeSearch('browser');
      expect(q('[data-search-group="pages"] [data-jump-page="browser"]')).not.toBeNull();
      expect(q('[data-search-group="plugins"] [data-plugin="browser"]')).not.toBeNull();
      expect(q('[data-search-group="plugins"] [data-plugin="browser"] [data-plugin-settings]')).not.toBeNull();
      // A page found says where it is.
      expect(q('[data-search-group="pages"] [data-jump-page="browser"]')!.textContent).toBe('Plugins & ToolsBrowser');
      await act(async () => q<HTMLButtonElement>('[data-search-group="pages"] [data-jump-page="browser"]')!.click());
      expect(useStore.getState().settingsTab?.view).toMatchObject({ page: 'browser', query: '' });

      // 2. Matching Keyboard Shortcuts surfaces with jump to Keys page filtered by query and NO false "No settings found."
      await typeSearch('split right');
      expect(q('[data-search-group="shortcuts"] [data-sel-id="pane.splitRight"]')).not.toBeNull();
      expect(host.textContent).not.toContain('No settings found.');
      await act(async () => q<HTMLButtonElement>('[data-open-shortcuts]')!.click());
      expect(useStore.getState().settingsTab?.view).toMatchObject({ page: 'keys', query: 'split right' });
    } finally {
      await act(async () => {
        definePlugins(prevPlugins);
        useKeys.setState(prevKeys);
      });
    }
  });

  it('mounts DependenciesPanel on the deps page under System & Maintenance alongside deps settings', async () => {
    const depsStatus = {
      channel: 'stable',
      manifestUrl: '',
      autoCheck: false,
      offline: false,
      lastCheckedAt: '2026-12-05T00:00:00Z',
      manifestSeq: 7,
      manifestPublishedAt: '2026-12-04T00:00:00Z',
      manifestExpiresAt: '2027-01-01T00:00:00Z',
      manifestChannel: 'stable',
      manifestActive: true,
      overrides: {},
      effective: {
        'claude-agent-sdk': {
          version: '0.3.322',
          file: 'claude-agent-sdk-0.3.322.tgz',
          integrity: 'sha512-abc',
          entrySha256: 'a'.repeat(64),
          source: 'compiled',
        },
        'subscription-gates': { version: 'claude>=2.1.0', gates: {}, source: 'compiled' },
        'code-server': { version: '4.144.0', source: 'compiled' },
        'ai-runtime': { version: '0.1.0', source: 'compiled' },
        'model-catalog': { version: 'abi-1', sha256: 'b'.repeat(64), source: 'compiled' },
      },
    };
    const depsDoctor = {
      generatedAt: '2026-12-05T00:00:00Z',
      channel: 'stable',
      manifestUrl: '',
      autoCheck: false,
      offline: false,
      manifest: {
        seq: 7,
        channel: 'stable',
        publishedAt: '2026-12-04T00:00:00Z',
        expiresAt: '2027-01-01T00:00:00Z',
        checkedAt: '2026-12-05T00:00:00Z',
        keyId: 'release-2026-v1',
        active: true,
      },
      dependencies: [
        {
          id: 'code-server',
          compiledVersion: '4.144.0',
          manifestVersion: null,
          overrideVersion: null,
          effectiveVersion: '4.144.0',
          source: 'compiled',
          status: 'ok',
        },
      ],
      hubProviders: [],
      machines: [],
    };
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u === '/api/p/deps/status') return new Response(JSON.stringify(depsStatus), { status: 200 });
      if (u === '/api/p/deps/doctor') return new Response(JSON.stringify(depsDoctor), { status: 200 });
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ method: init?.method ?? 'GET', url: u, body });
      return new Response(JSON.stringify({ values: useSettings.getState().values, problems: [] }), { status: 200 });
    });
    await act(async () => {
      useAccess.setState({ loaded: true, rev: 1, capabilities: { canAdmin: true } as never });
      useSettings.setState((s) => ({
        defs: [
          ...s.defs,
          {
            key: 'deps.channel',
            type: 'enum',
            enum: ['pinned', 'stable', 'beta'],
            default: 'pinned',
            owner: 'backend',
            admin: true,
            scope: 'app',
            section: 'deps',
            group: 'depsChannel',
            order: 10,
          },
          {
            key: 'deps.autoCheck',
            type: 'bool',
            default: false,
            owner: 'backend',
            admin: true,
            scope: 'app',
            section: 'deps',
            group: 'depsChannel',
            order: 12,
          },
        ],
        sections: [...s.sections, { id: 'deps', order: 92, domain: 'system' }],
      }));
    });

    await act(async () => useStore.getState().openSettings({ page: 'deps' }));
    expect(q('[data-domain="system"] [data-page="deps"]')?.textContent).toBe('Dependencies');
    expect(q('.setting[data-key="deps.channel"]')).not.toBeNull();
    expect(q('.setting[data-key="deps.autoCheck"]')).not.toBeNull();
    await until(() => q('[data-deps-panel]') !== null);
    expect(q('[data-deps-manifest-seq]')?.textContent).toBe('#7');
    expect(q('[data-deps-table] [data-sel-id="code-server"]')).not.toBeNull();
    expect(q('[data-deps-fallback-section]')).toBeNull();
    expect(q<HTMLButtonElement>('[data-deps-channel-summary] [data-action="check"]')!.getAttribute('aria-disabled')).toBeNull();
  });
});

describe('long lists of options', () => {
  const many: SettingDef = {
    key: 'terminal.colorScheme.dark',
    type: 'enum',
    enum: ['default', ...Object.keys(schemes)],
    default: 'default',
    scope: 'app',
    section: 'colors',
    order: 10,
  };
  const modes: SettingDef = {
    key: 'codeServer.mode',
    type: 'enum',
    enum: ['a', 'b', 'c', 'd', 'e'],
    default: 'a',
    scope: 'machine',
    section: 'codeServer',
    order: 20,
  };
  beforeEach(async () => {
    await act(async () =>
      useSettings.setState((st) => ({
        defs: [...st.defs, many, modes],
        sections: [...st.sections, { id: 'colors', order: 40 }],
        values: { ...st.values, [many.key]: { value: 'default', source: 'default' }, [modes.key]: { value: 'a', source: 'default' } },
      })),
    );
  });
  const typeIn = (v: string) =>
    act(async () => {
      const search = document.body.querySelector<HTMLInputElement>('.picker-search')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, v);
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
  const enter = () =>
    act(
      async () =>
        void document.body
          .querySelector('.picker-search')!
          .dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })),
    );

  it('chooses a color scheme in a searchable list, each with its colors', async () => {
    await act(async () => useStore.getState().openSettings({ page: 'colors' }));
    const button = q<HTMLButtonElement>(`.setting[data-key="${many.key}"] .picker-button`)!;
    expect(button.textContent).toBe('Default (matches the app)');
    await act(async () => button.click());
    expect(pickerRows()).toHaveLength(many.enum!.length);
    expect(pickerRows()[1].querySelector('.scheme-mini')).not.toBeNull();
    await typeIn('nord');
    expect(pickerRows().map((r) => r.textContent)).toEqual(['Nord']);
    await enter();
    expect(requests.at(-1)).toMatchObject({ method: 'PUT', body: { key: many.key, value: 'nord' } });
    // Focus is back on the button.
    expect(document.activeElement).toBe(q(`.setting[data-key="${many.key}"] .picker-button`));
  });

  it("offers a machine's own value of many options in the same list as the user's", async () => {
    await act(async () => useStore.getState().openSettings({ machine: 'gpu', page: 'codeServer' }));
    const button = () => q<HTMLButtonElement>(`.setting[data-key="${modes.key}"] .picker-button`)!;
    // The user's value it follows, marked so; no extra "Same as User" row.
    expect(button().textContent).toBe('a');
    expect(button().classList.contains('inherited')).toBe(true);
    await act(async () => button().click());
    expect(pickerRows().map((r) => r.textContent)).toEqual(['a', 'b', 'c', 'd', 'e']);
    await pickRow('d');
    expect(requests.at(-1)).toMatchObject({ method: 'PUT', body: { key: modes.key, value: 'd', machine: 'gpu' } });
    expect(button().classList.contains('inherited')).toBe(false);
    await act(async () => q<HTMLButtonElement>(`.setting[data-key="${modes.key}"] [data-setting-reset]`)!.click());
    expect(requests.at(-1)).toMatchObject({ method: 'DELETE', url: `/api/settings?key=${modes.key}&machine=gpu` });
  });
});

describe('terminal colors', () => {
  afterEach(() => applySettings({ values: state(), problems: [] }));
  it('come from the scheme, each replaced by the user’s own', () => {
    expect(colors('dark').background).toBe(builtinDefaults['terminal.colors.dark.background']);
    applySettings({ values: state({ 'terminal.colorScheme.dark': { value: 'dracula', source: 'global' } }), problems: [] });
    expect(colors('dark')).toMatchObject({ background: '#282a36', foreground: '#f8f8f2' });
    applySettings({
      values: state({
        'terminal.colorScheme.dark': { value: 'dracula', source: 'global' },
        'terminal.colors.dark.foreground': { value: '#ff0000', source: 'global' },
      }),
      problems: [],
    });
    expect(colors('dark')).toMatchObject({ background: '#282a36', foreground: '#ff0000' });
  });
  it('has every scheme the hub offers, with 16 colors', () => {
    const offered = (registry.i18n as string[])
      .filter((k) => k.startsWith('settings.terminal.colorScheme.dark.'))
      .map((k) => k.split('.').pop()!);
    expect(offered.length).toBeGreaterThan(5);
    for (const id of offered) {
      const c = schemeColors(id, 'dark');
      expect(c.palette, id).toHaveLength(16);
      for (const v of [c.background, c.foreground, c.cursor, c.selection, ...c.palette]) expect(v, id).toMatch(/^#[0-9a-f]{6}$/);
    }
    expect(Object.keys(schemes).sort()).toEqual(offered.filter((id) => id !== 'default').sort());
  });
});

describe('command palette', () => {
  it('ranks words that start with the query before letters in order', () => {
    expect(matchScore('spl', 'Split Right')).toBe(3);
    expect(matchScore('right', 'Split Right')).toBe(3);
    expect(matchScore('ight', 'Split Right')).toBe(2);
    expect(matchScore('spl', 'Focus Pane Left · gpu')).toBe(0);
    expect(matchScore('fpl', 'Focus Pane Left')).toBe(1);
    expect(matchScore('spri', 'Split Right')).toBe(1);
    expect(matchScore('nwt', 'New Tab')).toBe(0);
  });
});

describe('settings tab', () => {
  let hub: FakeHub;
  const tab = (t: string) => ({ root: { terminal: t }, focused: t });
  const settingsTab = () => q('.tabbar [data-nav="settings"]');
  const shownTabs = () => qa('.tabbar .tab.active').map((e) => e.dataset.nav);
  const selected = () => useTerms.getState().machines.local?.layout?.workspaces[0].selected;
  const press = (el: Element, type: string, init: MouseEventInit = {}) =>
    act(async () => {
      el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...init }));
      if (type === 'pointerdown') window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
    });

  beforeEach(async () => {
    hub = new FakeHub();
    hub.machine('local', [FakeHub.term('t1'), FakeHub.term('t2')], {
      version: 2,
      workspaces: [{ id: 'wwwwwwww', name: '', cwd: '/home/u', tabs: [tab('t1'), tab('t2')], selected: 0 }],
      selected: 0,
    });
    hub.install();
    useStore.getState().selectMachine('local');
    hub.model.subscribe('local');
    await settle();
    await act(async () => root.render(createElement(Workspace)));
  });
  afterEach(async () => {
    await act(async () => {
      useStore.getState().setViewOnly(false);
      useMenu.setState({ menu: undefined });
    });
  });

  /** Opens the settings tab and waits for its page (loaded on demand). */
  const open = async (view: Parameters<ReturnType<typeof useStore.getState>['openSettings']>[0] = {}) => {
    await act(async () => useStore.getState().openSettings(view));
    await until(() => q('[role="tabpanel"] .settings-page') !== null);
  };

  it("is a tab of this browser after the layout's, shown in place of its selected tab, which stays mounted", async () => {
    expect(settingsTab()).toBeNull();
    await open({ page: 'terminal' });
    // After the layout's tabs, last of the strip (New Tab follows it).
    const bar = [...q('.tabbar .tabs')!.children] as HTMLElement[];
    expect(bar.map((e) => e.dataset.nav ?? e.className)).toEqual([expect.any(String), expect.any(String), 'settings']);
    expect(q('.tabbar .tabs + .tabbar-new [data-new-tab]')).not.toBeNull();
    expect(settingsTab()!.textContent).toBe('Settings');
    expect(settingsTab()!.getAttribute('aria-selected')).toBe('true');
    expect(shownTabs()).toEqual(['settings']);
    // The layout's document is not changed: other clients see nothing.
    await act(settle);
    expect(hub.layout('local')!.workspaces[0]).toMatchObject({ selected: 0, tabs: [tab('t1'), tab('t2')] });
    expect(q('.tab-panes')!.hidden).toBe(true);
    expect(q('[role="tabpanel"]')!.getAttribute('aria-labelledby')).toBe('settings-tab');
    // A layout's tab chosen is shown again; the settings tab stays in the bar.
    await press(qa('.tabbar .tab[data-tab]')[1], 'pointerdown');
    expect(useStore.getState().settingsTab).toMatchObject({ active: false, view: { page: 'terminal' } });
    expect(selected()).toBe(1);
    expect(q('[role="tabpanel"]')).toBeNull();
    expect(q('.tab-panes')!.hidden).toBe(false);
    expect(settingsTab()!.getAttribute('aria-selected')).toBe('false');
    // Pressed, it is shown again at its page.
    await press(settingsTab()!, 'pointerdown');
    await until(() => q('.settings-nav button.on')?.textContent === 'Terminal');
  });

  it('keeps its search across a switch to another tab', async () => {
    await open({ page: 'terminal' });
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      const search = q<HTMLInputElement>('.settings-search input')!;
      set.call(search, 'cursor');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => runCommand('tab.select1'));
    expect(q('.settings-page')).toBeNull();
    await open();
    expect(q<HTMLInputElement>('.settings-search input')!.value).toBe('cursor');
  });

  it('closes with Close Tab and Close Pane (cmd+w) while shown, not a tab or pane of the layout', async () => {
    const focus = vi.fn();
    const off = registerPane('local', 't1', { focus });
    try {
      await open();
      expect(commandEnabled('tab.close')).toBe(true);
      await act(async () => runCommand('tab.close'));
      expect(useStore.getState().settingsTab).toBeUndefined();
      expect(settingsTab()).toBeNull();
      // The keyboard goes back to the pane of the tab shown again.
      expect(focus).toHaveBeenCalled();
      await open();
      await act(async () => runCommand('pane.close'));
      expect(useStore.getState().settingsTab).toBeUndefined();
      await act(settle);
      expect(hub.layout('local')!.workspaces[0].tabs).toEqual([tab('t1'), tab('t2')]);
      // A viewer may close it too, though not the layout's tabs.
      await act(async () => useStore.getState().setViewOnly(true));
      expect(commandEnabled('tab.close')).toBe(false);
      await open();
      expect(q('.settings-note')?.textContent).toBe('You can view these settings but not change them.');
      expect(commandEnabled('tab.close')).toBe(true);
      expect(commandEnabled('pane.close')).toBe(true);
      await act(async () => runCommand('tab.close'));
      expect(useStore.getState().settingsTab).toBeUndefined();
    } finally {
      off();
    }
  });

  it('is the last tab Next Tab and Previous Tab step through', async () => {
    expect(commandEnabled('tab.next')).toBe(true);
    await open();
    await act(async () => runCommand('tab.next'));
    expect(useStore.getState().settingsTab?.active).toBe(false);
    expect(selected()).toBe(0);
    await act(async () => runCommand('tab.next'));
    expect(selected()).toBe(1);
    await act(async () => runCommand('tab.next'));
    expect(useStore.getState().settingsTab?.active).toBe(true);
    expect(selected()).toBe(1);
    await act(async () => runCommand('tab.previous'));
    expect(useStore.getState().settingsTab?.active).toBe(false);
    expect(selected()).toBe(1);
    // The ninth is the last tab: the settings tab.
    await act(async () => runCommand('tab.select9'));
    expect(useStore.getState().settingsTab?.active).toBe(true);
    await act(async () => runCommand('tab.select1'));
    expect(useStore.getState().settingsTab?.active).toBe(false);
    expect(selected()).toBe(0);
    // Closed, the ninth is the layout's last again.
    await act(async () => useStore.getState().openSettings(false));
    await act(async () => runCommand('tab.select9'));
    expect(selected()).toBe(1);
  });

  it('is not renamed, dragged, split or detached: its menu has Close alone, as its middle click', async () => {
    await open();
    const el = settingsTab()!;
    expect(el.dataset.tab).toBeUndefined();
    expect(el.getAttribute('draggable')).toBeNull();
    await press(el, 'dblclick');
    expect(useStore.getState().renaming).toBeUndefined();
    await press(el, 'contextmenu');
    const entries = useMenu.getState().menu!.entries;
    expect(entries.map((e) => (e === 'sep' ? e : e.label))).toEqual(['Close Tab']);
    await act(async () => void (entries[0] as { run(): void }).run());
    expect(useStore.getState().settingsTab).toBeUndefined();
    await open();
    await press(settingsTab()!, 'auxclick', { button: 1 });
    expect(useStore.getState().settingsTab).toBeUndefined();
    // Its ×.
    await open();
    await act(async () => settingsTab()!.querySelector<HTMLButtonElement>('.tab-close')!.click());
    expect(useStore.getState().settingsTab).toBeUndefined();
  });

  it('stays as machines are switched, and shows where the machine has no workspace to show', async () => {
    await open({ page: 'notifications' });
    hub.machine('gpu');
    await act(async () => useStore.getState().selectMachine('gpu'));
    expect(useStore.getState().settingsTab).toMatchObject({ active: true, view: { page: 'notifications' } });
    expect(settingsTab()).not.toBeNull();
    expect(q('[role="tabpanel"] .settings-nav button.on')?.textContent).toBe('Notifications');
    // Not shown, the empty workspace's note is, with the tab in the bar.
    await act(async () => useStore.getState().showSettingsTab(false));
    expect(q('.workspace-body.empty')).not.toBeNull();
    expect(q('.tabbar')!.hasAttribute('data-empty')).toBe(false);
    await press(settingsTab()!, 'pointerdown');
    await until(() => q('[role="tabpanel"] .settings-page') !== null);
    expect(q('.workspace-body.empty')).toBeNull();
    // Closed, the bar is empty but for the sidebar's toggle.
    await act(async () => runCommand('tab.close'));
    expect(q('.tabbar')!.hasAttribute('data-empty')).toBe(true);
    expect(q('.tabbar .tabs')).toBeNull();
  });

  it('is kept in this browser across a reload, and what it cannot read is no tab', async () => {
    await act(async () => useStore.getState().openSettings({ page: 'notifications', machine: 'gpu', row: 'x', query: 'y' }));
    // Its page and scope, not the search or the row it was opened at.
    expect(JSON.parse(storage.get('settingsTab')!)).toEqual({ view: { page: 'notifications', machine: 'gpu' }, active: true });
    vi.resetModules();
    const fresh = await import('../state/store');
    expect(fresh.useStore.getState().settingsTab).toEqual({ view: { page: 'notifications', machine: 'gpu' }, active: true });
    await act(async () => useStore.getState().showSettingsTab(false));
    expect(fresh.loadSettingsTab()).toEqual({ view: { page: 'notifications', machine: 'gpu' }, active: false });
    storage.set('settingsTab', '{nope');
    expect(fresh.loadSettingsTab()).toBeUndefined();
    storage.set('settingsTab', JSON.stringify({ view: 3, active: 'yes' }));
    expect(fresh.loadSettingsTab()).toEqual({ view: {}, active: false });
    storage.set('settingsTab', JSON.stringify({ view: { page: 7, machine: 'gpu' }, active: true }));
    expect(fresh.loadSettingsTab()).toEqual({ view: { machine: 'gpu' }, active: true });
    await act(async () => useStore.getState().openSettings(false));
    expect(fresh.loadSettingsTab()).toBeUndefined();
  });
});
