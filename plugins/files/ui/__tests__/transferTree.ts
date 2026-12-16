import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { FakeHub, readyMachine, settle } from '@test/hub';
import { inPanel } from '@test/panel';
import { FakeUpload } from '@test/upload';
import type { MachineState } from '@host/machine';
import { useStore } from '../../../../renderer/src/state/store';
import { useTransfers } from '../../../transfers/ui/uploads';
import { setClipboard } from '../clipboard';
import { FilesPanel } from '../FilesPanel';
import { useTree } from '../tree';

export function resetTransferTree(...sources: MachineState[]) {
  FakeUpload.reset();
  FakeUpload.reply = (url) => [200, { paths: [new URL(url, 'http://x').searchParams.get('path')] }];
  localStorage.clear();
  useTransfers.setState({ active: [], history: [], panel: false });
  useStore.setState({ toasts: [] });
  useStore.getState().setMachines([readyMachine('m', { label: 'box' }), ...sources]);
  setClipboard(undefined);
  useTree.setState({ m: 'm', root: '/r', dirs: { '/r': { entries: [] } }, expanded: {}, selection: [], cursor: undefined });
}

export async function withTransferTree(run: (tree: HTMLElement, host: HTMLElement) => Promise<void>) {
  const hub = new FakeHub();
  hub.machine('m', [FakeHub.term('p1', { cwd: '/home/u/src' })], {
    version: 2,
    workspaces: [{ id: 'w1w1w1w1', name: 'one', cwd: '', tabs: [{ root: { terminal: 'p1' }, focused: 'p1' }], selected: 0 }],
    selected: 0,
  });
  const release = await hub.mount();
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(inPanel(FilesPanel)));
    await act(settle);
    await run(host.querySelector<HTMLElement>('.files-tree')!, host);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    release();
  }
}
