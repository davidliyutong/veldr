// @vitest-environment jsdom
//
// A scratchpad's pane (ScratchPane.tsx): its header says it is not saved to
// a machine yet; Save To asks in place, under its button (a form popover,
// not a dialog): the machine when there are several, the folder (its
// subfolders offered), the file's name; Enter or Save writes it there.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../../../lib/conn', () => ({ conn: { setTheme: () => {}, send: () => {}, connected: true } }));

const model = {
  value: '',
  getValue() {
    return this.value;
  },
  getValueLength() {
    return this.value.length;
  },
  onDidChangeContent() {
    return { dispose() {} };
  },
  dispose() {},
};
const editor = {
  setModel() {},
  getModel: () => model,
  onKeyDown: () => ({ dispose() {} }),
  addAction: () => ({ dispose() {} }),
  focus() {},
  updateOptions() {},
  dispose() {},
};
const monaco = {
  KeyMod: { CtrlCmd: 2048, Alt: 512 },
  KeyCode: { KeyS: 49, KeyZ: 56 },
  editor: {
    createModel: (text: string) => {
      model.value = text;
      return model;
    },
  },
};
vi.mock('../../monaco', () => ({ createEditor: vi.fn(async () => ({ monaco, editor })) }));
const saveTo = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => true));
vi.mock('../scratch', async (importOriginal) => ({ ...(await importOriginal<typeof import('../scratch')>()), saveScratchTo: saveTo }));

import { t } from '../../../i18n';
import { useDialog } from '../../../dialog';
import { useStore } from '../../../state/store';
import type { MachineState } from '../../../lib/machine';
import { keepScratch } from '../scratch';
import { ScratchPane } from '../ScratchPane';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('a scratchpad’s pane', () => {
  let host: HTMLDivElement;
  let root: Root;
  const settle = async () => {
    for (let i = 0; i < 4; i++) await act(async () => new Promise((r) => setTimeout(r)));
  };

  beforeEach(() => {
    saveTo.mockClear();
    useStore
      .getState()
      .setMachines([
        { id: 'm', label: 'gpu', kind: 'ssh', status: 'ready', info: { home: '/home/u' } } as unknown as MachineState,
        { id: 'n', label: 'lab', kind: 'ssh', status: 'offline', info: { home: '/home/v' } } as unknown as MachineState,
      ]);
    // Every folder asked about is a folder: its own path.
    vi.stubGlobal('fetch', async (input: string) => {
      const path = new URL(input, 'http://x').searchParams.get('path') ?? '';
      const full = path === '~' ? '/home/u' : path.replace(/^~/, '/home/u');
      return new Response(JSON.stringify({ dir: { name: 'x', path: full, is_dir: true }, entries: [] }), { status: 200 });
    });
    keepScratch('m', 's1', '# Plan\nship it');
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    keepScratch('m', 's1', '');
    vi.unstubAllGlobals();
  });

  it('says it is not saved yet, and saves where Save To’s form says, in place', async () => {
    await act(async () =>
      root.render(
        createElement(ScratchPane, { m: 'm', pane: 'view:s1', view: { id: 's1', plugin: 'files', kind: 'scratch' }, focused: true }),
      ),
    );
    await settle();
    expect(host.querySelector('[data-scratch-unsaved]')!.textContent).toBe(t('files.scratch.unsaved'));
    const button = host.querySelector<HTMLButtonElement>('[data-action="files.scratch.saveTo"]')!;
    expect(button.textContent).toBe(t('files.scratch.save'));
    await act(async () => button.click());
    await settle();
    // A form under the button, not the Save As dialog.
    expect(useDialog.getState().current).toBeUndefined();
    const form = document.querySelector<HTMLElement>(`[role="dialog"][aria-label="${t('files.scratch.saveTitle')}"]`)!;
    expect(form).not.toBeNull();
    // Two machines: which one, this one first; the other is offline and says so.
    const machine = form.querySelector<HTMLButtonElement>('.files-scratch-machine')!;
    expect(machine.textContent).toContain('gpu');
    await act(async () => machine.click());
    const lab = [...document.querySelectorAll<HTMLElement>('.picker-row')].find((r) => r.textContent?.startsWith('lab'))!;
    expect(lab.getAttribute('aria-disabled')).toBe('true');
    await act(async () => machine.click());
    const [folder, name] = [...form.querySelectorAll<HTMLInputElement>('input')];
    expect(folder.value).toBe('~');
    expect(name.value).toBe('Plan.md');
    await act(async () => form.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
    await settle();
    expect(saveTo).toHaveBeenCalledWith('m', 's1', { m: 'm', path: '/home/u/Plan.md' });
    // Saved, the form goes.
    expect(document.querySelector(`[role="dialog"][aria-label="${t('files.scratch.saveTitle')}"]`)).toBeNull();
  });
});
