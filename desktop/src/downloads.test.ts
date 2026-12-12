import test from 'node:test';
import assert from 'node:assert/strict';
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
  parseRecords,
  type DownloadItemLike,
  type DownloadsHost,
} from './downloads';

const ORIGIN = 'https://app.example.localhost';
const REMOTE = 'https://h1.hub.example.localhost';
const ID = 'AbCdEfGhIjKlMnOpQrStUv';
const ID2 = 'ZyXwVuTsRqPoNmLkJiHgFe';

/** A download item that finishes when told, with optional resume support. */
function item(url: string, savePath: string, opts: { resumable?: boolean } = {}) {
  let done: ((ev: unknown, state: 'completed' | 'cancelled' | 'interrupted') => void) | undefined;
  let updated: ((ev: unknown, state: 'progressing' | 'interrupted') => void) | undefined;
  let canResume = opts.resumable ?? false;
  let resumed = 0;
  const it: DownloadItemLike = {
    getURL: () => url,
    getSavePath: () => savePath,
    on: (_event, fn) => {
      updated = fn;
      return it;
    },
    once: (_event, fn) => {
      done = fn;
      return it;
    },
    canResume: () => canResume,
    resume: () => {
      resumed++;
    },
  };
  return {
    it,
    update: (state: 'progressing' | 'interrupted') => updated?.({}, state),
    finish: (state: 'completed' | 'cancelled' | 'interrupted') => {
      const fn = done;
      done = undefined;
      fn?.({}, state);
    },
    setResumable: (v: boolean) => {
      canResume = v;
    },
    get resumed() {
      return resumed;
    },
    get followed() {
      return done !== undefined;
    },
  };
}

/** A host over a set of files (path → executable), recording what it showed and opened. */
function fakeHost(files: Record<string, boolean>) {
  const shown: string[] = [];
  const opened: string[] = [];
  let text: string | undefined;
  const host: DownloadsHost = {
    stat: (p) => (p in files ? { file: true, executable: files[p]! } : undefined),
    showItemInFolder: (p) => void shown.push(p),
    openPath: async (p) => {
      opened.push(p);
      return '';
    },
    read: () => text,
    write: (t) => {
      text = t;
    },
    now: () => 1000,
  };
  return { host, shown, opened, text: () => text };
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
  const saved = parseRecords(f.text());
  assert.deepEqual(
    saved.map((r) => r.path),
    ['/d/2', '/d/3', '/d/4'],
  );
  const again = new DownloadRecords(f.host, 3);
  assert.equal(again.reveal('h1', `${'x'.repeat(20)}04`), 'missing', 'known after a restart, its file gone');
  again.forgetHub('h1');
  assert.deepEqual(parseRecords(f.text()), []);
  assert.equal(again.reveal('h1', `${'x'.repeat(20)}04`), 'unknown');
  assert.equal(MAX_RECORDS, 200);
  assert.deepEqual(
    parseRecords('{"records":[{"hub":"local","id":"../x","path":"/p","at":1},{"hub":"local","id":"' + ID + '","path":"","at":1}]}'),
    [],
  );
  assert.deepEqual(parseRecords('not json'), []);
});

test('the records file is private and tells executables apart', { skip: process.platform === 'win32' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'downloads-test-'));
  try {
    const host = fileDownloadsHost(join(dir, 'sub', 'downloads.json'), { showItemInFolder: () => {}, openPath: async () => '' });
    host.write('{"v":1,"records":[]}');
    assert.equal(statSync(join(dir, 'sub', 'downloads.json')).mode & 0o777, 0o600);
    assert.equal(statSync(join(dir, 'sub')).mode & 0o777, 0o700);
    assert.equal(readFileSync(join(dir, 'sub', 'downloads.json'), 'utf8'), host.read());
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
  assert.equal(records.resume('h1', ID), 'unknown');
});
