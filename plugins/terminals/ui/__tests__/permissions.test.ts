// @vitest-environment jsdom
// The macOS permissions in the settings: shown only in the desktop app on macOS,
// in the user's Terminal page (and its search), with the state the hub
// reports for terminals and for the app, read again when the window comes
// back to the front; its buttons ask the shell, and what to restart comes
// with the matching action after asking. The commands open System Settings
// and the row.
import { APP_NAME, APP_SLUG, HOLDER_BIN } from '@workspace/client-core/brand';
import { fillInput } from '@workspace/ui/testing/input';
import { installMachineSidebar } from '../../../machines/ui/sidebar';
import { beforeAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DesktopShell } from '@workspace/desktop-contract';

const bridge = vi.hoisted(() => ({ shell: undefined as DesktopShell | undefined }));
vi.mock('../../../../renderer/src/host/desktop/bridge', () => ({
  readDesktopShell: () => bridge.shell,
}));
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';
import { installPrivacy as installTerminals } from '../privacy';
import { SettingsPage } from '../../../../renderer/src/components/SettingsPage';
import { builtinDefaults, useSettings, type SettingDef, type SettingState } from '@host/settings';
import { useStore } from '../../../../renderer/src/state/store';
import { useDialog } from '@workspace/ui/dialogState';
import { commandEnabled, commandShown, runCommand } from '../../../../renderer/src/commands/keymap';
import '../../../../renderer/src/commands/commands';
import type { MachineState } from '@host/machine';
import { mountResidents } from '../../../../renderer/src/plugin-host/platform/resident';

beforeAll(() => mountResidents(installMachineSidebar, installTerminals));

const base: DesktopShell = {
  onCommand: () => () => {},
  pathForFile: () => '',
  onOpenFolders: () => () => {},
  setDisabledCommands: () => {},
  setUnsaved: () => {},
  onCloseRequest: () => () => {},
  answerClose: () => {},
};
const asked: string[] = [];
const mac: DesktopShell = {
  ...base,
  privacy: {
    grant: ({ permission, programs }) => asked.push(['grant', permission, ...programs].join(' ')),
    relaunch: () => asked.push('relaunch'),
  },
};

const defs: SettingDef[] = [
  {
    owner: 'ui',
    key: 'terminal.fontSize',
    type: 'number',
    default: 13,
    min: 6,
    max: 40,
    scope: 'app',
    section: 'terminal',
    group: 'text',
    order: 20,
  },
  { owner: 'ui', key: 'terminal.cursorBlink', type: 'bool', default: true, scope: 'app', section: 'terminal', group: 'cursor', order: 60 },
  { owner: 'ui', key: 'notifications.sound', type: 'bool', default: true, scope: 'app', section: 'notifications', order: 10 },
  {
    owner: 'backend',
    key: 'codeServer.install',
    type: 'enum',
    enum: ['push', 'existing'],
    default: 'push',
    scope: 'machine',
    section: 'codeServer',
    order: 10,
  },
];
const machines: MachineState[] = [
  { id: 'local', label: 'mac', kind: 'local', status: 'ready', enabled: true, updated_at: 0 },
  { id: 'gpu', label: 'gpu-box', kind: 'ssh', target: 'u@gpu', status: 'ready', enabled: true, updated_at: 0 },
];

const ui = withTestRoot();
let requests: { method: string; url: string }[];
let privacy: {
  files: string;
  terminals: string;
  accessibility: { app: string; terminals: string };
  hc: string;
  kind?: string;
};

beforeEach(async () => {
  asked.length = 0;
  requests = [];
  privacy = {
    files: 'granted',
    terminals: 'denied',
    accessibility: { app: 'denied', terminals: 'denied' },
    hc: '/Users/u/.veldr-desktop/hc/herdr-core',
    kind: 'herdr-core',
  };
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    requests.push({ method: init?.method ?? 'GET', url: String(url) });
    if (String(url) === '/api/m/local/privacy') return new Response(JSON.stringify(privacy), { status: 200 });
    if (String(url) === '/api/m/local/hc/restart') return new Response('{"running":true}', { status: 200 });
    return new Response('{"error":"unknown"}', { status: 404 });
  });
  const values: Record<string, SettingState> = {};
  for (const [k, v] of Object.entries(builtinDefaults)) values[k] = { value: v, source: 'default' };
  useSettings.setState({
    loaded: true,
    defs,
    sections: [
      { id: 'terminal', order: 30, domain: 'terminal' },
      { id: 'notifications', order: 50, domain: 'general' },
      { id: 'codeServer', order: 65, domain: 'plugins' },
    ],
    values,
    problems: [],
    file: '/u/settings.json',
  });
  useStore.getState().setMachines(machines);
  useStore.setState({ connected: true, toasts: [] });

  await ui.renderAsync(createElement(SettingsPage));
});

afterEach(async () => {
  await act(async () => useStore.getState().openSettings(false));
  await ui.unmount();
  useDialog.setState({ current: undefined });
  vi.unstubAllGlobals();
  bridge.shell = undefined;
});

const q = (sel: string) => ui.host.querySelector<HTMLElement>(sel);
const qa = (sel: string) => [...ui.host.querySelectorAll<HTMLElement>(sel)];
const row = () => q('.setting[data-key="fullDiskAccess"]');
const accessibility = () => q('.setting[data-key="accessibility"]');
const button = (text: string, of = row()) => [...(of?.querySelectorAll('button') ?? [])].find((b) => b.textContent === text);
const states = (of = row()) =>
  [...(of?.querySelectorAll('.permission-access .permission-state') ?? [])].map((s) => s.getAttribute('data-access'));
const programs = () => [...row()!.querySelectorAll('.permission-access code')].map((c) => c.textContent);
const labels = () => [...row()!.querySelectorAll('.permission-state')].map((s) => s.textContent);
const privacyReads = () => requests.filter((r) => r.url === '/api/m/local/privacy').length;
const open = async (view: Parameters<ReturnType<typeof useStore.getState>['openSettings']>[0]) => {
  await act(async () => useStore.getState().openSettings(view));
  await act(async () => {});
};
/** Answers the confirmation shown and returns its title. */
const reply = async (ok: boolean) => {
  await vi.waitFor(() => expect(useDialog.getState().current?.kind).toBe('confirm'));
  const req = useDialog.getState().current!;
  useDialog.setState({ current: undefined });
  if (req.kind !== 'confirm') throw new Error(req.kind);
  req.resolve(ok);
  await act(async () => {});
  return req.title;
};

describe('macOS permissions in the settings', () => {
  it('is not shown in a browser, nor in the desktop app on Windows and Linux', async () => {
    for (const shell of [undefined, base]) {
      bridge.shell = shell;
      await open({ page: 'terminal' });
      expect(q('.settings-page-title')?.textContent).toBe('Terminal');
      expect(row()).toBeNull();
      expect(qa('.settings-group').map((h) => h.textContent)).toEqual(['Text', 'Cursor']);
      expect(commandEnabled('app.fullDiskAccess')).toBe(false);
      expect(commandShown('app.fullDiskAccess')).toBe(false);
      await open(false);
    }
    expect(privacyReads()).toBe(0);
  });

  it("ends the user's Terminal page on macOS, with the hub's state of terminals and the app", async () => {
    bridge.shell = mac;
    await open({ page: 'terminal' });
    expect(qa('.settings-group').map((h) => h.textContent)).toEqual(['Text', 'Cursor', 'Permissions']);
    expect(row()?.querySelector('.setting-title')?.textContent).toBe('Full Disk Access');
    expect(row()?.textContent).toContain('other apps’ data');
    expect(programs()).toEqual(['herdr-core', 'veldr']);
    expect(states()).toEqual(['denied', 'granted']);
    expect(labels()).toEqual(['Not granted', 'Granted']);
    expect(commandShown('app.fullDiskAccess')).toBe(true);
    // Not in a machine's scope, nor on another page.
    await open({ machine: 'local', page: 'codeServer' });
    expect(row()).toBeNull();
    await open({ page: 'notifications' });
    expect(row()).toBeNull();
  });

  it('names the installed PTY holder when terminals use the built-in core', async () => {
    bridge.shell = mac;
    privacy = { ...privacy, hc: `/Users/u/.${APP_SLUG}-desktop/hosts/mac-1/${HOLDER_BIN}`, kind: 'internal' };
    await open({ page: 'terminal' });
    expect(programs()).toEqual([HOLDER_BIN, APP_NAME]);
    await act(async () => button('Grant Access…')!.click());
    expect(asked).toEqual(['grant fullDiskAccess internal']);
  });

  it('asks the shell for each permission with the programs that lack it', async () => {
    bridge.shell = mac;
    await open({ page: 'terminal' });
    await act(async () => button('Grant Access…')!.click());
    expect(states(accessibility())).toEqual(['denied', 'denied']);
    await act(async () => button('Grant Access…', accessibility())!.click());
    expect(asked).toEqual(['grant fullDiskAccess herdr-core', 'grant accessibility herdr-core app']);
    // It applies to running programs: nothing to restart.
    expect(accessibility()?.querySelector('.permission-after')).toBeNull();
  });

  it('reads the state again when the window comes back, and says what to restart while one lacks it', async () => {
    bridge.shell = mac;
    await open({ page: 'terminal' });
    const reads = privacyReads();
    expect(row()?.textContent).toContain('restart the terminal service and open new terminals');
    expect(button('Quit and Reopen…')).toBeUndefined();

    // Granted to herdr-core only after the terminal service restarted; the
    // app was turned off.
    privacy = { ...privacy, files: 'denied' };
    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(privacyReads()).toBe(reads + 1);
    expect(states()).toEqual(['denied', 'denied']);
    await act(async () => button('Restart Terminal Service…')!.click());
    privacy = { ...privacy, terminals: 'granted' };
    expect(await reply(true)).toBe('Restart the terminal service of mac?');
    await vi.waitFor(() => expect(requests.some((r) => r.method === 'POST' && r.url === '/api/m/local/hc/restart')).toBe(true));
    await vi.waitFor(() => expect(states()).toEqual(['granted', 'denied']));
    expect(button('Restart Terminal Service…')).toBeUndefined();

    // Quitting and reopening the app is asked first.
    await act(async () => button('Quit and Reopen…')!.click());
    expect(await reply(false)).toBe('Quit and reopen veldr?');
    expect(asked).toEqual([]);
    await act(async () => button('Quit and Reopen…')!.click());
    await reply(true);
    expect(asked).toEqual(['relaunch']);
  });

  it('retires a pending focus refresh when a newer read finishes or the row closes', async () => {
    bridge.shell = mac;
    await open({ page: 'terminal' });
    const reads: { resolve: (value: Response) => void; signal: AbortSignal }[] = [];
    vi.stubGlobal(
      'fetch',
      (_: string, init: RequestInit) => new Promise<Response>((resolve) => reads.push({ resolve, signal: init.signal! })),
    );
    const focus = () => window.dispatchEvent(new Event('focus'));
    focus();
    focus();
    expect(reads[0].signal.aborted).toBe(true);
    await act(async () => reads[1].resolve(Response.json({ ...privacy, terminals: 'granted' })));
    await act(async () => reads[0].resolve(Response.json(privacy)));
    expect(states()).toEqual(['granted', 'granted']);
    focus();
    await open({ page: 'notifications' });
    expect(reads[2].signal.aborted).toBe(true);
    reads[2].resolve(Response.json(privacy));
  });

  it('only shows the state and System Settings once both have it', async () => {
    bridge.shell = mac;
    privacy = { ...privacy, terminals: 'granted' };
    await open({ page: 'terminal' });
    expect(states()).toEqual(['granted', 'granted']);
    expect([...row()!.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Open System Settings…']);
    expect(row()?.textContent).not.toContain('drag into its list');
    await act(async () => button('Open System Settings…')!.click());
    expect(asked).toEqual(['grant fullDiskAccess']);
  });

  it('shows unknown when the hub cannot tell, and nothing to restart', async () => {
    bridge.shell = mac;
    privacy = { files: 'unknown', terminals: 'unknown', accessibility: { app: 'unknown', terminals: 'unknown' }, hc: '' };
    await open({ page: 'terminal' });
    expect(states()).toEqual(['unknown', 'unknown']);
    expect(labels()).toEqual(['Unknown', 'Unknown']);
    expect(row()?.querySelectorAll('.permission-after').length).toBe(0);
    expect(button('Grant Access…')).toBeDefined();
  });

  it('is found by a search of the user settings', async () => {
    bridge.shell = mac;
    await open({ page: 'notifications' });
    const search = q('.settings-search input') as HTMLInputElement;
    await fillInput(search, 'full disk');
    await act(async () => {});
    expect(row()).not.toBeNull();
    expect(ui.host.textContent).not.toContain('No settings match');
  });

  it('opens from the commands, which macOS alone offers', async () => {
    bridge.shell = mac;
    for (const [command, permission, programs] of [
      ['app.fullDiskAccess', 'fullDiskAccess', 'herdr-core'],
      ['app.accessibility', 'accessibility', 'herdr-core app'],
    ]) {
      asked.length = 0;
      expect(commandEnabled(command)).toBe(true);
      await act(async () => {
        runCommand(command);
      });
      await vi.waitFor(() => expect(asked).toEqual([`grant ${permission} ${programs}`]));
      expect(useStore.getState().settingsTab).toEqual({ view: { page: 'terminal', row: permission }, active: true });
      expect(q(`.setting[data-key="${permission}"]`)).not.toBeNull();
    }
  });
});
