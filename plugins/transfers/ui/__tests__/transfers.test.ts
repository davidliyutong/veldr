// @vitest-environment jsdom
//
// Uploads of pasted and dropped files and the status bar's transfers:
// progress and speed while a file goes, cancelling a running or waiting
// upload, falling back to the upload directory, the history this browser
// keeps, and the status item (always there; what runs, has just finished
// or failed unseen, else its icon alone) with its popover of every transfer.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import {
  fingerprintUploadBody,
  remoteFile,
  remoteFingerprint,
  syncUploadFingerprint,
  UploadCancelled,
  UploadDisconnected,
} from '@host/files';
import { FakeUpload } from '@test/upload';
import { answerConfirm } from '@test/dialog';
import { readyMachine } from '@test/hub';
import { storage } from '@workspace/client-core/brand';

vi.stubGlobal('fetch', FakeUpload.fetch);

import { useStore } from '../../../../renderer/src/state/store';
import { actions } from '../../../../renderer/src/actions';
import {
  cancelUpload,
  canResumeUpload,
  clearUploadHistory,
  forgetUpload,
  HISTORY_MAX,
  resumeUpload,
  restoreUploadHistory,
  uploadCancellation,
  uploadFiles,
  uploadPasted,
  uploadPlaced,
  useTransfers,
} from '../uploads';
import { setLocale, t } from '../../../../renderer/src/i18n';
import { detail } from '../Transfers';
import { RECENT_MS, TRANSFERS_STATUS, watchShowRequests } from '../Status';
import { hideTransfers, useTransfersPopover } from '../rows';
import { withTransferPanel } from './panel';
import { SHOW_TRANSFERS, transfersPlugin } from '..';
import { isItem, useMenu } from '@workspace/ui/contextMenu';
import { tooltipText } from '@workspace/ui/testing';
import { duration } from '@workspace/ui/time';

const file = (name: string, size: number) => new File([new Uint8Array(size)], name);
const active = () => useTransfers.getState().active;
const history = () => useTransfers.getState().history;
const stored = () => JSON.parse(storage.get('uploads') ?? 'null');
const toasts = () => useStore.getState().toasts.map((t) => t.msg);
const ok = (path: string): [number, unknown] => [200, { name: path.split('/').pop(), size: 1, path }];

beforeEach(() => {
  FakeUpload.reset();
  localStorage.clear();
  useTransfers.setState({ active: [], history: [], panel: false });
  useStore.setState({
    toasts: [],
    machines: { ws2: readyMachine('ws2', { label: 'gpu box' }) },
  });
});
afterEach(() => {
  vi.useRealTimers();
  localStorage.clear();
  clearUploadHistory();
});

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
    expect(FakeUpload.abortedLeases).toContain(big.headers.get('X-Upload-Id'));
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

  it.each(['succeeds', 'fails'] as const)('goes to the upload directory when the directory refuses it, and %s there', async (outcome) => {
    const done = uploadFiles('ws2', [file('a.png', 1)], '/readonly');
    const lease = FakeUpload.requests[0].headers.get('X-Upload-Id');
    FakeUpload.requests[0].respond(403, { error: 'denied', message: 'agent fs.write: open /readonly/.tmp: permission denied' });
    await vi.waitFor(() => expect(FakeUpload.requests).toHaveLength(2));
    expect(FakeUpload.requests[1].url).toBe('/api/m/ws2/upload?name=a.png');
    expect(FakeUpload.abortedLeases).toContain(lease);
    expect(FakeUpload.requests[1].headers.get('X-Upload-Id')).not.toBe(lease);
    expect(active()[0].dir).toBeUndefined();
    const fallbackToast = 'Could not save into /readonly: Permission denied. Uploading to the upload folder instead.';
    if (outcome === 'succeeds') {
      FakeUpload.requests[1].respond(...ok('/home/u/uploads/a.png'));
      expect(await done).toEqual(['/home/u/uploads/a.png']);
      expect(FakeUpload.requests).toHaveLength(2);
      expect(history()[0]).toMatchObject({ status: 'done', path: '/home/u/uploads/a.png' });
      expect(toasts()).toEqual([fallbackToast]);
    } else {
      FakeUpload.requests[1].fail();
      expect(await done).toEqual([undefined]);
      expect(FakeUpload.requests).toHaveLength(2);
      expect(history()).toMatchObject([{ status: 'failed', error: 'The connection to the Hub was lost.' }]);
      expect(toasts()).toEqual([fallbackToast, 'Upload failed: The connection to the Hub was lost.']);
      expect(useStore.getState().toasts.map((x) => x.kind)).toEqual(['error', 'error']);
    }
  });

  it('says a failure by its code in the user’s language, the hub’s English only for a code without a text', async () => {
    setLocale('zh-CN');
    try {
      // The selected destination is a protected Hub path.
      const pasted = uploadPasted('ws2', [new File([new Uint8Array(1)], '', { type: 'image/png' })]);
      FakeUpload.requests[0].respond(403, { error: 'protected_hub_file' });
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
        '上传失败：此文件或文件夹受 Hub 保护。',
        '上传失败：意外错误（no_such_code）。——internal detail',
        '上传失败：意外错误（http_502）。',
      ]);
      expect(history().map((x) => x.error)).toEqual([
        '意外错误（http_502）。',
        '意外错误（no_such_code）。——internal detail',
        '此文件或文件夹受 Hub 保护。',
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
  async function interrupted(name: string) {
    const pending = uploadFiles('ws2', [file(name, 5)]);
    const request = FakeUpload.requests.at(-1)!;
    const lease = request.headers.get('X-Upload-Id')!;
    request.fail();
    await pending;
    return { entry: history()[0]!, lease };
  }

  it.each(['committed', 'uncertain', 'expired'] as const)('reconciles a lost receipt without repeating the POST (%s)', async (state) => {
    const { entry } = await interrupted('lost.bin');
    FakeUpload.leaseQueryReply = (uploadId) =>
      state === 'expired'
        ? new Response(null, { status: 404 })
        : Response.json({
            uploadId,
            offset: 5,
            totalBytes: 5,
            leaseExpiresAt: Date.now() + 60000,
            commit: state === 'committed' ? { state, path: '/up/lost-1.bin' } : { state: 'unknown' },
          });
    const path = await resumeUpload(entry.id);
    expect(path).toBe(state === 'committed' ? '/up/lost-1.bin' : undefined);
    expect(history()[0].status).toBe(state === 'committed' ? 'done' : 'failed');
    expect(FakeUpload.requests).toHaveLength(1);
  });

  it(`keeps the last ${HISTORY_MAX} in this browser`, async () => {
    const first = await interrupted('first.bin');
    FakeUpload.reply = (url) => ok('/up/' + new URL(url, 'http://x').searchParams.get('name'));
    await uploadFiles(
      'ws2',
      Array.from({ length: HISTORY_MAX + 5 }, (_, k) => file(`f${k}.txt`, 1)),
    );
    expect(history()).toHaveLength(HISTORY_MAX);
    expect(history()[0].name).toBe(`f${HISTORY_MAX + 4}.txt`);
    expect(stored()).toHaveLength(HISTORY_MAX);
    expect(FakeUpload.abortedLeases).toEqual([first.lease]);

    // Another tab of this browser finished one meanwhile: opening shows it.
    storage.set('uploads', JSON.stringify([{ ...history()[0], id: 'other', name: 'there.txt' }]));
    useTransfers.getState().setPanel(true);
    expect(history().map((x) => x.name)).toEqual(['there.txt']);

    forgetUpload('other');
    expect(history()).toEqual([]);
    expect(stored()).toEqual([]);
  });

  it('releases a failed upload when another window replaces its history and never saves lease handles', async () => {
    const { entry: failed, lease } = await interrupted('offline.bin');
    expect(canResumeUpload(failed.id)).toBe(true);
    expect(stored()[0]).not.toHaveProperty('uploadId');
    expect(stored()[0]).not.toHaveProperty('resumable');
    storage.set('uploads', JSON.stringify([{ ...failed, id: 'other', uploadId: 'legacy', resumable: true }]));
    useTransfers.getState().setPanel(true);
    expect(canResumeUpload(failed.id)).toBe(false);
    expect(FakeUpload.abortedLeases).toContain(lease);
    expect(history()[0]).not.toHaveProperty('uploadId');
    expect(history()[0]).not.toHaveProperty('resumable');
  });

  it('keeps live retries through damaged or conflicting snapshots and honors explicit removal', async () => {
    const first = await interrupted('first.bin');
    const other = { ...first.entry, id: 'other' };
    for (const raw of [
      '{',
      '{"version":2}',
      JSON.stringify([other, other]),
      JSON.stringify(Array.from({ length: HISTORY_MAX + 1 }, (_, i) => ({ ...other, id: String(i) }))),
      JSON.stringify([{ ...first.entry, m: 'another' }]),
      JSON.stringify([other, { bogus: true }]),
    ]) {
      storage.set('uploads', raw);
      useTransfers.getState().setPanel(true);
      expect(history()).toEqual([first.entry]);
      expect(canResumeUpload(first.entry.id)).toBe(true);
    }
    const raw = storage.get('uploads');
    const second = await interrupted('second.bin');
    expect(FakeUpload.abortedLeases).toEqual([]);
    forgetUpload(first.entry.id);
    useTransfers.getState().refreshHistory();
    expect(history()).toEqual([second.entry]);
    expect(FakeUpload.abortedLeases).toEqual([first.lease]);
    clearUploadHistory();
    expect(history()).toEqual([]);
    expect(FakeUpload.abortedLeases).toEqual([first.lease, second.lease]);
    expect(storage.get('uploads')).toBe(raw);
  });

  it('merges unwritten retries and removals with later work from another window', async () => {
    const first = await interrupted('first.bin');
    const previous = storage.get('uploads');
    const blocked = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('', 'SecurityError');
    });
    const second = await interrupted('second.bin').finally(() => blocked.mockRestore());
    expect(storage.get('uploads')).toBe(previous);
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('', 'QuotaExceededError');
    });
    try {
      useTransfers.getState().refreshHistory();
      const third = await interrupted('third.bin');
      forgetUpload(first.entry.id);
      useTransfers.getState().setPanel(true);
      expect(history()).toEqual([third.entry, second.entry]);
      expect(storage.get('uploads')).toBe(previous);
      expect(FakeUpload.abortedLeases).toEqual([first.lease]);
    } finally {
      full.mockRestore();
    }
    const other = { ...first.entry, id: 'other' };
    storage.set('uploads', JSON.stringify([other, first.entry]));
    useTransfers.getState().refreshHistory();
    expect(history().map((x) => x.name)).toEqual(['third.bin', 'second.bin', 'first.bin']);
    expect(history().at(-1)?.id).toBe(other.id);
    expect(stored()).toEqual(history());
    FakeUpload.leases.set(second.lease, { offset: 0, totalBytes: 5, leaseExpiresAt: Date.now() + 60000 });
    FakeUpload.reply = () => ok('/up/second.bin');
    expect(await resumeUpload(second.entry.id)).toBe('/up/second.bin');
    expect(FakeUpload.abortedLeases).toEqual([first.lease]);
  });

  it('keeps earlier failures when a later file resumes without sending successful files twice', async () => {
    const sent: number[] = [];
    let disconnected = true;
    const result = await uploadPlaced('ws2', [
      {
        name: 'folder',
        dir: '/dest',
        path: '/dest/folder',
        files: ['missing', 'ok', 'partial', 'last'].map((name) => ({ name, size: 1 })),
        async send(index, options) {
          sent.push(index);
          if (index === 2 && disconnected)
            FakeUpload.leases.set(options.uploadId!, { offset: 0, totalBytes: 1, leaseExpiresAt: Date.now() + 60000 });
          if (index === 0) throw new Error('missing source');
          if (index === 2 && disconnected) throw new UploadDisconnected();
          return '/dest/folder/' + index;
        },
      },
    ]);
    expect(result).toEqual([undefined]);
    const id = history()[0]!.id;
    expect(canResumeUpload(id)).toBe(true);
    disconnected = false;
    expect(await resumeUpload(id)).toBeUndefined();
    expect(sent).toEqual([0, 1, 2, 2, 3]);
    expect(history()[0]).toMatchObject({
      id,
      status: 'failed',
      error: t('transfers.someFailed', { n: 1, total: 4, name: 'missing', error: 'missing source' }),
    });
    expect(canResumeUpload(id)).toBe(false);
  });

  it('retries a partially failed folder across multiple interruptions without resending completed files, and restarts a same-length modified file', async () => {
    let bBytes = new Uint8Array(20).fill(0x41);
    const aFile = file('a.bin', 10);
    const bFile = new File([bBytes], 'b.bin', { lastModified: 1_700_000_000_000 });
    bFile.slice = (start, end) => new Blob([bBytes.subarray(start, end)]);
    const cFile = file('c.bin', 15);
    const calls: Array<{ index: number; offset?: number; uploadId?: string }> = [];
    let bFail = true;
    let cFail = true;

    const first = await uploadPlaced('ws2', [
      {
        name: 'bundle',
        dir: '/dest',
        path: '/dest/bundle',
        files: [aFile, bFile, cFile],
        async send(index, o) {
          calls.push({ index, offset: o.offset, uploadId: o.uploadId });
          if (index === 0) return '/dest/bundle/a.bin';
          if (index === 1 && bFail) {
            o.onProgress?.(8);
            FakeUpload.leases.set(o.uploadId!, { offset: 8, totalBytes: 20, leaseExpiresAt: Date.now() + 60_000 });
            throw new UploadDisconnected();
          }
          if (index === 2 && cFail) {
            o.onProgress?.(5);
            FakeUpload.leases.set(o.uploadId!, { offset: 5, totalBytes: 15, leaseExpiresAt: Date.now() + 60_000 });
            throw new UploadDisconnected();
          }
          return `/dest/bundle/${index}`;
        },
      },
    ]);
    expect(first).toEqual([undefined]);
    const id = history()[0]!.id;
    const oldBLease = calls[1]!.uploadId!;
    expect(canResumeUpload(id)).toBe(true);

    // Modify b.bin with the exact same length and lastModified before Retry 1.
    bBytes = new Uint8Array(20).fill(0x42);
    bFail = false;
    expect(await resumeUpload(id)).toBeUndefined();
    expect(canResumeUpload(id)).toBe(true);
    expect(FakeUpload.abortedLeases).toContain(oldBLease);
    expect(calls[2]).toMatchObject({ index: 1, offset: 0 });
    expect(calls[2]!.uploadId).not.toBe(oldBLease);
    expect(calls[3]).toMatchObject({ index: 2, offset: 0 });

    // Retry 2 resumes c.bin from offset 5 without resending a.bin or b.bin.
    cFail = false;
    expect(await resumeUpload(id)).toBe('/dest/bundle');
    expect(calls.map((c) => [c.index, c.offset])).toEqual([
      [0, 0],
      [1, 0],
      [1, 0],
      [2, 0],
      [2, 5],
    ]);
    expect(history()[0]).toMatchObject({ id, status: 'done', path: '/dest/bundle', sent: 45, size: 45 });
    expect(canResumeUpload(id)).toBe(false);
  });

  it('keeps the requested directory on disk exhaustion', async () => {
    const pending = uploadFiles('ws2', [file('full.bin', 10)], '/home/u/proj');
    FakeUpload.requests[0].respond(507, { error: 'no_space', message: 'disk full' });
    expect(await pending).toEqual([undefined]);
    expect(FakeUpload.requests).toHaveLength(1);
  });

  it.each(['unchanged', 'modified'])('resumes an interrupted file with %s contents', async (state) => {
    // Disconnect before hashing settles, then change bytes without changing size or mtime.
    let bytes = new Uint8Array(20);
    const f = new File([bytes], 'resume.bin');
    f.slice = (start, end) => new Blob([bytes.subarray(start, end)]);
    const path = '/home/u/proj/resume.bin';
    const first = uploadFiles('ws2', [f], '/home/u/proj');
    const cancelPrevious = uploadCancellation(active()[0])!;
    const request = FakeUpload.requests[0];
    const lease = request.headers.get('X-Upload-Id')!;
    expect(lease).toBeTruthy();
    FakeUpload.leases.set(lease, { offset: 10, totalBytes: 20, leaseExpiresAt: Date.now() + 60_000 });
    request.fail();
    await first;
    const { id, status } = history()[0];
    expect(status).toBe('failed');
    expect(canResumeUpload(id)).toBe(true);
    if (state === 'modified') bytes = new Uint8Array(20).fill(1);
    else {
      FakeUpload.leaseQueryReply = () => Response.json({ error: 'http_503', message: 'unavailable' }, { status: 503 });
      expect(await resumeUpload(id)).toBeUndefined();
      expect(FakeUpload.requests).toHaveLength(1);
      expect(canResumeUpload(id)).toBe(true);
      FakeUpload.leaseQueryReply = undefined;
    }
    const resumed = resumeUpload(id);
    await vi.waitFor(() => expect(FakeUpload.requests).toHaveLength(2));
    const next = FakeUpload.requests[1];
    cancelPrevious();
    expect(next.aborted).toBe(false);
    if (state === 'modified') {
      expect(FakeUpload.abortedLeases).toContain(lease);
      expect(next.headers.get('X-Upload-Id')).not.toBe(lease);
      expect(next.url).not.toContain('offset=');
    } else {
      expect(next.url).toContain('offset=10');
      expect(next.url).toContain('uploadId=' + encodeURIComponent(lease));
      const fingerprint = request.headers.get('X-Upload-Fingerprint');
      expect(fingerprint).toBeTruthy();
      expect(next.headers.get('X-Upload-Fingerprint')).toBe(fingerprint);
    }
    await next.sent();
    expect(next.pulled).toBe(state === 'modified' ? 20 : 10);
    next.respond(...ok(path));
    expect(await resumed).toBe(path);
    expect(history()[0]).toMatchObject({ id, status: 'done', path });
  });

  it('undoes Clear behind newer rows without resurrecting a discarded lease', async () => {
    const first = await interrupted('first.bin');
    const previous = history();
    const unseen = { ...first.entry, id: 'other' };
    storage.set('uploads', JSON.stringify([unseen, first.entry]));
    clearUploadHistory();
    expect(stored()).toEqual([unseen]);
    const second = await interrupted('second.bin');
    restoreUploadHistory(previous);
    expect(history()).toEqual([second.entry, unseen, first.entry]);
    expect(canResumeUpload(first.entry.id)).toBe(false);
    expect(canResumeUpload(second.entry.id)).toBe(true);
    expect(FakeUpload.abortedLeases).toEqual([first.lease]);
  });
});

describe('the status bar’s transfers', () => {
  const { mount, item, popover, tasks } = withTransferPanel();
  beforeEach(mount);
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

  it('cancels the running and waiting uploads shown when asked, preserving later work', async () => {
    let done!: Promise<unknown>;
    await act(async () => {
      done = uploadFiles('ws2', [file('a', 1), file('b', 1), file('c', 1)]);
    });
    await act(async () => item()!.click());
    await act(async () => popover()!.querySelector<HTMLButtonElement>('[data-transfers-cancel-all]')!.click());
    let late!: Promise<unknown>;
    await act(async () => {
      late = uploadFiles('ws2', [file('later', 1)]);
      await answerConfirm();
    });
    expect(await done).toEqual([undefined, undefined, undefined]);
    expect(FakeUpload.requests.map((r) => r.aborted)).toEqual([true, false]);
    expect(history().map((x) => x.status)).toEqual(['cancelled', 'cancelled', 'cancelled']);
    await act(async () => FakeUpload.requests[1].respond(...ok('/up/later')));
    expect(await late).toEqual(['/up/later']);
  });
});

describe('a folder as one upload', () => {
  it('finishes a folder with its directory path and a single file with its send result', async () => {
    const files = [file('a', 10), file('b', 20), file('c', 30)];
    const folder = await uploadPlaced('ws2', [
      {
        name: 'dir',
        dir: '/r',
        files,
        path: '/r/dir',
        send: async (k) => `/r/dir/${files[k].name}`,
      },
    ]);
    expect(folder).toEqual(['/r/dir']);
    expect(history()[0]).toMatchObject({ name: 'dir', status: 'done', size: 60, path: '/r/dir' });

    const single = await uploadPlaced('ws2', [
      {
        name: 'solo.txt',
        dir: '/r',
        files: [file('solo.txt', 5)],
        send: async () => '/r/solo-1.txt',
      },
    ]);
    expect(single).toEqual(['/r/solo-1.txt']);
    expect(history()[0]).toMatchObject({ name: 'solo.txt', status: 'done', size: 5, path: '/r/solo-1.txt' });
  });

  it('adds up its files, fails once its files went, and stops when cancelled', async () => {
    FakeUpload.reply = undefined;
    const files = [file('a', 10), file('b', 20), file('c', 30)];
    const sent: number[] = [];
    let fail = 1;
    const done = uploadPlaced('ws2', [
      {
        name: 'dir',
        dir: '/r',
        files,
        path: '/r/dir',
        send: async (k, o) => {
          sent.push(k);
          o.onProgress?.(files[k].size / 2);
          if (k === fail) throw new Error('nope');
          return `/r/dir/${files[k].name}`;
        },
      },
    ]);
    await done;
    expect(sent).toEqual([0, 1, 2]);
    const x = useTransfers.getState().history[0];
    expect(x).toMatchObject({ name: 'dir', status: 'failed', size: 60, sent: 40 });
    expect(x.error).toBe(t('transfers.someFailed', { n: 1, total: 3, name: 'b', error: 'nope' }));

    // Cancelled: the files after it are not sent.
    sent.length = 0;
    fail = -1;
    let id = '';
    let secondStarted!: () => void;
    const readyToCancel = new Promise<void>((resolve) => {
      secondStarted = resolve;
    });
    const second = uploadPlaced('ws2', [
      {
        name: 'dir2',
        dir: '/r',
        files,
        send: (k, o) =>
          new Promise((resolve, reject) => {
            sent.push(k);
            id = useTransfers.getState().active[0].id;
            o.signal?.addEventListener('abort', () => reject(new UploadCancelled()));
            if (k === 0) resolve('/r/dir2/a');
            else if (k === 1) secondStarted();
          }),
      },
    ]);
    await readyToCancel;
    cancelUpload(id);
    await second;
    expect(sent).toEqual([0, 1]);
    expect(useTransfers.getState().history[0]).toMatchObject({ name: 'dir2', status: 'cancelled' });
  });
});

describe('another machine’s files', () => {
  it('copies it on the hub with its upload id and source fingerprint', async () => {
    const copies: Array<Record<string, unknown>> = [];
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (!url.endsWith('/copy-from')) throw new Error(`unexpected fetch ${url}`);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      copies.push(body);
      const stat = { name: body.name, size: 5, path: `${body.dir}/${body.name}` };
      return new Response(`${JSON.stringify({ t: 'done', stat })}\n`, { headers: { 'Content-Type': 'application/x-ndjson' } });
    });
    try {
      expect(await uploadFiles('ws2', [remoteFile('gpu', '/data/notes.md', 5, 'notes.md', 1700000000000)], '/home/u/proj')).toEqual([
        '/home/u/proj/notes.md',
      ]);
      expect(copies).toEqual([
        expect.objectContaining({
          from: 'gpu',
          path: '/data/notes.md',
          dir: '/home/u/proj',
          uploadId: expect.any(String),
          sourceFingerprint: 'remote:gpu:/data/notes.md:5:1700000000000',
        }),
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  it('gives each file of a placed upload its upload id and source fingerprint', async () => {
    const seen: Array<{ uploadId?: string; sourceFingerprint?: string }> = [];
    const files = [remoteFile('gpu', '/data/run/a.csv', 2), remoteFile('gpu', '/data/run/b.png', 3)];
    expect(
      await uploadPlaced('ws2', [
        {
          name: 'run',
          dir: '/r',
          path: '/r/run',
          files,
          send: async (k, o) => {
            seen.push({ uploadId: o.uploadId, sourceFingerprint: o.sourceFingerprint });
            return `/r/run/${files[k].name}`;
          },
        },
      ]),
    ).toEqual(['/r/run']);
    expect(seen).toEqual([
      { uploadId: expect.any(String), sourceFingerprint: 'remote:gpu:/data/run/a.csv:2' },
      { uploadId: expect.any(String), sourceFingerprint: 'remote:gpu:/data/run/b.png:3' },
    ]);
  });

  it('unifies remote file fingerprinting even when path is omitted', async () => {
    const nameless = {
      name: 'clip.png',
      size: 12,
      type: 'image/png',
      machine: 'gpu',
      mtime: 1700000000000,
      open: async () => new Blob([new Uint8Array(12)]),
    };
    expect(remoteFingerprint(nameless)).toBe('remote:gpu:clip.png:12:1700000000000');
    expect(syncUploadFingerprint(nameless)).toBe(remoteFingerprint(nameless));
    expect(await fingerprintUploadBody(nameless)).toBe(remoteFingerprint(nameless));
  });

  it('restarts from byte 0 instead of splicing when page-relayed remote resume lacks direct copy-from', async () => {
    let opened = 0;
    const remote = {
      name: 'legacy.bin',
      size: 10,
      type: '',
      machine: 'gpu',
      path: '/data/legacy.bin',
      open: async () => {
        opened++;
        return new Blob([new Uint8Array(10).fill(0x41)]);
      },
    };
    const requests: Array<{ url: string; offset: string | null; uploadId: string | null }> = [];
    let attempt = 0;
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/copy-from')) return new Response('Not Found', { status: 404, headers: { 'Content-Type': 'text/plain' } });
      if (init?.method === 'GET' && url.includes('/uploads/')) {
        const id = decodeURIComponent(url.split('/uploads/')[1]!);
        return Response.json({ uploadId: id, offset: 5, totalBytes: 10, leaseExpiresAt: Date.now() + 60_000 });
      }
      if (init?.method === 'DELETE' && url.includes('/uploads/')) return Response.json({ removed: true });
      const headers = new Headers(init?.headers);
      requests.push({ url, offset: headers.get('X-Upload-Offset'), uploadId: headers.get('X-Upload-Id') });
      attempt++;
      if (attempt === 1) throw new TypeError('network lost');
      return Response.json({ name: 'legacy.bin', size: 10, path: '/dest/legacy.bin' });
    });
    try {
      expect(await uploadFiles('ws2', [remote], '/dest')).toEqual([undefined]);
      const id = history()[0]!.id;
      expect(canResumeUpload(id)).toBe(true);
      expect(opened).toBe(1);
      // Resume queries offset=5 -> /copy-from 404 -> streamBody fails closed with upload_mismatch -> restarts from byte 0.
      expect(await resumeUpload(id)).toBe('/dest/legacy.bin');
      expect(opened).toBe(2);
      expect(requests).toHaveLength(2);
      expect(requests[1]!.offset).toBeNull();
      expect(requests[1]!.uploadId).not.toBe(requests[0]!.uploadId);
    } finally {
      spy.mockRestore();
    }
  });

  it('allows resume after reconnect to the same machine, but drops resume when destination or source machine is replaced', async () => {
    const gpu = readyMachine('gpu', { label: 'gpu', target: 'host-gpu-1' });
    const dst = readyMachine('ws2', { label: 'gpu box', target: 'host-dst-1' });
    useStore.getState().setMachines([dst, gpu]);

    // 1. Same destination disconnects and reconnects -> resume still allowed.
    const first = uploadFiles('ws2', [file('a.bin', 8)], '/dest');
    const firstReq = FakeUpload.requests[0]!;
    firstReq.fail();
    await first;
    const id1 = history()[0]!.id;
    expect(canResumeUpload(id1)).toBe(true);
    useStore.getState().setMachines([{ ...dst, status: 'connecting' }, gpu]);
    useStore.getState().setMachines([dst, gpu]);
    expect(canResumeUpload(id1)).toBe(true);

    // 2. Destination replaced with a different host reusing ID 'ws2' -> resume invalidated without DELETE to new host.
    FakeUpload.abortedLeases.length = 0;
    const replacedDst = readyMachine('ws2', { label: 'gpu box', target: 'host-dst-2' });
    useStore.getState().setMachines([replacedDst, gpu]);
    expect(canResumeUpload(id1)).toBe(false);
    expect(await resumeUpload(id1)).toBeUndefined();
    expect(FakeUpload.abortedLeases).toEqual([]);
    expect(FakeUpload.requests).toHaveLength(1);

    // 3. Cross-machine copy whose source machine 'gpu' is replaced -> resume invalidated.
    const remote = remoteFile('gpu', '/data/model.bin', 10);
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input).endsWith('/copy-from')) throw new TypeError('disconnected');
      return new Response('{}');
    });
    try {
      expect(await uploadFiles('ws2', [remote], '/dest')).toEqual([undefined]);
      const id2 = history()[0]!.id;
      expect(canResumeUpload(id2)).toBe(true);
      useStore.getState().setMachines([replacedDst, readyMachine('gpu', { label: 'gpu', target: 'host-gpu-2' })]);
      expect(canResumeUpload(id2)).toBe(false);
      expect(await resumeUpload(id2)).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  it('cancels queued uploads when the destination or source machine is replaced before they start', async () => {
    const dst = readyMachine('ws2', { label: 'gpu box', target: 'host-dst-1' });
    const gpu = readyMachine('gpu', { label: 'gpu', target: 'host-gpu-1' });
    useStore.getState().setMachines([dst, gpu]);

    const done = uploadFiles('ws2', [file('a.bin', 4), file('b.bin', 4)], '/dest');
    expect(FakeUpload.requests).toHaveLength(1);
    expect(active().map((x) => [x.name, x.status])).toEqual([
      ['a.bin', 'uploading'],
      ['b.bin', 'queued'],
    ]);

    // Replace destination machine 'ws2' while a.bin is still in flight.
    const replacedDst = readyMachine('ws2', { label: 'gpu box', target: 'host-dst-2' });
    useStore.getState().setMachines([replacedDst, gpu]);
    FakeUpload.reply = (url) => ok('/dest/' + new URL(url, 'http://x').searchParams.get('name'));
    try {
      FakeUpload.requests[0]!.respond(...ok('/dest/a.bin'));
      expect(await done).toEqual(['/dest/a.bin', undefined]);
    } finally {
      FakeUpload.reply = undefined;
    }
    expect(FakeUpload.requests).toHaveLength(1);
    expect(active()).toEqual([]);
    expect(
      history()
        .slice(0, 2)
        .map((x) => [x.name, x.status]),
    ).toEqual([
      ['b.bin', 'cancelled'],
      ['a.bin', 'done'],
    ]);

    // Placed uploads queued behind an in-flight item bind source & destination at enqueue time.
    const sent: string[] = [];
    let releaseFirst!: () => void;
    const firstDone = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const placed = uploadPlaced('ws2', [
      {
        name: 'first',
        dir: '/dest',
        files: [file('first.txt', 2)],
        async send() {
          sent.push('first');
          await firstDone;
          return '/dest/first.txt';
        },
      },
      {
        name: 'second',
        dir: '/dest',
        files: [remoteFile('gpu', '/data/second.txt', 3)],
        async send() {
          sent.push('second');
          return '/dest/second.txt';
        },
      },
    ]);
    // Replace source machine 'gpu' while 'first' is in flight.
    useStore.getState().setMachines([replacedDst, readyMachine('gpu', { label: 'gpu', target: 'host-gpu-2' })]);
    releaseFirst();

    expect(await placed).toEqual(['/dest/first.txt', undefined]);
    expect(sent).toEqual(['first']);
    expect(
      history()
        .slice(0, 2)
        .map((x) => [x.name, x.status]),
    ).toEqual([
      ['second', 'cancelled'],
      ['first', 'done'],
    ]);

    // Cancelling an in-flight upload after machine replacement does not send DELETE to the new host.
    FakeUpload.abortedLeases.length = 0;
    const inflight = uploadFiles('ws2', [file('c.bin', 4)], '/dest');
    const cId = active()[0]!.id;
    useStore.getState().setMachines([readyMachine('ws2', { label: 'gpu box', target: 'host-dst-3' })]);
    cancelUpload(cId);
    expect(await inflight).toEqual([undefined]);
    expect(FakeUpload.abortedLeases).toEqual([]);
    expect(history()[0]).toMatchObject({ name: 'c.bin', status: 'cancelled' });
  });
});
