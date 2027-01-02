// @vitest-environment jsdom
import { fillInput } from '@workspace/ui/testing/input';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { closeDialog, openAddMachine, openLogin, currentDialog } from '../dialogState';
import { AddMachineDialog } from '../AddMachineDialog';
import { hostDetail, matchHosts, type SSHHost } from '../sshHosts';
import { t } from '@host/i18n';
import { settle } from '@test/hub';
import { useStore } from '../../../../renderer/src/state/store';

const hosts: SSHHost[] = [
  { alias: 'gpu', hostname: '10.0.0.5', user: 'yutong' },
  { alias: 'nus-ws-1', hostname: 'nus-ws-1.lab.example' },
  { alias: 'web', user: 'deploy' },
  { alias: 'lab-gpu', hostname: 'gpu2.lab.example' },
];

describe('the hosts offered', () => {
  it('lists every host for nothing typed, alias starts first, then any field holding the text', () => {
    expect(matchHosts(hosts, '').map((h) => h.alias)).toEqual(['gpu', 'nus-ws-1', 'web', 'lab-gpu']);
    expect(matchHosts(hosts, 'GP').map((h) => h.alias)).toEqual(['gpu', 'lab-gpu']);
    expect(matchHosts(hosts, 'lab').map((h) => h.alias)).toEqual(['lab-gpu', 'nus-ws-1']);
    expect(matchHosts(hosts, 'deploy').map((h) => h.alias)).toEqual(['web']);
    // A typed-out alias or a target of its own closes the list.
    expect(matchHosts(hosts, 'gpu')).toEqual([]);
    expect(matchHosts(hosts, 'me@elsewhere')).toEqual([]);
  });

  it('shows where each connects', () => {
    expect(hostDetail(hosts[0])).toBe('yutong@10.0.0.5');
    expect(hostDetail(hosts[1])).toBe('nus-ws-1.lab.example');
    expect(hostDetail(hosts[2])).toBe('deploy@web');
    expect(hostDetail({ alias: 'x', hostname: 'x' })).toBe('');
  });
});

describe('the Add Machine dialog', () => {
  let root: Root;
  let host: HTMLDivElement;
  const post = vi.fn(async (_form: unknown) => Response.json({ id: 'new' }, { status: 201 }));
  const q = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T & HTMLElement>(sel);
  const rows = () => [...document.querySelectorAll('.ui-combobox-list [role="option"]')].map((r) => r.textContent);
  const target = () => q<HTMLInputElement>('input[role="combobox"]')!;
  const label = () => q<HTMLInputElement>('input[name="label"]')!;
  const submit = () => q<HTMLButtonElement>('[data-add-machine] .dialog-actions .primary')!;
  const problem = (field: string) => q(`[data-problem="${field}"]`)?.textContent;
  const key = (k: string) =>
    act(async () => void target().dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })));
  const type = (v: string, field = target()) => fillInput(field, v);

  beforeEach(async () => {
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url === '/api/ssh/hosts') return new Response(JSON.stringify([...hosts, { nope: 1 }]), { status: 200 });
      if (url === '/api/machines' && init?.method === 'POST') return post(JSON.parse(String(init.body)));
      return new Response('{}', { status: 404 });
    });
    host = document.createElement('div');
    host.tabIndex = -1;
    document.body.appendChild(host);
    host.focus();
    root = createRoot(host);
    await act(async () => openAddMachine());
    await act(async () => root.render(createElement(AddMachineDialog)));
    // The dialog's first field has the keyboard as it appears.
    await act(async () => void (await Promise.resolve()));
    expect(document.activeElement).toBe(target());
  });
  afterEach(async () => {
    await act(async () => closeDialog(currentDialog()));
    await act(async () => root.unmount());
    host.remove();
    post.mockClear();
    vi.unstubAllGlobals();
  });

  it('lists the hosts and narrows them as one types', async () => {
    expect(q('[data-add-machine][role="dialog"]')?.getAttribute('aria-label')).toBe(t('addMachine.title'));
    expect(q('.ui-combobox-list .picker-caption')?.textContent).toBe('Hosts in ~/.ssh/config');
    expect(target().getAttribute('aria-expanded')).toBe('true');
    expect(rows()).toEqual(['gpuyutong@10.0.0.5', 'nus-ws-1nus-ws-1.lab.example', 'webdeploy@web', 'lab-gpugpu2.lab.example']);
    await type('la');
    expect(rows()).toEqual(['lab-gpugpu2.lab.example', 'nus-ws-1nus-ws-1.lab.example']);
  });

  it('picks a host with the arrow keys and Enter, then adds it with Enter', async () => {
    await key('ArrowDown');
    await key('ArrowDown');
    // The field keeps the keyboard and names the host the arrows are on.
    expect(document.getElementById(target().getAttribute('aria-activedescendant')!)?.textContent).toBe('nus-ws-1nus-ws-1.lab.example');
    await key('Enter');
    expect(target().value).toBe('nus-ws-1');
    expect(rows()).toEqual([]);
    await key('Enter');
    await act(settle);
    expect(post).toHaveBeenCalledExactlyOnceWith({ target: 'nus-ws-1', label: '' });
    expect(currentDialog().kind).toBe('closed');
    expect(useStore.getState().toasts.at(-1)?.msg).toBe('Added nus-ws-1.');
    // A transient failure is still part of this machine's first connection.
    const { machines } = useStore.getState();
    const machine = { id: 'new', kind: 'ssh' as const, label: 'new', target: 'nus-ws-1', enabled: true, updated_at: 0 };
    try {
      useStore.setState({ machines: { new: { ...machine, status: 'error', recovery: 'retrying' } } });
      expect(currentDialog().kind).toBe('closed');
      await act(async () => useStore.setState({ machines: { new: { ...machine, status: 'auth_required' } } }));
      expect(currentDialog()).toMatchObject({ kind: 'login', machine: 'new' });
    } finally {
      await act(async () => useStore.setState({ machines }));
    }
  });

  it('completes a host with Tab and accepts a typed target with a custom name', async () => {
    await type('we');
    await key('Tab');
    expect(target().value).toBe('web');
    await type('me@elsewhere');
    expect(rows()).toEqual([]);
    await type(' GPU box ', label());
    await act(async () => submit().click());
    expect(post).toHaveBeenCalledExactlyOnceWith({ target: 'me@elsewhere', label: 'GPU box' });
  });

  it('picks a host with the pointer, the keyboard staying in the field', async () => {
    const row = [...document.querySelectorAll<HTMLElement>('.ui-combobox-list [role="option"]')][3];
    const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    await act(async () => void row.dispatchEvent(down));
    expect(down.defaultPrevented).toBe(true);
    await act(async () => void row.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
    expect(target().value).toBe('lab-gpu');
    expect(rows()).toEqual([]);
  });

  it('hides the hosts on Escape, leaving the dialog open, until the field is typed in again; the next Escape closes it', async () => {
    await key('Escape');
    expect(rows()).toEqual([]);
    expect(currentDialog().kind).toBe('add');
    await type('la');
    expect(rows()).toEqual(['lab-gpugpu2.lab.example', 'nus-ws-1nus-ws-1.lab.example']);
    await key('Escape');
    await key('Escape');
    expect(currentDialog().kind).toBe('closed');
    expect(post).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(host);
  });

  it('shows local validation and routes hub refusals to the right field', async () => {
    expect(submit().getAttribute('aria-disabled')).toBe('true');
    expect(problem('target')).toBeUndefined();
    await type('-oProxyCommand=x');
    expect(problem('target')).toBe(t('addMachine.badTarget'));
    expect(target().getAttribute('aria-invalid')).toBe('true');
    expect(submit().getAttribute('aria-disabled')).toBe('true');
    await key('Enter');
    expect(post).not.toHaveBeenCalled();

    post.mockResolvedValueOnce(Response.json({ error: 'machine_exists' }, { status: 409 }));
    await type('u@new');
    await key('Enter');
    await act(settle);
    expect(problem('target')).toBe('Could not add u@new: the machine is there already.');
    expect(target().getAttribute('aria-invalid')).toBe('true');
    await type('u@other');
    expect(problem('target')).toBeUndefined();
    post.mockResolvedValueOnce(Response.json({ error: 'label_taken' }, { status: 409 }));
    await key('Enter');
    await act(settle);
    expect(problem('label')).toBe('Could not add u@other: another machine has this name.');
    expect(label().getAttribute('aria-invalid')).toBe('true');
    expect(post).toHaveBeenCalledTimes(2);
    expect(currentDialog().kind).toBe('add');
  });

  it('submits once and leaves a reopened form untouched by the first response', async () => {
    let finish!: (result: Response) => void;
    post.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    );
    await type('first');
    await act(async () => {
      submit().click();
      submit().click();
    });
    expect(post).toHaveBeenCalledTimes(1);
    await act(async () => closeDialog(currentDialog()));
    await act(async () => openAddMachine());
    await type('second');
    await act(async () => finish(Response.json({ id: 'm' }, { status: 201 })));
    expect(target().value).toBe('second');
  });

  it('retires automatic sign-in after another prompt', async () => {
    const { machines } = useStore.getState();
    const m = { id: 'new', kind: 'ssh' as const, label: 'new', enabled: true, updated_at: 0, status: 'auth_required' as const };
    try {
      useStore.getState().setMachines([
        { ...m, status: 'connecting' },
        { ...m, id: 'other' },
      ]);
      await act(async () => openAddMachine());
      await type('u@new');
      await act(async () => submit().click());
      await act(async () => {
        openLogin('other');
        closeDialog(currentDialog());
        useStore.getState().setMachines([m]);
      });
      expect(currentDialog().kind).toBe('closed');
    } finally {
      useStore.setState({ machines });
    }
  });

  it('still shows added toast, watches SSH login, and toasts errors when dialog closes while POST /api/machines is in flight', async () => {
    const { machines } = useStore.getState();
    useStore.setState({ toasts: [] });
    let finishSuccess!: (res: Response) => void;
    post.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          finishSuccess = resolve;
        }),
    );
    await type('u@bg-box');
    await act(async () => submit().click());
    await act(async () => closeDialog(currentDialog()));
    expect(currentDialog().kind).toBe('closed');

    await act(async () => finishSuccess(Response.json({ id: 'bg-new' }, { status: 201 })));
    await act(settle);
    expect(useStore.getState().toasts.at(-1)?.msg).toBe('Added u@bg-box.');
    try {
      await act(async () =>
        useStore.setState({
          machines: {
            'bg-new': {
              id: 'bg-new',
              kind: 'ssh',
              label: 'u@bg-box',
              target: 'u@bg-box',
              status: 'auth_required',
              enabled: true,
              updated_at: 0,
            },
          },
        }),
      );
      expect(currentDialog()).toMatchObject({ kind: 'login', machine: 'bg-new' });
    } finally {
      await act(async () => {
        closeDialog(currentDialog());
        useStore.setState({ machines });
      });
    }

    // Failure after dialog closes surfaces as a global error toast.
    useStore.setState({ toasts: [] });
    await act(async () => openAddMachine());
    let finishFail!: (res: Response) => void;
    post.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          finishFail = resolve;
        }),
    );
    await type('u@dup');
    await act(async () => submit().click());
    await act(async () => closeDialog(currentDialog()));
    await act(async () => finishFail(Response.json({ error: 'machine_exists' }, { status: 409 })));
    await act(settle);
    expect(useStore.getState().toasts.at(-1)).toMatchObject({
      kind: 'error',
      msg: 'Could not add u@dup: the machine is there already.',
    });
  });
});
