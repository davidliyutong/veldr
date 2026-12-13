// Uploads and downloads (docs/features/06-quick-look-and-files.md): their
// item in the status bar and its popover (Status.tsx). A part of the app
// that is always on: while it is, the running transfers are long tasks of
// the window (tasks.ts), and a list asked to show (a toast's Show) opens
// the popover.
import { ArrowDownUp } from 'lucide-react';
import { useDownloads } from '../../transfers/download';
import { useTransfers } from '../../transfers/transfers';
import type { ListState } from '../../transfers/transferList';
import type { StoreApi, UseBoundStore } from 'zustand';
import type { PluginDef } from '../api';
import { revealTransfers, TRANSFERS_STATUS, TransfersStatusItem, watchShowRequests } from './Status';
import { startTransferTasks } from './tasks';

let stop: (() => void) | undefined;

type AnyList = UseBoundStore<StoreApi<ListState<never>>>;

/** Opens the status bar's transfers popover (backend/kernel/config/keybindings/commands.ts). */
export const SHOW_TRANSFERS = 'transfers.show';

export const transfersPlugin: PluginDef = {
  id: 'transfers',
  title: 'plugins.transfers.title',
  description: 'plugins.transfers.description',
  icon: ArrowDownUp,
  enableSetting: null,
  statusItems: [{ id: TRANSFERS_STATUS, title: 'transfers.panel', component: TransfersStatusItem, priority: 50 }],
  commands: { [SHOW_TRANSFERS]: { run: () => revealTransfers() } },
  activate() {
    stop?.();
    const tasks = startTransferTasks();
    const shows = watchShowRequests([useTransfers as unknown as AnyList, useDownloads as unknown as AnyList]);
    stop = () => {
      tasks();
      shows();
    };
  },
  deactivate() {
    stop?.();
    stop = undefined;
  },
};
