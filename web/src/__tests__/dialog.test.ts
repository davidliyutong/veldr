// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { confirmCheckDialog, confirmDialog, editWorkspaceDialog, newWorkspaceDialog, saveAsDialog, useDialog } from '../dialog';
import { completionParts, expandPath, folderProblem } from '../lib/paths';
import { ApiError } from '../lib/api';
import { useStore } from '../state/store';
import type { MachineState } from '../lib/machine';
import { lastWorkspaceMachine, recentDirs, rememberDir } from '../state/recentDirs';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {} } }));

import { Dialogs } from '../components/Dialogs';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('completionParts', () => {
  it('splits a typed path into the folder to list and the prefix', () => {
    expect(completionParts('~/src/we')).toEqual(['~/src', 'we']);
    expect(completionParts('/opt/')).toEqual(['/opt', '']);
    expect(completionParts('/us')).toEqual(['/', 'us']);
    expect(completionParts('~')).toEqual(['~', '']);
    expect(completionParts('rel')).toEqual(['', 'rel']);
  });
});

describe('dialogs', () => {
  it('cancels a pending dialog when another one opens', async () => {
    const first = confirmDialog({ title: 'a', message: 'b', confirm: 'c' });
    const second = editWorkspaceDialog('m', '~', 'w');
    expect(await first).toBe(false);
    expect(useDialog.getState().current?.kind).toBe('workspace');
    const req = useDialog.getState().current!;
    if (req.kind === 'workspace') req.resolve({ cwd: '/x', label: '' });
    expect(await second).toEqual({ cwd: '/x', label: '' });
  });

  it('shows a confirmation checkbox and resolves with its state', async () => {
    const holder = document.createElement('div');
    document.body.append(holder);
    const root = createRoot(holder);
    // Dialogs lie over the window: a portal to the body.
    const host = document.body;
    await act(async () => root.render(createElement(Dialogs)));
    const ask = () => confirmCheckDialog({ title: 'T', message: 'M', confirm: 'Go', check: 'Also stop', checked: true });

    let res!: ReturnType<typeof ask>;
    await act(async () => {
      res = ask();
    });
    const box = host.querySelector<HTMLInputElement>('.dialog-check input')!;
    expect(host.querySelector('.dialog-check')?.textContent).toBe('Also stop');
    expect(box.checked).toBe(true);
    await act(async () => box.click());
    await act(async () => host.querySelector<HTMLButtonElement>('.dialog-actions .primary')!.click());
    expect(await res).toEqual({ checked: false });

    await act(async () => {
      res = ask();
    });
    await act(async () => host.querySelector<HTMLButtonElement>('.dialog-actions .primary')!.click());
    expect(await res).toEqual({ checked: true });

    // Cancelled, whatever the box says; a plain confirmation has no box.
    await act(async () => {
      res = ask();
    });
    await act(async () => host.querySelector<HTMLButtonElement>('.dialog-actions button:not(.primary)')!.click());
    expect(await res).toBeUndefined();
    let plain!: ReturnType<typeof confirmDialog>;
    await act(async () => {
      plain = confirmDialog({ title: 'T', message: 'M', confirm: 'Go' });
    });
    expect(host.querySelector('.dialog-check')).toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>('.dialog-actions .primary')!.click());
    expect(await plain).toBe(true);
    await act(async () => root.unmount());
    holder.remove();
  });

  it('moves initial focus into the dialog and wraps Tab / Shift+Tab without escaping to outside controls', async () => {
    const outside = document.createElement('button');
    outside.textContent = 'Outside';
    const holder = document.createElement('div');
    document.body.append(outside, holder);
    outside.focus();
    const root = createRoot(holder);
    await act(async () => root.render(createElement(Dialogs)));
    let ask!: ReturnType<typeof confirmDialog>;
    await act(async () => {
      ask = confirmDialog({ title: 'T', message: 'M', confirm: 'Go' });
    });
    const modal = document.body.querySelector<HTMLElement>('.modal')!;
    const buttons = [...modal.querySelectorAll<HTMLButtonElement>('button')];
    expect(modal.contains(document.activeElement)).toBe(true);

    // Tab on the last button wraps back to the first button inside the modal.
    buttons[buttons.length - 1]!.focus();
    const fwd = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    await act(async () => void buttons[buttons.length - 1]!.dispatchEvent(fwd));
    expect(fwd.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(buttons[0]);

    // Shift+Tab on the first button wraps to the last button inside the modal.
    const back = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true });
    await act(async () => void buttons[0]!.dispatchEvent(back));
    expect(back.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(buttons[buttons.length - 1]);

    await act(async () => modal.querySelector<HTMLButtonElement>('.dialog-actions .primary')!.click());
    expect(await ask).toBe(true);
    await act(async () => root.unmount());
    holder.remove();
    outside.remove();
  });
});

describe('expandPath and folderProblem', () => {
  it('expands like the agent and tells the problems apart', () => {
    expect(expandPath('~', '/home/u')).toBe('/home/u');
    expect(expandPath('~/x/', '/home/u/')).toBe('/home/u/x');
    expect(expandPath('x/y', '/home/u')).toBe('/home/u/x/y');
    expect(expandPath('/opt/', '/home/u')).toBe('/opt');
    expect(folderProblem(new ApiError('not_dir', 'readdir /a: not a directory'))).toBe('file');
    expect(folderProblem(new ApiError('not_found', 'open /a: no such file or directory'))).toBe('missing');
    expect(folderProblem(new ApiError('denied', 'open /root: permission denied'))).toBe('denied');
    expect(folderProblem(new ApiError('forbidden'))).toBe('denied');
    // The code says it, never the message.
    expect(folderProblem(new Error('open /a: no such file or directory'))).toBeUndefined();
    expect(folderProblem(new ApiError('network', 'Failed to fetch'))).toBeUndefined();
  });
});

describe('workspace dialog', () => {
  // A folder's path, or the code of the hub's failure for it.
  const folders: Record<string, string | { error: string }> = {
    '~/x': '/home/u/x',
    '/home/u/file': { error: 'not_dir' },
  };
  const mount = async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const path = new URLSearchParams(url.split('?')[1]).get('path')!;
        const r = folders[path] ?? { error: 'not_found' };
        return typeof r !== 'string'
          ? { ok: false, status: 404, statusText: 'x', json: async () => ({ ...r, message: `open ${path}: no such file or directory` }) }
          : { ok: true, json: async () => ({ dir: { name: 'x', path: r, is_dir: true, size: 0, mode: 0, mtime: 0 }, entries: [] }) };
      }),
    );
    const holder = document.createElement('div');
    document.body.append(holder);
    const root = createRoot(holder);
    await act(async () => root.render(createElement(Dialogs)));
    // Dialogs lie over the window: a portal to the body.
    return { host: document.body, root };
  };
  const type = async (host: HTMLElement, value: string) => {
    const input = host.querySelector<HTMLInputElement>('.dialog-body input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
  };
  const create = () => document.querySelector<HTMLButtonElement>('.dialog-actions .primary')!;
  const unmount = async (root: ReturnType<typeof createRoot>) => {
    await act(async () => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  };

  it('checks the folder of a workspace edited: what it resolves to, a missing one or a file, Save saying why it cannot meanwhile', async () => {
    const { host, root } = await mount();
    let res!: ReturnType<typeof editWorkspaceDialog>;
    await act(async () => {
      res = editWorkspaceDialog('m', '', 'w');
    });
    await type(host, '/nope');
    expect(host.querySelector('.error')?.textContent).toBe('No such folder on the machine.');
    expect(create().getAttribute('aria-disabled')).toBe('true');
    await type(host, '/home/u/file');
    expect(host.querySelector('.error')?.textContent).toBe('Not a folder.');
    expect(create().getAttribute('aria-disabled')).toBe('true');
    // The dialog is a form: Enter in a field submits it, and it says no the same way.
    let settled = false;
    void res.then(() => (settled = true));
    await act(async () => host.querySelector<HTMLFormElement>('form.modal')!.requestSubmit());
    expect(settled).toBe(false);
    await type(host, '~/x');
    expect(host.querySelector('.error')).toBeNull();
    expect(host.querySelector('.dialog-body .muted.small')?.textContent).toContain('→ /home/u/x');
    await act(async () => create().click());
    expect(await res).toEqual({ cwd: '/home/u/x', label: 'w' });
    await unmount(root);
  });

  it('saves a workspace without a directory from an empty field', async () => {
    const { host, root } = await mount();
    let edit!: ReturnType<typeof editWorkspaceDialog>;
    await act(async () => {
      edit = editWorkspaceDialog('m', '/home/u', 'w');
    });
    await type(host, '');
    await act(async () => create().click());
    expect(await edit).toEqual({ cwd: '', label: 'w' });
    await unmount(root);
  });

  const machines = (...ids: string[]) =>
    useStore
      .getState()
      .setMachines(
        ids.map(
          (id) => ({ id, label: id.toUpperCase(), kind: 'ssh', status: 'ready', info: { home: `/home/${id}` } }) as unknown as MachineState,
        ),
      );
  const offered = () => [...document.querySelectorAll<HTMLElement>('.ui-combobox-list [role="option"]')].map((o) => o.dataset.value);

  it('asks for a new workspace: the folder resolved and kept, the machine remembered, an empty folder taken as none', async () => {
    localStorage.clear();
    machines('m');
    const { host, root } = await mount();
    let res!: ReturnType<typeof newWorkspaceDialog>;
    await act(async () => {
      res = newWorkspaceDialog('m', '/home/u');
    });
    expect(host.querySelector('.modal-title')?.textContent).toBe('New workspace on M');
    expect(host.querySelector('[data-workspace-dialog="new"]')).not.toBeNull();
    // The folder offered first has the keyboard.
    expect(document.activeElement).toBe(host.querySelector('.dialog-body input'));
    await type(host, '/nope');
    expect(host.querySelector('.error')?.textContent).toBe('No such folder on the machine.');
    expect(create().getAttribute('aria-disabled')).toBe('true');
    await type(host, '~/x');
    expect(host.querySelector('.dialog-body .muted.small')?.textContent).toContain('→ /home/u/x');
    expect(create().textContent).toBe('Create');
    await act(async () => create().click());
    expect(await res).toEqual({ cwd: '/home/u/x', label: '' });
    // Offered first next time, on this machine, and the machine first.
    expect(recentDirs('m')).toEqual(['/home/u/x']);
    expect(lastWorkspaceMachine()).toBe('m');
    let empty!: ReturnType<typeof newWorkspaceDialog>;
    await act(async () => {
      empty = newWorkspaceDialog('m', '/home/u');
    });
    await type(host, '');
    await act(async () => create().click());
    expect(await empty).toEqual({ cwd: '', label: '' });
    await unmount(root);
  });

  it('offers the folders of earlier workspaces first, and forgets one', async () => {
    localStorage.clear();
    machines('m');
    rememberDir('m', '/home/u/a');
    rememberDir('m', '/home/u/b');
    const { root } = await mount();
    await act(async () => {
      void newWorkspaceDialog('m', '/home/u');
    });
    await act(async () => document.querySelector<HTMLInputElement>('.dialog-body input')!.focus());
    expect(offered()).toEqual(['r:/home/u/b', 'r:/home/u/a']);
    await act(async () => {
      document.querySelector<HTMLElement>('[data-value="r:/home/u/a"] button')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(recentDirs('m')).toEqual(['/home/u/b']);
    await act(async () => useDialog.setState({ current: undefined }));
    await unmount(root);
  });

  it('offers the connected machines for a new workspace, the folder following the machine chosen until typed', async () => {
    localStorage.clear();
    machines('m', 'n');
    folders['/home/n'] = '/home/n';
    const { host, root } = await mount();
    let res!: ReturnType<typeof newWorkspaceDialog>;
    await act(async () => {
      res = newWorkspaceDialog('m', '/home/m', (id) => `/home/${id}`);
    });
    const name = host.querySelectorAll<HTMLInputElement>('.dialog-body label input')[1]!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(name, 'paper');
      name.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const select = host.querySelector<HTMLButtonElement>('.dialog-body .picker-button')!;
    expect(select.textContent).toBe('M');
    await act(async () => select.click());
    const option = [...document.querySelectorAll<HTMLElement>('.picker-row')].find((o) => o.textContent === 'N')!;
    await act(async () => option.click());
    expect(host.querySelector('.modal-title')?.textContent).toBe('New workspace on N');
    expect(host.querySelector<HTMLInputElement>('.dialog-body input')!.value).toBe('/home/n');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    await act(async () => create().click());
    expect(await res).toEqual({ m: 'n', cwd: '/home/n', label: 'paper' });
    expect(lastWorkspaceMachine()).toBe('n');
    // Without the choice (a machine's own menu) there is none.
    await act(async () => {
      void newWorkspaceDialog('m', '/home/m');
    });
    expect(host.querySelector('.dialog-body .picker-button')).toBeNull();
    await act(async () => useDialog.setState({ current: undefined }));
    await unmount(root);
  });
});

describe('save as dialog', () => {
  const stat = (name: string, is_dir: boolean) => ({ name, is_dir, size: 3, mode: 0, mtime: 0 });
  const folders: Record<string, { path: string; entries: ReturnType<typeof stat>[] }> = {
    '/home/u': { path: '/home/u', entries: [stat('a.md', false), stat('notes', true), stat('.hidden', true)] },
    '~': { path: '/home/u', entries: [stat('a.md', false), stat('notes', true), stat('.hidden', true)] },
    '/home/u/notes': { path: '/home/u/notes', entries: [] },
    '~/notes': { path: '/home/u/notes', entries: [] },
  };
  const mount = async () => {
    vi.useFakeTimers();
    useStore
      .getState()
      .setMachines([{ id: 'm', label: 'gpu', kind: 'ssh', status: 'ready', info: { home: '/home/u' } } as unknown as MachineState]);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const path = new URLSearchParams(url.split('?')[1]).get('path')!;
        const f = folders[path];
        return f
          ? { ok: true, json: async () => ({ dir: { ...stat('x', true), path: f.path }, entries: f.entries }) }
          : {
              ok: false,
              status: 404,
              statusText: 'x',
              json: async () => ({ error: 'not_found', message: `open ${path}: no such file or directory` }),
            };
      }),
    );
    const holder = document.createElement('div');
    document.body.append(holder);
    const root = createRoot(holder);
    await act(async () => root.render(createElement(Dialogs)));
    // Dialogs lie over the window: a portal to the body.
    return { host: document.body, root };
  };
  const settle = () => act(async () => void (await vi.advanceTimersByTimeAsync(300)));
  const click = (el: Element | null) => act(async () => (el as HTMLElement).click());
  const nameField = (host: HTMLElement) => host.querySelector<HTMLInputElement>('[data-form="save-as"] > label input')!;
  const folderField = (host: HTMLElement) => host.querySelector<HTMLInputElement>('.path-input-field')!;
  const rows = (host: HTMLElement) => [...host.querySelectorAll('.save-as-row')].map((r) => r.textContent);
  const shown = (host: HTMLElement) => [...host.querySelectorAll('.path-bar-crumb')].at(-1)?.getAttribute('data-path');
  const save = () => document.querySelector<HTMLButtonElement>('.dialog-actions .primary')!;
  const unmount = async (root: ReturnType<typeof createRoot>) => {
    await act(async () => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  };

  it('offers the name, its stem selected; browses the folder with the bar and its rows; takes a file’s name; resolves with the path', async () => {
    const { host, root } = await mount();
    let res!: ReturnType<typeof saveAsDialog>;
    await act(async () => {
      res = saveAsDialog('m', '/home/u', 'My notes.md');
    });
    await settle();
    const name = nameField(host);
    expect(name.value).toBe('My notes.md');
    expect([name.selectionStart, name.selectionEnd]).toEqual([0, 8]);
    expect(folderField(host).value).toBe('~');
    // Folders first, hidden ones left out.
    expect(rows(host)).toEqual(['notes', 'a.md']);
    await click(host.querySelectorAll('.save-as-row')[1]);
    expect(name.value).toBe('a.md');
    expect(host.textContent).toContain('a.md is in this folder already');
    await click(host.querySelector('.save-as-row'));
    await settle();
    expect(shown(host)).toBe('/home/u/notes');
    expect(folderField(host).value).toBe('~/notes');
    expect(host.textContent).not.toContain('already');
    await click(host.querySelector('[data-path-up]'));
    await settle();
    expect(shown(host)).toBe('/home/u');
    await click(save());
    expect(await res).toBe('/home/u/a.md');
    await unmount(root);
  });

  it('refuses a name with a slash and a folder that is not there; Cancel resolves with nothing', async () => {
    const { host, root } = await mount();
    let res!: ReturnType<typeof saveAsDialog>;
    await act(async () => {
      res = saveAsDialog('m', '/home/u', 'x.md');
    });
    await settle();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(nameField(host), 'a/b');
      nameField(host).dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(host.querySelector('.error')?.textContent).toContain('Not a file name');
    expect(save().getAttribute('aria-disabled')).toBe('true');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(nameField(host), 'b.md');
      nameField(host).dispatchEvent(new Event('input', { bubbles: true }));
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(folderField(host), '/nope');
      folderField(host).dispatchEvent(new Event('input', { bubbles: true }));
    });
    await settle();
    expect(host.querySelector('.error')?.textContent).toBe('No such folder on the machine.');
    expect(save().getAttribute('aria-disabled')).toBe('true');
    await click([...document.querySelectorAll<HTMLButtonElement>('.dialog-actions button')].find((b) => b.textContent === 'Cancel')!);
    expect(await res).toBeUndefined();
    await unmount(root);
  });
});
