// @vitest-environment jsdom
// Downloads tracked by this window, including reconnection, a cancelled
// resume and the shell's record of where Chromium saved the file.

import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { conn } from '@host/connection';
import { host } from '@host/desktop';
import { t } from '@host/i18n';
import * as actions from '@host/transfers';
import { useStore } from '@host/windowState';
import { storage } from '@workspace/client-core/brand';
import { closeMenu, isItem, useMenu } from '@workspace/ui/contextMenu';
import { answerConfirm } from '@test/dialog';
import { readyMachine, settle } from '@test/hub';
import { withDownloadLinks } from './downloadLinks';
import { createDesktopHost, setHostForTest } from '../../../../renderer/src/host';
import { definePlugins, pluginHubEvent } from '../../../../renderer/src/plugin-host/registry';
import { transfersPlugin } from '..';
import * as download from '../download';
import { downloadDetail, revealLabel } from '../Downloads';
import { showTransfers } from '../rows';
import { withTransferPanel } from './panel';

const { clicked, sent, expectFollowed } = withDownloadLinks();
const { mount, item, popover, tasks } = withTransferPanel();
const active = () => download.useDownloads.getState().active;
const history = () => download.useDownloads.getState().history;
const query = (href: string) => new URL(href, location.href).searchParams;
const id = (href: string) => query(href).get('dl')!;
const flush = () => act(settle);

beforeEach(() => {
  useStore.getState().setMachines([readyMachine('gpu')]);
  vi.spyOn(conn, 'sendNow').mockImplementation((msg) => sent.push(msg));
});

afterEach(() => {
  setHostForTest(undefined);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function desktopDownloads() {
  onTestFinished(download.followDownloads());
  const port = host().downloads;
  vi.spyOn(port, 'available', 'get').mockReturnValue(true);
  return port;
}

async function openPanel() {
  await mount();
  // Opening asks the shell for saved paths before the rows can offer their actions.
  await act(async () => showTransfers());
}

describe('downloads in the status bar’s transfers', () => {
  it('follows a file from start to end, with its speed', () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(1_000_000);
    download.startDownload('gpu', ['/srv/data.bin']);
    const dl = id(clicked[0]);
    // The hub reports it to this page alone.
    expect(sent).toEqual([{ t: 'download.watch', ids: [dl] }]);
    expect(active()).toMatchObject([{ id: dl, m: 'gpu', machine: 'gpu', name: 'data.bin', status: 'starting', sent: 0 }]);
    expect(downloadDetail(active()[0])).toBe('Starting…');

    // Other pages' downloads are not this page's business.
    download.downloadEvent({ id: 'someone-else', state: 'running', sent: 5 });
    download.downloadEvent({ id: dl, state: 'running', sent: 0, total: 4000, name: 'data.bin' });
    vi.setSystemTime(1_002_000);
    download.downloadEvent({ id: dl, state: 'running', sent: 2000, total: 4000, name: 'data.bin' });
    expect(active()[0]).toMatchObject({ status: 'downloading', sent: 2000, size: 4000, speed: 1000 });
    expect(downloadDetail(active()[0])).toBe('2.0 KB of 3.9 KB · 1000 B/s · 2 s left');

    vi.setSystemTime(1_004_000);
    download.downloadEvent({ id: dl, state: 'done', sent: 4000, total: 4000, name: 'data.bin' });
    expect(active()).toEqual([]);
    expect(history()).toMatchObject([{ id: dl, status: 'done', sent: 4000, size: 4000, speed: 1000 }]);
    expect(downloadDetail(history()[0])).toBe('3.9 KB in 4 s · 1000 B/s');
    expect(JSON.parse(storage.get('downloads') ?? 'null')).toMatchObject([{ id: dl, paths: ['/srv/data.bin'], status: 'done' }]);
  });

  it('shows an archive without a size, and how a download failed', () => {
    download.startDownload('gpu', ['/srv/a', '/srv/b']);
    const dl = id(clicked[0]);
    expect(active()[0].name).toBe('2 items');
    download.downloadEvent({ id: dl, state: 'running', sent: 0, name: 'srv.zip' });
    download.downloadEvent({ id: dl, state: 'running', sent: 2048, name: 'srv.zip' });
    expect(active()[0]).toMatchObject({ name: 'srv.zip', status: 'downloading', sent: 2048 });
    expect(active()[0].size).toBeUndefined();
    expect(downloadDetail(active()[0])).toMatch(/^2\.0 KB · .*\/s$/);
    download.downloadEvent({ id: dl, state: 'failed', sent: 2048, error: 'unavailable' });
    expect(history()[0]).toMatchObject({ status: 'failed', error: 'unavailable' });
    expect(downloadDetail(history()[0])).toBe('The machine is not connected');
    expect(useStore.getState().toasts.at(-1)?.msg).toBe('Could not download srv.zip: The machine is not connected');
  });

  it('cancels through the hub, waits for a download the browser holds back, and downloads again', () => {
    const connected = vi.spyOn(conn, 'connected', 'get').mockReturnValue(true);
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
    connected.mockReturnValue(false);
    vi.advanceTimersByTime(download.NO_RESPONSE_MS);
    expect(active()).toMatchObject([{ name: 'b.txt', status: 'starting' }]);
    expect(active()[0].waiting).toBeUndefined();
    connected.mockReturnValue(true);
    download.resyncDownloads();
    vi.advanceTimersByTime(download.NO_RESPONSE_MS);
    expect(active()).toMatchObject([{ name: 'b.txt', status: 'starting', waiting: true }]);
    expect(downloadDetail(active()[0])).toBe('Not started yet: the browser may be holding it behind other downloads, or blocked it');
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
    expect(query(clicked.at(-1)!).getAll('path')).toEqual(['/srv/c.txt']);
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
    const port = desktopDownloads();
    const asked = vi
      .spyOn(port, 'saved')
      .mockImplementation(async (ids) => ids.map((id) => ({ id, path: '/Users/u/Downloads/' + id + '.txt', open: true })));
    const revealed = vi.spyOn(port, 'reveal').mockResolvedValue('shown');
    const opened = vi.spyOn(port, 'open').mockResolvedValue('program');
    download.startDownload('gpu', ['/srv/a.txt']);
    const dl = id(clicked[0]);
    download.downloadEvent({ id: dl, state: 'done', sent: 5, total: 5 });
    await openPanel();
    // Opened, the popover asks the shell where the finished ones are.
    expect(asked).toHaveBeenLastCalledWith([dl]);
    await act(async () => popover()!.querySelector<HTMLButtonElement>('[data-download-reveal]')!.click());
    expect(revealed.mock.calls).toEqual([[dl]]);
    // A program is shown, not opened: the page says so.
    await act(async () => popover()!.querySelector<HTMLButtonElement>('[data-download-open]')!.click());
    expect(opened.mock.calls).toEqual([[dl]]);
    expect(useStore.getState().toasts.at(-1)?.msg).toBe(t('downloads.programShown'));
    // Its menu: the file here, its source on the machine, the row's own.
    act(() => {
      popover()!
        .querySelector('.transfer')!
        .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    expect(useMenu.getState().menu!.entries.map((x) => (x === 'sep' ? '-' : x.label))).toEqual([
      t('downloads.open'),
      revealLabel(),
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
    await openPanel();
    // Cancel all is held: a click alone cancels nothing; one without a
    // pointer asks (the dialog takes the keyboard, the popover gives way).
    const all = popover()!.querySelector<HTMLButtonElement>('[data-transfers-cancel-all]')!;
    act(() => {
      all.focus();
      all.click();
    });
    expect(sent).not.toContainEqual(expect.objectContaining({ t: 'download.cancel' }));
    await act(async () => expect((await answerConfirm(false)).title).toBe(t('transfers.cancelAllTitle')));
    expect(sent).not.toContainEqual(expect.objectContaining({ t: 'download.cancel' }));
    // Delete on a running one asks first.
    act(showTransfers);
    const row = popover()!.querySelector<HTMLElement>(`[role="row"][data-sel-id="download:${a}"]`)!;
    act(() => {
      row.focus();
      row.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
    });
    await act(async () => expect((await answerConfirm()).title).toBe(t('transfers.cancelConfirmTitle')));
    expect(sent.at(-1)).toEqual({ t: 'download.cancel', id: a });
    await act(async () => {
      download.downloadEvent({ id: a, state: 'cancelled', sent: 0 });
      download.downloadEvent({ id: b, state: 'done', sent: 1, total: 1 });
    });
    act(showTransfers);
    // No record of where it went: no Show or Open.
    expect(popover()!.querySelector('[data-download-reveal]')).toBeNull();
    expect(popover()!.querySelector('[data-download-open]')).toBeNull();
    // Clear Finished runs at once, with Undo: the empty space's menu.
    act(() => {
      popover()!
        .querySelector('[data-collection-rows]')!
        .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    const clear = (useMenu.getState().menu?.entries ?? []).filter(isItem).find((x) => x.label === t('transfers.clearFinished'))!;
    act(() => closeMenu(false));
    // A transfer that finishes after the menu opened is outside this Clear.
    const later = await act(async () => {
      const id = download.startDownload('gpu', ['/srv/later.txt'])!;
      download.downloadEvent({ id, state: 'done', sent: 1 });
      return id;
    });
    act(() => clear.run!());
    expect(history().map((x) => x.id)).toEqual([later]);
    const toast = useStore.getState().toasts.at(-1)!;
    expect(toast.msg).toBe(t('transfers.cleared'));
    act(() => toast.action!.run());
    await flush();
    expect(history().map((x) => x.id)).toEqual([later, b, a]);
  });

  it('shows the downloads as tasks in the popover, summed up by the status item', async () => {
    download.startDownload('gpu', ['/srv/a.txt']);
    download.downloadEvent({ id: id(clicked[0]), state: 'running', sent: 25, total: 100 });
    download.startDownload('gpu', ['/srv/dir']);
    await openPanel();
    // An archive of unknown size leaves out the percentage.
    expect(item()?.textContent).toBe(t('ui.tasks.running', { n: 2 }));
    expect(tasks().map((x) => x.querySelector('.ui-task-title')?.textContent)).toEqual(['a.txt', 'dir']);
    expect(tasks().filter((x) => x.hasAttribute('data-indeterminate'))).toHaveLength(1);
    expect(tasks()[0].querySelector('.ui-task-fill')?.getAttribute('style')).toContain('transform: scaleX(0.25)');
    act(() => tasks()[1].querySelector<HTMLButtonElement>('[data-action="cancel"]')!.click());
    expect(sent.at(-1)).toEqual({ t: 'download.cancel', id: id(clicked[1]) });
  });

  it('dispatches progress and restores watches only for the active transfers plugin', async () => {
    useStore.getState().setConnected(false);
    definePlugins([transfersPlugin]);
    await flush();
    const dl = actions.startDownload('gpu', ['/srv/a.txt'])!;
    const report = (state: string) => pluginHubEvent('download', { t: 'download', id: dl, state, sent: 7 });
    report('running');
    expect(active()[0]?.sent).toBe(7);
    sent.length = 0;
    useStore.getState().setConnected(true);
    expect(sent).toEqual([{ t: 'download.watch', ids: [dl] }]);
    definePlugins([]);
    expect(actions.startDownload('gpu', ['/srv/retired.txt'])).toBeUndefined();
    expect(clicked).toHaveLength(1);
    useStore.getState().setConnected(false);
    useStore.getState().setConnected(true);
    report('done');
    expect(sent).toHaveLength(1);
    expect(active()).toHaveLength(1);
    definePlugins([transfersPlugin]);
    await flush();
    expect(sent).toHaveLength(2);
    report('done');
    expect(history()[0]?.status).toBe('done');
    useStore.getState().setConnected(false);
    definePlugins([]);
  });

  it('coalesces resume clicks and ignores a fallback after cancellation, completion or another segment', async () => {
    let release!: (s: 'not_resumable') => void;
    const resume = vi.spyOn(desktopDownloads(), 'resume').mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    for (const state of ['cancelled', 'done', 'interrupted'] as const) {
      const dl = download.startDownload('gpu', ['/srv/a.txt'])!;
      download.downloadEvent({ id: dl, state: 'interrupted' });
      const x = active()[0]!;
      const pending = download.resumeDownload(x);
      const duplicate = download.resumeDownload(x);
      expect(resume).toHaveBeenCalledTimes(1);
      if (state === 'cancelled') download.cancelDownload(dl);
      else {
        if (state === 'interrupted') download.downloadEvent({ id: dl, state: 'running' });
        download.downloadEvent({ id: dl, state });
      }
      release('not_resumable');
      await Promise.all([pending, duplicate]);
      if (state === 'interrupted') {
        expect(active()).toMatchObject([{ id: dl, status: state }]);
        download.cancelDownload(dl);
      }
      if (state !== 'done') download.downloadEvent({ id: dl, state: 'unknown' });
      expect(history()[0].error).toBeUndefined();
      expect(history()[0]).toMatchObject({ id: dl, status: state === 'done' ? 'done' : 'cancelled' });
      expect(active()).toEqual([]);
      resume.mockClear();
    }
    expect(clicked).toHaveLength(3);
  });

  it('keeps interrupted single-file downloads resumable through Electron downloads.resume() and falls back if not resumable', async () => {
    const resumed = vi.spyOn(desktopDownloads(), 'resume').mockResolvedValueOnce('resumed').mockResolvedValue('not_resumable');
    download.startDownload('gpu', ['/srv/huge.iso']);
    const dl = id(clicked[0]);
    download.downloadEvent({ id: dl, state: 'running', sent: 4000, total: 10_000, name: 'huge.iso' });
    download.downloadEvent({ id: dl, state: 'interrupted', sent: 4000, total: 10_000, name: 'huge.iso', error: 'interrupted' });
    expect(active()).toMatchObject([{ id: dl, status: 'interrupted', sent: 4000, size: 10_000 }]);

    await openPanel();
    const resumeBtn = popover()!.querySelector<HTMLButtonElement>('[data-download-resume]')!;
    expect(resumeBtn).not.toBeNull();

    // Clicking Resume calls desktop downloads.resume(id) without creating a brand-new <a> download.
    const clickedBefore = clicked.length;
    await act(async () => resumeBtn.click());
    await flush();
    expect(resumed.mock.calls).toEqual([[dl]]);
    expect(clicked.length).toBe(clickedBefore);
    expect(active()).toMatchObject([{ id: dl, status: 'downloading', sent: 4000 }]);

    // Progress resumes to completion on the same entry.
    act(() => download.downloadEvent({ id: dl, state: 'done', sent: 10_000, total: 10_000, name: 'huge.iso' }));
    expect(active()).toEqual([]);
    expect(history()[0]).toMatchObject({ id: dl, status: 'done', sent: 10_000 });

    // If Electron reports not_resumable, resumeDownload falls back cleanly to starting a fresh download.
    act(() => {
      download.startDownload('gpu', ['/srv/fallback.iso']);
    });
    const dl2 = id(clicked.at(-1)!);
    act(() => download.downloadEvent({ id: dl2, state: 'interrupted', sent: 1000, total: 5000, name: 'fallback.iso' }));
    await act(async () => {
      await download.resumeDownload(active()[0]);
    });
    expect(resumed.mock.calls).toEqual([[dl], [dl2]]);
    expect(clicked.length).toBe(clickedBefore + 2);
    expect(id(clicked.at(-1)!)).not.toBe(dl2);

    // If the target machine is replaced with a different host while interrupted, resumeDownload fails closed.
    act(() => {
      download.startDownload('gpu', ['/srv/replaced.iso']);
    });
    const dl3 = id(clicked.at(-1)!);
    act(() => download.downloadEvent({ id: dl3, state: 'interrupted', sent: 1000, total: 5000, name: 'replaced.iso' }));
    useStore.getState().setMachines([readyMachine('gpu', { target: 'different-host' })]);
    const clickedBeforeReplace = clicked.length;
    await act(async () => {
      await download.resumeDownload(active().find((x) => x.id === dl3)!);
    });
    expect(resumed.mock.calls).toEqual([[dl], [dl2]]);
    expect(clicked.length).toBe(clickedBeforeReplace);
    expect(history()[0]).toMatchObject({ id: dl3, status: 'failed', error: 'unavailable' });
  });

  it('checks a path with HEAD before starting a download, and toasts when it is missing', async () => {
    const fetches: Array<{ url: string; method: string }> = [];
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
      fetches.push({ url, method: init?.method ?? 'GET' });
      const u = new URL(url, 'http://hub');
      const missing = u.searchParams.getAll('path').some((p) => p.includes('missing'));
      return Promise.resolve(new Response(null, missing ? { status: 404, headers: { 'X-Error-Code': 'not_found' } } : { status: 200 }));
    });
    try {
      await download.downloadPath('gpu', '/home/u/proj/a.txt');
      expect(fetches).toEqual([{ url: '/api/m/gpu/download?path=%2Fhome%2Fu%2Fproj%2Fa.txt', method: 'HEAD' }]);
      expectFollowed('gpu', '/home/u/proj/a.txt');

      clicked.length = 0;
      const beforeToasts = useStore.getState().toasts.length;
      await download.downloadPath('gpu', '/home/u/missing.txt');
      expect(clicked).toEqual([]);
      expect(useStore.getState().toasts).toHaveLength(beforeToasts + 1);
      expect(useStore.getState().toasts.at(-1)?.msg).toBe('Could not download missing.txt: It was not found.');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    { mode: 'local' as const, m: 'local', expected: false },
    { mode: 'local' as const, m: 'gpu', expected: true },
    { mode: 'remote' as const, m: 'local', expected: true },
  ])('canDownload($m) is $expected in desktop $mode mode', ({ mode, m, expected }) => {
    useStore.getState().setMachines([readyMachine('local', { kind: 'local', label: 'Mac' }), readyMachine('gpu')]);
    setHostForTest(createDesktopHost({ mode }));
    expect(download.canDownload(m)).toBe(expected);
  });
});
