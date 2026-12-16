import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createIpcRouter, type IpcEventLike, type IpcMainLike } from './ipcContract';
import {
  downloadIdOf,
  DownloadRecords,
  fileDownloadsHost,
  isProgramName,
  MAX_RECORDS,
  type DownloadRecord,
  type DownloadsHost,
} from './downloads';

const ORIGIN = 'https://app.example.localhost';
const REMOTE = 'https://h1.hub.example.localhost';
const ID = 'AbCdEfGhIjKlMnOpQrStUv';
const ID2 = 'ZyXwVuTsRqPoNmLkJiHgFe';

/** A download item that finishes when told, with optional resume support. */
function item(url: string, savePath: string, opts: { resumable?: boolean } = {}) {
  const events = new EventEmitter();
  let canResume = opts.resumable ?? false;
  let resumed = 0;
  const it = Object.assign(events, {
    getURL: () => url,
    getSavePath: () => savePath,
    canResume: () => canResume,
    resume: () => {
      resumed++;
    },
  });
  return {
    it,
    update: (state: 'progressing' | 'interrupted') => events.emit('updated', {}, state),
    finish: (state: 'completed' | 'cancelled' | 'interrupted') => events.emit('done', {}, state),
    setResumable: (v: boolean) => {
      canResume = v;
    },
    get resumed() {
      return resumed;
    },
    get followed() {
      return events.listenerCount('done') > 0;
    },
  };
}

/** A host over a set of files (path → executable), recording what it showed and opened. */
function fakeHost(files: Record<string, boolean>) {
  const shown: string[] = [];
  const opened: string[] = [];
  let rows: DownloadRecord[] = [];
  const host: DownloadsHost = {
    stat: (p) => (p in files ? { file: true, executable: files[p]! } : undefined),
    showItemInFolder: (p) => void shown.push(p),
    openPath: async (p) => {
      opened.push(p);
      return '';
    },
    load: () => rows,
    save: (next) => {
      rows = next;
    },
    now: () => 1000,
  };
  return { host, shown, opened };
}

const dl = (id: string, origin = ORIGIN) => `${origin}/api/m/box/download?path=%2Fhome%2Fa.txt&dl=${id}`;

test('only the hub download route on the window origin, with a well-formed id, is followed', () => {
  assert.equal(downloadIdOf(dl(ID), ORIGIN), ID);
  assert.equal(downloadIdOf(dl(ID), REMOTE), undefined, 'another origin');
  assert.equal(downloadIdOf(`${ORIGIN}/api/m/box/files?dl=${ID}`, ORIGIN), undefined, 'another route');
  assert.equal(downloadIdOf(`${ORIGIN}/api/m/box/download?dl=../../x`, ORIGIN), undefined, 'a malformed id');
  assert.equal(downloadIdOf(`${ORIGIN}/api/m/box/download`, ORIGIN), undefined, 'no id');
  assert.equal(downloadIdOf('not a url', ORIGIN), undefined);

  const f = fakeHost({});
  const records = new DownloadRecords(f.host);
  const other = item('https://example.com/file.zip', '/Users/u/Downloads/file.zip');
  records.track('local', ORIGIN, other.it);
  assert.equal(other.followed, false, 'a page download that is not the hub route is not recorded');
});

test('a completed download is recorded for its hub only; cancelled and broken ones are not', async () => {
  const f = fakeHost({ '/d/a.txt': false, '/d/b.txt': false });
  const records = new DownloadRecords(f.host);
  const a = item(dl(ID), '/d/a.txt');
  records.track('local', ORIGIN, a.it);
  a.finish('completed');
  const b = item(dl(ID2), '/d/b.txt');
  records.track('local', ORIGIN, b.it);
  b.finish('cancelled');

  assert.deepEqual(records.saved('local', [ID, ID2]), [{ id: ID, path: '/d/a.txt', open: true }]);
  // Another hub's windows know nothing of it.
  assert.deepEqual(records.saved('h1', [ID]), []);
  assert.equal(records.reveal('h1', ID), 'unknown');
  assert.equal(await records.open('h1', ID), 'unknown');
  assert.deepEqual(f.shown, []);

  assert.equal(records.reveal('local', ID), 'shown');
  assert.equal(await records.open('local', ID), 'opened');
  assert.deepEqual(f.shown, ['/d/a.txt']);
  assert.deepEqual(f.opened, ['/d/a.txt']);
  assert.equal(records.reveal('local', ID2), 'unknown');
});

test('a program is shown, never opened; a moved file is missing', async () => {
  const f = fakeHost({ '/d/tool.sh': false, '/d/run': true, '/d/App.app': false });
  const records = new DownloadRecords(f.host);
  const ids = ['AAAAAAAAAAAAAAAAAAAAAA', 'BBBBBBBBBBBBBBBBBBBBBB', 'CCCCCCCCCCCCCCCCCCCCCC', 'DDDDDDDDDDDDDDDDDDDDDD'];
  const paths = ['/d/tool.sh', '/d/run', '/d/App.app', '/d/gone.txt'];
  ids.forEach((id, i) => {
    const x = item(dl(id), paths[i]!);
    records.track('local', ORIGIN, x.it);
    x.finish('completed');
  });
  assert.deepEqual(
    records.saved('local', ids).map((s) => [s.path, s.open]),
    [
      ['/d/tool.sh', false],
      ['/d/run', false],
      ['/d/App.app', false],
    ],
  );
  for (const id of ids.slice(0, 3)) assert.equal(await records.open('local', id), 'program');
  assert.deepEqual(f.opened, []);
  assert.deepEqual(f.shown, ['/d/tool.sh', '/d/run', '/d/App.app']);
  assert.equal(await records.open('local', ids[3]!), 'missing');
  assert.equal(records.reveal('local', ids[3]!), 'missing');
  assert.equal(isProgramName('C:\\Users\\u\\setup.EXE'), true);
  assert.equal(isProgramName('/d/notes.txt'), false);
  assert.equal(isProgramName('/d/.bashrc'), false);
});

test('records are bounded, survive a restart, and go with their hub', () => {
  const f = fakeHost({});
  const records = new DownloadRecords(f.host, 3);
  for (let i = 0; i < 5; i++) {
    const id = `${'x'.repeat(20)}0${i}`;
    const x = item(dl(id, REMOTE), `/d/${i}`);
    records.track('h1', REMOTE, x.it);
    x.finish('completed');
  }
  const saved = f.host.load();
  assert.deepEqual(
    saved.map((r) => r.path),
    ['/d/2', '/d/3', '/d/4'],
  );
  const again = new DownloadRecords(f.host, 3);
  assert.equal(again.reveal('h1', `${'x'.repeat(20)}04`), 'missing', 'known after a restart, its file gone');
  again.forgetHub('h1');
  assert.deepEqual(f.host.load(), []);
  assert.equal(again.reveal('h1', `${'x'.repeat(20)}04`), 'unknown');
  assert.equal(MAX_RECORDS, 200);
});

test('a damaged download list protects the file while the session can still remember downloads', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'downloads-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'downloads.json');
  const kept = { hub: 'local', id: ID, path: join(dir, 'kept'), at: 1 };
  writeFileSync(kept.path, 'x');
  for (const [source, expected] of [
    ['not json', 'unknown'],
    [JSON.stringify({ v: 2, records: [kept] }), 'unknown'],
    [JSON.stringify({ v: 1, records: [kept, { ...kept, id: '../x' }, { ...kept, path: '' }] }), 'shown'],
  ] as const) {
    writeFileSync(file, source);
    const records = new DownloadRecords(fileDownloadsHost(file, fakeHost({}).host));
    assert.equal(records.reveal('local', ID), expected);
    const fresh = item(dl(ID2), kept.path);
    records.track('local', ORIGIN, fresh.it);
    fresh.finish('completed');
    assert.equal(records.reveal('local', ID2), 'shown');
    records.forgetHub('local');
    assert.equal(readFileSync(file, 'utf8'), source);
  }
});

test('late notifications from replaced and finished items cannot resurrect a download', () => {
  const f = fakeHost({ '/old': false, '/new': false });
  const records = new DownloadRecords(f.host);
  const old = item(dl(ID), '/old', { resumable: true });
  const current = item(dl(ID), '/new', { resumable: true });
  for (const entry of [old, current]) records.track('local', ORIGIN, entry.it);
  current.finish('completed');
  old.finish('completed');
  old.update('interrupted');
  current.update('interrupted');
  assert.equal(records.resume('local', ID), 'unknown');
  assert.deepEqual(records.saved('local', [ID]), [{ id: ID, path: '/new', open: true }]);
});

test('retiring a resume handle still permits the original item to report completion', () => {
  const records = new DownloadRecords(fakeHost({ '/first': false }).host);
  const first = item(dl(ID), '/first', { resumable: true });
  records.track('local', ORIGIN, first.it);
  for (let i = 0; i < 64; i++) records.track('local', ORIGIN, item(dl(ID2 + i), '/other').it);
  first.update('interrupted');
  assert.equal(records.resume('local', ID), 'unknown');
  first.finish('completed');
  assert.deepEqual(records.saved('local', [ID]), [{ id: ID, path: '/first', open: true }]);
});

test('the records file is private and tells executables apart', { skip: process.platform === 'win32' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'downloads-test-'));
  try {
    const host = fileDownloadsHost(join(dir, 'sub', 'downloads.json'), { showItemInFolder: () => {}, openPath: async () => '' });
    assert.deepEqual(host.load(), []);
    host.save([{ hub: 'local', id: ID, path: '/d/test.txt', at: 100 }]);
    assert.equal(statSync(join(dir, 'sub')).mode & 0o777, 0o700);
    chmodSync(join(dir, 'sub'), 0o750);
    host.save([]);
    assert.equal(statSync(join(dir, 'sub', 'downloads.json')).mode & 0o777, 0o600);
    assert.equal(statSync(join(dir, 'sub')).mode & 0o777, 0o750);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'sub', 'downloads.json'), 'utf8')), { v: 1, records: [] });
    writeFileSync(join(dir, 'plain'), 'x');
    writeFileSync(join(dir, 'prog'), 'x');
    chmodSync(join(dir, 'prog'), 0o755);
    assert.deepEqual(host.stat(join(dir, 'plain')), { file: true, executable: false });
    assert.deepEqual(host.stat(join(dir, 'prog')), { file: true, executable: true });
    assert.equal(host.stat(join(dir, 'none')), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the IPC endpoints take an id, never a path, from the main or a detached window of the app', async () => {
  const mainFrame = { origin: ORIGIN, url: `${ORIGIN}/` };
  const main = { mainFrame };
  const handles = new Map<string, (event: IpcEventLike, ...args: unknown[]) => unknown>();
  const fakeIpc: IpcMainLike = {
    handle: (channel, fn) => void handles.set(channel, fn),
    on: () => {},
  };
  const router = createIpcRouter(fakeIpc, {
    origin: ORIGIN,
    platform: 'darwin',
    resolveWindow: (s) => (s === main ? { window: 'main', mode: 'local' } : undefined),
  });
  const asked: string[] = [];
  router.handle('downloads.reveal', (_ctx, id) => {
    asked.push(id);
    return 'shown' as const;
  });
  router.handle('downloads.saved', (_ctx, ids) => ids.map((id) => ({ id, path: '/d/x', open: true })));
  const ev = { sender: main, senderFrame: mainFrame };
  assert.equal((await router.dispatch('desktop:downloads-reveal', 'call', ev, ID)).result, 'shown');
  for (const bad of ['/etc/passwd', '../x', '', 42, { id: ID }]) {
    const r = await router.dispatch('desktop:downloads-reveal', 'call', ev, bad);
    assert.equal(r.allowed, false, String(bad));
    assert.equal(r.code, 'invalid_params');
  }
  // A subframe (VS Code's, a page in it) is refused.
  const sub = await router.dispatch(
    'desktop:downloads-reveal',
    'call',
    { sender: main, senderFrame: { origin: ORIGIN, url: `${ORIGIN}/m/x/code/` } },
    ID,
  );
  assert.equal(sub.allowed, false);
  assert.deepEqual(asked, [ID]);
  const tooMany = Array.from({ length: 201 }, () => ID);
  assert.equal((await router.dispatch('desktop:downloads-saved', 'call', ev, tooMany)).allowed, false);
  assert.equal((await router.dispatch('desktop:downloads-saved', 'call', ev, [ID, '/etc/passwd'])).allowed, false);
});

test('interrupted downloads resume in place via DownloadItem.resume() and record once completed', async () => {
  const f = fakeHost({ '/d/big.txt': false });
  const records = new DownloadRecords(f.host);
  const dlItem = item(dl(ID), '/d/big.txt', { resumable: true });
  records.track('local', ORIGIN, dlItem.it);

  // Interrupted mid-download (done fires with interrupted while canResume() is true).
  dlItem.update('interrupted');
  dlItem.finish('interrupted');
  assert.deepEqual(records.saved('local', [ID]), []);

  // Another hub cannot resume this hub's download.
  assert.equal(records.resume('h1', ID), 'unknown');

  // Same hub resumes in place -> re-attaches done listener -> completes and records path.
  assert.equal(records.resume('local', ID), 'resumed');
  assert.equal(dlItem.resumed, 1);
  dlItem.finish('completed');
  assert.deepEqual(records.saved('local', [ID]), [{ id: ID, path: '/d/big.txt', open: true }]);
  // Once completed, no longer tracked as resumable.
  assert.equal(records.resume('local', ID), 'unknown');

  // When Electron reports canResume() === false, returns not_resumable.
  const dl2 = item(dl(ID2), '/d/other.bin', { resumable: true });
  records.track('local', ORIGIN, dl2.it);
  dl2.update('interrupted');
  dl2.setResumable(false);
  assert.equal(records.resume('local', ID2), 'not_resumable');
  assert.equal(dl2.resumed, 0);

  // forgetHub clears tracked resumable handles too.
  const dl3 = item(dl(ID, REMOTE), '/d/remote.bin', { resumable: true });
  records.track('h1', REMOTE, dl3.it);
  dl3.update('interrupted');
  records.forgetHub('h1');
  dl3.update('interrupted');
  assert.equal(records.resume('h1', ID), 'unknown');
  dl3.finish('completed');
  assert.deepEqual(records.saved('h1', [ID]), []);
  assert.equal(records.resume('h1', ID), 'unknown');
});
