// @vitest-environment jsdom
//
// The UI kit (packages/ui/src/ui): each control's roles and states, the one
// mapping from a state to its tone, and actions that say how they went.

import { describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@workspace/ui/testing/teardown';

import { locale, t } from '@workspace/ui/kit';
import {
  ConfirmDialog,
  CopyButton,
  Dialog,
  List,
  ListRow,
  PanelActions,
  PanelActionsSlot,
  QUIET_ZONE,
  QrCode,
  RefreshButton,
  Segmented,
  StatusBadge,
  StatusText,
  Switch,
  Tabs,
  ago,
  formatRelative,
  isProblem,
  qrPath,
  since,
  toneOf,
  useAsyncAction,
} from '@workspace/ui';
import { tooltipText } from '@workspace/ui/testing';

const ui = withTestRoot();

const render = ui.render;
const q = (sel: string) => ui.host.querySelector<HTMLElement>(sel)!;

describe('the UI kit', () => {
  it('switches with role switch and aria-checked', () => {
    let on = false;
    const draw = () => render(createElement(Switch, { checked: on, onChange: (v: boolean) => ((on = v), draw()), 'aria-label': 'x' }));
    draw();
    expect(q('[role=switch]').getAttribute('aria-checked')).toBe('false');
    act(() => q('[role=switch]').click());
    expect(on).toBe(true);
    expect(q('[role=switch]').getAttribute('aria-checked')).toBe('true');
  });

  it('picks one value of a few as a radio group, quieter when inherited', () => {
    const picked: string[] = [];
    render(
      createElement(Segmented<'a' | 'b'>, {
        options: [
          { value: 'a', label: 'A' },
          { value: 'b', label: 'B' },
        ],
        value: 'a',
        inherited: true,
        onChange: (v) => picked.push(v),
      }),
    );
    expect(q('[role=radiogroup]').classList.contains('inherited')).toBe(true);
    expect(q('[data-value=a]').getAttribute('aria-checked')).toBe('true');
    act(() => q('[data-value=b]').click());
    expect(picked).toEqual(['b']);
  });

  it('keeps a switch and a radio group that cannot change from changing, and says why in their hints', () => {
    const changed = vi.fn();
    render(
      createElement('div', null, [
        createElement(Switch, { key: 's', checked: false, onChange: changed, 'aria-label': 'x', disabledReason: 'viewOnly' }),
        createElement(Segmented<'a' | 'b'>, {
          key: 'g',
          options: [
            { value: 'a', label: 'A' },
            { value: 'b', label: 'B' },
          ],
          value: 'a',
          disabledReason: { text: 'Fixed by --flag' },
          onChange: changed,
        }),
      ]),
    );
    const sw = q('[role=switch]');
    expect(sw.getAttribute('aria-disabled')).toBe('true');
    // Focusable still, so its hint can say why.
    expect((sw as HTMLButtonElement).disabled).toBe(false);
    expect(tooltipText(sw)).toContain(t('ui.disabled.viewOnly'));
    act(() => sw.click());
    expect(q('[role=radiogroup]').getAttribute('aria-disabled')).toBe('true');
    const b = q('[data-value=b]');
    expect(b.getAttribute('aria-disabled')).toBe('true');
    expect(tooltipText(b)).toContain('Fixed by --flag');
    act(() => b.click());
    expect(changed).not.toHaveBeenCalled();
  });

  it('ties tabs to their panels and moves with the arrow keys', () => {
    let tab: 'one' | 'two' = 'one';
    const draw = () =>
      render(
        createElement(Tabs<'one' | 'two'>, {
          idBase: 'kit',
          tabs: [
            { value: 'one' as const, label: 'One' },
            { value: 'two' as const, label: 'Two', badge: 3 },
          ],
          value: tab,
          onChange: (v) => ((tab = v), draw()),
        }),
      );
    draw();
    expect(q('[role=tab][data-value=one]').getAttribute('aria-controls')).toBe('kit-panel-one');
    expect(q('[role=tab][data-value=two] .tab-badge').textContent).toBe('3');
    act(() => q('[role=tab][data-value=one]').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })));
    expect(tab).toBe('two');
    expect(q('[role=tab][data-value=two]').getAttribute('aria-selected')).toBe('true');
  });

  it('gives every state one tone: expected absences are neutral, only failures and requests are problems', () => {
    expect(toneOf('offline')).toBe('neutral');
    expect(toneOf('unavailable')).toBe('neutral');
    expect(toneOf('stopped')).toBe('neutral');
    expect(toneOf('running')).toBe('success');
    expect(toneOf('attention')).toBe('warning');
    expect(toneOf('error')).toBe('danger');
    expect(['offline', 'unavailable', 'stopped', 'running'].some((s) => isProblem(s as never))).toBe(false);
    expect(isProblem('error') && isProblem('attention')).toBe(true);
    render(createElement(StatusBadge, { status: 'offline', children: 'Offline' }));
    expect(q('.ui-badge').className).toContain('tone-neutral');
  });

  it('says how a refresh went: busy, then updated or why it failed', async () => {
    let finish!: () => void;
    let fail = false;
    let calls = 0;
    function Harness() {
      const [run, state] = useAsyncAction(
        () =>
          new Promise<void>((resolve, reject) => {
            calls++;
            finish = () => (fail ? reject(new Error('no route')) : resolve());
          }),
        (e) => (e as Error).message,
      );
      return createElement(RefreshButton, { state, onRefresh: () => void run() });
    }
    render(createElement(Harness));
    const button = () => q('.ui-refresh button') as HTMLButtonElement;
    const status = () => q('.ui-refresh-status').textContent;
    act(() => {
      button().click();
      button().click();
    });
    expect(calls).toBe(1);
    // It cannot refresh while it does, and says why (aria-disabled).
    expect(button().getAttribute('aria-disabled')).toBe('true');
    expect(q('.ui-refresh svg').classList.contains('spin')).toBe(true);
    expect(status()).toBe(t('ui.refreshing'));
    await act(async () => finish());
    expect(button().hasAttribute('aria-disabled')).toBe(false);
    expect(status()).toBe(t('ui.updatedAgo', { when: t('ui.justNow') }));
    fail = true;
    act(() => button().click());
    await act(async () => finish());
    expect(q('.ui-refresh-status').classList.contains('error')).toBe(true);
    expect(status()).toBe('no route');
  });

  it('shares one visibility-aware 30s clock across RefreshButtons only when updatedAt/doneAt is present', () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    const origHidden = Object.getOwnPropertyDescriptor(document, 'hidden');
    const origVis = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    let hidden = false;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });
    try {
      const idle = { busy: false };
      // No timestamp -> zero interval timers allocated.
      render(
        createElement(
          'div',
          null,
          createElement(RefreshButton, { state: idle, onRefresh: () => {} }),
          createElement(RefreshButton, { state: idle, onRefresh: () => {} }),
        ),
      );
      expect(setIntervalSpy).not.toHaveBeenCalled();

      // Multiple buttons with timestamps share a single 30s interval.
      const t0 = Date.now();
      render(
        createElement(
          'div',
          null,
          createElement(RefreshButton, { state: idle, updatedAt: t0, onRefresh: () => {} }),
          createElement(RefreshButton, { state: idle, updatedAt: t0, onRefresh: () => {} }),
        ),
      );
      expect(setIntervalSpy).toHaveBeenCalledTimes(1);

      // Hiding the document clears the shared interval so zero timers run while hidden.
      hidden = true;
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(clearIntervalSpy).toHaveBeenCalledTimes(1);

      // Advancing 2 minutes while hidden, then showing again updates text and restarts one shared interval.
      act(() => {
        vi.advanceTimersByTime(2 * 60_000);
        hidden = false;
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(setIntervalSpy).toHaveBeenCalledTimes(2);
      expect(ui.host.querySelector('.ui-refresh-status')?.textContent).toMatch(/2/);
    } finally {
      if (origHidden) Object.defineProperty(document, 'hidden', origHidden);
      else delete (document as { hidden?: unknown }).hidden;
      if (origVis) Object.defineProperty(document, 'visibilityState', origVis);
      else delete (document as { visibilityState?: unknown }).visibilityState;
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it('tells times relative to now', () => {
    const now = Date.parse('2026-01-01T00:00:00Z');
    expect(ago(now - 2000, now)).toBe(t('ui.justNow'));
    expect(ago(now - 3 * 60_000, now)).toMatch(/3/);
    // A time to come is told as one.
    expect(ago(now + 3 * 60_000, now)).toBe(new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(3, 'minute'));
  });

  it('tells a time that can only have passed never as one to come', () => {
    const now = Date.parse('2026-01-01T00:00:00Z');
    expect(since(now - 3 * 60_000, now)).toBe(ago(now - 3 * 60_000, now));
    expect(since(now - 2 * 86_400_000, now)).toBe(ago(now - 2 * 86_400_000, now));
    // Stamped by a clock ahead of this one, or after now was read: just now.
    expect(since(now + 3 * 60_000, now)).toBe(t('ui.justNow'));
    expect(since(now + 10 * 86_400_000, now)).toBe(t('ui.justNow'));
  });

  it('opens a row with one button beside its actions, the actions on hover when asked', () => {
    const opened: string[] = [];
    render(
      createElement(List, {
        label: 'rows',
        flush: true,
        children: [
          createElement(ListRow, {
            key: 'one',
            title: 'One',
            meta: 'meta',
            'data-row': 'one',
            onOpen: () => opened.push('one'),
            openProps: { title: 'Open one', 'data-open': '' },
            hoverActions: true,
            actions: createElement('button', { type: 'button', 'aria-label': 'Delete one' }),
          }),
          createElement(ListRow, { key: 'two', title: 'Two', editor: createElement('input', { 'aria-label': 'Rename two' }) }),
        ],
      }),
    );
    expect(q('[role=list]').classList.contains('flush')).toBe(true);
    const row = q('[data-row=one]');
    expect(row.getAttribute('role')).toBe('listitem');
    expect(row.classList.contains('hover-actions')).toBe(true);
    // The open button holds no other button.
    const open = q('[data-open]');
    expect(open.tagName).toBe('BUTTON');
    // Its title is a tooltip (tooltip.test.tsx), not a native one.
    expect(open.hasAttribute('title')).toBe(false);
    expect(open.querySelector('button')).toBeNull();
    act(() => open.click());
    expect(opened).toEqual(['one']);
    expect(row.querySelector('.ui-row-actions [aria-label="Delete one"]')).not.toBeNull();
    // An editor takes the place of the title.
    expect(ui.host.querySelector('[aria-label="Rename two"]')).not.toBeNull();
    expect(ui.host.textContent).not.toContain('Two');
  });

  it('copies a text and says so for a moment', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    render(createElement(CopyButton, { text: () => 'secret', label: 'Copy key', withText: true, 'data-action': 'copy-key' }));
    const button = q('[data-action=copy-key]');
    expect(button.getAttribute('aria-label')).toBe('Copy key');
    expect(button.textContent).toBe('Copy key');
    await act(async () => button.click());
    expect(writeText).toHaveBeenCalledWith('secret');
    expect(button.textContent).toBe(t('ui.copied'));
  });

  it('draws a dialog over the window that cancels on Escape and submits as a form', () => {
    let cancelled = 0;
    let submitted = 0;
    render(
      createElement(Dialog, {
        title: 'Edit',
        onCancel: () => cancelled++,
        onSubmit: () => submitted++,
        'data-edit': '',
        children: [
          createElement('input', { key: 'name', 'aria-label': 'Name' }),
          createElement('button', { key: 'save', type: 'submit' }, 'Save'),
        ],
      }),
    );
    // A portal to the body, not inside the host.
    expect(ui.host.querySelector('[role=dialog]')).toBeNull();
    const dialog = document.querySelector<HTMLElement>('[role=dialog][data-edit]')!;
    expect(dialog.tagName).toBe('FORM');
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    act(() => dialog.querySelector<HTMLButtonElement>('button[type=submit]')!.click());
    expect(submitted).toBe(1);
    act(() => {
      dialog.querySelector('input')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(cancelled).toBe(1);
    // A press on the backdrop cancels; one on the dialog does not.
    act(() => {
      dialog.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(cancelled).toBe(1);
    act(() => {
      document.querySelector('.modal-backdrop')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(cancelled).toBe(2);
  });

  it("puts a panel's body actions in its header slot", () => {
    const slot = document.createElement('span');
    ui.host.appendChild(slot);
    render(
      createElement(
        PanelActionsSlot.Provider,
        { value: slot },
        createElement(
          'div',
          { className: 'body' },
          createElement(PanelActions, null, createElement('button', { 'aria-label': 'Refresh' })),
        ),
      ),
    );
    expect(slot.querySelector('[aria-label=Refresh]')).not.toBeNull();
    expect(q('.body').querySelector('button')).toBeNull();
  });

  it('draws a QR code with its quiet zone and renders the fallback when encoding fails', () => {
    const matrix = {
      size: 2,
      data: [
        [true, false],
        [false, true],
      ],
    };
    expect(QUIET_ZONE).toBe(4);
    expect(qrPath(matrix.data)).toBe('M4 4h1v1h-1zM5 5h1v1h-1z');
    expect(qrPath(matrix.data, 2)).toBe('M2 2h1v1h-1zM3 3h1v1h-1z');

    render(
      createElement(QrCode, {
        text: 'ok',
        encode: () => matrix,
        label: 'Pairing QR',
        className: 'custom-qr',
        fallback: createElement('p', { 'data-fallback': '' }, 'Too long'),
      }),
    );
    const svg = q('svg.ui-qr.custom-qr');
    expect(svg.getAttribute('aria-label')).toBe('Pairing QR');
    expect(svg.getAttribute('viewBox')).toBe('0 0 10 10');
    expect(svg.getAttribute('data-qr-size')).toBe('2');
    expect(svg.querySelector('path.ui-qr-dark')!.getAttribute('d')).toBe('M4 4h1v1h-1zM5 5h1v1h-1z');

    render(
      createElement(QrCode, {
        text: 'too-long',
        encode: () => {
          throw new Error('Data too long');
        },
        label: 'Pairing QR',
        fallback: createElement('p', { 'data-fallback': '' }, 'Too long'),
      }),
    );
    expect(ui.host.querySelector('svg')).toBeNull();
    expect(q('[data-fallback]').textContent).toBe('Too long');
  });

  it('pairs a status dot with visible words in StatusText', () => {
    render(<StatusText status="running">Online</StatusText>);
    const el = q('.ui-status-text');
    expect(el.dataset.status).toBe('running');
    expect(el.querySelector('.ui-dot.tone-success')).not.toBeNull();
    expect(el.textContent).toBe('Online');
  });

  it('confirms destructive actions in ConfirmDialog with Cancel focused first and busy locking', () => {
    const onCancel = vi.fn();
    const onConfirm = vi.fn();
    render(
      createElement(ConfirmDialog, {
        title: 'Remove item?',
        body: 'Cannot be undone.',
        confirm: 'Remove',
        danger: true,
        onCancel,
        onConfirm,
      }),
    );
    const confirmBtn = document.body.querySelector<HTMLButtonElement>('[data-answer="confirm"]')!;
    const cancelBtn = [...document.body.querySelectorAll<HTMLButtonElement>('.dialog-actions button')].find((b) => b !== confirmBtn)!;
    expect(cancelBtn.textContent).toBe(t('dialog.cancel'));
    expect(confirmBtn.classList.contains('danger')).toBe(true);
    act(() => confirmBtn.click());
    expect(onConfirm).toHaveBeenCalledTimes(1);

    render(
      createElement(ConfirmDialog, {
        title: 'Remove item?',
        body: 'Cannot be undone.',
        confirm: 'Remove',
        busy: true,
        onCancel,
        onConfirm,
      }),
    );
    const busyConfirm = document.body.querySelector<HTMLButtonElement>('[data-answer="confirm"]')!;
    expect(busyConfirm.disabled).toBe(true);
    expect(busyConfirm.getAttribute('aria-busy')).toBe('true');
    act(() => {
      document.body.querySelector('.modal')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('formats long-range relative timestamps consistently', () => {
    const now = Date.UTC(2026, 5, 15, 12, 0, 0);
    expect(formatRelative(null, 'en', now)).toBe('—');
    expect(formatRelative(Math.floor((now - 400 * 86_400_000) / 1000), 'en', now)).toMatch(/year/i);
    expect(formatRelative(now - 14 * 86_400_000, 'en', now)).toMatch(/weeks? ago/i);
  });
});
