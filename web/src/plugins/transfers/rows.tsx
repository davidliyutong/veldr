// What the uploads and the downloads share in the status bar's transfers
// popover (Status.tsx has the design): whether the popover shows, a
// finished transfer's row, what a kind of transfer gives the list
// (TransferSection, Transfers.tsx and Downloads.tsx), and the question
// before a running transfer is cancelled.

import type { ComponentType, ReactNode } from 'react';
import { Ban, CircleAlert, CircleCheck, type LucideIcon } from 'lucide-react';
import { create } from 'zustand';
import { t } from '../../i18n';
import { confirmDialog } from '../../dialog';
import { Truncate, type MenuEntry } from '../../ui';
import { when } from '../../ui/time';

/** Whether the popover shows, and since when what finished counts as seen
 * (the status item stays for a failure not seen yet). A failure from
 * before this page started was seen there, or is the history's. */
export const useTransfersPopover = create<{ open: boolean; seenAt: number }>(() => ({ open: false, seenAt: Date.now() }));

/** Opens the popover (a toast's Show, the explorer's, the command). */
export function showTransfers() {
  useTransfersPopover.setState({ open: true, seenAt: Date.now() });
}

/** Closes it: what finished until now is seen. */
export function hideTransfers() {
  useTransfersPopover.setState({ open: false, seenAt: Date.now() });
}

/** Asks before a running transfer is cancelled (from the keyboard, a
 * menu): it would start over from nothing. */
export async function confirmCancel(name: string, cancel: () => void): Promise<void> {
  const ok = await confirmDialog({
    title: t('transfers.cancelConfirmTitle'),
    message: t('transfers.cancelConfirm', { name }),
    confirm: t('transfers.cancelConfirmYes'),
    danger: true,
  });
  if (ok) cancel();
}

const icons: Record<string, LucideIcon> = { done: CircleCheck, failed: CircleAlert, interrupted: CircleAlert, cancelled: Ban };

export interface RowProps {
  status: string;
  /** The icon while it runs or waits; a finished one shows how it ended. */
  icon: LucideIcon;
  name: string;
  machine: string;
  /** Where on the machine. */
  where: string;
  /** How far it is or how it ended. */
  detail: string;
  ended?: number;
}

export const FINISHED = new Set(['done', 'failed', 'cancelled']);

/** One transfer: its name, machine and place, and how far it is or how it
 * ended (a running one's own row is its TaskProgress). */
export function TransferRow(p: RowProps) {
  const finished = FINISHED.has(p.status);
  const Icon = icons[p.status] ?? p.icon;
  return (
    <div className={`transfer ${p.status}`} data-transfer={p.status}>
      <Icon className="transfer-icon" aria-hidden />
      <div className="transfer-body">
        <Truncate text={p.name} className="transfer-name" />
        <Truncate text={`${p.machine} · ${p.where}`} className="transfer-where" />
        <div className={`transfer-detail ${p.status === 'failed' ? 'error' : ''}`}>
          <Truncate text={p.detail} className="transfer-detail-text" />
          {finished && p.ended !== undefined && <span className="transfer-when">{when(p.ended)}</span>}
        </div>
      </div>
    </div>
  );
}

/** What a kind of transfer (uploads, downloads) gives the popover's list. */
export interface TransferSection<T extends { id: string; name: string; status: string; ended?: number }> {
  /** Its icon while it runs or waits. */
  icon: LucideIcon;
  /** The id of a running one's task (tasks.ts). */
  taskId(x: T): string;
  /** A finished one's row. */
  row: ComponentType<{ x: T }>;
  /** A finished one's buttons. */
  actions(x: T): ReactNode;
  /** Whether a running one can be cancelled now. */
  cancellable(x: T): boolean;
  cancelAll(): void;
  /** Forgets the finished ones, and puts them back (Undo). */
  clearHistory(): void;
  restoreHistory(items: T[]): void;
  /** What Delete does to a transfer: a running one is cancelled (asked
   * first), a finished one forgotten; undefined when it can be neither. */
  remove(x: T): (() => void) | undefined;
  /** A transfer's menu. */
  menu(x: T): MenuEntry[];
}
