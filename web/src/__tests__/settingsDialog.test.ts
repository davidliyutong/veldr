// @vitest-environment jsdom
// The settings dialog as a user meets it: scopes (the user's, a machine's),
// controls per type that save through the API without losing the page,
// terminal colors from schemes, and the keyboard shortcuts page.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const connMock = vi.hoisted(() => ({ setTheme: () => {}, api: () => Promise.resolve({}), retry: vi.fn(), stop: vi.fn() }));
vi.mock('../lib/conn', () => ({ conn: connMock }));

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import registry from '../../../spec/generated/registry.json';
import { SettingsDialog, formatNumber, machineScoped } from '../components/SettingsDialog';
import { applySettings, builtinDefaults, useSettings, type SettingDef, type SettingState } from '../settings';
import { colors } from '../prefs';
import { schemeColors, schemes } from '../terminal/schemes';
import { useStore } from '../state/store';
import type { MachineState } from '../lib/machine';
import { matchScore } from '../components/Palette';
import { closeTopDialog } from '../dialogClose';
import { useDialog } from '../dialog';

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
      { id: 'terminal', order: 30 },
      { id: 'notifications', order: 50 },
      { id: 'codeServer', order: 60, advanced: true },
      { id: 'gui', order: 70, advanced: true },
    ],
    values: state(),
    problems: [],
    file: '/home/u/.config/app/settings.json',
  });
  useStore.getState().setMachines(machines);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(SettingsDialog)));
});

afterEach(async () => {
  await act(async () => useStore.getState().openSettings(false));
  await act(async () => root.unmount());
  host.remove();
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

describe('settings dialog', () => {
  it('offers its pages in a searchable list, which a phone shows instead of the navigation', async () => {
    await act(async () => useStore.getState().openSettings({ page: 'terminal' }));
    const button = q<HTMLButtonElement>('.settings-nav-pick .picker-button')!;
    expect(button.textContent).toBe('Terminal');
    await act(async () => button.click());
    expect([...document.body.querySelectorAll<HTMLElement>('.picker-row, .picker-group')].map((r) => r.textContent)).toEqual([
      'Terminal',
      'Notifications',
      'Plugins',
      'Keyboard Shortcuts',
      'Advanced',
      'VS Code',
      'Program Windows',
    ]);
    await pickRow('Keyboard Shortcuts');
    expect(q('.settings-nav button.on')?.textContent).toBe('Keyboard Shortcuts');
    expect(q('.settings-nav-pick .picker-button')?.textContent).toBe('Keyboard Shortcuts');
  });

  it('closes with Close (cmd+w in the desktop app), as with Escape', async () => {
    await act(async () => useStore.getState().openSettings({ page: 'terminal' }));
    let closed = false;
    await act(async () => void (closed = closeTopDialog()));
    expect(closed).toBe(true);
    expect(useStore.getState().settings).toBeUndefined();
  });

  it('lists sections, the advanced ones last, and one scope per machine', async () => {
    await act(async () => useStore.getState().openSettings({ page: 'terminal' }));
    expect(qa('.settings-nav button').map((b) => b.textContent)).toEqual([
      'Terminal',
      'Notifications',
      'Plugins',
      'Keyboard Shortcuts',
      'VS Code',
      'Program Windows',
    ]);
    expect(q('.settings-nav-heading')?.textContent).toBe('Advanced');
    // User, and the machines in a searchable list, whatever their number.
    expect(qa('.settings-scopes button').map((b) => b.textContent)).toEqual(['User', 'Machine']);
    await act(async () => q<HTMLButtonElement>('.settings-scope-machine')!.click());
    expect(pickerRows().map((r) => r.textContent)).toEqual(['macThis computer', 'gpu-boxu@gpu']);
    await pickRow('gpu-boxu@gpu');
    expect(q('.settings-scopes .on')?.textContent).toBe('gpu-box');
    // A page the machine has none of shows its overview.
    expect(q('.settings-nav button.on')?.textContent).toBe('Overview');
    await act(async () => byText('.settings-scopes button', 'User').click());
    expect(q('.settings-scopes .on')?.textContent).toBe('User');
    await act(async () => byText('.settings-nav button', 'Terminal').click());
    // Groups head their settings; no setting shows its id.
    expect(qa('.settings-group').map((h) => h.textContent)).toEqual(['Text', 'Cursor', 'Behavior']);
    expect(host.textContent).not.toContain('terminal.fontSize');
  });

  it('steps a number, keeps the field focused and marks the setting modified', async () => {
    await act(async () => useStore.getState().openSettings({ page: 'terminal' }));
    const row = q('.setting[data-key="terminal.scrollback"]')!;
    expect(row.textContent).toContain('lines');
    expect(row.textContent).toContain(`${formatNumber(0)}–${formatNumber(100000)}`);
    expect(row.textContent).not.toContain('e+');
    const plus = row.querySelectorAll('button')[2];
    plus.focus();
    await act(async () => plus.click());
    expect(requests.at(-1)).toMatchObject({ method: 'PUT', body: { key: 'terminal.scrollback', value: 11000 } });
    expect(q('.setting[data-key="terminal.scrollback"]')?.classList.contains('modified')).toBe(true);
    // The same element keeps the keyboard: the page was not rebuilt.
    expect(document.activeElement).toBe(plus);
    // A typed value out of range is brought into it.
    const input = row.querySelector<HTMLInputElement>('input')!;
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      set.call(input, '5000000');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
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
    // Escape closed the list, not the dialog.
    expect(pickerRows()).toHaveLength(0);
    expect(q('.settings')).not.toBeNull();
    // Every value is a chip that removes it.
    expect(qa('.list-chip').map((c) => c.textContent)).toEqual(['codex', 'droid', 'my-agent']);
    await act(async () => qa('.list-chip button')[0].click());
    expect(requests.at(-1)?.body).toMatchObject({ value: ['droid', 'my-agent'] });
  });

  it("shows a machine's own settings, which follow the user's until set", async () => {
    await act(async () => useStore.getState().openSettings({ machine: 'gpu' }));
    expect(q('.settings-scopes .on')?.textContent).toBe('gpu-box');
    expect(qa('.settings-nav button').map((b) => b.textContent)).toEqual(['Overview', 'VS Code', 'Program Windows']);
    expect(q('.settings-body')?.textContent).toContain('u@gpu');
    await act(async () => byText('.settings-nav button', 'VS Code').click());
    const select = q<HTMLSelectElement>('.setting[data-key="codeServer.install"] select')!;
    expect(select.options[0].textContent).toBe('Same as User (Upload from this computer)');
    await act(async () => {
      select.value = 'existing';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(requests.at(-1)).toMatchObject({ method: 'PUT', body: { key: 'codeServer.install', value: 'existing', machine: 'gpu' } });
    // Back to the user's value: the machine's own is removed.
    await act(async () => {
      select.value = '';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(requests.at(-1)).toMatchObject({ method: 'DELETE', url: '/api/settings?key=codeServer.install&machine=gpu' });
    // On, Off and a few options stay a native select.
    expect(q('.setting[data-key="gui.enabled"] select')).toBeNull();
    await act(async () => byText('.settings-nav button', 'Program Windows').click());
    expect(q<HTMLSelectElement>('.setting[data-key="gui.enabled"] select')!.options).toHaveLength(3);
    // The local machine has no program windows of its own.
    expect(machineScoped(defs[5], machines[0])).toBe(false);
    expect(machineScoped(defs[4], machines[0])).toBe(true);
  });

  it('shows only Stop while connecting/retrying, and Retry/Disable once stopped on the machine page', async () => {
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
    expect(statusButtons()).toEqual(['Stop']);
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

  it('edits an SSH machine target in place via atomic replacement and keeps the settings dialog on the new machine', async () => {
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
    // Escape cancels editing without closing SettingsDialog.
    await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    expect(targetSetting().querySelector('input')).toBeNull();
    expect(q('.settings')).not.toBeNull();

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
    await vi.waitFor(() => expect(requests.some((r) => r.method === 'PUT' && r.url === '/api/m/gpu/target')).toBe(true));
    expect(requests.find((r) => r.url === '/api/m/gpu/target')?.body).toEqual({ target: 'u@gpu-new' });
    // Settings stayed on the replaced machine overview with the new id and target.
    expect(useStore.getState().order).toEqual(['local', 'gpu-new-id']);
    expect(q('.settings-scopes .on')?.textContent).toBe('gpu-box');
    expect(targetSetting().querySelector('code')?.textContent).toBe('u@gpu-new');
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
  beforeEach(() =>
    useSettings.setState((st) => ({
      defs: [...st.defs, many, modes],
      sections: [...st.sections, { id: 'colors', order: 40 }],
      values: { ...st.values, [many.key]: { value: 'default', source: 'default' }, [modes.key]: { value: 'a', source: 'default' } },
    })),
  );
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

  it("offers a machine's own value of many options in a list that starts with the user's", async () => {
    await act(async () => useStore.getState().openSettings({ machine: 'gpu', page: 'codeServer' }));
    const button = q<HTMLButtonElement>(`.setting[data-key="${modes.key}"] .picker-button`)!;
    expect(button.textContent).toBe('Same as User (a)');
    await act(async () => button.click());
    expect(pickerRows().map((r) => r.textContent)).toEqual(['Same as User (a)', 'a', 'b', 'c', 'd', 'e']);
    await pickRow('d');
    expect(requests.at(-1)).toMatchObject({ method: 'PUT', body: { key: modes.key, value: 'd', machine: 'gpu' } });
    await act(async () => q<HTMLButtonElement>(`.setting[data-key="${modes.key}"] .picker-button`)!.click());
    await pickRow('Same as User (a)');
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
