// @vitest-environment jsdom
// @vitest-environment-options {"url": "https://veldr.localhost/"}
//
// The Port Forwards panel (`ForwardsPanel.tsx`, `ports.ts`):
// - rows in two groups: Forwarded, every machine's and Hub's forwards, each
//   naming its machine, whatever machine Listening shows; Listening, the
//   ports of the machine chosen in its head (following the pane, or pinned;
//   from the "⋯" too); each row with its port, label or program, state and
//   address; each group's head says when its ports were read, Refresh is in
//   the "⋯"; a group without ports says why in their place;
// - a row's actions: Open (pane; with Ctrl/⌘ the system browser), Forward
//   and Stop forwarding (no question; Forward gives back what it had), Copy
//   address, and the context menu with the copy variants;
// - a forward that fails stays listed with why and Retry; a port that
//   answers on another number here says so;
// - the label renamed in place (Enter saves, Escape and an empty field do
//   not, an input method's Enter is its own);
// - a port forwarded by its number in a new row at the top of the list (its
//   machine Listening's unless another is chosen), and
//   a forward's local port and label changed in its own row: fields checked
//   as typed, a local port the hub finds taken said on its field with the
//   next free one as the fix;
// - several rows selected and stopped together, counted;
// - ending a program asks first, naming it;
// - the empty state's action, the first read's placeholder rows, the
//   read-only view and remote Hub mode;
// - the forwards kept across a restart: one the hub could not make again
//   is a row with why and the local port it had, Retry (on that port),
//   Edit… and Remove, on the hub and in remote Hub mode; one disabled is a
//   row with the local port it had, Enable (on that port, once) and Remove.

import { dispatchInput } from '@workspace/ui/testing/input';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { t } from '@host/i18n';
import { actions } from '../../../../renderer/src/actions';
import { isItem, useMenu, type MenuItem } from '@workspace/ui/contextMenu';
import { createDesktopHost, setHostForTest, type RemoteForward, type RemoteForwardsChangedEvent } from '../../../../renderer/src/host';
import { useStore } from '../../../../renderer/src/state/store';
import { useTerms } from '../../../../renderer/src/state/terms';
import { useDialog } from '@workspace/ui/dialogState';
import { inPanel } from '@test/panel';
import { ForwardsPanel, PORTS_POLL_MS, PORTS_TERM_DEBOUNCE_MS } from '../ForwardsPanel';
import { FakeHub, machineState, readyMachine, seedMachines } from '@test/hub';
import {
  browserApi,
  forwardRequested,
  requestForward,
  isRemote,
  pageView,
  useForwards,
  type Forward,
  type Disabled,
  type ListeningPort,
  type Unrestored,
} from '../api';
import { resetFrames } from '../frames';
import { resetForwardsWork } from '../forwardsWork';
import { portRows, portStatus, remapOf, resetPorts, rowId } from '../ports';
import { nextFreeLocal } from '../ForwardsPanel';
import { click, fakeBrowserApi, flush, json } from './browserHarness';

let hostEl: HTMLDivElement | undefined;
let root: Root | undefined;

async function mountPanel() {
  hostEl = document.createElement('div');
  document.body.append(hostEl);
  root = createRoot(hostEl);
  await act(async () => root!.render(inPanel(ForwardsPanel)));
  await flush();
  return hostEl;
}

const rowOf = (el: HTMLElement, m: string, port: number) => el.querySelector<HTMLElement>(`[data-testid="port-row-${m}-${port}"]`);
/** The list's own row of a port's content (the kit's). */
const kitRow = (row: Element | null | undefined) => row?.closest<HTMLElement>('[role="row"]') ?? null;
const groupOf = (row: Element | null) => row?.getAttribute('data-group');
const action = (row: Element | null, name: 'open' | 'forward' | 'stop' | 'disable') =>
  kitRow(row)?.querySelector<HTMLButtonElement>(`.ports-actions [data-action="${name}"]`);
const copyAction = (row: Element | null) =>
  kitRow(row)?.querySelector<HTMLButtonElement>(`.ports-actions [aria-label="${t('browser.forwardsPanel.copyAddress')}"]`);
const stateOf = (row: Element | null) => row?.querySelector('.ports-state')?.textContent;
const heads = (el: HTMLElement) => [...el.querySelectorAll('[data-group-head]')].map((g) => g.getAttribute('data-group-head'));
const headRow = (el: HTMLElement, g: string) => kitRow(el.querySelector(`[data-group-head="${g}"]`));
const newForm = () => document.body.querySelector<HTMLFormElement>('[data-testid="ports-new"] form');
const editForm = (m: string, port: number) => document.body.querySelector<HTMLFormElement>(`[data-testid="port-edit-${m}-${port}"] form`);
const field = (form: HTMLFormElement | null, key: Parameters<typeof t>[0]) =>
  form!.querySelector<HTMLInputElement>(`input[aria-label="${t(key)}"]`)!;
/** What a field says is wrong with it. */
const said = (input: HTMLInputElement) => document.getElementById(input.getAttribute('aria-describedby') ?? '')?.textContent ?? '';
const addButton = (el: HTMLElement) =>
  el.querySelector<HTMLButtonElement>(`[data-panel-header] [aria-label="${t('browser.forwardsPanel.addTitle')}"]`);
/** The items of the header's "⋯" (the panel's menu). */
async function moreMenu(el: HTMLElement): Promise<MenuItem[]> {
  await act(async () => el.querySelector<HTMLButtonElement>('[data-panel-header] [data-action-more]')!.click());
  return (useMenu.getState().menu?.entries ?? []).filter(isItem);
}
const SELECT = t('ui.selection.select');

function setInput(el: HTMLInputElement, value: string) {
  act(() => {
    dispatchInput(el, value);
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
}
const submit = async (form: HTMLFormElement | null) => {
  await act(async () => {
    form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  await flush();
};
const mouse = (el: Element | null | undefined, type: string, init: MouseEventInit = {}) =>
  act(async () => {
    el!.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, ...init }));
  });
const key = (el: Element | null, k: string, init: KeyboardEventInit = {}) =>
  act(async () => {
    el!.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init }));
  });
/** The context menu a right click on el opened: its items. */
async function menuOn(el: Element | null): Promise<MenuItem[]> {
  await mouse(el, 'contextmenu');
  return (useMenu.getState().menu?.entries ?? []).filter(isItem);
}
const pick = (items: MenuItem[], label: string) => items.find((i) => i.label === label);

const fwd = (m: string, port: number, o: Partial<Forward> = {}): Forward => ({
  m,
  port,
  local: port,
  created: '',
  connections: 0,
  mode: 'manual',
  ...o,
});

beforeEach(() => {
  resetFrames();
  resetPorts();
  resetForwardsWork();
  useStore.setState({ toasts: [] });
  useMenu.setState({ menu: undefined });
  useForwards.setState({ forwards: [], unrestored: [], disabled: [], available: undefined, rev: 0 });
  seedMachines([readyMachine('a', { label: 'Box A' }), machineState('b', { label: 'Box B', status: 'error' })], 'a');
});

afterEach(() => {
  if (root) act(() => root!.unmount());
  hostEl?.remove();
  root = undefined;
  hostEl = undefined;
  setHostForTest(undefined);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Ports panel', () => {
  it('lists the ports in groups, each with its label or program, its state and where it answers', async () => {
    const forwards = [
      fwd('a', 3000, { local: 41000, label: 'Web UI', connections: 2 }),
      fwd('b', 5432, { local: 15432, label: 'Postgres', mode: 'auto' }),
    ];
    fakeBrowserApi({
      forwards: () => json({ forwards, available: true, rev: 1 }),
      listening: () =>
        json({
          ports: [
            { port: 3000, process: 'vite', pid: 4242, protocol: 'http' },
            { port: 5432, process: 'postgres', pid: 77, protocol: 'other' },
            { port: 8080, process: 'python3', pid: 90, protocol: 'http' },
          ],
        }),
    });
    const el = await mountPanel();

    expect(heads(el)).toEqual(['forwarded', 'detected']);
    // Listening's head names the group and holds its machine.
    expect(el.querySelector('[data-group-head="detected"] .ports-group-title')?.textContent).toBe(
      t('browser.forwardsPanel.group.detected'),
    );
    expect(el.querySelector('[data-group-head="detected"] .ui-scope')?.textContent).toContain('Box A');
    // Each group's head says when its ports were read.
    expect(el.querySelector('[data-group-head="detected"] [data-group-time]')?.textContent).toBe(
      t('ui.updatedAgo', { when: t('ui.justNow') }),
    );

    // Forwarded: label, state, its machine, the local address, the program and its process as evidence.
    const web = rowOf(el, 'a', 3000);
    expect(groupOf(web)).toBe('forwarded');
    expect(web!.querySelector('.ports-port')?.textContent).toBe('3000');
    expect(web!.querySelector('[data-testid="port-name"]')?.textContent).toBe('Web UI');
    expect(stateOf(web)).toBe(t('browser.forwardsPanel.state.forwarded'));
    expect(web!.getAttribute('data-state')).toBe('running');
    const meta = web!.querySelector('.ui-row-meta')!.textContent!;
    for (const part of [
      'Box A',
      'localhost:41000',
      'vite',
      t('browser.forwardsPanel.pid', { pid: 4242 }),
      'HTTP',
      t('browser.forwardsPanel.connections', { n: 2 }),
    ])
      expect(meta).toContain(part);

    // Listening: web servers first, named by their program, not forwarded.
    const detected = [...el.querySelectorAll('[data-testid^="port-row-"][data-group="detected"]')].map((r) =>
      r.getAttribute('data-testid'),
    );
    expect(detected).toEqual(['port-row-a-8080', 'port-row-a-5432']);
    expect(rowOf(el, 'a', 8080)!.querySelector('[data-testid="port-name"]')?.textContent).toBe('python3');
    expect(stateOf(rowOf(el, 'a', 8080))).toBe(t('browser.forwardsPanel.state.notForwarded'));
    expect(rowOf(el, 'a', 8080)!.getAttribute('data-state')).toBe('off');

    // Another machine's forward is among the forwards too: whose it is, and
    // that its machine is away.
    const other = rowOf(el, 'b', 5432);
    expect(groupOf(other)).toBe('forwarded');
    expect(other!.querySelector('.ui-row-meta')?.textContent).toContain('Box B');
    expect(other!.querySelector('.ui-row-meta')?.textContent).toContain(t('browser.forwardsPanel.modeAuto'));
    expect(stateOf(other)).toBe(t('browser.forwardsPanel.state.offline'));
    expect(other!.getAttribute('data-state')).toBe('offline');

    // A group folds; its rows are then no rows.
    expect(headRow(el, 'detected')?.getAttribute('aria-expanded')).toBe('true');
    await click(headRow(el, 'detected'));
    expect(rowOf(el, 'a', 8080)).toBeNull();
    expect(headRow(el, 'detected')?.getAttribute('aria-expanded')).toBe('false');
    // A group's head is no port: never selected.
    await mouse(headRow(el, 'forwarded'), 'click', { ctrlKey: true });
    expect(headRow(el, 'forwarded')?.hasAttribute('aria-selected')).toBe(false);
  });

  it('opens in a pane with a press, in the system browser with Ctrl, and copies the address', async () => {
    fakeBrowserApi({
      forwards: () => json({ forwards: [fwd('a', 3000, { local: 41000 }), fwd('a', 5432)], available: true, rev: 1 }),
      listening: () =>
        json({
          ports: [
            { port: 3000, process: 'vite', protocol: 'https' },
            { port: 5432, process: 'postgres', protocol: 'other' },
          ],
        }),
    });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const openView = vi.spyOn(actions, 'openView').mockResolvedValue('pane');

    const el = await mountPanel();
    const web = rowOf(el, 'a', 3000)!;
    const db = rowOf(el, 'a', 5432)!;

    // Its name names the modifier; a port that is no web server has no Open,
    // and a press on its row opens nothing.
    expect(action(web, 'open')?.getAttribute('aria-label')).toBe(t('browser.forwardsPanel.openHint', { mod: 'Ctrl' }));
    expect(action(db, 'open')).toBeFalsy();
    await click(kitRow(db));
    expect(openView).not.toHaveBeenCalled();

    await click(action(web, 'open'));
    expect(openView).toHaveBeenCalledTimes(1);
    expect(openView.mock.calls[0][1]).toMatchObject({ url: 'http://localhost:3000/', m: 'a', port: 3000 });
    expect(open).not.toHaveBeenCalled();

    await mouse(action(web, 'open'), 'click', { ctrlKey: true });
    expect(open).toHaveBeenCalledWith('https://localhost:41000/', '_blank', 'noopener,noreferrer');
    expect(openView).toHaveBeenCalledTimes(1);

    // The row itself is its primary action.
    await click(kitRow(web));
    expect(openView).toHaveBeenCalledTimes(2);

    await click(copyAction(web));
    expect(writeText).toHaveBeenCalledWith('localhost:41000');

    // The context menu has the same actions and the copy variants.
    const items = await menuOn(web);
    expect(items.map((i) => i.label)).toEqual([
      t('browser.forwardsPanel.openBrowser'),
      t('browser.forwardsPanel.openOsBrowser'),
      t('browser.forwardsPanel.edit'),
      t('browser.forwardsPanel.rename'),
      t('browser.forwardsPanel.copyAddress'),
      t('browser.forwardsPanel.copyUrl'),
      t('browser.forwardsPanel.copyDetails'),
      t('browser.forwardsPanel.disable'),
      t('browser.forwardsPanel.stop'),
      SELECT,
    ]);
    await act(async () => pick(items, t('browser.forwardsPanel.copyUrl'))!.run!());
    expect(writeText).toHaveBeenLastCalledWith('https://localhost:41000/');
    await act(async () => pick(items, t('browser.forwardsPanel.copyDetails'))!.run!());
    expect(writeText.mock.lastCall![0]).toBe(
      [
        t('browser.forwardsPanel.details.port', { port: 3000, machine: 'Box A' }),
        t('browser.forwardsPanel.details.address', { address: 'localhost:41000' }),
        t('browser.forwardsPanel.details.process', { process: 'vite' }),
        t('browser.forwardsPanel.details.protocol', { protocol: 'HTTPS' }),
      ].join('\n'),
    );
  });

  it('forwards a listening port; one that fails stays listed with why and Retry', async () => {
    let forwards: Forward[] = [];
    let fail = true;
    const calls = fakeBrowserApi({
      forwards: () => json({ forwards, available: true, rev: 1 }),
      listening: () => json({ ports: [{ port: 5432, process: 'postgres', pid: 77, protocol: 'other' }] }),
      setForward: (port, body) => {
        if (fail) return json({ error: 'too_many', message: 'at most 32 forwards' }, 400);
        const f = fwd('a', port, { mode: body.mode as 'manual' });
        forwards = [f];
        return json(f);
      },
    });
    const el = await mountPanel();
    const row = () => rowOf(el, 'a', 5432);
    expect(groupOf(row())).toBe('detected');

    await click(action(row(), 'forward'));
    await flush();
    // Not silent: the row stays, among the forwards, failed, with the reason.
    expect(groupOf(row())).toBe('forwarded');
    expect(row()!.getAttribute('data-state')).toBe('error');
    expect(stateOf(row())).toBe(t('browser.forwardsPanel.state.failed'));
    const alert = el.querySelector('[data-testid="port-error"]')!;
    expect(alert.getAttribute('role')).toBe('alert');
    expect(alert.textContent).toContain(t('browser.error.too_many'));
    expect(forwardRequested('a', 5432)).toBe(false);

    fail = false;
    await click([...alert.querySelectorAll('button')].find((b) => b.textContent === t('browser.forwardsPanel.retry')));
    await flush();
    expect(el.querySelector('[data-testid="port-error"]')).toBeNull();
    expect(row()!.getAttribute('data-state')).toBe('running');
    expect(forwardRequested('a', 5432)).toBe(true);
    expect(calls.filter((c) => c.method === 'PUT').map((c) => c.body)).toEqual([{ mode: 'manual' }, { mode: 'manual' }]);
  });

  it('stops a forward without asking, and forwarding the port again gives back what it had', async () => {
    let forwards = [fwd('a', 3000, { local: 41000, label: 'Web UI', connections: 3 })];
    const calls = fakeBrowserApi({
      forwards: () => json({ forwards, available: true, rev: 1 }),
      listening: () => json({ ports: [{ port: 3000, process: 'vite', protocol: 'http' }] }),
      stop: (port) => {
        forwards = forwards.filter((f) => f.port !== port);
        return json({ ok: true });
      },
      setForward: (port, body) => {
        // The local port it had was taken meanwhile.
        if (body.local === 41000) return json({ error: 'port_in_use', message: 'busy' }, 409);
        const f = fwd('a', port, { local: 41001, label: body.label as string });
        forwards = [f];
        return json(f);
      },
    });
    const el = await mountPanel();
    const row = () => rowOf(el, 'a', 3000);

    await click(action(row(), 'stop'));
    await flush();
    // Cheap and undone with one press: no dialog, though it had a label and connections.
    expect(useDialog.getState().current).toBeUndefined();
    expect(calls.some((c) => c.method === 'DELETE' && c.url === '/api/m/a/p/browser/forwards/3000')).toBe(true);
    expect(forwardRequested('a', 3000)).toBe(false);
    expect(groupOf(row())).toBe('detected');

    const items = await menuOn(row());
    await act(async () => pick(items, t('browser.forwardsPanel.forward'))!.run!());
    await flush();
    await flush();
    expect(calls.filter((c) => c.method === 'PUT').map((c) => c.body)).toEqual([
      { mode: 'manual', label: 'Web UI', local: 41000 },
      { mode: 'manual', label: 'Web UI' },
    ]);
    expect(groupOf(row())).toBe('forwarded');
    expect(row()!.querySelector('[data-testid="port-name"]')?.textContent).toBe('Web UI');
    expect(el.querySelector('[data-testid="port-error"]')).toBeNull();
  });

  it('says why a forward answers on another port here: a privileged port, a port taken', async () => {
    fakeBrowserApi({
      forwards: () =>
        json({ forwards: [fwd('a', 80, { local: 10080 }), fwd('a', 3000, { local: 41000 }), fwd('a', 9000)], available: true, rev: 1 }),
    });
    const el = await mountPanel();
    expect([...el.querySelectorAll('[data-testid="port-remap"]')].map((n) => n.textContent)).toEqual([
      t('browser.forwardsPanel.remapPrivileged', { port: 80, local: 10080 }),
      t('browser.forwardsPanel.remapInUse', { port: 3000, local: 41000 }),
    ]);
    expect(remapOf(fwd('a', 9000))).toBeUndefined();
  });

  it('renames the label in place: Enter saves, Escape and an empty field do not, a composing Enter is the input method’s', async () => {
    let forwards = [fwd('a', 3000, { label: 'Web UI' })];
    let refuse = false;
    const calls = fakeBrowserApi({
      forwards: () => json({ forwards, available: true, rev: 1 }),
      setForward: (port, body) => {
        if (refuse) return json({ error: 'offline', message: 'not connected' }, 409);
        forwards = forwards.map((f) => (f.port === port ? { ...f, label: body.label as string } : f));
        return json(forwards[0]);
      },
    });
    const openView = vi.spyOn(actions, 'openView').mockResolvedValue('pane');
    const el = await mountPanel();
    const row = () => rowOf(el, 'a', 3000)!;
    const name = () => row().querySelector<HTMLElement>('[data-testid="port-name"]');
    const input = () => row().querySelector<HTMLInputElement>('input.inline-edit');
    const puts = () => calls.filter((c) => c.method === 'PUT');
    const start = async () => {
      await mouse(name(), 'click');
      await mouse(name(), 'click');
      await mouse(name(), 'dblclick');
    };

    // The label is not the row's button: its clicks open nothing.
    await start();
    expect(openView).not.toHaveBeenCalled();
    expect(input()!.value).toBe('Web UI');
    expect(document.activeElement).toBe(input());
    expect([input()!.selectionStart, input()!.selectionEnd]).toEqual([0, 6]);

    // Escape cancels.
    setInput(input()!, 'Other');
    await key(input(), 'Escape');
    expect(input()).toBeNull();
    expect(name()?.textContent).toBe('Web UI');

    // An emptied field reverts.
    await start();
    setInput(input()!, '   ');
    await key(input(), 'Enter');
    await flush();
    expect(input()).toBeNull();
    expect(puts()).toEqual([]);

    // Enter while an input method composes is the input method's; then Enter saves.
    await start();
    setInput(input()!, 'API 服务');
    await key(input(), 'Enter', { isComposing: true });
    expect(input()).not.toBeNull();
    expect(puts()).toEqual([]);
    await key(input(), 'Enter');
    await flush();
    expect(puts().map((c) => c.body)).toEqual([{ label: 'API 服务' }]);
    expect(input()).toBeNull();
    expect(name()?.textContent).toBe('API 服务');

    // Leaving the field saves; a refusal keeps the field, with why.
    refuse = true;
    await start();
    setInput(input()!, 'Again');
    await act(async () => input()!.blur());
    await flush();
    expect(puts()).toHaveLength(2);
    expect(row().querySelector('.inline-edit-error')?.textContent).toBe(t('browser.error.offline', { machine: 'Box A', port: 3000 }));
  });

  it('remembers the requested port only after the hub starts forwarding', async () => {
    let failAdd = true;
    const calls = fakeBrowserApi({
      forwards: () => json({ forwards: [], available: true, rev: 1 }),
      setForward: (port, body) =>
        failAdd
          ? json({ error: 'port_in_use', message: 'busy' }, 409)
          : json(fwd('a', port, { local: (body.local as number | undefined) ?? port, label: body.label as string })),
    });
    const el = await mountPanel();
    const puts = () => calls.filter((c) => c.method === 'PUT');

    // Nothing listens and nothing is forwarded: each group says so in place of its ports.
    expect(el.querySelector('[data-note="forwarded"]')?.textContent).toBe(t('browser.forwardsPanel.noneForwarded'));
    expect(el.querySelector('[data-note="detected"]')?.textContent).toBe(t('browser.forwardsPanel.noneListening', { machine: 'Box A' }));
    await click(addButton(el));
    // A row of the list, not a dialog: the machine (Listening's), the port there, the port here, a label.
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    const form = () => newForm()!;
    expect(form().closest('.ui-collection-head')).not.toBeNull();
    expect(document.querySelector('[data-testid="ports-new-machine"]')?.textContent).toContain('Box A');
    expect(form().getAttribute('aria-label')).toBe(t('browser.forwardsPanel.addNamed', { machine: 'Box A' }));
    const remote = () => field(form(), 'browser.forwardsPanel.remotePort');
    const local = () => field(form(), 'browser.forwardsPanel.localPort');
    expect(document.activeElement).toBe(remote());
    expect(local().placeholder).toBe(t('browser.forwardsPanel.localShort'));

    // What is no port is said as it is typed, before the hub is asked.
    setInput(remote(), '70000');
    expect(remote().getAttribute('aria-invalid')).toBe('true');
    expect(said(remote())).toBe(t('ui.valid.range', { min: 1, max: 65535 }));
    setInput(local(), '80');
    expect(said(local())).toBe(t('ui.valid.range', { min: 1024, max: 65535 }));
    await submit(form());
    expect(puts()).toEqual([]);
    setInput(local(), '');

    // A privileged port says where it will answer.
    setInput(remote(), '80');
    expect(form().querySelector('[data-testid="forward-privileged"]')?.textContent).toBe(
      t('browser.forwardsPanel.privilegedHint', { port: 80, local: 10080 }),
    );

    setInput(remote(), '8080');
    setInput(local(), '18080');
    setInput(field(form(), 'browser.forwardsPanel.label'), 'Dashboard');
    await submit(form());
    await flush();
    // The local port is taken: said on its field with the next port no
    // forward keeps the entered port for another attempt.
    expect(local().getAttribute('aria-invalid')).toBe('true');
    expect(said(local())).toContain(t('browser.error.port_in_use', { port: 18080 }));
    const fix = form().querySelector<HTMLButtonElement>('[data-fix="local"]')!;
    expect(fix.textContent).toBe(t('browser.forwardsPanel.useLocal', { port: 18081 }));
    expect(field(form(), 'browser.forwardsPanel.label').value).toBe('Dashboard');
    expect(forwardRequested('a', 8080)).toBe(false);

    failAdd = false;
    await click(fix);
    expect(local().value).toBe('18081');
    expect(local().hasAttribute('aria-invalid')).toBe(false);
    await submit(form());
    await flush();
    expect(newForm()).toBeNull();
    expect(forwardRequested('a', 8080)).toBe(true);
    expect(puts().at(-1)).toMatchObject({
      url: '/api/m/a/p/browser/forwards/8080',
      body: { mode: 'manual', local: 18081, label: 'Dashboard' },
    });
    expect(rowOf(el, 'a', 8080)?.querySelector('.ui-row-meta')?.textContent).toContain('localhost:18081');

    // The header's "+" opens it again; Escape closes it.
    await click(addButton(el));
    expect(newForm()).not.toBeNull();
    await key(remote(), 'Escape');
    expect(newForm()).toBeNull();
  });

  it('offers no new row where ports need no forward, and says why', async () => {
    seedMachines([readyMachine('local', { label: 'This Mac', kind: 'local' })], 'local');
    fakeBrowserApi({ forwards: () => json({ forwards: [], available: true, rev: 1 }), listening: () => json({ ports: [] }) });
    const el = await mountPanel();
    const add = addButton(el)!;
    expect(add.getAttribute('aria-disabled')).toBe('true');
    await click(add);
    expect(newForm()).toBeNull();
    const item = (await moreMenu(el)).find((i) => i.label === t('browser.forwardsPanel.addTitle'))!;
    expect(item.disabled).toBe(true);
    expect(item.disabledReason).toEqual({ text: t('browser.forwardsPanel.addLocal', { machine: 'This Mac' }) });
    act(() => useMenu.setState({ menu: undefined }));
  });

  it('lists the ports of the machine chosen in Listening’s head, the forwards of every machine whatever it is', async () => {
    const s = useStore.getState();
    seedMachines([readyMachine('a', { label: 'Box A' }), readyMachine('b', { label: 'Box B' })], 'a');
    const calls = fakeBrowserApi({
      forwards: () => json({ forwards: [fwd('a', 5173, { local: 45173 }), fwd('b', 8888, { local: 48888 })], available: true, rev: 1 }),
      listening: (_probe, url) => json({ ports: [{ port: url.includes('/m/b/') ? 9000 : 3000, process: 'vite', protocol: 'http' }] }),
      setForward: (port, body) => json(fwd(calls.at(-1)!.url.includes('/m/b/') ? 'b' : 'a', port, { label: body.label as string })),
    });
    const el = await mountPanel();
    const scopeOf = () => el.querySelector('[data-group-head="detected"] .ui-scope');
    expect(rowOf(el, 'a', 3000)).not.toBeNull();
    // Listening's head: following the pane (the machine shown). The panel's header has no machine of its own.
    expect(scopeOf()?.textContent).toContain('Box A');
    expect(el.querySelector('[data-panel-header] .ui-scope')).toBeNull();
    const forwarded = () =>
      [...el.querySelectorAll('[data-testid^="port-row-"][data-group="forwarded"]')].map((r) => r.getAttribute('data-testid'));
    expect(forwarded()).toEqual(['port-row-a-5173', 'port-row-b-8888']);

    // Pinned to another machine: its ports, the same forwards.
    await act(async () => s.setPanelScope('browser.forwards#sidebar', { m: 'b' }));
    await flush();
    expect(rowOf(el, 'a', 3000)).toBeNull();
    expect(rowOf(el, 'b', 9000)).not.toBeNull();
    expect(scopeOf()?.textContent).toContain('Box B');
    expect(forwarded()).toEqual(['port-row-a-5173', 'port-row-b-8888']);
    // The new row's machine is Listening's; another can be chosen.
    await click(addButton(el));
    expect(newForm()!.getAttribute('aria-label')).toBe(t('browser.forwardsPanel.addNamed', { machine: 'Box B' }));
    setInput(field(newForm(), 'browser.forwardsPanel.remotePort'), '5000');
    await submit(newForm());
    expect(calls.filter((c) => c.method === 'PUT').at(-1)?.url).toBe('/api/m/b/p/browser/forwards/5000');
    await click(addButton(el));
    await click(document.querySelector('[data-testid="ports-new-machine"]'));
    await click([...document.querySelectorAll<HTMLElement>('[role="option"]')].find((o) => o.textContent?.includes('Box A')));
    expect(newForm()!.getAttribute('aria-label')).toBe(t('browser.forwardsPanel.addNamed', { machine: 'Box A' }));
    setInput(field(newForm(), 'browser.forwardsPanel.remotePort'), '6000');
    await submit(newForm());
    expect(calls.filter((c) => c.method === 'PUT').at(-1)?.url).toBe('/api/m/a/p/browser/forwards/6000');

    // From the keyboard: the "⋯" chooses Listening's machine, or follows the pane again.
    const choose = (await moreMenu(el)).find((i) => i.label === t('browser.forwardsPanel.listenOn'))!;
    const options = choose.submenu!.filter(isItem);
    expect(options.map((i) => [i.label, !!i.icon])).toEqual([
      [t('ui.scope.follow'), false],
      ['Box A', false],
      ['Box B', true],
    ]);
    expect(options[0]!.hint).toBe('Box A');
    await act(async () => options[0]!.run!());
    act(() => useMenu.setState({ menu: undefined }));
    await flush();
    expect(scopeOf()?.textContent).toContain('Box A');
    expect(rowOf(el, 'a', 3000)).not.toBeNull();
  });

  it('changes a forward’s local port and label in its own row, keeping the forward when the port is taken', async () => {
    let forwards = [fwd('a', 3000, { mode: 'auto' })];
    const calls = fakeBrowserApi({
      forwards: () => json({ forwards, available: true, rev: 1 }),
      setForward: (port, body) => {
        if (body.local === 9999) return json({ error: 'port_in_use', message: 'busy' }, 409);
        forwards = forwards.map((f) => (f.port === port ? { ...f, ...(body as Partial<Forward>) } : f));
        return json(forwards[0]);
      },
    });
    const el = await mountPanel();
    const row = () => rowOf(el, 'a', 3000)!;
    const puts = () => calls.filter((c) => c.method === 'PUT').map((c) => c.body);

    let items = await menuOn(row());
    act(() => pick(items, t('browser.forwardsPanel.edit'))!.run!());
    // In its row, in place of its content.
    const form = () => editForm('a', 3000)!;
    expect(row()).toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(form().getAttribute('aria-label')).toBe(t('browser.forwardsPanel.editTitle', { port: 3000 }));
    const local = () => field(form(), 'browser.forwardsPanel.localPort');
    expect(local().value).toBe('3000');
    expect(document.activeElement).toBe(local());
    setInput(local(), '9999');
    await submit(form());
    await flush();
    expect(said(local())).toContain(t('browser.error.port_in_use', { port: 9999 }));
    expect(form().querySelector('[data-fix="local"]')?.textContent).toBe(t('browser.forwardsPanel.useLocal', { port: 10000 }));

    setInput(local(), '4123');
    await submit(form());
    await flush();
    expect(editForm('a', 3000)).toBeNull();
    expect(row().querySelector('.ui-row-meta')?.textContent).toContain('localhost:4123');
    expect(puts()).toEqual([{ local: 9999 }, { local: 4123 }]);

    // Its label too; Escape leaves it as it was.
    items = await menuOn(row());
    act(() => pick(items, t('browser.forwardsPanel.edit'))!.run!());
    setInput(field(form(), 'browser.forwardsPanel.label'), 'API');
    await submit(form());
    await flush();
    expect(puts().at(-1)).toEqual({ label: 'API' });
    items = await menuOn(row());
    act(() => pick(items, t('browser.forwardsPanel.edit'))!.run!());
    setInput(local(), '5000');
    await key(local(), 'Escape');
    expect(editForm('a', 3000)).toBeNull();
    expect(puts()).toHaveLength(3);

    // An automatic forward can be kept.
    items = await menuOn(row());
    await act(async () => pick(items, t('browser.forwardsPanel.keep'))!.run!());
    await flush();
    expect(calls.filter((c) => c.method === 'PUT').at(-1)?.body).toEqual({ mode: 'manual' });
    expect((await menuOn(row())).some((i) => i.label === t('browser.forwardsPanel.keep'))).toBe(false);
  });

  it('finds the next local port no forward holds', () => {
    expect(nextFreeLocal(3000, new Set([3001, 3002]))).toBe(3003);
    expect(nextFreeLocal(80, new Set())).toBe(1024);
    expect(nextFreeLocal(65535, new Set())).toBeUndefined();
  });

  it('selects rows with Ctrl and Shift and stops them together, counted; a plain click is the row’s own', async () => {
    let forwards = [fwd('a', 3000), fwd('a', 4000), fwd('a', 5000)];
    const calls = fakeBrowserApi({
      forwards: () => json({ forwards, available: true, rev: 1 }),
      listening: () => json({ ports: [{ port: 8080, process: 'python3', protocol: 'other' }] }),
      stop: (port) => {
        forwards = forwards.filter((f) => f.port !== port);
        return json({ ok: true });
      },
    });
    const openView = vi.spyOn(actions, 'openView').mockResolvedValue('pane');
    const el = await mountPanel();
    const main = (port: number) => kitRow(rowOf(el, 'a', port));
    const picked = () =>
      [...el.querySelectorAll('[role="row"][aria-selected="true"]')].map((r) =>
        r.querySelector('[data-testid^="port-row-"]')?.getAttribute('data-testid'),
      );

    await mouse(main(3000), 'click', { ctrlKey: true });
    await mouse(main(8080), 'click', { shiftKey: true });
    // The range follows the rows shown, across the groups; nothing opened.
    expect(picked()).toEqual(['port-row-a-3000', 'port-row-a-4000', 'port-row-a-5000', 'port-row-a-8080']);
    expect(openView).not.toHaveBeenCalled();
    await mouse(main(4000), 'click', { ctrlKey: true });
    expect(picked()).toEqual(['port-row-a-3000', 'port-row-a-5000', 'port-row-a-8080']);

    // The bar counts what each action takes: two forwards to disable or
    // stop, one port to forward.
    const bar = el.querySelector('.ui-selection-bar')!;
    expect(bar.textContent).toContain(t('ui.selection.count', { n: 3 }));
    expect([...bar.querySelectorAll('[data-batch]')].map((b) => b.textContent)).toEqual([
      t('browser.forwardsPanel.forwardN', { n: 1 }),
      t('browser.forwardsPanel.disableN', { n: 2 }),
      t('browser.forwardsPanel.stopN', { n: 2 }),
    ]);
    // A right click on one of them acts on all of them.
    const items = await menuOn(rowOf(el, 'a', 5000));
    expect(items.map((i) => i.label)).toEqual([
      t('browser.forwardsPanel.forwardN', { n: 1 }),
      t('browser.forwardsPanel.disableN', { n: 2 }),
      t('browser.forwardsPanel.stopN', { n: 2 }),
      t('browser.forwardsPanel.copyAddressN', { n: 2 }),
      t('browser.forwardsPanel.copyDetailsN', { n: 3 }),
      SELECT,
    ]);

    await click(bar.querySelector('[data-batch="stop"]'));
    await flush();
    expect(useDialog.getState().current).toBeUndefined();
    expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.url)).toEqual([
      '/api/m/a/p/browser/forwards/3000',
      '/api/m/a/p/browser/forwards/5000',
    ]);
    expect(rowOf(el, 'a', 4000)).not.toBeNull();
    expect(rowOf(el, 'a', 3000)).toBeNull();
    expect(el.querySelector('.ui-selection-bar')).toBeNull();

    // A plain click clears and does what the row does.
    await mouse(main(4000), 'click', { ctrlKey: true });
    await click(main(4000));
    expect(picked()).toEqual([]);
    expect(openView).toHaveBeenCalledTimes(1);
  });

  it('selects ports in the selection mode from the header’s Select, never a group’s head, and stops them from the bar', async () => {
    let forwards = [fwd('a', 3000), fwd('a', 4000)];
    const calls = fakeBrowserApi({
      forwards: () => json({ forwards, available: true, rev: 1 }),
      stop: (port) => {
        forwards = forwards.filter((f) => f.port !== port);
        return json({ ok: true });
      },
    });
    const openView = vi.spyOn(actions, 'openView').mockResolvedValue('pane');
    const el = await mountPanel();
    await click(el.querySelector('[data-panel-header] [data-select-toggle]'));
    // Check boxes on the ports only; a click checks, opens nothing.
    expect(kitRow(rowOf(el, 'a', 3000))!.querySelector('[data-check]')).not.toBeNull();
    expect(headRow(el, 'forwarded')!.querySelector('[data-check]')).toBeNull();
    await click(kitRow(rowOf(el, 'a', 3000)));
    await click(kitRow(rowOf(el, 'a', 4000)));
    expect(openView).not.toHaveBeenCalled();
    const bar = el.querySelector('.ui-selection-bar')!;
    expect(bar.querySelector<HTMLInputElement>('[data-select-all]')!.checked).toBe(true);
    await click(bar.querySelector('[data-batch="stop"]'));
    await flush();
    expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.url.split('/').pop())).toEqual(['3000', '4000']);
    // Done ends it.
    await click(el.querySelector('[data-selection-done]'));
    expect(el.querySelector('.ui-selection-bar')).toBeNull();
  });

  it('has the empty space’s menu: Forward a Port, Refresh, and Listening’s machine', async () => {
    fakeBrowserApi({
      forwards: () => json({ forwards: [fwd('a', 3000), fwd('b', 5432)], available: true, rev: 1 }),
      listening: () => json({ ports: [] }),
    });
    const el = await mountPanel();
    expect(heads(el)).toEqual(['forwarded', 'detected']);
    await mouse(el.querySelector('[data-collection-rows]'), 'contextmenu');
    const items = (useMenu.getState().menu?.entries ?? []).filter(isItem);
    expect(items.map((i) => i.label)).toEqual([t('browser.forwardsPanel.addTitle'), t('ui.refresh'), t('browser.forwardsPanel.listenOn')]);
    // The header's "⋯" has the same, and so has a group's head.
    expect((await moreMenu(el)).map((i) => i.label)).toEqual(items.map((i) => i.label));
    expect((await menuOn(headRow(el, 'detected'))).map((i) => i.label)).toEqual(items.map((i) => i.label));
    await act(async () => pick(items, t('browser.forwardsPanel.addTitle'))!.run!());
    expect(newForm()).not.toBeNull();
    act(() => useMenu.setState({ menu: undefined }));
  });

  it('ends the program on the machine only after asking, naming it, and says why it could not', async () => {
    let listed: ListeningPort[] = [
      { port: 3000, process: 'vite', pid: 4242, protocol: 'http' },
      { port: 9000, protocol: 'other' },
    ];
    let refuse = false;
    const calls = fakeBrowserApi({
      forwards: () => json({ forwards: [fwd('a', 3000)], available: true, rev: 1 }),
      listening: () => json({ ports: listed }),
      stopProcess: () => {
        if (refuse) return json({ error: 'stale', message: 'another process' }, 409);
        listed = listed.filter((p) => p.port !== 3000);
        return json({ ok: true, pid: 4242, process: 'vite' });
      },
    });
    const el = await mountPanel();
    const label = t('browser.forwardsPanel.stopProcessNamed', { process: 'vite' });

    // Only where the process is known.
    expect(pick(await menuOn(rowOf(el, 'a', 9000)), t('browser.forwardsPanel.stopProcessNamed', { process: 'undefined' }))).toBeUndefined();
    expect((await menuOn(rowOf(el, 'a', 9000))).some((i) => i.danger)).toBe(false);

    const item = pick(await menuOn(rowOf(el, 'a', 3000)), label)!;
    expect(item.danger).toBe(true);
    act(() => item.run!());
    const ask = useDialog.getState().current as {
      kind: string;
      title: string;
      message: string;
      danger?: boolean;
      resolve(ok: boolean): void;
    };
    expect(ask.kind).toBe('confirm');
    expect(ask.danger).toBe(true);
    expect(ask.title).toBe(t('browser.forwardsPanel.stopProcessTitle', { process: 'vite', machine: 'Box A' }));
    expect(ask.message).toBe(
      t('browser.forwardsPanel.stopProcessMessageForward', { process: 'vite', pid: 4242, port: 3000, machine: 'Box A' }),
    );
    // Cancelled: nothing is asked of the hub.
    await act(async () => ask.resolve(false));
    expect(calls.some((c) => c.url.endsWith('/stop'))).toBe(false);

    refuse = true;
    act(() => item.run!());
    await act(async () => (useDialog.getState().current as typeof ask).resolve(true));
    await flush();
    expect(calls.find((c) => c.url.endsWith('/stop'))).toMatchObject({
      method: 'POST',
      url: '/api/m/a/p/browser/listening/3000/stop',
      body: { pid: 4242 },
    });
    expect(el.querySelector('[data-testid="port-error"]')?.textContent).toContain(t('browser.forwardsPanel.stopProcessError.stale'));

    refuse = false;
    act(() => item.run!());
    await act(async () => (useDialog.getState().current as typeof ask).resolve(true));
    await flush();
    // The forward stays; its program is gone from the row.
    expect(rowOf(el, 'a', 3000)!.querySelector('.ui-row-meta')?.textContent ?? '').not.toContain('vite');
    expect(el.querySelector('[data-testid="port-error"]')).toBeNull();
  });

  it('holds the ports’ place with placeholder rows while they are first read, and says when a read fails, with Retry', async () => {
    let answer: ((r: Response) => void) | undefined;
    let fail = false;
    vi.stubGlobal('fetch', async (url: string) => {
      if (String(url).includes('/listening')) {
        if (fail) return json({ error: 'failed', message: 'boom' }, 500);
        return new Promise<Response>((resolve) => (answer = resolve));
      }
      return json({ forwards: [], available: true, rev: 1 });
    });
    const el = await mountPanel();
    // Listening holds the place of its ports; Forwarded says it has none.
    expect(el.querySelectorAll('[data-placeholder]')).toHaveLength(1);
    expect(el.querySelector('[data-note="detected"]')).toBeNull();
    expect(el.querySelector('[data-note="forwarded"]')).not.toBeNull();
    expect(el.querySelector('.empty-note')).toBeNull();
    expect(el.querySelector('[aria-busy="true"]')).not.toBeNull();

    await act(async () => answer!(json({ ports: [{ port: 3000, process: 'vite', protocol: 'http' }] })));
    await flush();
    expect(el.querySelector('[data-placeholder]')).toBeNull();
    expect(rowOf(el, 'a', 3000)).not.toBeNull();

    // A read that fails keeps the ports read before, and says so on a line
    // under the header.
    fail = true;
    const refresh = (await moreMenu(el)).find((i) => i.label === t('ui.refresh'))!;
    await act(async () => refresh.run!());
    await flush();
    expect(rowOf(el, 'a', 3000)).not.toBeNull();
    const notice = el.querySelector('[data-testid="ports-scan-error"]')!;
    expect(notice.textContent).toContain(t('browser.portsFailed'));
    expect(notice.querySelector('button')?.textContent).toBe(t('ui.retry'));

    // With no ports read before, the group says it in their place; a press reads again.
    await act(async () => seedMachines([readyMachine('b', { label: 'Box B' })], 'b'));
    await flush();
    const note = el.querySelector('[data-note="detected"]')!;
    expect(note.textContent).toBe(t('browser.portsFailed'));
    expect(note.getAttribute('role')).toBe('alert');
    expect(el.querySelector('[data-testid="ports-scan-error"]')).toBeNull();
    fail = false;
    await click(kitRow(note));
    await act(async () => answer!(json({ ports: [{ port: 4000, process: 'node', protocol: 'http' }] })));
    await flush();
    expect(rowOf(el, 'b', 4000)).not.toBeNull();
  });

  it('is read-only where forwards cannot be used: no forwarding, stopping, renaming or ending programs', async () => {
    fakeBrowserApi({
      forwards: () => json({ forwards: [fwd('a', 3000)], available: false, rev: 1 }),
      listening: () => json({ ports: [{ port: 8080, process: 'python3', pid: 9, protocol: 'http' }] }),
    });
    const el = await mountPanel();

    expect(el.querySelector('[data-testid="forwards-readonly"]')?.textContent).toContain(t('browser.forwardsPanel.readOnly'));
    expect(addButton(el)).toBeNull();
    expect((await moreMenu(el)).map((i) => i.label)).not.toContain(t('browser.forwardsPanel.addTitle'));
    act(() => useMenu.setState({ menu: undefined }));
    const row = rowOf(el, 'a', 3000)!;
    expect(copyAction(row)).not.toBeNull();
    expect(action(row, 'stop')).toBeFalsy();
    expect(action(rowOf(el, 'a', 8080), 'forward')).toBeFalsy();
    expect(action(rowOf(el, 'a', 8080), 'open')).toBeFalsy();
    expect((await menuOn(rowOf(el, 'a', 8080))).map((i) => i.label)).toEqual([t('browser.forwardsPanel.copyDetails'), SELECT]);
  });

  it('hides local listening ports by default without calling /listening, and unfolds them without probing', async () => {
    seedMachines([readyMachine('local', { label: 'This Mac', kind: 'local' }), readyMachine('a', { label: 'Box A' })], 'local');
    const localListeningProbes: boolean[] = [];
    fakeBrowserApi({
      forwards: () => json({ forwards: [fwd('a', 3000, { local: 41000 })], available: true, rev: 1 }),
      listening: (probe, url) => {
        if (url.includes('/m/local/')) {
          localListeningProbes.push(probe);
          return json({
            ports: [
              { port: 5173, process: 'vite', pid: 5, protocol: 'http' },
              { port: 41000, process: 'veldr', pid: 6, protocol: 'http' },
            ],
          });
        }
        return json({ ports: [] });
      },
    });
    const el = await mountPanel();
    // Local listening ports start collapsed and make ZERO /listening calls.
    expect(localListeningProbes).toEqual([]);
    expect(heads(el)).toEqual(['forwarded', 'detected']);
    const detectedHead = headRow(el, 'detected')!;
    expect(detectedHead.getAttribute('aria-expanded')).toBe('false');
    expect(rowOf(el, 'local', 5173)).toBeNull();
    // The forwards of other machines remain expanded above the collapsed local section.
    expect(groupOf(rowOf(el, 'a', 3000))).toBe('forwarded');

    // Expanding reads /listening WITHOUT probe=1 and reveals local ports (excluding the hub's own listener).
    await click(detectedHead);
    await flush();
    expect(localListeningProbes).toEqual([false]);
    expect(headRow(el, 'detected')!.getAttribute('aria-expanded')).toBe('true');
    const row = rowOf(el, 'local', 5173)!;
    expect(stateOf(row)).toBe(t('browser.forwardsPanel.state.local'));
    expect(row.getAttribute('data-state')).toBe('ready');
    expect(row.querySelector('.ui-row-meta')?.textContent).toContain('localhost:5173');
    expect(action(row, 'forward')).toBeFalsy();
    // The forward of Box A listens on 41000 of this computer: the hub's own.
    expect(rowOf(el, 'local', 41000)).toBeNull();
  });

  it('keeps the collapsed local listening header reachable even when there are no forwards', async () => {
    seedMachines([readyMachine('local', { label: 'This Mac', kind: 'local' })], 'local');
    const localListeningProbes: boolean[] = [];
    fakeBrowserApi({
      forwards: () => json({ forwards: [], available: true, rev: 1 }),
      listening: (probe, url) => {
        if (url.includes('/m/local/')) localListeningProbes.push(probe);
        return json({ ports: [{ port: 3000, process: 'node', pid: 9, protocol: 'unknown' }] });
      },
    });
    const el = await mountPanel();
    expect(localListeningProbes).toEqual([]);
    const head = headRow(el, 'detected');
    expect(head?.getAttribute('aria-expanded')).toBe('false');
    await click(head);
    await flush();
    expect(localListeningProbes).toEqual([false]);
    expect(rowOf(el, 'local', 3000)).not.toBeNull();
  });

  it('sorts rows into groups and maps their states (ports.ts)', () => {
    const rows = portRows({
      machineId: 'a',
      activeHubId: 'hub-lab',
      forwards: [
        { hubId: 'hub-gpu', m: 'a', port: 4000, local: 4000, created: '', connections: 0 },
        { hubId: 'hub-lab', m: 'a', port: 3000, local: 13000, created: '', connections: 0, suspended: true },
        { hubId: 'hub-lab', m: 'b', port: 8080, local: 18080, created: '', connections: 0 },
      ],
      scans: {
        a: { ports: [{ port: 3000, process: 'vite' }, { port: 9000 }, { port: 22, protocol: 'other' }, { port: 80, protocol: 'http' }] },
      },
      failures: {
        [rowId('a', 9000)]: { code: 'too_many', text: 'x' },
        [rowId('a', 7000)]: { code: 'listen', text: 'y' },
        [rowId('b', 1)]: { code: 'z', text: 'z' },
      },
      remote: () => true,
    });
    // Every machine's forwards and failures, this Hub's first, by machine and port.
    expect(rows.forwarded.map((r) => [r.m, r.port, !!r.forward, !!r.failure])).toEqual([
      ['a', 3000, true, false],
      ['a', 7000, false, true],
      ['a', 9000, false, true],
      ['b', 1, false, true],
      ['b', 8080, true, false],
      ['a', 4000, true, false],
    ]);
    expect(rows.detected.map((r) => r.port)).toEqual([80, 22]);
    // Another Hub's machine "a" is not this Hub's: last, without this machine's program.
    expect([rows.forwarded[5]!.hubId, rows.forwarded[5]!.id, rows.forwarded[5]!.listening]).toEqual([
      'hub-gpu',
      rowId('a', 4000, 'hub-gpu'),
      undefined,
    ]);
    expect(new Set(Object.values(rows).flatMap((g) => g.map((r) => r.id))).size).toBe(8);

    const st = (i: number, o: { busy?: boolean; machineReady?: boolean } = {}) =>
      portStatus(rows.forwarded[i], { machineReady: true, ...o }).status;
    expect(st(0)).toBe('busy'); // suspended: reconnecting
    expect(st(1)).toBe('error');
    expect(portStatus(rows.detected[0], { machineReady: true, busy: true }).status).toBe('busy');
    expect(portStatus(rows.detected[0], { machineReady: true }).status).toBe('off');
    expect(portStatus(rows.forwarded[4]!, { machineReady: false }).status).toBe('offline');
  });

  it('in remote Hub mode goes through host().forwards, names the other Hub, and does not change its forwards', async () => {
    const openCalls: Array<{ m: string; port: number; label?: string; mode?: string }> = [];
    const setCalls: Array<{ m: string; port: number; label?: string | null; mode?: string }> = [];
    const stopCalls: Array<{ m: string; port: number }> = [];
    let onChangedCb: ((ev: RemoteForwardsChangedEvent) => void) | undefined;

    const localFwd: RemoteForward = {
      hubId: 'hub-lab',
      m: 'local',
      port: 3000,
      local: 13000,
      created: '2026-01-01T00:00:00Z',
      connections: 0,
      mode: 'auto',
    };
    const sshFwd: RemoteForward = {
      hubId: 'hub-lab',
      m: 'b',
      port: 8888,
      local: 18888,
      created: '2026-01-01T00:00:00Z',
      connections: 1,
      mode: 'manual',
      label: 'Jupyter',
    };
    const gpuFwd: RemoteForward = {
      hubId: 'hub-gpu',
      m: 'b',
      port: 6006,
      local: 16006,
      created: '2026-01-01T00:00:00Z',
      connections: 0,
      mode: 'manual',
    };

    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/forwards')) throw new Error(`remote mode forwards must not hit Hub HTTP: ${url}`);
      return new Response(JSON.stringify({ ports: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchSpy);

    const hub = (id: string, name: string) => ({
      id,
      name,
      address: { kind: 'ssh' as const, target: id },
      pubkey: 'bb'.repeat(32),
      notifications: true,
      supportedAddress: true,
      state: 'connected' as const,
    });
    setHostForTest(
      createDesktopHost({
        mode: 'remote',
        hubs: {
          list: async () => ({
            activeHubId: 'hub-lab',
            devicePubkey: 'aa'.repeat(32),
            hubs: [hub('hub-lab', 'Lab Server'), hub('hub-gpu', 'GPU Cluster')],
          }),
          pairSsh: async () => ({ ok: false, error: 'unavailable' }),
          remove: async () => true,
          switchWindowHub: async () => true,
          reconnect: async () => true,
          setNotifications: async () => true,
          onStatus: () => () => {},
        },
        forwards: {
          open: async (args) => {
            openCalls.push(args);
            return { ok: true, forward: args.m === 'local' ? localFwd : sshFwd };
          },
          set: async (args) => {
            setCalls.push(args);
            return { ok: true, forward: { ...sshFwd, label: args.label ?? undefined } };
          },
          stop: async (args) => {
            stopCalls.push(args);
            return true;
          },
          disable: async () => true,
          list: async () => ({ ok: true, available: true, rev: 1, forwards: [localFwd, sshFwd, gpuFwd] }),
          onChanged: (fn) => {
            onChangedCb = fn;
            return () => {
              onChangedCb = undefined;
            };
          },
        },
      }),
    );

    seedMachines([readyMachine('local', { label: 'Lab Host', kind: 'local' }), readyMachine('b', { label: 'GPU Node' })], 'local');

    // On a remote Hub its own host's ports need a forward too.
    expect(isRemote('local')).toBe(true);
    expect(isRemote('b')).toBe(true);
    expect(pageView('local', 'http://localhost:3000/app')).toEqual({ url: 'http://localhost:3000/app', m: 'local', port: 3000 });

    // All browserApi forward calls go through host().forwards, never HTTP fetch.
    const listed = await browserApi.forwards();
    expect(listed.available).toBe(true);
    expect(listed.forwards).toHaveLength(3);
    expect((await browserApi.ensure('local', 3000)).local).toBe(13000);
    expect((await browserApi.ensure('b', 8888, { mode: 'manual', label: 'Jupyter' })).local).toBe(18888);
    expect((await browserApi.set('b', 8888, { label: 'Updated' })).label).toBe('Updated');
    expect((await browserApi.stop('local', 3000)).ok).toBe(true);
    expect(openCalls).toHaveLength(2);
    expect(setCalls).toEqual([{ m: 'b', port: 8888, label: 'Updated' }]);
    expect(stopCalls).toEqual([{ m: 'local', port: 3000 }]);
    expect(fetchSpy.mock.calls.some(([u]) => String(u).includes('/forwards'))).toBe(false);

    requestForward('local', 3000);
    requestForward('b', 3000);
    const el = await mountPanel();
    // Every forward, each naming its machine, another Hub's its Hub too, last.
    const rows = [...el.querySelectorAll('[data-testid^="port-row-"][data-group="forwarded"]')];
    expect(rows.map((r) => r.getAttribute('data-testid'))).toEqual(['port-row-b-8888', 'port-row-local-3000', 'port-row-b-6006']);
    expect(rows.map((r) => r.querySelector('.ui-row-meta')?.textContent?.split(' · localhost')[0])).toEqual([
      'GPU Node',
      'Lab Host',
      'GPU Cluster · GPU Node',
    ]);
    // Another Hub's forward is shown, not changed from this window.
    expect(action(rows[2]!, 'stop')).toBeFalsy();
    expect(copyAction(rows[2]!)).not.toBeNull();
    expect(action(rows[0]!, 'stop')).not.toBeNull();
    // The remote Hub's own host's ports are forwarded too: its new row opens.
    expect(addButton(el)!.hasAttribute('aria-disabled')).toBe(false);
    await click(addButton(el));
    expect(newForm()!.getAttribute('aria-label')).toBe(t('browser.forwardsPanel.addNamed', { machine: 'Lab Host' }));
    await key(field(newForm(), 'browser.forwardsPanel.remotePort'), 'Escape');

    // A stop applies only to the target machine.
    expect(onChangedCb).toBeDefined();
    await act(async () => {
      onChangedCb!({ hubId: 'hub-lab', rev: 2, forwards: [sshFwd], stopped: [{ m: 'local', port: 3000 }] });
    });
    expect(useForwards.getState().forwards).toEqual([sshFwd]);
    expect(useForwards.getState().rev).toBe(2);
    expect(forwardRequested('local', 3000)).toBe(false);
    expect(forwardRequested('b', 3000)).toBe(true);
  });

  const kept = (m: string, port: number, o: Partial<Unrestored> = {}): Unrestored => ({
    m,
    port,
    local: port,
    created: '2026-01-02T03:04:05Z',
    mode: 'manual',
    error: 'port_in_use',
    attempts: 7,
    retrying: false,
    ...o,
  });

  it('lists a kept forward the hub could not make again, with why and the port it had; Retry is on that port', async () => {
    let unrestored = [kept('a', 3000, { local: 41000, label: 'Web UI' }), kept('b', 5432, { error: 'machine_changed' })];
    let forwards: Forward[] = [fwd('a', 8080)];
    let refuse = true;
    const calls = fakeBrowserApi({
      forwards: () => json({ forwards, unrestored, available: true, rev: 1 }),
      listening: () => json({ ports: [{ port: 3000, process: 'vite', pid: 1, protocol: 'http' }] }),
      setForward: (port, body) => {
        if (refuse) return json({ error: 'port_in_use', code: 'port_in_use' }, 409);
        const f = fwd('a', port, { local: (body?.local as number | undefined) ?? 41000, label: 'Web UI' });
        forwards = [...forwards, f];
        unrestored = unrestored.filter((u) => !(u.m === 'a' && u.port === port));
        return json(f);
      },
    });
    const el = await mountPanel();

    // In Forwarded, not among the listening ports: not restored, with why.
    const row = rowOf(el, 'a', 3000);
    expect(groupOf(row)).toBe('forwarded');
    expect(el.querySelectorAll('[data-testid="port-row-a-3000"]').length).toBe(1);
    expect(stateOf(row)).toBe(t('browser.forwardsPanel.state.notRestored'));
    expect(row!.getAttribute('data-state')).toBe('error');
    expect(row!.querySelector('[data-testid="port-name"]')?.textContent).toBe('Web UI');
    expect(row!.querySelector('.ui-row-meta')?.textContent).toContain(t('browser.forwardsPanel.savedLocal', { local: 41000 }));
    const note = row!.querySelector('[data-testid="port-error"]')!;
    expect(note.textContent).toContain(t('browser.forwardsPanel.unrestored.port_in_use', { local: 41000, port: 3000, machine: 'Box A' }));
    // No address to copy or open: nothing answers here.
    expect(copyAction(row)).toBeFalsy();

    // Another machine's: among the forwards too, with its own reason.
    const other = rowOf(el, 'b', 5432);
    expect(groupOf(other)).toBe('forwarded');
    expect(el.textContent).toContain(t('browser.forwardsPanel.unrestored.machine_changed', { local: 5432, port: 5432, machine: 'Box B' }));

    // Retry asks for the forward as it is kept: no other local port is named.
    const retry = [...note.querySelectorAll('button')].find((b) => b.textContent === t('browser.forwardsPanel.retry'));
    await click(retry);
    await flush();
    await flush();
    const puts = () => calls.filter((c) => c.method === 'PUT');
    expect(puts().map((c) => [c.url.split('/').pop(), c.body])).toEqual([['3000', {}]]);
    expect(stateOf(rowOf(el, 'a', 3000))).toBe(t('browser.forwardsPanel.state.notRestored'));
    expect(forwardRequested('a', 3000)).toBe(false);

    // The port is free again: Retry makes it where it was.
    refuse = false;
    const note2 = rowOf(el, 'a', 3000)!.querySelector('[data-testid="port-error"]')!;
    await click([...note2.querySelectorAll('button')].find((b) => b.textContent === t('browser.forwardsPanel.retry')));
    await flush();
    expect(puts().length).toBe(2);
    expect(puts()[1]!.body).toEqual({});
    expect(stateOf(rowOf(el, 'a', 3000))).toBe(t('browser.forwardsPanel.state.forwarded'));
    expect(rowOf(el, 'a', 3000)!.querySelector('.ui-row-meta')?.textContent).toContain('localhost:41000');
    expect(forwardRequested('a', 3000)).toBe(true);
  });

  it('disables a kept forward: listed with the port it had until Enable makes it there again, once; why not stays in its row', async () => {
    let forwards: Forward[] = [fwd('a', 3000, { local: 41000, label: 'Web UI' }), fwd('a', 4000, { mode: 'auto' })];
    let disabled: Disabled[] = [];
    let refuse = true;
    const calls = fakeBrowserApi({
      forwards: () => json({ forwards, unrestored: [], disabled, available: true, rev: 1 }),
      disable: (port) => {
        const f = forwards.find((x) => x.port === port)!;
        forwards = forwards.filter((x) => x.port !== port);
        disabled = [{ m: 'a', port, local: f.local, label: f.label, created: '' }];
        return json({ ok: true });
      },
      setForward: (port) => {
        if (refuse) return json({ error: 'port_in_use', code: 'port_in_use' }, 409);
        const f = fwd('a', port, { local: 41000, label: 'Web UI' });
        forwards = [...forwards, f];
        disabled = [];
        return json(f);
      },
    });
    const el = await mountPanel();

    // Only a kept forward is disabled: an automatic one is stopped.
    expect(action(rowOf(el, 'a', 4000), 'disable')).toBeFalsy();
    expect(pick(await menuOn(rowOf(el, 'a', 4000)), t('browser.forwardsPanel.disable'))).toBeUndefined();
    await click(action(rowOf(el, 'a', 3000), 'disable'));
    await flush();
    expect(calls.filter((c) => c.method === 'POST').map((c) => c.url)).toEqual(['/api/m/a/p/browser/forwards/3000/disable']);
    const row = rowOf(el, 'a', 3000)!;
    expect([groupOf(row), stateOf(row), row.getAttribute('data-state')]).toEqual([
      'forwarded',
      t('browser.forwardsPanel.state.disabled'),
      'off',
    ]);
    expect(row.querySelector('[data-testid="port-name"]')?.textContent).toBe('Web UI');
    expect(row.querySelector('.ui-row-meta')?.textContent).toContain(t('browser.forwardsPanel.savedLocal', { local: 41000 }));
    expect(copyAction(row)).toBeFalsy();
    // Enable or Remove it; nothing that would change it while disabled.
    const items = await menuOn(row);
    expect(pick(items, t('browser.forwardsPanel.enable'))).toBeTruthy();
    expect(pick(items, t('browser.forwardsPanel.remove'))).toBeTruthy();
    for (const k of ['disable', 'stop', 'edit', 'rename'] as const) expect(pick(items, t(`browser.forwardsPanel.${k}`))).toBeUndefined();

    // Enable is one try on the port it had: taken, it stays disabled, with why.
    await click(action(rowOf(el, 'a', 3000), 'forward'));
    await flush();
    const puts = () => calls.filter((c) => c.method === 'PUT');
    expect(puts().map((c) => [c.url.split('/').pop(), c.body])).toEqual([['3000', {}]]);
    expect(stateOf(rowOf(el, 'a', 3000))).toBe(t('browser.forwardsPanel.state.disabled'));
    expect(rowOf(el, 'a', 3000)!.querySelector('[data-testid="port-error"]')).not.toBeNull();
    refuse = false;
    await click(action(rowOf(el, 'a', 3000), 'forward'));
    await flush();
    expect(stateOf(rowOf(el, 'a', 3000))).toBe(t('browser.forwardsPanel.state.forwarded'));
    expect(rowOf(el, 'a', 3000)!.querySelector('.ui-row-meta')?.textContent).toContain('localhost:41000');
  });

  it('removes a kept forward that was not restored, and changes its local port from its menu', async () => {
    let unrestored = [kept('a', 3000, { local: 41000 }), kept('a', 4000)];
    let forwards: Forward[] = [];
    const calls = fakeBrowserApi({
      forwards: () => json({ forwards, unrestored, available: true, rev: 1 }),
      stop: (port) => {
        unrestored = unrestored.filter((u) => u.port !== port);
        return json({ ok: true });
      },
      setForward: (port, body) => {
        const f = fwd('a', port, { local: body?.local as number });
        forwards = [f];
        unrestored = unrestored.filter((u) => u.port !== port);
        return json(f);
      },
    });
    const el = await mountPanel();

    // Remove forgets it at the hub: the row goes.
    const note = el.querySelectorAll('[data-testid="port-error"]');
    const remove = [...note]
      .flatMap((n) => [...n.querySelectorAll('button')])
      .filter((b) => b.textContent === t('browser.forwardsPanel.remove'));
    expect(remove.length).toBe(2);
    await click(remove[1]);
    await flush();
    expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.url.split('/').pop())).toEqual(['4000']);
    expect(rowOf(el, 'a', 4000)).toBeNull();
    expect(rowOf(el, 'a', 3000)).not.toBeNull();

    // Its menu: Retry, Change Local Port…, Remove; nothing that needs a forward.
    const items = await menuOn(rowOf(el, 'a', 3000));
    expect(pick(items, t('browser.forwardsPanel.retry'))).toBeTruthy();
    expect(pick(items, t('browser.forwardsPanel.remove'))).toBeTruthy();
    expect(pick(items, t('browser.forwardsPanel.stop'))).toBeUndefined();
    expect(pick(items, t('browser.forwardsPanel.rename'))).toBeUndefined();
    await act(async () => pick(items, t('browser.forwardsPanel.edit'))!.run?.());
    const local = field(editForm('a', 3000), 'browser.forwardsPanel.localPort');
    expect(local.value).toBe('41000');
    setInput(local, '41001');
    await submit(editForm('a', 3000));
    await flush();
    expect(calls.filter((c) => c.method === 'PUT').map((c) => c.body)).toEqual([{ local: 41001 }]);
    expect(rowOf(el, 'a', 3000)!.querySelector('.ui-row-meta')?.textContent).toContain('localhost:41001');
  });

  it('shows a kept forward as being restored while the hub tries it again, and offers nothing to a read-only client', async () => {
    fakeBrowserApi({
      forwards: () =>
        json({
          forwards: [],
          unrestored: [kept('a', 3000, { retrying: true, attempts: 1 }), kept('a', 4000, { error: '', retrying: true, attempts: 0 })],
          available: false,
          rev: 1,
        }),
    });
    const el = await mountPanel();
    expect(stateOf(rowOf(el, 'a', 3000))).toBe(t('browser.forwardsPanel.state.restoring'));
    expect(rowOf(el, 'a', 3000)!.getAttribute('data-state')).toBe('busy');
    // Before the first try ended there is no reason to give.
    expect(el.querySelectorAll('[data-testid="port-error"]').length).toBe(1);
    expect(el.querySelector('[data-testid="port-error"]')?.getAttribute('role')).toBe('status');
    expect([...el.querySelectorAll('[data-testid="port-error"] button')]).toEqual([]);
    const items = await menuOn(rowOf(el, 'a', 3000));
    expect(pick(items, t('browser.forwardsPanel.retry'))).toBeUndefined();
    expect(pick(items, t('browser.forwardsPanel.remove'))).toBeUndefined();
  });

  it('sorts the kept forwards that were not restored into the groups (ports.ts)', () => {
    const rows = portRows({
      machineId: 'a',
      activeHubId: 'hub-lab',
      forwards: [fwd('a', 3000)],
      unrestored: [
        kept('a', 3000),
        kept('a', 4000, { hubId: 'hub-lab' }),
        kept('a', 4000, { hubId: 'hub-gpu', error: 'disconnected', retrying: true }),
      ],
      scans: { a: { ports: [{ port: 4000, process: 'node' }] } },
      failures: {},
      remote: () => true,
    });
    // One that is made is its forward's row; the listening port is the kept one's.
    expect(rows.forwarded.map((r) => [r.id, !!r.forward, !!r.saved, r.listening?.process, r.saved?.error])).toEqual([
      [rowId('a', 3000), true, false, undefined, undefined],
      [rowId('a', 4000), false, true, 'node', 'port_in_use'],
      [rowId('a', 4000, 'hub-gpu'), false, true, undefined, 'disconnected'],
    ]);
    expect(rows.detected).toEqual([]);
    expect(portStatus(rows.forwarded[1]!, { machineReady: true })).toEqual({
      status: 'error',
      label: 'browser.forwardsPanel.state.notRestored',
    });
    expect(portStatus(rows.forwarded[1]!, { busy: true, machineReady: true }).label).toBe('browser.forwardsPanel.state.restoring');
    expect(portStatus(rows.forwarded[2]!, { machineReady: true })).toEqual({
      status: 'busy',
      label: 'browser.forwardsPanel.state.reconnecting',
    });
  });

  it('in remote Hub mode lists the forwards the app keeps and could not make again, and removes one through the host', async () => {
    const stopCalls: Array<{ m: string; port: number }> = [];
    const setCalls: unknown[] = [];
    let onChangedCb: ((ev: RemoteForwardsChangedEvent) => void) | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes('/forwards')) throw new Error('remote mode forwards must not hit Hub HTTP');
        return new Response(JSON.stringify({ ports: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }),
    );
    const waiting = {
      hubId: 'hub-lab',
      m: 'a',
      port: 8888,
      local: 18888,
      mode: 'manual' as const,
      label: 'Jupyter',
      created: '2026-01-01T00:00:00Z',
      error: 'port_in_use' as const,
      attempts: 7,
      retrying: false,
    };
    setHostForTest(
      createDesktopHost({
        mode: 'remote',
        forwards: {
          open: async () => ({ ok: false, error: 'port_in_use' }),
          set: async (args) => {
            setCalls.push(args);
            return { ok: false, error: 'port_in_use', message: 'local port 18888 is already in use' };
          },
          stop: async (args) => {
            stopCalls.push(args);
            return true;
          },
          disable: async () => true,
          list: async () => ({ ok: true, available: true, rev: 1, forwards: [], unrestored: stopCalls.length ? [] : [waiting] }),
          onChanged: (fn) => {
            onChangedCb = fn;
            return () => {};
          },
        },
      }),
    );
    const el = await mountPanel();
    const row = rowOf(el, 'a', 8888);
    expect(groupOf(row)).toBe('forwarded');
    expect(stateOf(row)).toBe(t('browser.forwardsPanel.state.notRestored'));
    expect(row!.querySelector('[data-testid="port-name"]')?.textContent).toBe('Jupyter');

    // Waiting for the Hub's connection is said so, not as a failure.
    await act(async () =>
      onChangedCb!({ hubId: 'hub-lab', rev: 2, forwards: [], unrestored: [{ ...waiting, error: 'disconnected', retrying: true }] }),
    );
    expect(stateOf(rowOf(el, 'a', 8888))).toBe(t('browser.forwardsPanel.state.reconnecting'));
    expect(el.textContent).toContain(t('browser.forwardsPanel.unrestored.disconnected', { local: 18888, port: 8888, machine: 'Box A' }));
    await act(async () => onChangedCb!({ hubId: 'hub-lab', rev: 3, forwards: [], unrestored: [waiting] }));

    const buttons = () => [...rowOf(el, 'a', 8888)!.querySelectorAll<HTMLButtonElement>('[data-testid="port-error"] button')];
    await click(buttons().find((b) => b.textContent === t('browser.forwardsPanel.retry')));
    await flush();
    expect(setCalls).toEqual([{ m: 'a', port: 8888 }]);
    await click(buttons().find((b) => b.textContent === t('browser.forwardsPanel.remove')));
    await flush();
    expect(stopCalls).toEqual([{ m: 'a', port: 8888 }]);
    expect(rowOf(el, 'a', 8888)).toBeNull();
  });

  it('polls both active and otherReady machines only while visible, refreshes on show, and refreshes both from the panel’s menu', async () => {
    vi.useFakeTimers();
    const origHidden = Object.getOwnPropertyDescriptor(document, 'hidden');
    const origVis = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    let hidden = false;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });
    try {
      seedMachines([readyMachine('a', { label: 'Box A' }), readyMachine('b', { label: 'Box B' })], 'a');
      const scanned: string[] = [];
      fakeBrowserApi({
        forwards: () => json({ forwards: [fwd('b', 8080, { local: 18080 })], available: true, rev: 1 }),
        listening: (_probe, url) => {
          const m = /\/api\/m\/([^/]+)\//.exec(url)?.[1] ?? '?';
          scanned.push(m);
          return json({ ports: [{ port: m === 'a' ? 3000 : 8080, process: 'vite', protocol: 'http' }] });
        },
      });
      hostEl = document.createElement('div');
      document.body.append(hostEl);
      root = createRoot(hostEl);
      await act(async () => {
        root!.render(inPanel(ForwardsPanel));
        await vi.advanceTimersByTimeAsync(0);
      });
      const el = hostEl;
      // Initial mount scanned active machine 'a' and otherReady machine 'b'.
      expect(scanned.sort()).toEqual(['a', 'b']);
      scanned.length = 0;

      // Visible poll tick refreshes BOTH 'a' and 'b'.
      await act(async () => void (await vi.advanceTimersByTimeAsync(PORTS_POLL_MS + 10)));
      expect(scanned.sort()).toEqual(['a', 'b']);
      scanned.length = 0;

      // Hidden window runs zero /listening polls across multiple intervals.
      hidden = true;
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await act(async () => void (await vi.advanceTimersByTimeAsync(PORTS_POLL_MS * 3)));
      expect(scanned).toEqual([]);

      // Returning to visible immediately refreshes both 'a' and 'b'.
      hidden = false;
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(scanned.sort()).toEqual(['a', 'b']);
      scanned.length = 0;

      // Refresh, in the header's "⋯" and the empty space's menu, reads both
      // machines again; no group has a Refresh of its own (Listening's head
      // holds only its machine scope selector).
      expect([...el.querySelectorAll('[data-group-head] button')].every((b) => b.closest('.ui-scope-group') !== null)).toBe(true);
      const refresh = (await moreMenu(el)).find((i) => i.label === t('ui.refresh'))!;
      await act(async () => {
        refresh.run!();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(scanned.sort()).toEqual(['a', 'b']);
      act(() => useMenu.setState({ menu: undefined }));
    } finally {
      if (origHidden) Object.defineProperty(document, 'hidden', origHidden);
      else delete (document as { hidden?: unknown }).hidden;
      if (origVis) Object.defineProperty(document, 'visibilityState', origVis);
      else delete (document as { visibilityState?: unknown }).visibilityState;
      vi.useRealTimers();
    }
  });

  it('debounces useTerms foreground/status transitions (~250ms) to refresh listening ports only while visible', async () => {
    vi.useFakeTimers();
    const origHidden = Object.getOwnPropertyDescriptor(document, 'hidden');
    const origVis = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    let hidden = false;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });
    try {
      const hub = new FakeHub();
      hub.machine('a', [FakeHub.term('t1', { title: 'zsh', state: 'live' })]);
      hub.install();
      hub.model.subscribe('a');
      await act(async () => void (await vi.advanceTimersByTimeAsync(0)));

      let ports: ListeningPort[] = [];
      const scanned: string[] = [];
      fakeBrowserApi({
        forwards: () => json({ forwards: [], available: true, rev: 1 }),
        listening: (_probe, url) => {
          const m = /\/api\/m\/([^/]+)\//.exec(url)?.[1] ?? '?';
          scanned.push(m);
          return json({ ports });
        },
      });
      hostEl = document.createElement('div');
      document.body.append(hostEl);
      root = createRoot(hostEl);
      await act(async () => {
        root!.render(inPanel(ForwardsPanel));
        await vi.advanceTimersByTimeAsync(0);
      });
      const el = hostEl;
      expect(scanned).toEqual(['a']);
      scanned.length = 0;

      // Rapid burst of terminal status/foreground changes coalesces into a single scan after ~250ms.
      ports = [{ port: 5173, process: 'vite', pid: 88, protocol: 'http' }];
      act(() => {
        hub.event(
          'a',
          'updated',
          't1',
          FakeHub.term('t1', { title: 'npm run dev', state: 'live', agent: 'codex', agent_status: 'working' }),
        );
        hub.event('a', 'created', 't2', FakeHub.term('t2', { title: 'vite', state: 'live' }));
      });
      await act(async () => void (await vi.advanceTimersByTimeAsync(PORTS_TERM_DEBOUNCE_MS - 60)));
      expect(scanned).toEqual([]);
      await act(async () => void (await vi.advanceTimersByTimeAsync(80)));
      expect(scanned).toEqual(['a']);
      expect(rowOf(el, 'a', 5173)).not.toBeNull();
      scanned.length = 0;

      // Terminal changes while hidden schedule zero timers.
      hidden = true;
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
        hub.event('a', 'removed', 't2');
      });
      await act(async () => void (await vi.advanceTimersByTimeAsync(PORTS_TERM_DEBOUNCE_MS * 4)));
      expect(scanned).toEqual([]);
    } finally {
      // The panel's scope follows the terminals' layouts: their end is its update.
      act(() => useTerms.setState({ connected: false, machines: {} }));
      if (origHidden) Object.defineProperty(document, 'hidden', origHidden);
      else delete (document as { hidden?: unknown }).hidden;
      if (origVis) Object.defineProperty(document, 'visibilityState', origVis);
      else delete (document as { visibilityState?: unknown }).visibilityState;
      vi.useRealTimers();
    }
  });

  it('preserves concurrency guards and surfaces mutation errors via toast after panel unmount', async () => {
    let finishDisable!: (r: Response) => void;
    let finishStopProcess!: (r: Response) => void;
    let finishSet!: (r: Response) => void;
    const calls = fakeBrowserApi({
      forwards: () => json({ forwards: [fwd('a', 3000, { mode: 'manual', label: 'Web' })], available: true, rev: 1 }),
      listening: () => json({ ports: [{ port: 3000, process: 'vite', pid: 4242, protocol: 'http' }] }),
      disable: () => new Promise<Response>((resolve) => (finishDisable = resolve)),
      stopProcess: () => new Promise<Response>((resolve) => (finishStopProcess = resolve)),
      setForward: () => new Promise<Response>((resolve) => (finishSet = resolve)),
    });

    // 1. Disable fails after ForwardsPanel unmounts -> global error toast fires.
    let el = await mountPanel();
    await click(action(rowOf(el, 'a', 3000), 'disable'));
    expect(calls.filter((c) => c.url.endsWith('/disable'))).toHaveLength(1);
    act(() => root!.unmount());
    hostEl!.remove();
    root = undefined;
    hostEl = undefined;

    await act(async () => finishDisable(json({ error: 'offline', message: 'down' }, 409)));
    await flush();
    expect(useStore.getState().toasts.at(-1)).toMatchObject({
      kind: 'error',
      msg: t('browser.error.offline', { machine: 'Box A', port: 3000 }),
    });

    // 2. stopProcess confirmation survives panel unmount via confirmWork, keeps busy guard on remount, and toasts errors if unmounted.
    useStore.setState({ toasts: [] });
    el = await mountPanel();
    const stopItem = pick(await menuOn(rowOf(el, 'a', 3000)), t('browser.forwardsPanel.stopProcessNamed', { process: 'vite' }))!;
    act(() => stopItem.run!());
    const ask = useDialog.getState().current as { kind: string; resolve(ok: boolean): void };
    expect(ask.kind).toBe('confirm');
    act(() => root!.unmount());
    hostEl!.remove();
    root = undefined;
    hostEl = undefined;

    // Confirm while unmounted -> request still runs.
    await act(async () => ask.resolve(true));
    await flush();
    expect(calls.filter((c) => c.url.endsWith('/listening/3000/stop'))).toHaveLength(1);

    // Remount while still in flight -> concurrency guard keeps row actions busy.
    el = await mountPanel();
    expect(action(rowOf(el, 'a', 3000), 'disable')?.getAttribute('aria-disabled')).toBe('true');

    // Unmount again and fail -> global error toast surfaces stopProcess error.
    act(() => root!.unmount());
    hostEl!.remove();
    root = undefined;
    hostEl = undefined;
    await act(async () => finishStopProcess(json({ error: 'stale', message: 'changed' }, 409)));
    await flush();
    expect(useStore.getState().toasts.at(-1)).toMatchObject({
      kind: 'error',
      msg: t('browser.forwardsPanel.stopProcessError.stale', { machine: 'Box A' }),
    });

    // 3. addForward failing after panel unmount surfaces error via toast instead of swallowing.
    useStore.setState({ toasts: [] });
    el = await mountPanel();
    await click(addButton(el));
    setInput(field(newForm(), 'browser.forwardsPanel.remotePort'), '8080');
    setInput(field(newForm(), 'browser.forwardsPanel.localPort'), '18080');
    await act(async () => {
      newForm()!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    act(() => root!.unmount());
    hostEl!.remove();
    root = undefined;
    hostEl = undefined;
    await act(async () => finishSet(json({ error: 'port_in_use', message: 'busy' }, 409)));
    await flush();
    expect(useStore.getState().toasts.at(-1)).toMatchObject({
      kind: 'error',
      msg: t('browser.error.port_in_use', { machine: 'Box A', port: 18080 }),
    });
  });
});
