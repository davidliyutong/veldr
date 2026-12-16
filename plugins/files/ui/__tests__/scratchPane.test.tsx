// @vitest-environment jsdom
//
// A scratchpad's pane (ScratchPane.tsx): its header says it is not saved to
// a machine yet; Save To asks in place, under its button (a form popover,
// not a dialog): the machine when there are several, the folder (its
// subfolders offered), the file's name; Enter or Save writes it there.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';

vi.mock('../../../../renderer/src/lib/conn', () => ({ conn: { setTheme: () => {}, send: () => {}, connected: true } }));

let changed: (() => void) | undefined;
const model = {
  value: '',
  getValue() {
    return this.value;
  },
  getValueLength() {
    return this.value.length;
  },
  onDidChangeContent(listener: () => void) {
    changed = listener;
    return {
      dispose() {
        changed = undefined;
      },
    };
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
vi.mock('../../../../renderer/src/editor/monaco', () => ({ createEditor: vi.fn(async () => ({ monaco, editor })) }));
const saveTo = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => true));
vi.mock('../scratch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../scratch')>()),
  saveScratchTo: saveTo,
}));

import { t } from '@host/i18n';
import { useDialog } from '@workspace/ui/dialogState';
import { useStore } from '../../../../renderer/src/state/store';
import type { MachineState } from '@host/machine';
import { FakeHub } from '@test/hub';
import { unsavedPanes } from '@host/panes';
import { closePane } from '@host/layout';
import { followScratches, keepScratch, scratchText } from '../scratch';
import { ScratchPane } from '../ScratchPane';

describe('a scratchpad’s pane', () => {
  const ui = withTestRoot();
  let hub: FakeHub;
  const settle = async () => {
    for (let i = 0; i < 4; i++) await act(async () => new Promise((r) => setTimeout(r)));
  };

  beforeEach(async () => {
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
    hub = new FakeHub();
    const view = { id: 's1', plugin: 'files', kind: 'scratch' };
    hub.machine('m', [], { version: 2, workspaces: [{ id: 'w', tabs: [{ root: { view } }] }] });
    await hub.mount();
    keepScratch('m', 's1', '# Plan\nship it');
  });
  afterEach(async () => {
    await ui.unmount();
    keepScratch('m', 's1', '');
    vi.unstubAllGlobals();
  });

  const mount = async () => {
    await ui.renderAsync(
      createElement(ScratchPane, { m: 'm', pane: 'view:s1', view: { id: 's1', plugin: 'files', kind: 'scratch' }, focused: true }),
    );
    await settle();
  };

  it('guards the first keystroke and flushes a draft on unmount before a rejected close', async ({ onTestFinished }) => {
    onTestFinished(followScratches());
    keepScratch('m', 's1', '');
    await mount();
    await act(async () => {
      model.value = 'just typed';
      changed!();
    });
    expect(unsavedPanes('m', ['view:s1'])).toHaveLength(1);
    expect(scratchText('m', 's1')).toBe('just typed');
    hub.refuse.add('doc.set');
    await act(async () => {
      hub.model.mutate('m', (layout) => closePane(layout, 'view:s1'));
      ui.draw(null);
    });
    expect(changed).toBeUndefined();
    model.value = '';
    expect(scratchText('m', 's1')).toBe('just typed');
  });

  it('says it is not saved yet, and saves where Save To’s form says, in place', async () => {
    await mount();
    expect(ui.host.querySelector('[data-scratch-unsaved]')!.textContent).toBe(t('files.scratch.unsaved'));
    const button = ui.host.querySelector<HTMLButtonElement>('[data-action="files.scratch.saveTo"]')!;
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
