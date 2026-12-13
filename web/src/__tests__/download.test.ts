// @vitest-environment jsdom
//
// Downloads from a machine: the pane menu offers a path under the pointer
// and a chooser of the pane's directory (not for the desktop app's own
// machine), the chooser takes several entries and directories in one
// download, a path that names nothing becomes a note, and only the page with
// the focus downloads what VS Code's explorer asked for. The downloads
// panel follows each download through the hub's events.

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { MenuEntry, MenuItem } from '../contextMenu';
import { t } from '../i18n';
import { tooltipText } from './tooltipText';
import { vscodePlugin } from '../plugins/vscode';
import { bridgeDownload } from '../plugins/vscode/bridgeHandlers';
import { vscodeOn } from './fakeSettings';
import { withPlugins } from './fixtures';

// VS Code is a plugin, off by default: these tests have it on.
withPlugins([vscodePlugin]);
beforeEach(() => vscodeOn());

/** Messages the page sent the hub. */
const sent = vi.hoisted(() => [] as unknown[]);
const link = vi.hoisted(() => ({ connected: true }));
vi.mock('../lib/conn', () => ({
  conn: {
    api: () => Promise.resolve({}),
    send: (m: unknown) => sent.push(m),
    sendNow: (m: unknown) => sent.push(m),
    setTheme: () => {},
    get connected() {
      return link.connected;
    },
  },
}));

let shell: unknown;
vi.mock('../host/desktop/bridge', () => ({
  readDesktopShell: () => shell,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let store: typeof import('../state/store');
let menus: typeof import('../commands/menus');
let download: typeof import('../transfers/download');
let dialog: typeof import('../dialog');
let Dialogs: typeof import('../components/Dialogs').Dialogs;

/** Links the page clicked to start downloads. */
const clicked: string[] = [];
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

beforeAll(async () => {
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    clicked.push(this.getAttribute('href') ?? '');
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
  store = await import('../state/store');
  menus = await import('../commands/menus');
  download = await import('../transfers/download');
  dialog = await import('../dialog');
  Dialogs = (await import('../components/Dialogs')).Dialogs;
});

let root: Root | undefined;
beforeEach(() => {
  shell = undefined;
  clicked.length = 0;
  fetches.length = 0;
  sent.length = 0;
  link.connected = true;
  store.useStore.setState({
    viewOnly: false,
    toasts: [],
    machines: {
      local: { id: 'local', label: 'Mac', kind: 'local', session: 'default', enabled: true, status: 'ready', updated_at: 0 },
      gpu: { id: 'gpu', label: 'gpu', kind: 'ssh', session: 'default', enabled: true, status: 'ready', updated_at: 0 },
    },
  } as never);
});
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = '';
  dialog.useDialog.setState({ current: undefined });
});

const labels = (e: MenuEntry[]) => e.map((x) => (x === 'sep' ? '-' : x.label));
const item = (e: MenuEntry[], label: string) => e.find((x): x is MenuItem => x !== 'sep' && x.label === label)!;
const flush = () => act(() => new Promise((r) => setTimeout(r, 0)));
const query = (url: string) => new URL(url, 'http://hub').searchParams.getAll('path');

describe('pane menu', () => {
  it('downloads a path under the pointer and chooses from the directory', async () => {
    const entries = menus.surfaceMenu({ ctx: { m: 'gpu', cwd: '/home/u/proj', home: '/home/u' }, link: { kind: 'path', text: 'a.txt' } });
    expect(labels(entries)).toEqual([
      'Copy',
      '-',
      'Preview a.txt',
      'Open a.txt in VS Code',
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
    // The link carries the id the downloads panel follows it by.
    expect(clicked).toHaveLength(1);
    expect(clicked[0]).toMatch(/^\/api\/m\/gpu\/download\?path=%2Fhome%2Fu%2Fproj%2Fa\.txt&dl=[A-Za-z0-9_-]{22}$/);
  });

  it('makes a path that names nothing a note', async () => {
    const entries = menus.surfaceMenu({ ctx: { m: 'gpu', cwd: '/home/u' }, link: { kind: 'path', text: 'missing.txt' } });
    item(entries, 'Download missing.txt').run!();
    await flush();
    expect(clicked).toEqual([]);
    expect(store.useStore.getState().toasts.map((x) => x.msg)).toEqual(['Could not download missing.txt: It was not found.']);
  });

  it('has no downloads for the desktop app’s own local machine, and enables them in remote mode', () => {
    shell = { mode: 'local' };
    const local = menus.surfaceMenu({ ctx: { m: 'local', cwd: '/Users/u' }, link: { kind: 'path', text: 'a.txt' } });
    expect(labels(local).filter((l) => l.startsWith('Download'))).toEqual([]);
    const remote = menus.surfaceMenu({ ctx: { m: 'gpu', cwd: '/home/u' } });
    expect(labels(remote)).toEqual(['Copy', '-', 'Copy Directory', '-', 'Download files…']);
    // In remote Hub mode, the remote Hub's `local` machine is remote to this desktop.
    shell = { mode: 'remote' };
    expect(labels(menus.surfaceMenu({ ctx: { m: 'local', cwd: '/Users/u' } }))).toContain('Download files…');
  });
});

describe('download chooser', () => {
  const render = async (dir: string) => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root!.render(createElement(Dialogs)));
    let done = false;
    act(() => void dialog.downloadDialog('gpu', dir).then(() => (done = true)));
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
    const { host, closed } = await render('/home/u/proj');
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
    expect(clicked.map(query)).toEqual([['/home/u/proj/src', '/home/u/proj/a.txt']]);
    await flush();
    expect(closed()).toBe(true);
  });

  it('enters directories, goes up and selects all', async () => {
    const { host } = await render('/home/u/proj');
    act(() => host.querySelector<HTMLButtonElement>('button.download-name')!.click());
    await flush();
    const crumbs = () => [...host.querySelectorAll('.path-bar-crumb')].map((b) => b.getAttribute('data-path'));
    expect(crumbs().at(-1)).toBe('/home/u/proj/src');
    expect(rows(host)).toEqual(['main.go5 B']);
    // Up, from the bar and from the list's key (⌘↑ on macOS, Alt+↑ elsewhere).
    act(() => host.querySelector<HTMLButtonElement>('[data-path-up]')!.click());
    await flush();
    expect(crumbs().at(-1)).toBe('/home/u/proj');
    const mac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
    act(
      () =>
        void host
          .querySelector('.download-list')!
          .dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, ...(mac ? { metaKey: true } : { altKey: true }) })),
    );
    await flush();
    expect(crumbs().at(-1)).toBe('/home/u');
    act(() => host.querySelector<HTMLInputElement>('.download-list [data-select-all]')!.click());
    act(() => button(host, 'Download').click());
    expect(clicked.map(query)).toEqual([['/home/u/proj']]);
  });

  it('checks a range with Shift and filters the entries by name, keeping what the filter hides checked', async () => {
    const { host, closed } = await render('/home/u/proj');
    check(host, 'src');
    check(host, 'b.png', { shiftKey: true });
    expect(count(host)).toBe('3 selected');
    // A plain click on a checked row unchecks it alone.
    check(host, 'a.txt');
    expect(count(host)).toBe('2 selected');
    const filter = host.querySelector<HTMLInputElement>('.download-filter')!;
    const type = (v: string) =>
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(filter, v);
        filter.dispatchEvent(new Event('input', { bubbles: true }));
      });
    type('png');
    expect(rows(host)).toEqual(['b.png10 B']);
    expect(host.querySelector('.download-row mark')?.textContent).toBe('png');
    // What the filter hides stays checked, and the foot says so.
    expect(count(host)).toBe(t('download.selectedHidden', { n: 2, hidden: 1 }));
    type('zzz');
    expect(host.querySelector('.download-list [data-collection-rows]')?.textContent).toBe('No entry matches the filter.');
    // Escape clears the filter, then closes.
    act(() => void filter.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(rows(host)).toHaveLength(3);
    expect(closed()).toBe(false);
    act(() => button(host, 'Download').click());
    expect(clicked.map(query)).toEqual([['/home/u/proj/src', '/home/u/proj/b.png']]);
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

describe('VS Code explorer', () => {
  it('downloads on the page with the focus only', () => {
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    bridgeDownload('gpu', ['/srv/a', '/srv/b']);
    expect(clicked).toEqual([]);
    focus.mockReturnValue(true);
    bridgeDownload('gpu', ['/srv/a', '/srv/b']);
    expect(clicked.map(query)).toEqual([['/srv/a', '/srv/b']]);
    focus.mockRestore();
  });
});

// The Download buttons of the editor pane (a media file's bar, the note of a
// file it does not open) and of the preview pane went to /file?download=1,
// which the downloads panel never heard of: they start the same followed
// download as the explorer's menu.
describe('editor and preview panes', () => {
  let EditorPane: typeof import('../plugins/files/EditorPane').EditorPane;
  let PreviewPane: typeof import('../components/PreviewPane').PreviewPane;
  beforeAll(async () => {
    EditorPane = (await import('../plugins/files/EditorPane')).EditorPane;
    PreviewPane = (await import('../components/PreviewPane')).PreviewPane;
  });
  beforeEach(() => {
    download.useDownloads.setState({ active: [], history: [], panel: false });
    localStorage.clear();
  });

  const mount = async (el: ReturnType<typeof createElement>) => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => root!.render(el));
    await flush();
    return host;
  };
  const editor = (m: string, path: string) =>
    createElement(EditorPane, { m, pane: 'view:v1', view: { id: 'v1', plugin: 'files', kind: 'editor', path }, focused: true });
  const downloadButton = (host: HTMLElement) =>
    [...host.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.getAttribute('aria-label') === 'Download' || b.textContent?.trim() === 'Download',
    );
  const expectFollowed = (path: string) => {
    expect(clicked).toHaveLength(1);
    expect(query(clicked[0])).toEqual([path]);
    expect(clicked[0]).toMatch(/^\/api\/m\/gpu\/download\?path=[^&]+&dl=[A-Za-z0-9_-]{22}$/);
    const dl = new URL(clicked[0], 'http://hub').searchParams.get('dl');
    expect(sent).toContainEqual({ t: 'download.watch', ids: [dl] });
    expect(download.useDownloads.getState().active.map((x) => [x.id, x.paths])).toEqual([[dl, [path]]]);
  };

  it('the editor’s bar of a media file starts a download the panel follows', async () => {
    const host = await mount(editor('gpu', '/srv/clip.mp4'));
    expect(host.querySelector('a[href*="download=1"]')).toBeNull();
    await act(async () => downloadButton(host)!.click());
    expectFollowed('/srv/clip.mp4');
  });

  it('the preview pane’s toolbar starts a download the panel follows', async () => {
    const host = await mount(createElement(PreviewPane, { m: 'gpu', pane: 'preview:p1', path: '/srv/clip.mp4' }));
    expect(host.querySelector('a[href*="download=1"]')).toBeNull();
    await act(async () => downloadButton(host)!.click());
    expectFollowed('/srv/clip.mp4');
  });

  it('are not offered for the desktop app’s own local machine', async () => {
    shell = { mode: 'local' };
    const host = await mount(editor('local', '/Users/u/clip.mp4'));
    expect(host.querySelector('video')).not.toBeNull();
    expect(downloadButton(host)).toBeUndefined();
  });
});

describe('downloads in the status bar’s transfers', () => {
  let Downloads: typeof import('../plugins/transfers/Downloads');
  let Status: typeof import('../plugins/transfers/Status');
  let Rows: typeof import('../plugins/transfers/rows');
  let Tasks: typeof import('../plugins/transfers/tasks');
  let menuOf: typeof import('../contextMenu');
  let stopTasks: (() => void) | undefined;
  const id = (href: string) => new URL(href, 'http://hub').searchParams.get('dl')!;
  const active = () => download.useDownloads.getState().active;
  const history = () => download.useDownloads.getState().history;
  beforeAll(async () => {
    Downloads = await import('../plugins/transfers/Downloads');
    Status = await import('../plugins/transfers/Status');
    Rows = await import('../plugins/transfers/rows');
    Tasks = await import('../plugins/transfers/tasks');
    menuOf = await import('../contextMenu');
  });
  beforeEach(() => {
    download.useDownloads.setState({ active: [], history: [], panel: false });
    localStorage.clear();
  });
  afterEach(() => {
    vi.useRealTimers();
    act(() => Rows.hideTransfers());
    act(() => stopTasks?.());
    stopTasks = undefined;
  });
  /** The status bar's item in host, its popover open (on the body); the
   * running downloads its tasks. */
  const renderPanel = (host: HTMLElement): Root => {
    stopTasks = Tasks.startTransferTasks();
    const r = createRoot(host);
    act(() => r.render(createElement(Status.TransfersStatusItem)));
    act(() => Rows.showTransfers());
    return r;
  };
  const popover = () => document.body.querySelector<HTMLElement>('.transfers-popover')!;

  it('follows a file from start to end, with its speed', () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(1_000_000);
    download.startDownload('gpu', ['/srv/data.bin']);
    const dl = id(clicked[0]);
    // The hub reports it to this page alone.
    expect(sent).toEqual([{ t: 'download.watch', ids: [dl] }]);
    expect(active()).toMatchObject([{ id: dl, m: 'gpu', machine: 'gpu', name: 'data.bin', status: 'starting', sent: 0 }]);
    expect(Downloads.downloadDetail(active()[0])).toBe('Starting…');

    // Other pages' downloads are not this page's business.
    download.downloadEvent({ id: 'someone-else', state: 'running', sent: 5 });
    download.downloadEvent({ id: dl, state: 'running', sent: 0, total: 4000, name: 'data.bin' });
    vi.setSystemTime(1_002_000);
    download.downloadEvent({ id: dl, state: 'running', sent: 2000, total: 4000, name: 'data.bin' });
    expect(active()[0]).toMatchObject({ status: 'downloading', sent: 2000, size: 4000, speed: 1000 });
    expect(Downloads.downloadDetail(active()[0])).toBe('2.0 KB of 3.9 KB · 1000 B/s · 2 s left');

    vi.setSystemTime(1_004_000);
    download.downloadEvent({ id: dl, state: 'done', sent: 4000, total: 4000, name: 'data.bin' });
    expect(active()).toEqual([]);
    expect(history()).toMatchObject([{ id: dl, status: 'done', sent: 4000, size: 4000, speed: 1000 }]);
    expect(Downloads.downloadDetail(history()[0])).toBe('3.9 KB in 4 s · 1000 B/s');
    // Kept by the browser, without the live parts.
    expect(
      JSON.parse(
        localStorage.getItem(
          [...Array(localStorage.length).keys()].map((k) => localStorage.key(k)!).find((k) => k.endsWith('downloads'))!,
        )!,
      ),
    ).toMatchObject([{ id: dl, paths: ['/srv/data.bin'], status: 'done' }]);
  });

  it('shows an archive without a size, and how a download failed', () => {
    download.startDownload('gpu', ['/srv/a', '/srv/b']);
    const dl = id(clicked[0]);
    expect(active()[0].name).toBe('2 items');
    download.downloadEvent({ id: dl, state: 'running', sent: 0, name: 'srv.zip' });
    download.downloadEvent({ id: dl, state: 'running', sent: 2048, name: 'srv.zip' });
    expect(active()[0]).toMatchObject({ name: 'srv.zip', status: 'downloading', sent: 2048 });
    expect(active()[0].size).toBeUndefined();
    expect(Downloads.downloadDetail(active()[0])).toMatch(/^2\.0 KB · .*\/s$/);
    download.downloadEvent({ id: dl, state: 'failed', sent: 2048, error: 'unavailable' });
    expect(history()[0]).toMatchObject({ status: 'failed', error: 'unavailable' });
    expect(Downloads.downloadDetail(history()[0])).toBe('The machine is not connected');
    expect(store.useStore.getState().toasts.at(-1)?.msg).toBe('Could not download srv.zip: The machine is not connected');
  });

  it('cancels through the hub, waits for a download the browser holds back, and downloads again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    download.startDownload('gpu', ['/srv/a.txt']);
    const dl = id(clicked[0]);
    download.downloadEvent({ id: dl, state: 'running', sent: 10, total: 100 });
    download.cancelDownload(dl);
    expect(sent.at(-1)).toEqual({ t: 'download.cancel', id: dl });
    download.downloadEvent({ id: dl, state: 'cancelled', sent: 10, total: 100 });
    expect(history()[0]).toMatchObject({ id: dl, status: 'cancelled' });

    // No word from the hub: not started yet (the browser holds it back
    // behind other downloads, or blocked it), not a failure; the time
    // while the page is not connected does not count.
    download.startDownload('gpu', ['/srv/b.txt']);
    const b = id(clicked[1]);
    link.connected = false;
    vi.advanceTimersByTime(download.NO_RESPONSE_MS);
    expect(active()).toMatchObject([{ name: 'b.txt', status: 'starting' }]);
    expect(active()[0].waiting).toBeUndefined();
    link.connected = true;
    vi.advanceTimersByTime(download.NO_RESPONSE_MS);
    expect(active()).toMatchObject([{ name: 'b.txt', status: 'starting', waiting: true }]);
    expect(Downloads.downloadDetail(active()[0])).toBe(
      'Not started yet: the browser may be holding it behind other downloads, or blocked it',
    );
    // Once the browser lets it go, it runs like any other.
    download.downloadEvent({ id: b, state: 'running', sent: 1, total: 100 });
    expect(active()[0]).toMatchObject({ status: 'downloading' });
    expect(active()[0].waiting).toBeUndefined();
    // Cancelled while held back, the hub answers at once.
    download.startDownload('gpu', ['/srv/c.txt']);
    const c = id(clicked[2]);
    download.cancelDownload(c);
    download.downloadEvent({ id: c, state: 'cancelled', sent: 0 });
    expect(history()[0]).toMatchObject({ id: c, status: 'cancelled' });

    // Downloading again starts a new download of the same paths.
    download.retryDownload(history()[0]);
    expect(clicked.map(query).at(-1)).toEqual(['/srv/c.txt']);
    expect(id(clicked.at(-1)!)).not.toBe(c);
    expect(active()).toHaveLength(2);
  });

  it('asks again after a reconnect, and ends what the hub no longer knows', () => {
    download.startDownload('gpu', ['/srv/a.txt']);
    download.startDownload('gpu', ['/srv/b.txt']);
    download.startDownload('gpu', ['/srv/c.txt']);
    const [a, b, c] = clicked.map(id);
    download.downloadEvent({ id: a, state: 'running', sent: 10, total: 100 });
    download.downloadEvent({ id: c, state: 'running', sent: 10, total: 100 });
    sent.length = 0;
    download.resyncDownloads();
    expect(sent).toEqual([{ t: 'download.watch', ids: [a, b, c] }]);
    // The final event was lost while away: the hub still knows it.
    download.downloadEvent({ id: a, state: 'done', sent: 100, total: 100 });
    // Not seen yet: still starting.
    download.downloadEvent({ id: b, state: 'unknown' });
    // Seen and forgotten: how it ended is not known.
    download.downloadEvent({ id: c, state: 'unknown' });
    expect(active()).toMatchObject([{ id: b, status: 'starting' }]);
    expect(history()).toMatchObject([
      { id: c, status: 'failed', error: 'lost' },
      { id: a, status: 'done' },
    ]);
    // Cancelling one the hub never saw ends it.
    download.cancelDownload(b);
    download.downloadEvent({ id: b, state: 'unknown' });
    expect(active()).toEqual([]);
    expect(history()[0]).toMatchObject({ id: b, status: 'cancelled' });
  });

  it('in the desktop app shows a finished download in the file manager and opens it, by its id only', async () => {
    const asked: string[][] = [];
    const revealed: string[] = [];
    const opened: string[] = [];
    shell = {
      downloads: {
        saved: async (ids: string[]) => {
          asked.push(ids);
          return ids.map((x) => ({ id: x, path: `/Users/u/Downloads/${x}.txt`, open: true }));
        },
        reveal: async (x: string) => (revealed.push(x), 'shown'),
        open: async (x: string) => (opened.push(x), 'program'),
      },
    };
    download.startDownload('gpu', ['/srv/a.txt']);
    const dl = id(clicked[0]);
    download.downloadEvent({ id: dl, state: 'done', sent: 5, total: 5 });
    const host = document.createElement('div');
    document.body.appendChild(host);
    root = renderPanel(host);
    await flush();
    // Opened, the popover asks the shell where the finished ones are.
    expect(asked.at(-1)).toEqual([dl]);
    act(() => popover().querySelector<HTMLButtonElement>('[data-download-reveal]')!.click());
    await flush();
    expect(revealed).toEqual([dl]);
    // A program is shown, not opened: the page says so.
    act(() => popover().querySelector<HTMLButtonElement>('[data-download-open]')!.click());
    await flush();
    expect(opened).toEqual([dl]);
    expect(store.useStore.getState().toasts.at(-1)?.msg).toBe(t('downloads.programShown'));
    // Its menu: the file here, its source on the machine, the row's own.
    const { closeMenu, useMenu } = await import('../contextMenu');
    act(() => {
      popover()
        .querySelector('.transfer')!
        .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    expect(labels(useMenu.getState().menu!.entries)).toEqual([
      t('downloads.open'),
      Downloads.revealLabel(),
      t('downloads.copySavedPath'),
      '-',
      t('downloads.copySourcePath'),
      '-',
      t('downloads.retry'),
      t('transfers.forget'),
    ]);
    act(() => closeMenu(false));
  });

  it('outside the desktop app offers only the source, and guards Cancel all, Delete and Clear', async () => {
    download.startDownload('gpu', ['/srv/a.txt']);
    download.startDownload('gpu', ['/srv/b.txt']);
    const [a, b] = clicked.map(id);
    const host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root!.render(createElement(Dialogs)));
    const panel = document.createElement('div');
    document.body.appendChild(panel);
    const panelRoot = renderPanel(panel);
    try {
      // Cancel all is held: a click alone cancels nothing; one without a
      // pointer asks (the dialog takes the keyboard, the popover gives way).
      const all = popover().querySelector<HTMLButtonElement>('[data-transfers-cancel-all]')!;
      act(() => {
        all.focus();
        all.click();
      });
      expect(sent.filter((m) => (m as { t: string }).t === 'download.cancel')).toEqual([]);
      const asked = dialog.useDialog.getState().current;
      expect(asked?.kind === 'confirm' && asked.title).toBe(t('transfers.cancelAllTitle'));
      await act(async () => {
        if (asked?.kind === 'confirm') asked.resolve(false);
      });
      expect(sent.filter((m) => (m as { t: string }).t === 'download.cancel')).toEqual([]);
      // Delete on a running one asks first.
      act(() => Rows.showTransfers());
      const row = popover().querySelector<HTMLElement>(`[role="row"][data-sel-id="download:${a}"]`)!;
      act(() => {
        row.focus();
        row.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
      });
      const req = dialog.useDialog.getState().current;
      expect(req?.kind === 'confirm' && req.title).toBe(t('transfers.cancelConfirmTitle'));
      await act(async () => {
        if (req?.kind === 'confirm') req.resolve(true);
      });
      expect(sent.at(-1)).toEqual({ t: 'download.cancel', id: a });
      await act(async () => {
        download.downloadEvent({ id: a, state: 'cancelled', sent: 0 });
        download.downloadEvent({ id: b, state: 'done', sent: 1, total: 1 });
      });
      act(() => Rows.showTransfers());
      // No record of where it went: no Show or Open.
      expect(popover().querySelector('[data-download-reveal]')).toBeNull();
      expect(popover().querySelector('[data-download-open]')).toBeNull();
      // Clear Finished runs at once, with Undo: the empty space's menu.
      act(() => {
        popover()
          .querySelector('[data-collection-rows]')!
          .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      });
      const clear = (menuOf.useMenu.getState().menu?.entries ?? [])
        .filter(menuOf.isItem)
        .find((x) => x.label === t('transfers.clearFinished'))!;
      act(() => menuOf.useMenu.setState({ menu: undefined }));
      act(() => clear.run!());
      expect(history()).toEqual([]);
      const toast = store.useStore.getState().toasts.at(-1)!;
      expect(toast.msg).toBe(t('transfers.cleared'));
      act(() => toast.action!.run());
      await flush();
      expect(history().map((x) => x.id)).toEqual([b, a]);
    } finally {
      act(() => panelRoot.unmount());
    }
  });

  it('shows the downloads as tasks in the popover, summed up by the status item', async () => {
    download.startDownload('gpu', ['/srv/a.txt']);
    download.downloadEvent({ id: id(clicked[0]), state: 'running', sent: 25, total: 100 });
    download.startDownload('gpu', ['/srv/dir']);
    const host = document.createElement('div');
    document.body.appendChild(host);
    root = renderPanel(host);
    // An archive of unknown size leaves out the percentage.
    expect(host.querySelector('[data-transfers-status]')?.textContent).toBe(t('ui.tasks.running', { n: 2 }));
    const tasks = () => [...popover().querySelectorAll<HTMLElement>('.ui-task')];
    expect(tasks().map((x) => x.querySelector('.ui-task-title')?.textContent)).toEqual(['a.txt', 'dir']);
    expect(tasks().filter((x) => x.hasAttribute('data-indeterminate'))).toHaveLength(1);
    expect(tasks()[0].querySelector('.ui-task-fill')?.getAttribute('style')).toContain('width: 25%');
    act(() => tasks()[1].querySelector<HTMLButtonElement>('[data-action="cancel"]')!.click());
    expect(sent.at(-1)).toEqual({ t: 'download.cancel', id: id(clicked[1]) });
  });

  it('keeps interrupted single-file downloads resumable through Electron downloads.resume() and falls back if not resumable', async () => {
    const resumed: string[] = [];
    let resumeResult: 'resumed' | 'not_resumable' = 'resumed';
    shell = {
      downloads: {
        saved: async () => [],
        reveal: async () => 'unknown',
        open: async () => 'unknown',
        resume: async (x: string) => {
          resumed.push(x);
          return resumeResult;
        },
      },
    };
    download.startDownload('gpu', ['/srv/huge.iso']);
    const dl = id(clicked[0]);
    download.downloadEvent({ id: dl, state: 'running', sent: 4000, total: 10_000, name: 'huge.iso' });
    download.downloadEvent({ id: dl, state: 'interrupted', sent: 4000, total: 10_000, name: 'huge.iso', error: 'interrupted' });
    expect(active()).toMatchObject([{ id: dl, status: 'interrupted', sent: 4000, size: 10_000 }]);

    const host = document.createElement('div');
    document.body.appendChild(host);
    root = renderPanel(host);
    const resumeBtn = popover().querySelector<HTMLButtonElement>('[data-download-resume]')!;
    expect(resumeBtn).not.toBeNull();

    // Clicking Resume calls desktop downloads.resume(id) without creating a brand-new <a> download.
    const clickedBefore = clicked.length;
    await act(async () => resumeBtn.click());
    await flush();
    expect(resumed).toEqual([dl]);
    expect(clicked.length).toBe(clickedBefore);
    expect(active()).toMatchObject([{ id: dl, status: 'downloading', sent: 4000 }]);

    // Progress resumes to completion on the same entry.
    act(() => download.downloadEvent({ id: dl, state: 'done', sent: 10_000, total: 10_000, name: 'huge.iso' }));
    expect(active()).toEqual([]);
    expect(history()[0]).toMatchObject({ id: dl, status: 'done', sent: 10_000 });

    // If Electron reports not_resumable, resumeDownload falls back cleanly to starting a fresh download.
    resumeResult = 'not_resumable';
    act(() => {
      download.startDownload('gpu', ['/srv/fallback.iso']);
    });
    const dl2 = id(clicked.at(-1)!);
    act(() => download.downloadEvent({ id: dl2, state: 'interrupted', sent: 1000, total: 5000, name: 'fallback.iso' }));
    await act(async () => {
      await download.resumeDownload(active()[0]);
    });
    expect(resumed).toEqual([dl, dl2]);
    expect(clicked.length).toBe(clickedBefore + 2);
    expect(id(clicked.at(-1)!)).not.toBe(dl2);
  });
});
