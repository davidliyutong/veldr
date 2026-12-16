// Uploads and downloads (docs/features/06-quick-look-and-files.md): their
// item in the status bar and its popover (Status.tsx). A part of the app
// that is always on: while it is, the running transfers are long tasks of
// the window (tasks.ts), and a list asked to show (a toast's Show) opens
// the popover.
import { TransfersService } from '@host/contracts';
import { transferActions } from './actions';
import { ArrowDownUp } from 'lucide-react';
import { downloadEvent, followDownloads, useDownloads } from './download';
import { useTransfers } from './uploads';
import type { ListState } from './transferList';
import type { StoreApi, UseBoundStore } from 'zustand';
import type { PluginDef } from '@host/contributions';
import { revealTransfers, TRANSFERS_STATUS, TransfersStatusItem, watchShowRequests } from './Status';
import { startTransferTasks } from './tasks';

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
  hubEvents: { download: downloadEvent },
  activate(ctx) {
    ctx.onDeactivate(startTransferTasks());
    ctx.onDeactivate(watchShowRequests([useTransfers as unknown as AnyList, useDownloads as unknown as AnyList]));
    ctx.onDeactivate(followDownloads());
    ctx.services.provide(TransfersService, transferActions(ctx.signal));
  },
};
