// @vitest-environment jsdom
//
// Uploads of pasted and dropped files and the status bar's transfers:
// progress and speed while a file goes, cancelling a running or waiting
// upload, falling back to the upload directory, the history this browser
// keeps, and the status item (always there; what runs, has just finished
// or failed unseen, else its icon alone) with its popover of every transfer.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { FakeUpload } from '../../../__tests__/fakeUpload';

vi.mock('../../../lib/conn', () => ({ conn: { setTheme: () => {} } }));
vi.stubGlobal('fetch', FakeUpload.fetch);

import { useStore } from '../../../state/store';
import { actions } from '../../../actions';
import {
  cancelAllUploads,
  cancelUpload,
  canResumeUpload,
  clearUploadHistory,
  forgetUpload,
  HISTORY_MAX,
  resumeUpload,
  uploadFiles,
  uploadPasted,
  useTransfers,
} from '../../../transfers/transfers';
import { setLocale, t } from '../../../i18n';
import { detail } from '../Transfers';
import { RECENT_MS, TRANSFERS_STATUS, TransfersStatusItem, watchShowRequests } from '../Status';
import { hideTransfers, useTransfersPopover } from '../rows';
import { startTransferTasks } from '../tasks';
import { SHOW_TRANSFERS, transfersPlugin } from '..';
import { isItem, useMenu } from '../../../contextMenu';
import { tooltipText } from '../../../__tests__/tooltipText';
import { duration } from '../../../ui/time';

const file = (name: string, size: number) => new File([new Uint8Array(size)], name);
const active = () => useTransfers.getState().active;
const history = () => useTransfers.getState().history;
const stored = () => JSON.parse(localStorage.getItem('veldr.uploads') ?? 'null');
const toasts = () => useStore.getState().toasts.map((t) => t.msg);
const ok = (path: string): [number, unknown] => [200, { name: path.split('/').pop(), size: 1, path }];

beforeEach(() => {
  FakeUpload.reset();
  localStorage.clear();
  useTransfers.setState({ active: [], history: [], panel: false });
  useStore.setState({
    toasts: [],
    machines: {
      ws2: { id: 'ws2', label: 'gpu box', kind: 'ssh', session: 'default', enabled: true, status: 'ready', info: { home: '/home/u' } },
    },
  } as never);
});
afterEach(() => vi.useRealTimers());

describe('an upload', () => {
  it('shows its progress and speed; a cancelled one stops and the next goes on', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 0 });
    const done = uploadFiles('ws2', [file('big.bin', 10_000_000), file('notes.txt', 10)], '/home/u/proj');
    expect(FakeUpload.requests.map((r) => r.url)).toEqual(['/api/m/ws2/upload?name=big.bin&dir=%2Fhome%2Fu%2Fproj']);
    expect(active().map((x) => [x.name, x.status, x.machine])).toEqual([
      ['big.bin', 'uploading', 'gpu box'],
      ['notes.txt', 'queued', 'gpu box'],
    ]);

    const big = FakeUpload.requests[0];
    vi.setSystemTime(1000);
    await big.progress(2_000_000);
    vi.setSystemTime(2000);
    await big.progress(4_000_000);
    expect(active()[0]).toMatchObject({ sent: 4_000_000, speed: 2_000_000 });
    expect(detail(active()[0])).toBe('3.8 MB of 9.5 MB · 1.9 MB/s · 3 s left');
    // The speed is measured over the last seconds only.
    vi.setSystemTime(10_000);
    await big.progress(4_500_000);
    vi.setSystemTime(11_000);
    await big.progress(5_500_000);
    expect(active()[0].speed).toBeCloseTo(1_500_000 / 9, 0);

    cancelUpload(active()[0].id);
    expect(big.aborted).toBe(true);
    await vi.waitFor(() => expect(FakeUpload.requests).toHaveLength(2));
    const notes = FakeUpload.requests[1];
    await notes.sent();
    expect(active()).toMatchObject([{ name: 'notes.txt', status: 'finishing' }]);
    // The agent is writing the file now: too late to cancel.
    cancelUpload(active()[0].id);
    expect(notes.aborted).toBe(false);
    // (waitFor moved the fake clock along.)
    vi.setSystemTime(active()[0].started! + 1000);
    notes.respond(...ok('/home/u/proj/notes.txt'));

    expect(await done).toEqual([undefined, '/home/u/proj/notes.txt']);
    expect(active()).toEqual([]);
    expect(history().map((x) => [x.name, x.status, x.path])).toEqual([
      ['notes.txt', 'done', '/home/u/proj/notes.txt'],
      ['big.bin', 'cancelled', undefined],
    ]);
    expect(detail(history()[0])).toBe('10 B in 1 s · 10 B/s');
    expect(stored()).toHaveLength(2);
    expect(toasts()).toEqual([]);
  });

  it('cancelled while waiting is never sent', async () => {
    const done = uploadFiles('ws2', [file('a.png', 1), file('b.png', 1), file('c.png', 1)]);
    cancelUpload(active()[1].id);
    expect(history()).toMatchObject([{ name: 'b.png', status: 'cancelled' }]);
    FakeUpload.requests[0].respond(...ok('/up/a.png'));
    await vi.waitFor(() => expect(FakeUpload.requests).toHaveLength(2));
    FakeUpload.requests[1].respond(...ok('/up/c.png'));
    expect(await done).toEqual(['/up/a.png', undefined, '/up/c.png']);
    expect(FakeUpload.requests.map((r) => new URL(r.url, 'http://x').searchParams.get('name'))).toEqual(['a.png', 'c.png']);
  });

  it('goes to the upload directory when the directory refuses it; a lost connection fails it', async () => {
    const done = uploadFiles('ws2', [file('a.png', 1)], '/readonly');
    FakeUpload.requests[0].respond(403, { error: 'denied', message: 'agent fs.write: open /readonly/.tmp: permission denied' });
    await vi.waitFor(() => expect(FakeUpload.requests).toHaveLength(2));
    expect(FakeUpload.requests[1].url).toBe('/api/m/ws2/upload?name=a.png');
    expect(active()[0].dir).toBeUndefined();
    FakeUpload.requests[1].fail();
    expect(await done).toEqual([undefined]);
    expect(FakeUpload.requests).toHaveLength(2);
    expect(history()).toMatchObject([{ status: 'failed', error: 'The connection to the Hub was lost.' }]);
    expect(toasts()).toEqual([
      'Could not save into /readonly: Permission denied. Uploading to the upload folder instead.',
      'Upload failed: The connection to the Hub was lost.',
    ]);
  });

  it('says a failure by its code in the user’s language, the hub’s English only for a code without a text', async () => {
    setLocale('zh-CN');
    try {
      // A pasted image refused by the user's access (kernel/fail.ts forbidden).
      const pasted = uploadPasted('ws2', [new File([new Uint8Array(1)], '', { type: 'image/png' })]);
      FakeUpload.requests[0].respond(403, { error: 'forbidden', message: 'not allowed' });
      expect(await pasted).toBeUndefined();
      // A code without a text of its own is named in the generic one, with
      // the hub's message, the only account of it there is; what the
      // system said (the detail) comes after a code's text.
      const other = uploadFiles('ws2', [file('b.txt', 1)]);
      FakeUpload.requests[1].respond(500, { error: 'no_such_code', message: 'internal detail' });
      await other;
      // An answer that is not the hub's JSON: its status.
      const proxy = uploadFiles('ws2', [file('c.txt', 1)]);
      FakeUpload.requests[2].respond(502, 'Bad Gateway');
      await proxy;
      expect(toasts()).toEqual([
        '上传失败：你的权限不允许这样做。',
        '上传失败：意外错误（no_such_code）。——internal detail',
        '上传失败：意外错误（http_502）。',
      ]);
      expect(history().map((x) => x.error)).toEqual([
        '意外错误（http_502）。',
        '意外错误（no_such_code）。——internal detail',
        '你的权限不允许这样做。',
      ]);
    } finally {
      setLocale('en');
    }
  });
});

describe('durations', () => {
  it('read as seconds, minutes and hours', () => {
    expect([400, 1000, 59_400, 61_000, 3_725_000].map(duration)).toEqual(['under 1 s', '1 s', '59 s', '1 min 1 s', '1 h 2 min']);
  });
});

describe('the upload history', () => {
  it(`keeps the last ${HISTORY_MAX} in this browser`, async () => {
    FakeUpload.reply = (url) => ok('/up/' + new URL(url, 'http://x').searchParams.get('name'));
    await uploadFiles(
      'ws2',
      Array.from({ length: HISTORY_MAX + 5 }, (_, k) => file(`f${k}.txt`, 1)),
    );
    expect(history()).toHaveLength(HISTORY_MAX);
    expect(history()[0].name).toBe(`f${HISTORY_MAX + 4}.txt`);
    expect(stored()).toHaveLength(HISTORY_MAX);

    // Another tab of this browser finished one meanwhile: opening shows it.
    localStorage.setItem('veldr.uploads', JSON.stringify([{ ...history()[0], id: 'other', name: 'there.txt' }, { bogus: true }]));
    useTransfers.getState().setPanel(true);
    expect(history().map((x) => x.name)).toEqual(['there.txt']);

    forgetUpload('other');
    expect(history()).toEqual([]);
    expect(stored()).toEqual([]);
  });

  it('can be cleared', () => {
    useTransfers.setState({
      history: [{ id: 'x', m: 'ws2', machine: 'gpu box', name: 'x', size: 1, sent: 1, speed: 0, status: 'done', ended: 1 }],
    });
    clearUploadHistory();
    expect(history()).toEqual([]);
    expect(stored()).toEqual([]);
  });
});

describe('the status bar’s transfers', () => {
  let host: HTMLDivElement;
  let root: Root;
  let stop: () => void;
  beforeEach(async () => {
    useTransfersPopover.setState({ open: false, seenAt: Date.now() });
    stop = startTransferTasks();
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root.render(createElement(TransfersStatusItem)));
  });
  afterEach(async () => {
    act(() => hideTransfers());
    await act(async () => root.unmount());
    host.remove();
    stop();
    useMenu.setState({ menu: undefined });
  });
  const item = () => host.querySelector<HTMLButtonElement>('[data-transfers-status]');
  const popover = () => document.body.querySelector<HTMLElement>('.transfers-popover');
  const tasks = () => [...document.body.querySelectorAll<HTMLElement>('.transfers-popover .ui-task')];
  const rows = () => Array.from(document.body.querySelectorAll('.transfers-popover .transfer')).map((r) => r.textContent);
  /** The item with nothing to say: its icon, named for the list it opens. */
  const expectIdle = () => {
    expect(item()!.textContent).toBe('');
    expect(item()!.dataset.idle).toBe('');
    expect(item()!.dataset.tone).toBeUndefined();
    expect(item()!.getAttribute('aria-label')).toBe(t('transfers.panel'));
  };
  const press = (label: string) => act(async () => popover()!.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click());
  const entry = (id: string, status: string, ended = 1) => ({
    id,
    m: 'ws2',
    machine: 'gpu box',
    name: id,
    size: 1,
    sent: 1,
    speed: 0,
    status,
    ended,
  });

  it('sums the running uploads, and lists each in its popover: running ones as tasks, finished ones with their buttons', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_000_000 });
    // Nothing runs, nothing just ended: its icon alone, still the way to the list.
    expectIdle();
    let done!: Promise<unknown>;
    await act(async () => {
      done = uploadFiles('ws2', [file('a.bin', 100), file('b.bin', 100)], '/home/u/proj');
    });
    await act(async () => FakeUpload.requests[0].progress(50));
    // The item says only the sum: two running, a quarter done; each one in its hint.
    expect(item()!.textContent).toBe(t('ui.tasks.percent', { n: 2, percent: 25 }));
    expect(item()!.getAttribute('aria-label')).toBe(t('transfers.statusLabel', { state: t('ui.tasks.percent', { n: 2, percent: 25 }) }));
    expect(tooltipText(item()!)).toContain('a.bin');

    // A press opens the popover: each running one is its task (share, how
    // much, where, Cancel), with no Move to Background.
    await act(async () => item()!.click());
    expect(item()!.getAttribute('aria-expanded')).toBe('true');
    expect(popover()!.getAttribute('aria-label')).toBe(t('transfers.panel'));
    expect(tasks().map((x) => x.querySelector('.ui-task-title')?.textContent)).toEqual(['a.bin', 'b.bin']);
    expect(tasks()[0].querySelector('.ui-task-percent')?.textContent).toBe('50%');
    expect(tasks()[0].querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('50');
    expect(tasks()[0].querySelector('[data-detail]')?.textContent).toBe('50 B of 100 B');
    expect(tasks()[1].textContent).toContain('gpu box · Waiting');
    expect(popover()!.querySelector('[data-action="background"]')).toBeNull();
    // Cancel All is there while several can be cancelled.
    expect(popover()!.querySelector('[data-transfers-cancel-all]')?.textContent).toBe('Cancel all');

    await act(async () => tasks()[0].querySelector<HTMLButtonElement>('[data-action="cancel"]')!.click());
    expect(FakeUpload.requests[0].aborted).toBe(true);
    await vi.waitFor(() => expect(FakeUpload.requests).toHaveLength(2));
    vi.setSystemTime(active()[0].started! + 1000);
    await act(async () => FakeUpload.requests[1].respond(...ok('/home/u/proj/b.bin')));
    await act(async () => void (await done));
    expect(tasks()).toEqual([]);
    expect(rows()[0]).toMatch(/^b\.bingpu box · ~\/proj\/b\.bin100 B in 1 s · 100 B\/s/);
    expect(rows()[1]).toMatch(/^a\.bingpu box · ~\/projCancelled/);
    // Open: its preview, and the popover gives way to it.
    const preview = vi.spyOn(actions, 'openPreview').mockResolvedValue();
    await press('Preview');
    expect(preview).toHaveBeenCalledWith('ws2', '/home/u/proj/b.bin');
    preview.mockRestore();
    expect(useTransfersPopover.getState().open).toBe(false);
    // Seen: its icon alone, though they ended only now.
    expectIdle();

    await act(async () => useTransfersPopover.setState({ open: true }));
    await act(async () => popover()!.querySelectorAll<HTMLButtonElement>('button[aria-label="Remove from the list"]')[1].click());
    expect(history().map((x) => x.name)).toEqual(['b.bin']);
    // Clear Finished is the popover's (its head and its empty space), at once, with Undo.
    await act(async () => popover()!.querySelector<HTMLButtonElement>('[data-transfers-clear]')!.click());
    expect(rows()).toEqual([]);
    expect(popover()!.textContent).toContain(t('transfers.empty'));
    const toast = useStore.getState().toasts.at(-1)!;
    expect(toast.msg).toBe(t('transfers.cleared'));
    await act(async () => toast.action!.run());
    expect(history().map((x) => x.name)).toEqual(['b.bin']);
  });

  it('says a transfer finished for a while, and a failure until the popover was opened', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: 5_000_000 });
    act(() => useTransfersPopover.setState({ seenAt: Date.now() - 1 }));
    await act(async () => useTransfers.setState({ history: [entry('x', 'done', Date.now())] as never }));
    expect(item()!.textContent).toBe(t('transfers.done', { n: 1 }));
    expect(item()!.dataset.tone).toBe('done');
    await act(async () => void vi.advanceTimersByTime(RECENT_MS + 10));
    expectIdle();

    // A failure stays until it is seen.
    await act(async () => useTransfers.setState({ history: [entry('y', 'failed', Date.now()), entry('x', 'done', 1)] as never }));
    expect(item()!.textContent).toBe(t('ui.tasks.failed', { n: 1 }));
    expect(item()!.dataset.tone).toBe('error');
    await act(async () => void vi.advanceTimersByTime(RECENT_MS * 4));
    expect(item()!.textContent).toBe(t('ui.tasks.failed', { n: 1 }));
    await act(async () => item()!.click());
    expect(popover()).not.toBeNull();
    await act(async () => item()!.click());
    expectIdle();
  });

  it('moves between transfers with the keyboard and removes them with Delete', async () => {
    await act(async () => {
      useTransfers.setState({ history: [entry('x', 'done', 3), entry('y', 'failed', 2), entry('z', 'cancelled', 1)] as never });
      useTransfersPopover.setState({ open: true });
    });
    const items = () => [...document.body.querySelectorAll<HTMLElement>('.transfers-popover .transfers-rows [role="row"]')];
    // One stop of the Tab key; the buttons are reached with the arrows.
    expect(items().map((r) => r.tabIndex)).toEqual([0, -1, -1]);
    act(() => items()[0].focus());
    const key = (k: string) =>
      act(
        async () => void document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })),
      );
    await key('ArrowDown');
    expect(document.activeElement).toBe(items()[1]);
    await key('ArrowRight');
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Remove from the list');
    await key('ArrowLeft');
    expect(document.activeElement).toBe(items()[1]);
    await key('End');
    expect(document.activeElement).toBe(items()[2]);
    await key('Home');
    await key('Delete');
    expect(history().map((x) => x.id)).toEqual(['y', 'z']);
    // The empty space's menu: Clear Finished.
    await act(async () =>
      popover()!
        .querySelector('[data-collection-rows]')!
        .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })),
    );
    expect((useMenu.getState().menu?.entries ?? []).filter(isItem).map((x) => x.label)).toEqual([t('transfers.clearFinished')]);
  });

  it('opens when a list is asked to show and from its command, the item shown again if it was hidden', async () => {
    const off = watchShowRequests([useTransfers as never]);
    try {
      act(() => useStore.getState().setStatusWidgetVisible(TRANSFERS_STATUS, false));
      await act(async () => useTransfers.getState().setPanel(true));
      expect(useTransfersPopover.getState().open).toBe(true);
      expect(useStore.getState().hiddenStatusWidgets).not.toContain(TRANSFERS_STATUS);
      // The request is taken: the next one shows it again.
      expect(useTransfers.getState().panel).toBe(false);
      // Nothing to list: it says so.
      expect(popover()!.textContent).toContain(t('transfers.empty'));
      act(() => hideTransfers());
      await act(async () => transfersPlugin.commands![SHOW_TRANSFERS]!.run());
      expect(useTransfersPopover.getState().open).toBe(true);
    } finally {
      off();
    }
  });

  it('cancels every running and waiting upload at once', async () => {
    let done!: Promise<unknown>;
    await act(async () => {
      done = uploadFiles('ws2', [file('a', 1), file('b', 1), file('c', 1)]);
    });
    await act(async () => cancelAllUploads());
    expect(await done).toEqual([undefined, undefined, undefined]);
    expect(FakeUpload.requests).toHaveLength(1);
    expect(history().map((x) => x.status)).toEqual(['cancelled', 'cancelled', 'cancelled']);
  });

  it('resumes a failed upload with file.slice(offset) after querying the lease, and explicit cancel aborts the remote lease', async () => {
    const f = new File(['0123456789abcdefghij'], 'big-resume.bin', { lastModified: 1_700_000_000_000 });
    let firstDone!: Promise<unknown>;
    await act(async () => {
      firstDone = uploadFiles('ws2', [f], '/home/u/proj');
    });
    const req1 = FakeUpload.requests[0]!;
    const uploadId = req1.headers.get('X-Upload-Id');
    expect(uploadId).toBeTruthy();

    // Simulate network drop before progress tick (lands immediately in failed history with Resume retained).
    FakeUpload.leases.set(uploadId!, { offset: 10, totalBytes: 20, leaseExpiresAt: Date.now() + 60_000 });
    await act(async () => req1.fail());
    await act(async () => void (await firstDone));
    const failed = history().find((x) => x.name === 'big-resume.bin')!;
    expect(failed.status).toBe('failed');
    expect(canResumeUpload(failed.id)).toBe(true);

    // Manual resume queries GET /uploads/:uploadId -> gets offset 10 -> slices last 10 bytes and completes!
    const req1Fp = req1.headers.get('X-Upload-Fingerprint');
    expect(req1Fp).toBeTruthy();
    let resumedDone!: Promise<unknown>;
    await act(async () => {
      resumedDone = resumeUpload(failed.id);
      await vi.waitFor(() => expect(FakeUpload.requests.at(-1)?.url).toContain('offset=10'));
    });
    const resumeReq = FakeUpload.requests.at(-1)!;
    expect(resumeReq.url).toContain(`uploadId=${encodeURIComponent(uploadId!)}`);
    expect(resumeReq.headers.get('X-Upload-Fingerprint')).toBe(req1Fp);
    await act(async () => resumeReq.sent());
    expect(resumeReq.pulled).toBe(10);
    await act(async () => {
      resumeReq.respond(...ok('/home/u/proj/big-resume.bin'));
      expect(await resumedDone).toBe('/home/u/proj/big-resume.bin');
    });
    expect(history()[0]).toMatchObject({ name: 'big-resume.bin', status: 'done', path: '/home/u/proj/big-resume.bin' });

    // Explicit cancel destroys the remote lease via DELETE /uploads/:uploadId.
    let cancelDone!: Promise<unknown>;
    await act(async () => {
      cancelDone = uploadFiles('ws2', [file('drop.bin', 50)], '/home/u/proj');
    });
    const cancelReq = FakeUpload.requests.at(-1)!;
    const cancelUploadId = cancelReq.headers.get('X-Upload-Id')!;
    await act(async () => cancelUpload(active()[0].id));
    await act(async () => void (await cancelDone));
    expect(FakeUpload.abortedLeases).toContain(cancelUploadId);
  });

  it('detects in-place file modification on resume, preserves offset on transient lease-query 503, and never falls back to uploadDir on retryable/no_space errors', async () => {
    // 1) In-place file modification detected even after an immediate disconnect before hash settles.
    let currentBytes = new TextEncoder().encode('AAAAAAAAAAAAAAAAAAAA');
    const mutableFile = new File([currentBytes], 'mutating.bin', { lastModified: 1_700_000_000_000 });
    mutableFile.slice = ((start = 0, end = currentBytes.length) => new Blob([currentBytes.subarray(start, end)])) as File['slice'];

    let firstDone!: Promise<unknown>;
    await act(async () => {
      firstDone = uploadFiles('ws2', [mutableFile], '/home/u/proj');
    });
    const req1 = FakeUpload.requests.at(-1)!;
    const origId = req1.headers.get('X-Upload-Id')!;
    FakeUpload.leases.set(origId, { offset: 10, totalBytes: 20, leaseExpiresAt: Date.now() + 60_000 });
    await act(async () => req1.fail());
    await act(async () => void (await firstDone));

    // Mutate the file contents in place (same size & mtime) before manual resume.
    currentBytes = new TextEncoder().encode('BBBBBBBBBBBBBBBBBBBB');
    const failedMod = history().find((x) => x.name === 'mutating.bin')!;
    expect(canResumeUpload(failedMod.id)).toBe(true);
    let modResume!: Promise<unknown>;
    await act(async () => {
      modResume = resumeUpload(failedMod.id);
      await vi.waitFor(() => expect(FakeUpload.requests.length).toBeGreaterThan(1));
    });
    const reqMod = FakeUpload.requests.at(-1)!;
    expect(FakeUpload.abortedLeases).toContain(origId);
    expect(reqMod.headers.get('X-Upload-Id')).not.toBe(origId);
    expect(reqMod.url).not.toContain('offset=');
    await act(async () => reqMod.sent());
    expect(reqMod.pulled).toBe(20);
    await act(async () => {
      reqMod.respond(...ok('/home/u/proj/mutating.bin'));
      expect(await modResume).toBe('/home/u/proj/mutating.bin');
    });

    // 2) Transient 503 on GET /uploads/:uploadId keeps the upload resumable without resetting to offset=0.
    const f2 = new File(['0123456789abcdefghij'], 'lease503.bin', { lastModified: 1_700_000_000_000 });
    let run2!: Promise<unknown>;
    await act(async () => {
      run2 = uploadFiles('ws2', [f2], '/home/u/proj');
    });
    const req2 = FakeUpload.requests.at(-1)!;
    const id2 = req2.headers.get('X-Upload-Id')!;
    FakeUpload.leases.set(id2, { offset: 10, totalBytes: 20, leaseExpiresAt: Date.now() + 60_000 });
    await act(async () => req2.fail());
    await act(async () => void (await run2));
    const failed2 = history().find((x) => x.name === 'lease503.bin')!;
    const reqCountBefore503 = FakeUpload.requests.length;

    FakeUpload.leaseQueryReply = () => Response.json({ error: 'http_503', message: 'unavailable' }, { status: 503 });
    await act(async () => {
      expect(await resumeUpload(failed2.id)).toBeUndefined();
    });
    expect(FakeUpload.requests.length).toBe(reqCountBefore503); // never POSTed from offset 0!
    expect(canResumeUpload(failed2.id)).toBe(true);

    // Once GET /uploads/:uploadId recovers, manual resume proceeds from offset 10.
    FakeUpload.leaseQueryReply = undefined;
    let run2Ok!: Promise<unknown>;
    await act(async () => {
      run2Ok = resumeUpload(failed2.id);
      await vi.waitFor(() => expect(FakeUpload.requests.length).toBe(reqCountBefore503 + 1));
    });
    const req2Res = FakeUpload.requests.at(-1)!;
    expect(req2Res.url).toContain('offset=10');
    await act(async () => req2Res.sent());
    expect(req2Res.pulled).toBe(10);
    await act(async () => {
      req2Res.respond(...ok('/home/u/proj/lease503.bin'));
      expect(await run2Ok).toBe('/home/u/proj/lease503.bin');
    });

    // 3) Retryable (503/offline) and no_space errors at offset=0 do NOT fall back to uploadDir;
    //    legitimate directory refusal (403 denied) falls back with a fresh uploadId.
    const countBeforeNoSpace = FakeUpload.requests.length;
    let runNoSpace!: Promise<unknown>;
    await act(async () => {
      runNoSpace = uploadFiles('ws2', [file('full.bin', 10)], '/home/u/proj');
    });
    await act(async () => FakeUpload.requests.at(-1)!.respond(507, { error: 'no_space', message: 'disk full' }));
    await act(async () => void (await runNoSpace));
    expect(FakeUpload.requests.length).toBe(countBeforeNoSpace + 1); // no fallback request!

    const countBeforeDenied = FakeUpload.requests.length;
    let runDenied!: Promise<unknown>;
    await act(async () => {
      runDenied = uploadFiles('ws2', [file('ro.bin', 10)], '/readonly');
    });
    const deniedReq1 = FakeUpload.requests.at(-1)!;
    const deniedId1 = deniedReq1.headers.get('X-Upload-Id')!;
    await act(async () => deniedReq1.respond(403, { error: 'denied', message: 'permission denied' }));
    await vi.waitFor(() => expect(FakeUpload.requests.length).toBe(countBeforeDenied + 2));
    const fallbackReq = FakeUpload.requests.at(-1)!;
    expect(fallbackReq.url).not.toContain('dir=');
    expect(fallbackReq.headers.get('X-Upload-Id')).not.toBe(deniedId1);
    expect(FakeUpload.abortedLeases).toContain(deniedId1);
    await act(async () => {
      fallbackReq.respond(...ok('/home/u/.veldr/uploads/ro.bin'));
      expect(await runDenied).toEqual(['/home/u/.veldr/uploads/ro.bin']);
    });
  });
});
