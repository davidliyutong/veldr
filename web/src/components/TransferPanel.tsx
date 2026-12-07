// What the uploads and downloads panels share (Transfers.tsx,
// Downloads.tsx): the status bar button with the panel it opens, a row per
// transfer (with its menu), and how durations and times are written. The
// guards (docs/features/52-ui-components.md): Cancel all is held, since a
// cancelled transfer starts over from nothing; Delete on a running transfer
// asks first; Clear history runs at once with Undo.

import { useCallback, useEffect, useRef, type ComponentType, type MouseEvent, type ReactNode } from 'react';
import { Ban, CircleAlert, CircleCheck, X, type LucideIcon } from 'lucide-react';
import type { StoreApi, UseBoundStore } from 'zustand';
import { locale, t } from '../i18n';
import type { ListState } from '../transferList';
import { confirmDialog } from '../dialog';
import { HoldButton, undoToast } from '../ui';
import { useDismiss, useReturnFocus } from './useDismiss';
import { useHoverOpen } from './useHoverOpen';
import { ensureTabStop, rove, ROW } from '../rowKeys';

export function duration(ms: number): string {
  if (ms < 1000) return t('transfers.underSecond');
  const s = Math.round(ms / 1000);
  if (s < 60) return t('transfers.seconds', { n: s });
  const m = Math.floor(s / 60);
  if (m < 60) return t('transfers.minutes', { m, s: s % 60 });
  return t('transfers.hours', { h: Math.floor(m / 60), m: m % 60 });
}

export function when(ms: number): string {
  const d = new Date(ms);
  const today = d.toDateString() === new Date().toDateString();
  return today
    ? d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleString(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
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

/** Clears the finished transfers at once, with Undo. */
export function forgetHistory<T extends { id: string }>(
  list: UseBoundStore<StoreApi<ListState<T>>>,
  clear: () => void,
  restore: (items: T[]) => void,
  done: string,
): void {
  const kept = list.getState().history;
  if (!kept.length) return;
  clear();
  undoToast(done, () => restore(kept));
}

const icons: Record<string, LucideIcon> = { done: CircleCheck, failed: CircleAlert, cancelled: Ban };

export interface RowProps {
  status: string;
  /** The icon while it runs or waits; a finished one shows how it ended. */
  icon: LucideIcon;
  name: string;
  machine: string;
  /** Where on the machine, and its full form. */
  where: string;
  whereTitle?: string;
  /** The bar of a running transfer: the share done, undefined while the
   * size is not known (a moving bar). Absent: no bar. */
  bar?: { pct?: number };
  /** How far it is or how it ended, and its full form. */
  detail: string;
  detailTitle?: string;
  ended?: number;
  /** The row's menu. */
  onContextMenu?(e: MouseEvent): void;
  children?: ReactNode;
}

const FINISHED = new Set(['done', 'failed', 'cancelled']);

/** One transfer: its name, machine and place, a bar while it runs, how far
 * it is or how it ended, and its buttons (children). */
export function TransferRow(p: RowProps) {
  const finished = FINISHED.has(p.status);
  const Icon = (finished && icons[p.status]) || p.icon;
  const known = p.bar?.pct !== undefined;
  return (
    <div className={`transfer ${p.status}`} onContextMenu={p.onContextMenu}>
      <Icon className="transfer-icon" />
      <div className="transfer-body">
        <div className="transfer-name ellipsis" title={p.name}>
          {p.name}
        </div>
        <div className="muted small ellipsis" title={p.whereTitle}>
          {p.machine} · {p.where}
        </div>
        {p.bar && (
          <div
            className={`transfer-bar ${known ? '' : 'indeterminate'}`}
            role="progressbar"
            aria-valuenow={known ? Math.round(p.bar.pct!) : undefined}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <div style={known ? { width: `${p.bar.pct}%` } : undefined} />
          </div>
        )}
        <div className={`small transfer-detail ${p.status === 'failed' ? 'error' : 'muted'}`}>
          <span className="ellipsis" title={p.detailTitle}>
            {p.detail}
          </span>
          {finished && p.ended !== undefined && <span className="transfer-when">{when(p.ended)}</span>}
        </div>
      </div>
      <div className="transfer-actions">{p.children}</div>
    </div>
  );
}

export interface TrayProps<T extends { id: string }> {
  list: UseBoundStore<StoreApi<ListState<T>>>;
  icon: LucideIcon;
  title: string;
  /** Shown in an empty panel. */
  none: string;
  /** The button's count while some run. */
  count(active: T[]): string;
  /** Whether Cancel all is offered, and what it does. */
  canCancelAll(active: T[]): boolean;
  cancelAll(): void;
  clear(): void;
  /** What Delete does to a transfer: a running one is cancelled, a
   * finished one forgotten; undefined when it can be neither. */
  remove(x: T): (() => void) | undefined;
  /** The row of one transfer. */
  row: ComponentType<{ x: T }>;
}

/** The panel's keys on its transfers (one stop of the Tab key): ↑ ↓ Home
 * End move between them, ← → between a transfer and its buttons, Delete
 * (or Backspace) cancels a running transfer or forgets a finished one,
 * the keyboard going on to the next. */
function onRowsKey(e: React.KeyboardEvent<HTMLElement>, remove: (id: string) => (() => void) | undefined) {
  const target = e.target as HTMLElement;
  const row = target.closest<HTMLElement>(ROW);
  if (!row || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
  const rows = [...e.currentTarget.querySelectorAll<HTMLElement>(ROW)];
  const at = rows.indexOf(row);
  const buttons = [...row.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
  const done = () => {
    e.preventDefault();
    e.stopPropagation();
  };
  const go = (i: number) => {
    done();
    rows[Math.max(0, Math.min(rows.length - 1, i))]?.focus();
  };
  const b = buttons.indexOf(target as HTMLButtonElement);
  switch (e.key) {
    case 'ArrowDown':
      return go(at + 1);
    case 'ArrowUp':
      return go(at - 1);
    case 'Home':
      return go(0);
    case 'End':
      return go(rows.length - 1);
    case 'ArrowRight':
      done();
      return buttons[Math.min(buttons.length - 1, b + 1)]?.focus();
    case 'ArrowLeft':
      done();
      return (b > 0 ? buttons[b - 1] : row).focus();
    case 'Delete':
    case 'Backspace': {
      const run = remove(row.dataset.nav!);
      if (!run) return;
      done();
      // The next transfer (else the one before) has the keyboard after.
      const next = rows[at + 1] ?? rows[at - 1];
      run();
      if (next) requestAnimationFrame(() => next.isConnected && next.focus());
      return;
    }
  }
}

/** A status bar button, shown once this browser has such transfers, and the
 * panel it opens: the running ones, then the finished ones. */
export function TransferTray<T extends { id: string }>(p: TrayProps<T>) {
  const { list } = p;
  const active = list((s) => s.active);
  const history = list((s) => s.history);
  const open = list((s) => s.panel);
  const ref = useRef<HTMLSpanElement>(null);
  const rows = useRef<HTMLDivElement>(null);
  const close = useCallback(() => list.getState().setPanel(false), [list]);
  const setOpen = useCallback((v: boolean) => list.getState().setPanel(v), [list]);
  // The mouse resting on the button opens the panel; a click keeps it.
  const hover = useHoverOpen(open, setOpen);
  useDismiss(open, ref, close);
  // Closed (Escape, ×), the keyboard goes back to the button.
  useReturnFocus(open);
  // The transfers are one stop of the Tab key, their buttons reached with ← →.
  useEffect(() => {
    if (!rows.current) return;
    rows.current.querySelectorAll('button').forEach((b) => (b.tabIndex = -1));
    ensureTabStop(rows.current, ROW);
  });
  const remove = (id: string) => {
    const x = [...active, ...history].find((y) => y.id === id);
    return x ? p.remove(x) : undefined;
  };
  if (!active.length && !history.length && !open) return null;
  const busy = active.length > 0;
  const Icon = p.icon;
  const Row = p.row;
  return (
    <span className="gui-menu-anchor" ref={ref} {...hover.anchor}>
      <button
        className={`gui-tray ${busy ? 'attention' : ''}`}
        data-transfers=""
        title={p.title}
        aria-label={p.title}
        aria-expanded={open}
        onClick={() => {
          hover.cancel();
          if (open && hover.hover) hover.pin();
          else setOpen(!open);
        }}
      >
        <Icon />
        {busy && <span className="gui-count">{p.count(active)}</span>}
      </button>
      {open && (
        <div
          className="gui-menu transfers-panel"
          data-float=""
          role="dialog"
          aria-label={p.title}
          // Used (a press, the keyboard), a panel opened by hover is kept.
          onPointerDown={hover.pin}
          onFocus={hover.pin}
        >
          <div className="transfers-head">
            <span className="transfers-title">{p.title}</span>
            <span className="spacer" />
            {p.canCancelAll(active) && (
              <HoldButton
                hint={t('transfers.cancelAllHold', { n: active.length })}
                danger
                data-transfers-cancel-all=""
                onConfirm={p.cancelAll}
                onFallback={() =>
                  void confirmDialog({
                    title: t('transfers.cancelAllTitle'),
                    message: t('transfers.cancelAllConfirm', { n: active.length }),
                    confirm: t('transfers.cancelAll'),
                    danger: true,
                  }).then((ok) => ok && p.cancelAll())
                }
              >
                {t('transfers.cancelAll')}
              </HoldButton>
            )}
            {history.length > 0 && <button onClick={p.clear}>{t('transfers.clear')}</button>}
            <button className="icon" title={t('transfers.close')} aria-label={t('transfers.close')} onClick={close}>
              <X />
            </button>
          </div>
          {!active.length && !history.length && <div className="muted small transfers-empty">{p.none}</div>}
          <div
            ref={rows}
            className="transfers-rows"
            role="list"
            aria-label={p.title}
            onKeyDown={(e) => onRowsKey(e, remove)}
            onFocus={(e) => {
              const row = (e.target as HTMLElement).closest<HTMLElement>(ROW);
              if (row && rows.current) rove(rows.current, row);
            }}
          >
            {active.map((x) => (
              <div key={x.id} role="listitem" tabIndex={-1} data-nav={x.id} className="transfer-item">
                <Row x={x} />
              </div>
            ))}
            {history.length > 0 && active.length > 0 && <div className="transfers-section muted small">{t('transfers.history')}</div>}
            {history.map((x) => (
              <div key={x.id} role="listitem" tabIndex={-1} data-nav={x.id} className="transfer-item">
                <Row x={x} />
              </div>
            ))}
          </div>
        </div>
      )}
    </span>
  );
}
