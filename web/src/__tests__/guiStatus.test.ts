// @vitest-environment jsdom
//
// A machine's display state in the settings names the kind of display that
// draws with the GPU and, on machines with several NVIDIA GPUs, the one
// windows of Vulkan programs come from. A program window's menu in the
// lists of windows opens it, shows the terminal its program runs in, and
// asks it to close.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../lib/conn', () => ({ conn: { api: () => Promise.resolve({}), setTheme: () => {} } }));

import { GuiMachineStatus, GuiTray, guiWindowMenu } from '../plugins/gui/GuiMenus';
import { useGui, type GuiState } from '../plugins/gui/state';
import { onCloseAsked } from '../plugins/gui/collapsed';
import { setLocale } from '../i18n';
import { tooltipText } from './tooltipText';
import { actions } from '../actions';
import { isItem, useMenu, type MenuEntry } from '../contextMenu';
import { useStore } from '../state/store';
import type { MachineState } from '../lib/machine';
import { FakeHub, settle } from './fakeTerms';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
  useGui.setState({ machines: {}, dismissed: {} });
});

function render(st: Partial<GuiState>) {
  setLocale('en');
  useGui.setState({ machines: { ws2: { m: 'ws2', phase: 'ready', windows: [], ...st } } });
  const host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(createElement(GuiMachineStatus, { m: 'ws2' })));
  return host;
}

describe('display state', () => {
  it('is plain for a display in memory', () => {
    expect(render({ display: 'xvfb' }).textContent).toBe('Ready');
  });

  it('names the GPU display and VirtualGL', () => {
    expect(render({ display: 'xwayland', gpu: true }).textContent).toBe('Ready · GPU display · VirtualGL');
  });

  it('names the GPU that Vulkan windows come from, and why in its tooltip', () => {
    const host = render({ display: 'xwayland', vulkan_gpu: 1 });
    expect(host.textContent).toBe('Ready · GPU display · Vulkan windows from GPU 1 only');
    const hint = host.querySelector<HTMLElement>('[data-vulkan-gpu]')!;
    expect(hint.dataset.vulkanGpu).toBe('1');
    expect(tooltipText(hint)).toContain('CUDA_VISIBLE_DEVICES');
  });

  it('says that programs choose the GPU when the setting is on', () => {
    const host = render({ display: 'xvfb', vulkan_gpu: 0, pick: true });
    expect(host.textContent).toBe('Ready · Vulkan windows from GPU 0 or CUDA_VISIBLE_DEVICES');
  });

  it('says nothing of GPUs while the display is not ready', () => {
    expect(render({ phase: 'starting', display: 'xwayland', gpu: true, vulkan_gpu: 1 }).textContent).toBe('Starting');
  });
});

describe('a program window’s menu', () => {
  const labels = (e: MenuEntry[]) => e.filter(isItem).map((i) => (i.disabled ? `(${i.label})` : i.label));
  const item = (e: MenuEntry[], label: string) => e.filter(isItem).find((i) => i.label === label)!;
  const plot = { id: 7, title: 'Plot', w: 100, h: 80, terminal: 't1' };

  it('opens the window, shows its terminal, and asks it to close', async () => {
    setLocale('en');
    const hub = new FakeHub();
    hub.machine('m1', [FakeHub.term('t1')], { version: 2, workspaces: [], selected: 0 });
    hub.install();
    useStore.getState().setViewOnly(false);
    useStore.getState().setMachines([{ id: 'm1', label: 'm1', kind: 'ssh', status: 'ready' } as unknown as MachineState]);
    hub.model.subscribe('m1');
    await settle();
    const fetch = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetch);
    const asked: unknown[] = [];
    const stop = onCloseAsked((n) => asked.push(n));
    try {
      const menu = guiWindowMenu('m1', plot);
      expect(labels(menu)).toEqual(['Open Window', 'Show Source Terminal', 'Close Window']);
      // A window whose program's terminal is not known has nothing to show.
      expect(labels(guiWindowMenu('m1', { ...plot, terminal: 'gone' }))).toContain('(Show Source Terminal)');
      const show = vi.spyOn(actions, 'showTerminal').mockResolvedValue();
      item(menu, 'Show Source Terminal').run!();
      expect(show).toHaveBeenCalledWith('m1', 't1');
      useStore.setState({ toasts: [] });
      item(menu, 'Close Window').run!();
      await vi.waitFor(() =>
        expect(useStore.getState().toasts.at(-1)?.msg).toBe('“Plot” was asked to close: it closes once no window shows it.'),
      );
      expect(fetch).toHaveBeenCalledWith('/m/m1/gui/7/close', { method: 'POST' });
      // The app's browser window showing it is asked to close.
      await vi.waitFor(() => expect(asked).toEqual([{ m: 'm1', id: 7 }]));
      fetch.mockResolvedValueOnce(new Response(null, { status: 403 }));
      item(menu, 'Close Window').run!();
      await vi.waitFor(() =>
        expect(useStore.getState().toasts.at(-1)).toMatchObject({ kind: 'error', msg: '“Plot” could not be asked to close.' }),
      );
      // A viewer may open it and show its terminal, nothing more.
      useStore.getState().setViewOnly(true);
      expect(labels(guiWindowMenu('m1', plot))).toEqual(['Open Window', 'Show Source Terminal']);
    } finally {
      stop();
      useStore.getState().setViewOnly(false);
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it('is the status bar list’s menu: one submenu per window', () => {
    setLocale('en');
    useGui.setState({ machines: { m1: { m: 'm1', phase: 'ready', windows: [plot, { ...plot, id: 8, title: '' }] } } });
    const host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root!.render(createElement(GuiTray)));
    const button = host.querySelector<HTMLButtonElement>('.gui-tray')!;
    act(() => void button.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
    const entries = useMenu.getState().menu!.entries.filter(isItem);
    expect(entries.map((e) => e.label)).toEqual(['Plot', 'Untitled window']);
    expect(labels(entries[0].submenu!)).toContain('Close Window');
    useMenu.setState({ menu: undefined });
  });
});
