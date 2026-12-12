// @vitest-environment jsdom
//
// The notices of a program window's browser window (gui/GuiWindowPage.tsx):
// the kit's NoticeBar over the picture's top edge, saying the page only
// views while another connection controls the windows (Take Control when
// the user may operate them), and each dialog of the program the browser
// kept from opening in a window of its own (Open). Both at once stack in
// one column rather than lying over each other.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../lib/conn', () => ({ conn: { api: () => Promise.resolve({}), setTheme: () => {} } }));

/** The page's session: what it was told to do, and its events to drive. */
const session = vi.hoisted(() => ({
  events: undefined as undefined | Record<string, (...a: unknown[]) => void>,
  takeControl: vi.fn(),
}));
vi.mock('../plugins/gui/session', () => ({
  GuiSession: class {
    constructor(_m: string, _id: number, _host: HTMLElement, on: Record<string, (...a: unknown[]) => void>) {
      session.events = on;
    }
    takeControl = session.takeControl;
    setInset() {}
    setImeMode() {}
    focus() {}
    dispose() {}
  },
}));
const opened = vi.hoisted(() => ({ allow: false }));
vi.mock('../plugins/gui/state', async (original) => ({
  ...(await original<typeof import('../plugins/gui/state')>()),
  openGuiWindow: vi.fn(() => opened.allow),
}));

import { GuiWindowPage } from '../plugins/gui/GuiWindowPage';
import { setLocale, t } from '../i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  setLocale('en');
  opened.allow = false;
  session.events = undefined;
  session.takeControl.mockClear();
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify({ level: 'operate' }), { status: 200 })),
  );
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function open() {
  await act(async () => root.render(createElement(GuiWindowPage, { m: 'm', id: 7 })));
  await vi.waitFor(() => expect(session.events).toBeDefined());
  await act(async () => session.events!.status('open'));
}

const notice = (kind: string) => host.querySelector<HTMLElement>(`.gui-banner > .ui-notice[data-gui-notice="${kind}"]`);

describe('a program window’s page', () => {
  it('says it only views while another connection controls, with Take Control', async () => {
    await open();
    expect(notice('view-only')).toBeNull();
    await act(async () => session.events!.role(false));
    const viewing = notice('view-only')!;
    expect(viewing.textContent).toContain(t('gui.viewOnly'));
    expect(viewing.getAttribute('role')).toBe('status');
    const take = viewing.querySelector<HTMLButtonElement>('button[data-action="take-control"]')!;
    expect(take.textContent).toBe(t('gui.takeControl'));
    await act(async () => take.click());
    expect(session.takeControl).toHaveBeenCalledTimes(1);
    await act(async () => session.events!.role(true));
    expect(notice('view-only')).toBeNull();
  });

  it('offers to open each dialog the browser kept from opening, under the view-only notice', async () => {
    await open();
    await act(async () => session.events!.role(false));
    await act(async () => session.events!.child({ id: 8, title: 'Save As', w: 300, h: 200 }));
    const shown = [...host.querySelectorAll<HTMLElement>('.gui-banner > .ui-notice')].map((n) => n.dataset.guiNotice);
    expect(shown).toEqual(['view-only', 'blocked']);
    expect(host.querySelectorAll('.gui-banner')).toHaveLength(1);
    const blocked = notice('blocked')!;
    expect(blocked.textContent).toContain(t('gui.dialogBlocked', { title: 'Save As' }));
    // Kept from opening again: it stays; opened, it goes.
    await act(async () => blocked.querySelector<HTMLButtonElement>('button[data-action="open"]')!.click());
    expect(notice('blocked')).not.toBeNull();
    opened.allow = true;
    await act(async () => blocked.querySelector<HTMLButtonElement>('button[data-action="open"]')!.click());
    expect(notice('blocked')).toBeNull();
  });
});
