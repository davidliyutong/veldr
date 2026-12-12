// @vitest-environment jsdom
//
// A failed display in the status bar shows the hub's error when clicked,
// not only in a tooltip.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../lib/conn', () => ({ conn: { api: () => Promise.resolve({}), setTheme: () => {} } }));

import { describeGuiError, GuiMachineStatus, GuiTray } from '../plugins/gui/GuiMenus';
import { useGui } from '../plugins/gui/state';
import { setLocale } from '../i18n';
import { tooltipText } from './tooltipText';
import { useStore } from '../state/store';
import type { MachineState } from '../lib/machine';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
  useGui.setState({ machines: {}, dismissed: {} });
  setLocale('en');
});

const machine = (status: string) =>
  useStore.getState().setMachines([{ id: 'ws2', label: 'ws2', kind: 'ssh', status, saved: true } as unknown as MachineState]);

function renderTray() {
  const host = document.createElement('footer');
  host.className = 'statusbar';
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(createElement(GuiTray)));
  return host;
}

describe('display error', () => {
  it('opens the error on click and closes on Escape', () => {
    const error = 'xvfb: exit status 1: cannot open /dev/dri';
    machine('ready');
    useGui.setState({ machines: { ws2: { m: 'ws2', phase: 'error', error, windows: [] } } });
    const host = renderTray();
    const note = host.querySelector<HTMLButtonElement>('button.gui-note.error')!;
    expect(note).not.toBeNull();
    expect(document.querySelector('.gui-error')).toBeNull();
    act(() => note.click());
    expect(document.querySelector('.gui-error-text')?.textContent).toBe(error);
    expect(note.getAttribute('aria-expanded')).toBe('true');
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(document.querySelector('.gui-error')).toBeNull();
    // The settings button opens the machine's settings, where its display
    // can be turned off.
    act(() => note.click());
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('.gui-error-actions button')];
    expect(buttons).toHaveLength(3);
    act(() => buttons[1].click());
    expect(useStore.getState().settingsTab?.view.page).toBe('gui');
    expect(document.querySelector('.gui-error')).toBeNull();
  });

  it('dismisses the error until the display fails again after recovering', () => {
    machine('ready');
    const st = (phase: 'error' | 'ready') => ({ m: 'ws2', phase, error: phase === 'error' ? 'boom' : undefined, windows: [] });
    act(() => useGui.getState().setState(st('error')));
    const host = renderTray();
    act(() => host.querySelector<HTMLButtonElement>('button.gui-note.error')!.click());
    const dismiss = [...document.querySelectorAll<HTMLButtonElement>('.gui-error-actions button')].at(-1)!;
    act(() => dismiss.click());
    expect(host.querySelector('button.gui-note.error')).toBeNull();
    // Retrying fails again: still hidden.
    act(() => useGui.getState().setState(st('error')));
    expect(host.querySelector('button.gui-note.error')).toBeNull();
    // Recovered, then failed: shown again.
    act(() => useGui.getState().setState(st('ready')));
    act(() => useGui.getState().setState(st('error')));
    expect(host.querySelector('button.gui-note.error')).not.toBeNull();
  });

  it('opens a machine’s overrides for now from its note in a popover that gives the keyboard back', () => {
    machine('ready');
    useGui.setState({ machines: { ws2: { m: 'ws2', phase: 'ready', windows: [], overrides: { paused: true } } } });
    const host = renderTray();
    const note = host.querySelector<HTMLButtonElement>('button.gui-note.temporary')!;
    expect(note.getAttribute('aria-haspopup')).toBe('dialog');
    act(() => note.focus());
    act(() => note.click());
    const card = document.querySelector<HTMLElement>('.gui-overrides-card')!;
    expect(card.getAttribute('role')).toBe('dialog');
    expect(card.querySelector('[data-override="paused"]')).not.toBeNull();
    act(() => void card.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    expect(document.querySelector('.gui-overrides-card')).toBeNull();
    expect(document.activeElement).toBe(note);
  });

  it('shows nothing for a machine that is not connected', () => {
    machine('disabled');
    useGui.setState({ machines: { ws2: { m: 'ws2', phase: 'error', error: 'boom', windows: [] } } });
    const host = renderTray();
    expect(host.querySelector('.gui-note')).toBeNull();
    act(() => machine('ready'));
    act(() => useGui.getState().setState({ m: 'ws2', phase: 'disconnected', windows: [] }));
    expect(host.querySelector('.gui-note')).toBeNull();
  });

  it('explains /tmp/.X11-unix ownership errors with a copyable fix command', () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    machine('ready');
    useGui.setState({
      machines: {
        ws2: {
          m: 'ws2',
          phase: 'error',
          error: '/tmp/.X11-unix is owned by openbot (uid 999)',
          error_detail: {
            code: 'x11_dir_owner',
            path: '/tmp/.X11-unix',
            owner: 'openbot (uid 999)',
            user: 'ubuntu (uid 1000)',
            mode: '1777',
          },
          windows: [],
        },
      },
    });
    const host = renderTray();
    act(() => host.querySelector<HTMLButtonElement>('button.gui-note.error')!.click());
    const hint = document.querySelector('.gui-error-hint')?.textContent ?? '';
    expect(hint).toContain('openbot (uid 999)');
    expect(hint).toContain('ubuntu (uid 1000)');
    expect(hint).toContain('1777');
    const cmd = 'sudo chown root:root /tmp/.X11-unix && sudo chmod 1777 /tmp/.X11-unix';
    expect(document.querySelector('.gui-error-text')?.textContent).toBe(cmd);
    const copy = document.querySelector<HTMLButtonElement>('.gui-error-actions button')!;
    expect(copy.textContent).toBe('Copy command');
    act(() => copy.click());
    expect(writeText).toHaveBeenCalledWith(cmd);
  });

  it('localizes X11 directory hints, supports legacy nodes, and never builds commands for non-standard paths', () => {
    setLocale('zh-CN');
    const owner = describeGuiError(undefined, {
      code: 'x11_dir_owner',
      path: '/tmp/.X11-unix',
      owner: 'openbot (uid 999)',
      user: 'ubuntu (uid 1000)',
      mode: '1777',
    });
    expect(owner.hint).toContain('openbot (uid 999)');
    expect(owner.hint).toContain('sticky bit');
    expect(owner.command).toBe('sudo chown root:root /tmp/.X11-unix && sudo chmod 1777 /tmp/.X11-unix');

    // Non-standard path: never construct a sudo command from wire input.
    const unsafe = describeGuiError(undefined, {
      code: 'x11_dir_owner',
      path: '/tmp/.X11-unix; rm -rf /',
      owner: 'openbot (uid 999)',
      user: 'ubuntu (uid 1000)',
      mode: '1777',
    });
    expect(unsafe.command).toBeUndefined();

    // Missing sticky bit: omits sudo when owned by the current user.
    expect(describeGuiError(undefined, { code: 'x11_dir_mode', path: '/tmp/.X11-unix', mode: '0777', owned_by_self: true }).command).toBe(
      'chmod 1777 /tmp/.X11-unix',
    );
    expect(describeGuiError(undefined, { code: 'x11_dir_mode', path: '/tmp/.X11-unix', mode: '0777' }).command).toBe(
      'sudo chmod 1777 /tmp/.X11-unix',
    );

    // Symlink: explains without suggesting a destructive command.
    const sym = describeGuiError(undefined, { code: 'x11_dir_symlink', path: '/tmp/.X11-unix' });
    expect(sym.hint).toContain('符号链接');
    expect(sym.command).toBeUndefined();

    // Older nodes that only send the legacy error string still get a hint.
    const legacy = describeGuiError('agent gui: /tmp/.X11-unix is not a directory owned by root or the user with the sticky bit');
    expect(legacy.hint).toContain('ls -ld /tmp/.X11-unix');
    expect(legacy.command).toBe('sudo chown root:root /tmp/.X11-unix && sudo chmod 1777 /tmp/.X11-unix');

    // Settings status tooltip also uses the localized explanation.
    useGui.setState({
      machines: {
        ws2: {
          m: 'ws2',
          phase: 'error',
          error: 'raw',
          error_detail: {
            code: 'x11_dir_owner',
            path: '/tmp/.X11-unix',
            owner: 'openbot (uid 999)',
            user: 'ubuntu (uid 1000)',
            mode: '1777',
          },
          windows: [],
        },
      },
    });
    const host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root!.render(createElement(GuiMachineStatus, { m: 'ws2' })));
    // The hint and the command are its tooltip.
    const hint = tooltipText(host.querySelector<HTMLElement>('.gui-state')!);
    expect(hint).toContain('openbot (uid 999)');
    expect(hint).toContain('sudo chown root:root /tmp/.X11-unix');
  });
});

describe('program windows', () => {
  it('lists the windows of several machines in a searchable list and opens the one chosen', async () => {
    useStore
      .getState()
      .setMachines([
        { id: 'ws2', label: 'ws2', kind: 'ssh', status: 'ready' } as unknown as MachineState,
        { id: 'gpu', label: 'gpu', kind: 'ssh', status: 'ready' } as unknown as MachineState,
      ]);
    useGui.setState({
      machines: {
        ws2: { m: 'ws2', phase: 'ready', windows: [{ id: 1, title: 'xterm', w: 640, h: 480 }] },
        gpu: {
          m: 'gpu',
          phase: 'ready',
          windows: [
            { id: 2, title: 'paraview', w: 800, h: 600 },
            { id: 3, title: '', w: 300, h: 200 },
          ],
        },
      },
    });
    const opened = vi.fn(() => ({ focus() {} }) as unknown as Window);
    vi.stubGlobal('open', opened);
    const host = renderTray();
    const button = host.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]')!;
    act(() => button.focus());
    await act(async () => button.click());
    const rows = () => [...document.body.querySelectorAll<HTMLElement>('.picker-row, .picker-group')].map((r) => r.textContent);
    expect(rows()).toEqual(['ws2', 'xterm640×480', 'gpu', 'paraview800×600', 'Untitled window300×200']);
    const search = document.body.querySelector<HTMLInputElement>('.picker-search')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, 'para');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(rows()).toEqual(['gpu', 'paraview800×600']);
    await act(async () => search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
    expect(opened).toHaveBeenCalledWith(expect.stringContaining('/m/gpu/gui/2'), expect.any(String), expect.any(String));
    expect(document.activeElement).toBe(button);
    vi.unstubAllGlobals();
  });
});
