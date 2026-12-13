// @vitest-environment jsdom
//
// The sidebar's head and what it opens (docs/features/04-layout-and-keyboard.md#the-sidebar):
// New Workspace and Add Machine are dialogs behind the head's buttons, its
// menus and the empty tree's Add Machine, never rows of the tree; Add
// Machine sends the destination typed or picked, says what is wrong with it
// under the field, and brings the hub's refusals back to the field they are
// about. With them the head's menu, the tree's empty state and the bar of
// machines or workspaces selected together. The New Workspace dialog's own
// fields are dialog.test.ts's.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {}, retry: () => {}, stop: () => {} } }));

import { Sidebar } from '../components/Sidebar';
import { Dialogs } from '../components/Dialogs';
import { AddMachineDialog } from '../components/AddMachineDialog';
import { ContextMenu } from '../ui/Menu';
import { isItem, useMenu } from '../contextMenu';
import { useDialog } from '../dialog';
import { useStore } from '../state/store';
import { useMulti, wsKey } from '../state/multiSelect';
import { t } from '../i18n';
import type { MachineState } from '../lib/machine';
import { FakeHub, settle } from './fakeTerms';
// The menus' items are the commands', which the app defines at its start.
import '../commands/commands';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let machinesReply: () => Response = () => new Response(JSON.stringify({ id: 'new' }), { status: 201 });
const posted: unknown[] = [];

const ready = (...ids: string[]) =>
  useStore
    .getState()
    .setMachines(
      ids.map(
        (id) => ({ id, label: id.toUpperCase(), kind: 'ssh', status: 'ready', info: { home: `/home/${id}` } }) as unknown as MachineState,
      ),
    );

describe('the sidebar', () => {
  let host: HTMLDivElement;
  let root: Root;
  const dialog = () => document.querySelector<HTMLElement>('[data-add-machine]');
  const target = () => document.querySelector<HTMLInputElement>('[data-add-machine] input[role="combobox"]')!;
  const nameField = () => document.querySelector<HTMLInputElement>('[data-add-machine] input[name="label"]')!;
  const submit = () => document.querySelector<HTMLButtonElement>('[data-add-machine] .dialog-actions .primary')!;
  const problem = (field: string) => document.querySelector(`[data-add-machine] [data-problem="${field}"]`)?.textContent;
  const type = async (input: HTMLInputElement, value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  const key = (el: Element, k: string) =>
    act(async () => void el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })));
  // A microtask for the dialog's focus, the hub's answer and React's.
  const flush = () => act(async () => void (await settle()));

  beforeEach(async () => {
    localStorage.clear();
    posted.length = 0;
    machinesReply = () => new Response(JSON.stringify({ id: 'new' }), { status: 201 });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/ssh/hosts') return new Response(JSON.stringify([{ alias: 'gpu', hostname: '10.0.0.5' }]), { status: 200 });
        if (url === '/api/machines' && init?.method === 'POST') {
          posted.push(JSON.parse(String(init.body)));
          return machinesReply();
        }
        return new Response('{}', { status: 404 });
      }),
    );
    const s = useStore.getState();
    s.setViewOnly(false);
    s.setConnected(true);
    ready('m', 'n');
    s.selectMachine('m');
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () =>
      root.render(
        <>
          <Sidebar />
          <Dialogs />
          <AddMachineDialog />
          <ContextMenu />
        </>,
      ),
    );
  });
  afterEach(async () => {
    await act(async () => {
      useStore.getState().openAddMachine(false);
      useDialog.setState({ current: undefined });
      useMulti.setState({ sel: undefined });
      useMenu.setState({ menu: undefined });
    });
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it("asks for a new workspace in a dialog, from the head's button and from a machine's menu, never in a row of the tree", async () => {
    // The fake hub's terminals settle on real time.
    const hub = new FakeHub();
    hub.machine('m', [FakeHub.term('t1')], {
      version: 2,
      workspaces: [{ id: 'aaaaaaaa', name: 'api', cwd: '/home/m', tabs: [{ root: { terminal: 't1' }, focused: 't1' }], selected: 0 }],
      selected: 0,
    });
    await act(async () => {
      hub.install();
      hub.model.subscribe('m');
    });
    await act(settle);
    expect(host.querySelector('.ws-item[data-ws-id="aaaaaaaa"]')).not.toBeNull();
    expect(host.querySelector('[data-nav^="new:"]')).toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>('[data-head-action="workspace.new"]')!.click());
    // Asked without a machine: it starts on one and offers the others.
    let req = useDialog.getState().current;
    expect(req).toMatchObject({ kind: 'workspace', m: 'm' });
    expect(req?.kind === 'workspace' && req.pickMachine).toBeTruthy();
    expect(document.querySelector('[data-workspace-dialog="new"]')).not.toBeNull();
    expect(host.querySelector('.sidebar-scroll form')).toBeNull();
    await act(async () => useDialog.setState({ current: undefined }));
    // A machine's menu: on that machine.
    const machineHead = host.querySelector<HTMLElement>('.machine[data-machine="n"] .machine-head')!;
    await act(async () => void machineHead.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
    const item = (useMenu.getState().menu?.entries ?? []).filter(isItem).find((e) => e.label === t('command.workspace.new'))!;
    await act(async () => useMenu.setState({ menu: undefined }));
    await act(async () => item.run!());
    req = useDialog.getState().current;
    expect(req).toMatchObject({ kind: 'workspace', m: 'n' });
    expect(req?.kind === 'workspace' && req.pickMachine).toBeFalsy();
  });

  describe('Add Machine', () => {
    it("opens a dialog from the head's button, its field taking the keyboard, and adds the machine", async () => {
      expect(host.querySelector('[data-nav="add-machine"]')).toBeNull();
      await act(async () => host.querySelector<HTMLButtonElement>('[data-head-action="app.addMachine"]')!.click());
      await flush();
      expect(dialog()?.getAttribute('role')).toBe('dialog');
      expect(dialog()?.getAttribute('aria-label')).toBe(t('addMachine.title'));
      expect(host.querySelector('.sidebar-scroll [data-add-machine]')).toBeNull();
      expect(document.activeElement).toBe(target());
      await type(target(), 'u@new');
      await key(target(), 'Enter');
      await flush();
      expect(posted).toEqual([{ target: 'u@new', label: '' }]);
      expect(useStore.getState().addMachine).toBe(false);
      expect(useStore.getState().toasts.at(-1)?.msg).toBe('Added u@new.');
    });

    it('gives the keyboard back to what had it when Escape closes it', async () => {
      const button = host.querySelector<HTMLButtonElement>('[data-head-action="app.addMachine"]')!;
      await act(async () => button.focus());
      await act(async () => button.click());
      await flush();
      expect(document.activeElement).toBe(target());
      await key(target(), 'Escape');
      // The first Escape may hide the hosts offered; the next is the dialog's.
      if (useStore.getState().addMachine) await key(target(), 'Escape');
      expect(useStore.getState().addMachine).toBe(false);
      expect(document.activeElement).toBe(button);
    });

    it('says why a target cannot be added at the field, sending nothing', async () => {
      await act(async () => useStore.getState().openAddMachine(true));
      await flush();
      // Nothing typed: Add says what to fill in.
      expect(submit().getAttribute('aria-disabled')).toBe('true');
      expect(problem('target')).toBeUndefined();
      await type(target(), '-oProxyCommand=x');
      expect(problem('target')).toBe(t('addMachine.badTarget'));
      expect(target().getAttribute('aria-invalid')).toBe('true');
      expect(submit().getAttribute('aria-disabled')).toBe('true');
      await key(target(), 'Enter');
      await flush();
      expect(posted).toEqual([]);
      expect(useStore.getState().addMachine).toBe(true);
    });

    it("brings the hub's refusals back: a target at its field, a name at the name's", async () => {
      await act(async () => useStore.getState().openAddMachine(true));
      await flush();
      machinesReply = () => new Response(JSON.stringify({ error: 'machine_exists' }), { status: 409 });
      await type(target(), 'u@new');
      await key(target(), 'Enter');
      await flush();
      expect(problem('target')).toBe('Could not add u@new: the machine is there already.');
      expect(target().getAttribute('aria-invalid')).toBe('true');
      expect(useStore.getState().addMachine).toBe(true);
      // Typed again, the message goes.
      await type(target(), 'u@other');
      expect(problem('target')).toBeUndefined();
      machinesReply = () => new Response(JSON.stringify({ error: 'label_taken' }), { status: 409 });
      await key(target(), 'Enter');
      await flush();
      expect(problem('label')).toBe('Could not add u@other: another machine has this name.');
      expect(nameField().getAttribute('aria-invalid')).toBe('true');
      expect(posted).toHaveLength(2);
    });

    it('takes a name', async () => {
      await act(async () => useStore.getState().openAddMachine(true));
      await flush();
      await type(target(), 'gpu');
      await type(nameField(), 'GPU box');
      await act(async () => submit().click());
      await flush();
      expect(posted).toEqual([{ target: 'gpu', label: 'GPU box' }]);
    });
  });

  it('says a hub has no machines yet, with Add Machine, which opens the dialog', async () => {
    await act(async () => useStore.getState().setMachines([]));
    const empty = host.querySelector<HTMLElement>('.sidebar-empty')!;
    expect(empty.textContent).toContain(t('sidebar.noMachines'));
    await act(async () => empty.querySelector<HTMLButtonElement>('button')!.click());
    expect(useStore.getState().addMachine).toBe(true);
    expect(dialog()).not.toBeNull();
  });

  it("has the head's three buttons, and its menu: New Workspace, Add Machine, Settings (Settings only for a viewer)", async () => {
    const head = host.querySelector<HTMLElement>('.sidebar-head')!;
    expect([...head.querySelectorAll('button')].map((b) => b.getAttribute('aria-label'))).toEqual([
      'New Workspace…',
      'Add Machine…',
      'Settings…',
    ]);
    expect(head.querySelectorAll('[title]')).toHaveLength(0);
    const menu = async () => {
      await act(
        async () => void head.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })),
      );
      const labels = (useMenu.getState().menu?.entries ?? []).filter(isItem).map((e) => e.label);
      await act(async () => useMenu.setState({ menu: undefined }));
      return labels;
    };
    expect(await menu()).toEqual(['New Workspace…', 'Add Machine…', 'Settings…']);
    await act(async () => useStore.getState().setViewOnly(true));
    expect(await menu()).toEqual(['Settings…']);
    expect([...head.querySelectorAll('button')].map((b) => b.getAttribute('aria-label'))).toEqual(['Settings…']);
    // A viewer gets no Add Machine dialog, however it is asked for.
    await act(async () => useStore.getState().openAddMachine(true));
    expect(dialog()).toBeNull();
  });

  it('shows the bar of the machines or workspaces selected together, which acts on them and clears', async () => {
    await act(async () => useMulti.setState({ sel: { kind: 'machine', selection: ['m', 'n'] } }));
    const bar = () => host.querySelector<HTMLElement>('.sidebar-selection');
    expect(bar()?.textContent).toContain(t('ui.selection.count', { n: 2 }));
    expect(bar()?.textContent).toContain(t('menu.removeMachines', { n: 2 }));
    // A press on the bar keeps the selection.
    await act(async () => void bar()!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })));
    expect(useMulti.getState().sel).toBeDefined();
    await act(async () =>
      bar()!
        .querySelector<HTMLButtonElement>(`[aria-label="${t('ui.selection.clear')}"]`)!
        .click(),
    );
    expect(useMulti.getState().sel).toBeUndefined();
    expect(bar()).toBeNull();
    // One row alone is no selection to show a bar for.
    await act(async () => useMulti.setState({ sel: { kind: 'workspace', selection: [wsKey('m', 'x')] } }));
    expect(bar()).toBeNull();
  });
});
