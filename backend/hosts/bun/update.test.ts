// `<slug> update` against a release served on loopback, whose executables are
// shell scripts: what is installed, and that nothing changes when a step fails.
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { create } from 'tar';
import { acquireExclusiveLock } from '#shared/host/filelock.ts';
import { releasesURL } from '#shared/artifacts/release.ts';
import { AGENT_DIR, DATA_DIR_NAME, HUB_BIN } from '#shared/lib/brand.ts';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { updateCommand, type UpdateDeps } from './update.ts';

const KEY = 'linux-amd64';
const ARCHIVE = `${HUB_BIN}-${KEY}.tar.gz`;
const RTC = `${HUB_BIN}-rtc`;
const sha256 = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');
const says = (version: string) => `#!/bin/sh\necho ${HUB_BIN} ${version}\n`;
const OLD = says('v1.1.0');

const files = new Map<string, Buffer>();
let latest = '/o/r/releases/tag/v1.2.0';
const requests: string[] = [];
const server = createServer((req, res) => {
  requests.push(req.url!);
  if (req.url === '/o/r/releases/latest') return void res.writeHead(302, { location: latest }).end();
  const body = files.get(req.url!);
  res.writeHead(body ? 200 : 404).end(body);
});
await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
const releases = `http://127.0.0.1:${(server.address() as AddressInfo).port}/o/r/releases`;
afterAll(() => void server.close());

async function publish(tag: string, exe = says(tag), rtc = `rtc ${tag}`): Promise<void> {
  const dir = tempDir('update-release-');
  const top = `${HUB_BIN}-${KEY}`;
  fs.mkdirSync(join(dir, top));
  fs.writeFileSync(join(dir, top, HUB_BIN), exe);
  fs.writeFileSync(join(dir, top, RTC), rtc);
  fs.writeFileSync(join(dir, top, 'LICENSE'), 'text');
  await create({ gzip: true, cwd: dir, file: join(dir, ARCHIVE) }, [top]);
  const archive = fs.readFileSync(join(dir, ARCHIVE));
  const at = `/o/r/releases/download/${tag}/`;
  files.set(at + ARCHIVE, archive);
  files.set(
    `${at}SHA256SUMS`,
    Buffer.from(`${sha256(archive)}  ${ARCHIVE}\n${sha256(exe)}  ${top}/${HUB_BIN}\n${sha256(rtc)}  ${top}/${RTC}\n`),
  );
}

describe.skipIf(process.platform === 'win32')('update', () => {
  let home: string;
  let bin: string;
  let exe: string;
  let out: string[];
  let err: string[];
  const update = (argv: string[] = [], deps: UpdateDeps = {}) =>
    updateCommand(argv, {
      platform: 'linux',
      execPath: exe,
      home,
      record: async () => ({ version: 'v1.1.0', release: `${releases}/download/v1.1.0`, key: KEY }),
      fetch: (url, init) => fetch(url, { ...init, proxy: '' }),
      services: async () => [],
      out: (l) => void out.push(l),
      err: (l) => void err.push(l),
      ...deps,
    });
  const installed = () =>
    fs
      .readdirSync(bin)
      .sort()
      .map((n) => [n, fs.readFileSync(join(bin, n), 'utf8')]);
  const untouched = () => expect(installed()).toEqual([[HUB_BIN, OLD]]);

  beforeEach(async () => {
    home = fs.realpathSync(tempDir('update-'));
    bin = join(home, 'bin');
    exe = join(bin, HUB_BIN);
    fs.mkdirSync(bin);
    fs.writeFileSync(exe, OLD, { mode: 0o755 });
    [out, err, requests.length] = [[], [], 0];
    files.clear();
    latest = '/o/r/releases/tag/v1.2.0';
    await publish('v1.2.0');
  });

  test('installs the latest release with its helper, and leaves nothing else behind', async () => {
    fs.mkdirSync(join(bin, `.${HUB_BIN}-update-killed`));
    expect(await update()).toBe(0);
    expect(installed()).toEqual([
      [HUB_BIN, says('v1.2.0')],
      [RTC, 'rtc v1.2.0'],
    ]);
    for (const f of [HUB_BIN, RTC]) expect(fs.statSync(join(bin, f)).mode & 0o777).toBe(0o755);
    expect(fs.readdirSync(join(home, DATA_DIR_NAME, 'cache', 'update'))).toEqual([]);
    expect(out.join('\n')).toContain('stays at v1.1.0 until you restart it');
  });

  test('updates the file a link in PATH leads to', async () => {
    const link = join(home, 'link');
    fs.symlinkSync(exe, link);
    expect(await update([], { execPath: link })).toBe(0);
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(exe, 'utf8')).toBe(says('v1.2.0'));
  });

  test('--check only tells', async () => {
    expect(await update(['--check'])).toBe(0);
    expect(out[0]).toContain('v1.2.0 is available');
    expect(requests).toEqual(['/o/r/releases/latest']);
    untouched();
  });

  test('installs no older release, and nothing when up to date', async () => {
    latest = '/o/r/releases/tag/v1.1.0';
    expect(await update()).toBe(0);
    latest = '/o/r/releases/tag/v1.0.0';
    expect(await update()).toBe(0);
    expect(await update(['--version', '1.0.0'])).toBe(1);
    expect(err[0]).toContain('older than v1.1.0');
    untouched();
  });

  test('changes nothing when the release is damaged, does not run or is another version', async () => {
    const at = `/o/r/releases/download/v1.2.0/${ARCHIVE}`;
    files.set(at, Buffer.concat([files.get(at)!, Buffer.from('x')]));
    expect(await update()).toBe(1);
    await publish('v1.2.0', '#!/bin/sh\nexit 3\n');
    expect(await update()).toBe(1);
    await publish('v1.2.0', says('v1.1.9'));
    expect(await update()).toBe(1);
    files.clear();
    expect(await update()).toBe(1);
    expect(err).toHaveLength(4);
    expect(err[0]).toContain('SHA-256 mismatch');
    expect(err[1]).toContain('does not run on this system');
    untouched();
  });

  test('brings both files back when the second cannot be placed', async () => {
    fs.writeFileSync(join(bin, RTC), 'old rtc');
    const rename = (from: string, to: string) => {
      if (to === exe) throw new Error('disk trouble');
      fs.renameSync(from, to);
    };
    expect(await update([], { rename })).toBe(1);
    expect(installed()).toEqual([
      [HUB_BIN, OLD],
      [RTC, 'old rtc'],
    ]);
    fs.rmSync(join(bin, RTC));
    expect(await update([], { rename })).toBe(1);
    untouched();
  });

  test('one update at a time', async () => {
    fs.mkdirSync(join(home, DATA_DIR_NAME, 'cache'), { recursive: true });
    const lock = acquireExclusiveLock(join(home, DATA_DIR_NAME, 'cache', 'update.lock'), { timeoutMs: 0 });
    try {
      expect(await update()).toBe(1);
    } finally {
      lock.release();
    }
    expect(err[0]).toContain('another update is running');
    untouched();
  });

  test('keeps the newer version another update installed meanwhile', async () => {
    const other = async (url: string | URL, init?: RequestInit) => {
      fs.writeFileSync(exe, says('v1.3.0'));
      return fetch(url, { ...init, proxy: '' });
    };
    expect(await update([], { fetch: other })).toBe(0);
    expect(installed()).toEqual([[HUB_BIN, says('v1.3.0')]]);
  });

  test('refuses what something else keeps up to date', async () => {
    const place = (path: string) => {
      fs.mkdirSync(dirname(path), { recursive: true });
      fs.writeFileSync(path, OLD);
      return path;
    };
    const node = place(join(home, AGENT_DIR, '0123', HUB_BIN));
    const mac = place(join(home, 'x.app/Contents/Helpers', HUB_BIN));
    place(join(home, 'x.app/Contents/Resources/machines/SHA256SUMS'));
    const linux = place(join(home, 'opt/resources/bin', HUB_BIN));
    place(join(home, 'opt/resources/machines/SHA256SUMS'));
    expect(await update([], { execPath: node })).toBe(1);
    expect(await update([], { execPath: mac })).toBe(1);
    expect(await update([], { execPath: linux })).toBe(1);
    expect(await update([], { record: async () => null })).toBe(1);
    expect(await update([], { platform: 'win32' })).toBe(1);
    expect(err.map((l) => /machine's build|desktop app|not a build of a release/.exec(l)?.[0])).toEqual([
      "machine's build",
      'desktop app',
      'desktop app',
      'not a build of a release',
      'desktop app',
    ]);
    expect(requests).toEqual([]);
  });

  test('--restart restarts the services that run it; without it they are named', async () => {
    const mark = join(home, 'restarted');
    const services = async () => [{ name: 'hub.service', restart: ['touch', mark] as const }];
    expect(await update([], { services })).toBe(0);
    expect(out.join('\n')).toContain(`restart it with: touch ${mark}`);
    expect(fs.existsSync(mark)).toBe(false);
    fs.writeFileSync(exe, OLD);
    expect(await update(['--restart'], { services })).toBe(0);
    expect(fs.existsSync(mark)).toBe(true);
    fs.writeFileSync(exe, OLD);
    expect(await update(['--restart'], { services: async () => [{ name: 'hub.service', restart: ['false'] as const }] })).toBe(1);
    expect(err[0]).toContain('v1.2.0 is installed, but hub.service did not restart');
  });
});

test('a build is updated from the releases page it came from', () => {
  expect(releasesURL('https://git.example/o/r/releases/download/v1.0.0')).toBe('https://git.example/o/r/releases');
  expect(() => releasesURL('https://mirror.example/files')).toThrow();
});
