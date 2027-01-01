// The app's updates against a release served on loopback, with the dialogs
// answered by the test: what is asked, downloaded and opened.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createUpdates, type UpdatesHost } from './updates';

const DMG = 'veldr-1.2.0-mac-arm64.dmg';
const FILES = [
  DMG,
  'veldr-1.2.0-win-x64.exe',
  'veldr-1.2.0-win-arm64.exe',
  'veldr-1.2.0-linux-amd64.deb',
  'veldr-1.2.0-linux-x86_64.AppImage',
  'veldr-1.2.0-linux-arm64.AppImage',
];

/** Answers of the dialogs in order, by button; what the updates did. */
async function rig(t: TestContext, answers: string[], over: Partial<UpdatesHost> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'updates-'));
  const served = { latest: 'v1.2.0', damaged: false, requests: [] as string[] };
  const server = createServer((req, res) => {
    const name = req.url!.split('/').at(-1)!;
    served.requests.push(name);
    if (name === 'latest') return void res.writeHead(302, { location: `/o/r/releases/tag/${served.latest}` }).end();
    if (name === 'SHA256SUMS')
      return void res.end(FILES.map((f) => `${createHash('sha256').update(`the ${f}`).digest('hex')}  ${f}\n`).join(''));
    res.end(served.damaged ? 'something else' : `the ${name}`);
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => {
    server.close();
    server.closeAllConnections();
    rmSync(dir, { recursive: true, force: true });
  });
  const did: string[] = [];
  const below = (path: string) => path.slice(dir.length).replaceAll('\\', '/');
  const progress: (number | undefined)[] = [];
  const updates = createUpdates({
    version: '1.1.0',
    release: `http://127.0.0.1:${(server.address() as AddressInfo).port}/o/r/releases/download/v1.1.0`,
    platform: 'darwin',
    arch: 'arm64',
    dir: join(dir, 'updates'),
    fetch: (url, init) => fetch(url, init),
    text: (key, vars) => [key.replace('desktop.update.', ''), ...Object.values(vars ?? {})].join(' '),
    hubs: async () => [],
    ask: async (o) => {
      did.push(`ask ${o.message}`, ...(o.detail ? [o.detail] : []));
      const answer = answers.shift();
      return answer === undefined ? o.cancel : o.buttons.indexOf(answer);
    },
    progress: (done) => void progress.push(done),
    open: async (path) => (did.push(`open ${below(path)}`), ''),
    show: (path) => void did.push(`show ${below(path)}`),
    openPage: () => void did.push('page'),
    quit: () => void did.push('quit'),
    failed: () => void did.push('failed'),
    ...over,
  });
  return { updates, did, progress, served, dir: join(dir, 'updates') };
}

test('downloads the installer when told to, opens it and quits', async (t) => {
  const r = await rig(t, ['download', 'install'], { hubs: async () => ['office', 'lab'] });
  await r.updates.check('startup');
  assert.deepEqual(r.did, [
    'ask available 1.2.0',
    'current 1.1.0\n\nhubs office, lab',
    'ask ready 1.2.0',
    `ready.dmg ${join(r.dir, 'v1.2.0', DMG)} `,
    `open /updates/v1.2.0/${DMG}`,
    'quit',
  ]);
  assert.equal(readFileSync(join(r.dir, 'v1.2.0', DMG), 'utf8'), `the ${DMG}`);
  assert.equal(r.progress[0], 0);
  assert.equal(r.progress.at(-1), undefined);
});

test('downloads nothing unasked; a skipped version is offered again only when asked for', async (t) => {
  const r = await rig(t, ['later', 'skip']);
  await r.updates.check('startup');
  await r.updates.check('startup');
  assert.equal(r.did.filter((d) => d.startsWith('ask')).length, 2);
  await r.updates.check('startup');
  assert.equal(r.did.filter((d) => d.startsWith('ask')).length, 2);
  await r.updates.check('asked');
  assert.equal(r.did.filter((d) => d === 'ask available 1.2.0').length, 3);
  r.served.latest = 'v1.3.0';
  await r.updates.check('startup');
  assert.ok(r.did.includes('ask available 1.3.0'));
  assert.ok(r.served.requests.every((name) => name === 'latest'));
});

test('an installer kept for later is not downloaded again, and goes once it is not the next version', async (t) => {
  const r = await rig(t, ['download', 'later', 'download', 'later']);
  await r.updates.check('startup');
  await r.updates.check('startup');
  assert.equal(r.served.requests.filter((name) => name === DMG).length, 1);
  assert.ok(existsSync(join(r.dir, 'v1.2.0', DMG)));
  r.served.latest = 'v1.1.0';
  await r.updates.check('startup');
  assert.deepEqual(readdirSync(r.dir), []);
  assert.ok(!r.did.includes('quit'));
});

test('a damaged download is never opened', async (t) => {
  const r = await rig(t, ['download', 'page']);
  r.served.damaged = true;
  await r.updates.check('startup');
  assert.ok(r.did.includes('ask failed') && r.did.includes('page'));
  assert.ok(!r.did.some((d) => d.startsWith('open') || d === 'quit'));
  assert.ok(!existsSync(join(r.dir, 'v1.2.0', DMG)));
});

test('says something without an update only when asked', async (t) => {
  const r = await rig(t, []);
  r.served.latest = 'v1.0.0';
  await r.updates.check('startup');
  assert.equal(r.did.length, 0);
  await r.updates.check('asked');
  assert.equal(r.did.join(), 'ask latest 1.1.0');
  r.did.splice(0);
  r.served.latest = 'nonsense';
  await r.updates.check('startup');
  assert.equal(r.did.join(), 'failed');
  await r.updates.check('asked');
  assert.ok(r.did.includes('ask failed'));
});

test("each system's installer; an AppImage is shown, as is what the system cannot open", async (t) => {
  for (const [over, end] of [
    [{ platform: 'win32', arch: 'x64' }, ['open /updates/v1.2.0/veldr-1.2.0-win-x64.exe']],
    [{ platform: 'win32', arch: 'arm64' }, ['open /updates/v1.2.0/veldr-1.2.0-win-arm64.exe']],
    [{ platform: 'linux', arch: 'x64', open: async () => 'no application' }, ['show /updates/v1.2.0/veldr-1.2.0-linux-amd64.deb']],
    [{ platform: 'linux', arch: 'x64', appImage: '/a/x.AppImage' }, ['show /updates/v1.2.0/veldr-1.2.0-linux-x86_64.AppImage']],
    [{ platform: 'linux', arch: 'arm64', appImage: '/a/x.AppImage' }, ['show /updates/v1.2.0/veldr-1.2.0-linux-arm64.AppImage']],
  ] as [Partial<UpdatesHost>, string[]][]) {
    const r = await rig(t, ['download', 'install'], over);
    await r.updates.check('asked');
    assert.deepEqual(r.did.slice(4), [...end, 'quit']);
  }
});

test('one look at a time, and asking during a download tells that it runs', async (t) => {
  let release = () => {};
  const held = new Promise<void>((ok) => (release = ok));
  let reached = () => {};
  const downloading = new Promise<void>((ok) => (reached = ok));
  const r = await rig(t, ['download'], {
    fetch: async (url, init) => {
      if (String(url).endsWith('.dmg')) {
        reached();
        await held;
      }
      return fetch(url, init);
    },
  });
  const first = r.updates.check('startup');
  await downloading;
  await r.updates.check('asked');
  assert.equal(r.did.at(-1), 'ask downloading 1.2.0');
  release();
  await first;
  assert.equal(r.served.requests.filter((name) => name === 'latest').length, 1);
});
