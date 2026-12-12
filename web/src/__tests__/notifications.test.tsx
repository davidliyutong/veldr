// @vitest-environment jsdom
//
// The window's notification area (ui/notifications.tsx) and its request
// cards (ui/RequestCard.tsx): one region per window, at the stack's top
// layer, request cards above the toasts; toasts of every kind with their
// action and dismiss button; their time stops while the pointer or the
// keyboard is in the region; it lies above a dialog and stays usable while
// one is open; a request counts down, is answered by its buttons only, and
// Escape gives the keyboard back without answering it.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { Notifications } from '../components/Notifications';
import { t } from '../i18n';
import { resumeToasts, TOAST_RESUME_MIN, useStore } from '../state/store';
import { Dialog, NotificationRegion, RequestCard, RequestStack, showToast, undoToast } from '../ui';
import { resetNotifications } from '../ui/notifications';
import { openOverlays, resetOverlays } from '../ui/overlay';
import { duration } from '../ui/time';
import { tooltipText } from './tooltipText';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
const render = (el: ReactElement) => act(() => root.render(el));
const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector<T>(sel);
const $$ = (sel: string) => [...document.querySelectorAll<HTMLElement>(sel)];
const key = (target: EventTarget, k: string) =>
  act(() => void target.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })));
const press = (el: Element) =>
  act(() => {
    el.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    (el as HTMLElement).click();
  });
const focus = (el: HTMLElement) => act(() => el.focus());
const pass = (ms: number) => act(() => vi.advanceTimersByTime(ms));

beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  useStore.setState({ toasts: [] });
});

afterEach(() => {
  resumeToasts();
  act(() => root.unmount());
  host.remove();
  resetOverlays();
  resetNotifications();
  useStore.setState({ toasts: [] });
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('the notification area', () => {
  it('is one per window: a second region draws nothing while the first is there, and takes its place after', () => {
    const toast = (id: number, msg: string) => [{ id, msg }];
    render(
      <>
        <NotificationRegion toasts={toast(1, 'first')} onDismiss={() => {}} />
        <NotificationRegion toasts={toast(2, 'second')} onDismiss={() => {}} />
      </>,
    );
    expect($$('[data-notifications]')).toHaveLength(1);
    expect($('[data-notifications]')!.textContent).toContain('first');
    expect(document.body.textContent).not.toContain('second');
    render(<NotificationRegion toasts={toast(2, 'second')} onDismiss={() => {}} />);
    expect($$('[data-notifications]')).toHaveLength(1);
    expect($('[data-notifications]')!.textContent).toContain('second');
  });

  it('draws toasts of every kind with their icon and role, an action that also dismisses, and a dismiss button', async () => {
    const run = vi.fn();
    showToast('Saved');
    showToast('Installed', 'success');
    showToast('Low on space', 'warning');
    showToast('Could not save', 'error');
    undoToast('Closed', run);
    render(<Notifications />);
    const toasts = $$('[data-toasts] [data-toast]');
    expect(toasts.map((x) => x.dataset.kind)).toEqual(['info', 'success', 'warning', 'error', 'undo']);
    // Only what is more than a report has an icon of its color.
    expect(toasts.map((x) => !!x.querySelector('.ui-toast-icon'))).toEqual([false, true, true, true, false]);
    expect(toasts.map((x) => x.getAttribute('role'))).toEqual(['status', 'status', 'status', 'alert', 'status']);
    // Native views give way to them rather than hide.
    expect(toasts.every((x) => x.dataset.float === 'edge')).toBe(true);
    // The dismiss button is the kit's: named, hinted, no native title.
    const dismiss = toasts[0].querySelector<HTMLButtonElement>('[data-action="dismiss"]')!;
    expect(dismiss.getAttribute('aria-label')).toBe(t('toast.dismiss'));
    expect(dismiss.hasAttribute('title')).toBe(false);
    expect(tooltipText(dismiss)).toBe(t('toast.dismiss'));
    act(() => dismiss.click());
    expect(useStore.getState().toasts.map((x) => x.msg)).toEqual(['Installed', 'Low on space', 'Could not save', 'Closed']);
    // The action runs and takes its toast away.
    await act(async () => $('[data-toast] [data-toast-action]')!.click());
    expect(useStore.getState().toasts.map((x) => x.msg)).toEqual(['Installed', 'Low on space', 'Could not save']);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('plays a toast’s exit before it goes, inert meanwhile, and removes it at once without motion', () => {
    vi.useFakeTimers();
    document.documentElement.style.setProperty('--ds-motion-exit', '100ms');
    try {
      const toasts = (...msgs: string[]) => msgs.map((msg, i) => ({ id: i + 1, msg }));
      const drawn = () => $$('[data-toast]').map((x) => `${x.textContent?.replace(t('toast.dismiss'), '')}:${x.dataset.state}`);
      render(<NotificationRegion toasts={toasts('one', 'two')} onDismiss={() => {}} />);
      expect(drawn()).toEqual(['one:open', 'two:open']);
      // The first leaves the list: it stays where it was while its exit plays.
      render(<NotificationRegion toasts={[{ id: 2, msg: 'two' }]} onDismiss={() => {}} />);
      expect(drawn()).toEqual(['one:closed', 'two:open']);
      const leaving = $('[data-toast="1"]')!;
      expect(leaving.hasAttribute('inert')).toBe(true);
      expect(leaving.getAttribute('aria-hidden')).toBe('true');
      pass(99);
      expect(drawn()).toHaveLength(2);
      pass(1);
      expect(drawn()).toEqual(['two:open']);
      // Without motion (reduced), it goes at once.
      document.documentElement.dataset.motion = 'reduced';
      render(<NotificationRegion toasts={[]} onDismiss={() => {}} />);
      expect(drawn()).toEqual([]);
    } finally {
      document.documentElement.style.removeProperty('--ds-motion-exit');
      delete document.documentElement.dataset.motion;
    }
  });

  it('stops the toasts’ time while the pointer or the keyboard is in it, and runs it again once both left', () => {
    vi.useFakeTimers();
    const hold = vi.fn();
    const outside = document.createElement('button');
    document.body.append(outside);
    useStore.getState().toast('Tab closed.', { label: 'Undo', run: () => {}, ttl: 5000, hold });
    render(<Notifications />);
    const region = $('[data-notifications]')!;
    pass(1000);
    // The keyboard comes in.
    focus(outside);
    focus($('[data-toast-action]')!);
    expect(hold).toHaveBeenLastCalledWith(true, 4000);
    // The pointer comes and goes: the keyboard is still in.
    act(() => void region.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })));
    act(() => void region.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body })));
    expect(hold).toHaveBeenCalledTimes(1);
    pass(20_000);
    expect(useStore.getState().toasts).toHaveLength(1);
    // The keyboard leaves too.
    focus(outside);
    expect(hold).toHaveBeenLastCalledWith(false, Math.max(4000, TOAST_RESUME_MIN));
    pass(4000);
    expect(useStore.getState().toasts).toHaveLength(0);
  });

  it('puts the request cards above the toasts, in the stack’s notification layer', () => {
    showToast('Saved');
    render(
      <>
        <Notifications />
        <RequestStack label="Requests" data-requests="test">
          <RequestCard title="Read A?" data-card="" />
        </RequestStack>
      </>,
    );
    const regions = $$('[data-notifications]');
    expect(regions).toHaveLength(1);
    const region = regions[0];
    const card = region.querySelector('[data-requests="test"] [data-card]')!;
    const toast = region.querySelector('[data-toast]')!;
    expect(card).not.toBeNull();
    // Drawn first in a column anchored at the bottom: above the toasts.
    expect(card.compareDocumentPosition(toast) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // A stack of requests hides a native view under it; the region is a float.
    expect(region.querySelector<HTMLElement>('[data-requests]')!.dataset.float).toBe('');
    expect(openOverlays('notification')).toBe(1);
    expect(region.style.zIndex).toBe('var(--ds-layer-notification)');
    expect(region.getAttribute('role')).toBe('region');
    expect(region.getAttribute('aria-label')).toBe(t('ui.notifications'));
    // Emptied, it leaves the stack and is no landmark.
    render(<Notifications />);
    act(() => useStore.setState({ toasts: [] }));
    expect(openOverlays('notification')).toBe(0);
    expect($('[data-notifications]')!.hasAttribute('role')).toBe(false);
  });

  it('draws a stack of its own for requests in a page without the window’s region', () => {
    render(
      <RequestStack label="Requests" data-requests="alone">
        <RequestCard title="Read A?" />
      </RequestStack>,
    );
    expect($$('[data-notifications]')).toHaveLength(1);
    expect($('[data-notifications] [data-requests="alone"]')).not.toBeNull();
    expect(openOverlays('notification')).toBe(1);
  });

  it('lies above a dialog and is usable while it is open: a press and Escape in it leave the dialog', () => {
    const onCancel = vi.fn();
    const run = vi.fn();
    useStore.getState().toast('Copied', { label: 'Show', run });
    render(
      <>
        <Dialog title="Settings" onCancel={onCancel}>
          <input data-field="" />
        </Dialog>
        <Notifications />
      </>,
    );
    const backdrop = $('.modal-backdrop')!;
    const region = $('[data-notifications]')!;
    expect(backdrop.style.zIndex).toBe('var(--ds-layer-dialog)');
    expect(region.style.zIndex).toBe('var(--ds-layer-notification)');
    const field = $<HTMLInputElement>('[data-field]')!;
    focus(field);
    // The keyboard goes to a toast and back, Escape in it closing nothing.
    focus(region.querySelector<HTMLElement>('[data-action="dismiss"]')!);
    key(document.activeElement!, 'Escape');
    expect(onCancel).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(field);
    expect(useStore.getState().toasts).toHaveLength(1);
    // A press on the toast's action acts, the dialog stays.
    press(region.querySelector('[data-toast-action]')!);
    expect(run).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
    expect($('.modal-backdrop')).not.toBeNull();
    // Escape in the dialog still closes the dialog.
    key(field, 'Escape');
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('leaves a terminal its Escape when the keyboard is not in it', () => {
    showToast('Saved');
    render(<Notifications />);
    const term = document.createElement('textarea');
    document.body.append(term);
    const seen = vi.fn();
    term.addEventListener('keydown', seen);
    focus(term);
    key(term, 'Escape');
    expect(seen).toHaveBeenCalledTimes(1);
    expect(useStore.getState().toasts).toHaveLength(1);
  });
});

describe('RequestCard', () => {
  it('counts its time down, says it in its hint, and answers by its buttons and Enter in its field', () => {
    vi.useFakeTimers();
    const deny = vi.fn();
    const allow = vi.fn();
    const always = vi.fn();
    const card = (o: { pass: string; busy?: boolean; error?: string }) => (
      <>
        <Notifications />
        <RequestStack label="Requests">
          <RequestCard
            title="Variable request"
            deadline={deadline}
            source={<div>claude on box</div>}
            field={<input type="password" aria-label="Passphrase" value={o.pass} onChange={() => {}} />}
            deny={{ label: 'Deny', onPress: deny, 'data-answer': 'deny' }}
            more={[{ label: 'Allow Always', onPress: always, disabled: !o.pass, 'data-answer': 'always' }]}
            allow={{ label: 'Allow Once', onPress: allow, disabled: !o.pass, 'data-answer': 'once' }}
            busy={o.busy}
            error={o.error}
            data-request="r1"
          >
            claude asks to read A
          </RequestCard>
        </RequestStack>
      </>
    );
    const deadline = Date.now() + 90_000;
    render(card({ pass: '' }));
    const el = $('[data-request="r1"]')!;
    expect(el.getAttribute('role')).toBe('alertdialog');
    expect(el.getAttribute('aria-label')).toBe('Variable request');
    expect(el.tabIndex).toBe(0);
    expect(el.getAttribute('aria-describedby')).toBe(el.querySelector('.ui-request-text')!.id);
    const left = () => el.querySelector<HTMLElement>('[data-countdown]')!;
    expect(left().textContent).toBe(duration(90_000));
    pass(30_000);
    expect(left().textContent).toBe(duration(60_000));
    expect(tooltipText(left())).toBe(t('ui.request.left', { time: duration(60_000) }));
    // Allow waits for the passphrase; Enter in the field gives nothing yet.
    const answer = (a: string) => el.querySelector<HTMLButtonElement>(`[data-answer="${a}"]`)!;
    expect(answer('once').disabled).toBe(true);
    expect(answer('always').disabled).toBe(true);
    act(() => el.querySelector('form')!.requestSubmit());
    expect(allow).not.toHaveBeenCalled();
    render(card({ pass: 'secret' }));
    act(() => el.querySelector('form')!.requestSubmit());
    expect(allow).toHaveBeenCalledTimes(1);
    act(() => answer('always').click());
    expect(always).toHaveBeenCalledTimes(1);
    act(() => answer('deny').click());
    expect(deny).toHaveBeenCalledTimes(1);
    // While an answer is sent, none can be given; a failure is said.
    render(card({ pass: 'secret', busy: true, error: 'The hub refused.' }));
    expect(['deny', 'always', 'once'].map((a) => answer(a).disabled)).toEqual([true, true, true]);
    expect(el.querySelector('[role="alert"]')!.textContent).toBe('The hub refused.');
  });

  it('answers nothing on Escape: the keyboard goes back to what had it, the card stays', () => {
    const deny = vi.fn();
    const allow = vi.fn();
    const term = document.createElement('textarea');
    document.body.append(term);
    render(
      <>
        <Notifications />
        <RequestStack label="Requests">
          <RequestCard
            title="Approval required"
            field={<input data-reply="" />}
            deny={{ label: 'Deny', onPress: deny }}
            allow={{ label: 'Approve', onPress: allow }}
            data-card=""
          />
        </RequestStack>
      </>,
    );
    focus(term);
    focus($('[data-reply]')!);
    key(document.activeElement!, 'Escape');
    expect(deny).not.toHaveBeenCalled();
    expect(allow).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(term);
    expect($('[data-card]')).not.toBeNull();
    // From the card itself too.
    focus($('[data-card]')!);
    key($('[data-card]')!, 'Escape');
    expect(document.activeElement).toBe(term);
    expect(deny).not.toHaveBeenCalled();
  });

  it('gives the keyboard back when the card that had it is answered and goes', async () => {
    const term = document.createElement('textarea');
    document.body.append(term);
    const Cards = ({ shown }: { shown: boolean }) => (
      <>
        <Notifications />
        {shown && (
          <RequestStack label="Requests">
            <RequestCard title="Approval required" allow={{ label: 'Approve', onPress: () => {} }} data-card="" />
          </RequestStack>
        )}
      </>
    );
    showToast('Saved');
    render(<Cards shown />);
    focus(term);
    focus($<HTMLElement>('[data-card] button')!);
    render(<Cards shown={false} />);
    await act(async () => {});
    expect(document.activeElement).toBe(term);
  });

  it('says why a page that only views cannot answer, in place of its field and answers', () => {
    render(
      <RequestCard
        title="Variable request"
        field={<input data-field="" />}
        deny={{ label: 'Deny', onPress: () => {} }}
        allow={{ label: 'Allow', onPress: () => {} }}
        noAnswer="This page is view only."
      />,
    );
    expect($('[data-no-answer]')!.textContent).toBe('This page is view only.');
    expect($('[data-field]')).toBeNull();
    expect($$('button')).toHaveLength(0);
  });

  it('tells with a dismiss button and no answers when it only tells', () => {
    const onDismiss = vi.fn();
    render(<RequestCard title="Tests passed" tone="neutral" onDismiss={onDismiss} dismissLabel="Dismiss" data-card="" />);
    const el = $('[data-card]')!;
    expect(el.getAttribute('role')).toBe('status');
    expect(el.dataset.tone).toBe('neutral');
    expect(el.querySelector('form')).toBeNull();
    act(() => el.querySelector<HTMLButtonElement>('[data-action="dismiss"]')!.click());
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
