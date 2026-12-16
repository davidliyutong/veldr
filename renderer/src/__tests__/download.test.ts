// @vitest-environment jsdom
// The host's pane menu and chooser use the transfer service.

import { act, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isItem, type MenuEntry } from '@workspace/ui/contextMenu';
import { downloadDialog, useDialog } from '@workspace/ui/dialogState';
import { tooltipText } from '@workspace/ui/testing';
import { fillInput } from '@workspace/ui/testing/input';
import { isMac } from '@workspace/input/keys';
import { t } from '../i18n';
import { useStore } from '../state/store';
import { surfaceMenu } from '../commands/menus';
import { Dialogs } from '../components/Dialogs';
import { createDesktopHost, setHostForTest } from '../host';
import { readyMachine, settle } from './fakeTerms';
import { pathMenuPlugin, withPlugins } from './fixtures';
import { withTestRoot } from './teardown';
import { withDownloadLinks, withTransfers } from './transferFixture';

withTransfers();
const { clicked, expectFollowed } = withDownloadLinks();
const flush = () => act(settle);
const fetches: Array<{ url: string; method: string }> = [];
const dirs: Record<string, { name: string; size: number; is_dir: boolean }[]> = {
  '/home/u/proj': [
    { name: 'src', size: 0, is_dir: true },
    { name: 'a.txt', size: 2048, is_dir: false },
    { name: 'b.png', size: 10, is_dir: false },
  ],
  '/home/u/proj/src': [{ name: 'main.go', size: 5, is_dir: false }],
  '/home/u': [{ name: 'proj', size: 0, is_dir: true }],
};

beforeEach(() => {
  fetches.length = 0;
  useStore.setState({
    toasts: [],
    machines: { local: readyMachine('local', { kind: 'local', label: 'Mac' }), gpu: readyMachine('gpu') },
  });
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
    fetches.push({ url, method: init?.method ?? 'GET' });
    const u = new URL(url, 'http://hub');
    if (u.pathname.endsWith('/list')) {
      const path = u.searchParams.get('path')!;
      const entries = dirs[path];
      if (!entries)
        return Promise.resolve(new Response(JSON.stringify({ error: 'not_found', message: 'no such directory' }), { status: 404 }));
      return Promise.resolve(new Response(JSON.stringify({ dir: { name: '', path, is_dir: true }, entries })));
    }
    const missing = u.searchParams.getAll('path').some((p) => p.includes('missing'));
    // A failed download answers its message as text, its code in a header.
    return Promise.resolve(new Response(null, missing ? { status: 404, headers: { 'X-Error-Code': 'not_found' } } : { status: 200 }));
  });
});
afterEach(() => {
  setHostForTest(undefined);
  vi.unstubAllGlobals();
  useDialog.setState({ current: undefined });
});

describe('pane menu', () => {
  withPlugins([pathMenuPlugin]);
  const labels = (entries: MenuEntry[]) => entries.map((x) => (x === 'sep' ? '-' : x.label));
  const item = (entries: MenuEntry[], label: string) => entries.filter(isItem).find((x) => x.label === label)!;
  it('downloads a path under the pointer and chooses from the directory', async () => {
    const entries = surfaceMenu({ ctx: { m: 'gpu', cwd: '/home/u/proj', home: '/home/u' }, link: { kind: 'path', text: 'a.txt' } });
    expect(labels(entries)).toEqual([
      'Copy',
      '-',
      'Preview a.txt',
      'gpu:/home/u/proj/a.txt',
      'Download a.txt',
      'Copy full path',
      '-',
      'Copy Directory',
      '-',
      'Download files…',
    ]);
    item(entries, 'Download a.txt').run!();
    await flush();
    // Checked first, then downloaded with a same-origin link.
    expect(fetches).toEqual([{ url: '/api/m/gpu/download?path=%2Fhome%2Fu%2Fproj%2Fa.txt', method: 'HEAD' }]);
    expectFollowed('gpu', '/home/u/proj/a.txt');
  });

  it('makes a path that names nothing a note', async () => {
    const entries = surfaceMenu({ ctx: { m: 'gpu', cwd: '/home/u' }, link: { kind: 'path', text: 'missing.txt' } });
    item(entries, 'Download missing.txt').run!();
    await flush();
    expect(clicked).toEqual([]);
    expect(useStore.getState().toasts.map((x) => x.msg)).toEqual(['Could not download missing.txt: It was not found.']);
  });

  it('has no downloads for the desktop app’s own local machine, and enables them in remote mode', () => {
    setHostForTest(createDesktopHost({ mode: 'local' }));
    const local = surfaceMenu({ ctx: { m: 'local', cwd: '/Users/u' }, link: { kind: 'path', text: 'a.txt' } });
    expect(labels(local).filter((l) => l.startsWith('Download'))).toEqual([]);
    const remote = surfaceMenu({ ctx: { m: 'gpu', cwd: '/home/u' } });
    expect(labels(remote)).toEqual(['Copy', '-', 'Copy Directory', '-', 'Download files…']);
    // In remote Hub mode, the remote Hub's `local` machine is remote to this desktop.
    setHostForTest(createDesktopHost({ mode: 'remote' }));
    expect(labels(surfaceMenu({ ctx: { m: 'local', cwd: '/Users/u' } }))).toContain('Download files…');
  });
});

describe('download chooser', () => {
  const ui = withTestRoot();
  const render = async (dir = '/home/u/proj') => {
    ui.render(createElement(Dialogs));
    let done = false;
    act(() => void downloadDialog('gpu', dir).then(() => (done = true)));
    await flush();
    // Dialogs lie over the window: a portal to the body.
    return { host: document.body, closed: () => done };
  };
  const rows = (host: HTMLElement) => [...host.querySelectorAll('.download-row')].map((r) => r.textContent);
  /** A click on an entry's row: in the checklist it checks or unchecks it. */
  const check = (host: HTMLElement, name: string, init: MouseEventInit = {}) =>
    act(
      () =>
        void host
          .querySelector<HTMLElement>(`.download-list [role="row"][data-sel-id="${name}"]`)!
          .dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1, ...init })),
    );
  const button = (host: HTMLElement, label: string) =>
    [...host.querySelectorAll<HTMLButtonElement>('.dialog-actions button')].find((b) => b.textContent === label)!;
  const count = (host: HTMLElement) => host.querySelector('[data-download-count]')?.textContent;

  it('downloads the checked entries of a directory in one go', async () => {
    const { host, closed } = await render();
    expect(host.querySelector('.modal-title')?.textContent).toBe('Download from gpu');
    expect(rows(host)).toEqual(['src', 'a.txt2.0 KB', 'b.png10 B']);
    // A checklist: the kit's list in its selection mode, its bar always there.
    expect(host.querySelector('.download-list [data-collection][data-selecting]')).not.toBeNull();
    expect(host.querySelector('.download-list [data-select-all]')).not.toBeNull();
    // Nothing checked: Download says why rather than being grey.
    expect(button(host, 'Download').getAttribute('aria-disabled')).toBe('true');
    expect(tooltipText(button(host, 'Download'))).toContain(t('download.pickFirst'));
    check(host, 'src');
    check(host, 'a.txt');
    expect(count(host)).toBe('2 selected');
    act(() => button(host, 'Download').click());
    expectFollowed('gpu', '/home/u/proj/src', '/home/u/proj/a.txt');
    await flush();
    expect(closed()).toBe(true);
  });

  it('enters directories, goes up and selects all', async () => {
    const { host } = await render();
    act(() => host.querySelector<HTMLButtonElement>('button.download-name')!.click());
    await flush();
    const crumbs = () => [...host.querySelectorAll('.path-bar-crumb')].map((b) => b.getAttribute('data-path'));
    expect(crumbs().at(-1)).toBe('/home/u/proj/src');
    expect(rows(host)).toEqual(['main.go5 B']);
    // Up, from the bar and from the list's key (⌘↑ on macOS, Alt+↑ elsewhere).
    act(() => host.querySelector<HTMLButtonElement>('[data-path-up]')!.click());
    await flush();
    expect(crumbs().at(-1)).toBe('/home/u/proj');
    act(
      () =>
        void host
          .querySelector('.download-list')!
          .dispatchEvent(
            new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, ...(isMac ? { metaKey: true } : { altKey: true }) }),
          ),
    );
    await flush();
    expect(crumbs().at(-1)).toBe('/home/u');
    act(() => host.querySelector<HTMLInputElement>('.download-list [data-select-all]')!.click());
    act(() => button(host, 'Download').click());
    expectFollowed('gpu', '/home/u/proj');
  });

  it('checks a range with Shift and filters the entries by name, keeping what the filter hides checked', async () => {
    const { host, closed } = await render();
    check(host, 'src');
    check(host, 'b.png', { shiftKey: true });
    expect(count(host)).toBe('3 selected');
    // A plain click on a checked row unchecks it alone.
    check(host, 'a.txt');
    expect(count(host)).toBe('2 selected');
    const filter = host.querySelector<HTMLInputElement>('.download-filter')!;
    await fillInput(filter, 'png');
    expect(rows(host)).toEqual(['b.png10 B']);
    expect(host.querySelector('.download-row mark')?.textContent).toBe('png');
    // What the filter hides stays checked, and the foot says so.
    expect(count(host)).toBe(t('download.selectedHidden', { n: 2, hidden: 1 }));
    await fillInput(filter, 'zzz');
    expect(host.querySelector('.download-list [data-collection-rows]')?.textContent).toBe('No entry matches the filter.');
    // Escape clears the filter, then closes.
    act(() => void filter.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(rows(host)).toHaveLength(3);
    expect(closed()).toBe(false);
    act(() => button(host, 'Download').click());
    expectFollowed('gpu', '/home/u/proj/src', '/home/u/proj/b.png');
  });

  it('shows why a directory cannot be listed and closes on Escape', async () => {
    const { host, closed } = await render('/nope');
    expect(host.querySelector('.download-list')?.textContent).toContain('Could not list /nope: It was not found.');
    act(() => {
      host.querySelector('.modal')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await flush();
    expect(closed()).toBe(true);
    expect(clicked).toEqual([]);
  });
});
