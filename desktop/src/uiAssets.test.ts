// The UI's static files the shell serves its windows (uiAssets.ts): types,
// cache and security headers, HEAD, the app shell for client-side routes,
// 404 for a missing asset, and no file outside the root whatever the path.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appCSP } from './csp';
import { APP_ORIGIN, remoteHubOrigin } from './origin';
import type { InterceptedRequest } from './protocol';
import { bufferView, dirAssets, fileOf, mimeOf, type DirAssetsFs } from './uiAssets';

const INDEX = '<!doctype html><title>app</title>';

function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'ui-assets-'));
  const root = join(base, 'ui');
  mkdirSync(join(root, 'assets', 'pdfjs', 'cmaps'), { recursive: true });
  writeFileSync(join(root, 'index.html'), INDEX);
  writeFileSync(join(root, 'licenses.md'), '# licenses');
  writeFileSync(join(root, 'ai-pcm-worklet.js'), 'worklet');
  writeFileSync(join(root, 'assets', 'index-abc.js'), 'console.log(1)');
  writeFileSync(join(root, 'assets', 'style.css'), 'body{}');
  writeFileSync(join(root, 'assets', 'vt.wasm'), new Uint8Array([0, 97, 115, 109]));
  writeFileSync(join(root, 'assets', 'font@2x.woff2'), 'font');
  writeFileSync(join(root, 'assets', 'pdfjs', 'cmaps', 'UniGB-UCS2-H.bcmap'), 'cmap');
  writeFileSync(join(base, 'secret.txt'), 'secret');
  // What the built UI never has: a dotfile.
  writeFileSync(join(root, '.hidden'), 'secret');
  return { base, root, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

const req = (path: string, o: { method?: string; initiatorOrigin?: string; origin?: string } = {}): InterceptedRequest =>
  Object.assign(
    new Request(`${o.origin ?? APP_ORIGIN}${path}`, { method: o.method ?? 'GET' }),
    o.initiatorOrigin === undefined ? {} : { initiatorOrigin: o.initiatorOrigin },
  );

const at = (origin = APP_ORIGIN) => ({
  origin,
  bypass: async () => {
    throw new Error('the files never go to the network');
  },
});

test('a path names a file only of safe segments', () => {
  assert.equal(fileOf('/'), 'index.html');
  assert.equal(fileOf('/assets/index-abc.js'), 'assets/index-abc.js');
  assert.equal(fileOf('/assets/font@2x.woff2'), 'assets/font@2x.woff2');
  assert.equal(fileOf('/a~b+c_d-e.f'), 'a~b+c_d-e.f');
  for (const bad of ['', 'x', '/..', '/.', '/a/../b', '/a/./b', '/a//b', '/a/', '/a\\b', '/a:b', '/C:', '/a\0b', '/a b', '/é', '/a%2fb'])
    assert.equal(fileOf(bad), undefined, JSON.stringify(bad));
});

test('the MIME types of the built UI', () => {
  assert.equal(mimeOf('index.html'), 'text/html; charset=utf-8');
  assert.equal(mimeOf('assets/a.js'), 'text/javascript; charset=utf-8');
  assert.equal(mimeOf('assets/a.mjs'), 'text/javascript; charset=utf-8');
  assert.equal(mimeOf('assets/a.css'), 'text/css; charset=utf-8');
  assert.equal(mimeOf('assets/a.wasm'), 'application/wasm');
  assert.equal(mimeOf('assets/a.woff2'), 'font/woff2');
  assert.equal(mimeOf('assets/a.ttf'), 'font/ttf');
  assert.equal(mimeOf('icon.svg'), 'image/svg+xml');
  assert.equal(mimeOf('assets/x.bcmap'), 'application/octet-stream');
  assert.equal(mimeOf('assets/x.pfb'), 'application/x-font-type1');
  assert.equal(mimeOf('assets/x.icc'), 'application/vnd.iccprofile');
  assert.equal(mimeOf('licenses.md'), 'text/markdown; charset=utf-8');
  assert.equal(mimeOf('a.json'), 'application/json');
  assert.equal(mimeOf('a.map'), 'application/octet-stream');
  assert.equal(mimeOf('noext'), 'application/octet-stream');
});

test('files with their type, length, cache rule and the page policy; HEAD without a body', async () => {
  const f = fixture();
  try {
    const assets = dirAssets(f.root);
    const index = await assets(req('/'), at());
    assert.equal(index.status, 200);
    assert.equal(await index.text(), INDEX);
    assert.equal(index.headers.get('Content-Type'), 'text/html; charset=utf-8');
    assert.equal(index.headers.get('Content-Length'), String(INDEX.length));
    assert.equal(index.headers.get('Cache-Control'), 'no-cache');
    assert.equal(index.headers.get('Content-Security-Policy'), appCSP());
    assert.equal(index.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.equal(index.headers.get('Referrer-Policy'), 'same-origin');
    assert.equal(index.headers.get('Cross-Origin-Opener-Policy'), 'same-origin');

    const js = await assets(req('/assets/index-abc.js', { initiatorOrigin: APP_ORIGIN }), at());
    assert.equal(js.status, 200);
    assert.equal(await js.text(), 'console.log(1)');
    assert.equal(js.headers.get('Content-Type'), 'text/javascript; charset=utf-8');
    assert.equal(js.headers.get('Cache-Control'), 'public, max-age=31536000, immutable');
    assert.equal(js.headers.get('Content-Security-Policy'), appCSP());

    const wasm = await assets(req('/assets/vt.wasm', { initiatorOrigin: APP_ORIGIN }), at());
    assert.equal(wasm.headers.get('Content-Type'), 'application/wasm');
    assert.deepEqual(new Uint8Array(await wasm.arrayBuffer()), new Uint8Array([0, 97, 115, 109]));
    assert.equal((await assets(req('/assets/pdfjs/cmaps/UniGB-UCS2-H.bcmap'), at())).status, 200);
    assert.equal((await assets(req('/assets/font%402x.woff2'), at())).headers.get('Content-Type'), 'font/woff2');

    // Files beside index.html are not immutable.
    const lic = await assets(req('/licenses.md'), at());
    assert.equal(await lic.text(), '# licenses');
    assert.equal(lic.headers.get('Cache-Control'), 'no-cache');
    assert.equal(lic.headers.get('Content-Type'), 'text/markdown; charset=utf-8');

    const head = await assets(req('/assets/style.css', { method: 'HEAD' }), at());
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('Content-Type'), 'text/css; charset=utf-8');
    assert.equal(head.headers.get('Content-Length'), '6');
    assert.equal(head.body, null);
  } finally {
    f.cleanup();
  }
});

test('client-side routes get the app shell; a missing asset is 404', async () => {
  const f = fixture();
  try {
    const assets = dirAssets(f.root);
    // The main window and a program window's page
    // (whatever the machine's id) are the app shell, with its policy.
    for (const path of ['/m/x/gui/1', '/m/user%40host%3A22/gui/7/']) {
      const res = await assets(req(path), at());
      assert.equal(res.status, 200, path);
      assert.equal(await res.text(), INDEX, path);
      assert.equal(res.headers.get('Content-Type'), 'text/html; charset=utf-8', path);
      assert.equal(res.headers.get('Cache-Control'), 'no-cache', path);
      assert.equal(res.headers.get('Content-Security-Policy'), appCSP(), path);
    }
    for (const path of ['/assets/missing.js', '/assets/pdfjs', '/settings/', '/favicon.ico', '/m/local/gui/0', '/m/local/gui/42/ws']) {
      const res = await assets(req(path), at());
      assert.equal(res.status, 404, path);
      assert.equal(res.headers.get('Cache-Control'), 'no-store', path);
    }
  } finally {
    f.cleanup();
  }
});

test('no path reaches a file outside the root', async () => {
  const f = fixture();
  try {
    const assets = dirAssets(f.root);
    for (const path of [
      '/..%2fsecret.txt',
      '/assets/a%2f..%2f..%2fsecret.txt',
      '/%2e%2e/secret.txt',
      '/%2e%2e%2fsecret.txt',
      '/..%5csecret.txt',
      '/%5c..%5csecret.txt',
      '/assets%2f..%2f..%2fsecret.txt',
      '/secret.txt%00',
      '/C:%5csecret.txt',
      '/a%3a..%2fsecret.txt',
      '/.hidden',
      '/assets/.hidden',
      '/index.html.',
      '/index.html%20',
    ]) {
      const res = await assets(req(path), at());
      const body = await res.text();
      assert.notEqual(body, 'secret', path);
      assert.ok(res.status === 400 || res.status === 404, `${path}: ${res.status}`);
    }
    // A malformed percent encoding names nothing.
    assert.equal((await assets(req('/%zz'), at())).status, 400);
    // A symbolic link that leads out of the root is no file of the UI.
    if (process.platform !== 'win32') {
      symlinkSync(join(f.base, 'secret.txt'), join(f.root, 'assets', 'leak.txt'));
      symlinkSync(f.base, join(f.root, 'outside'));
      assert.equal((await assets(req('/assets/leak.txt'), at())).status, 404);
      const viaDir = await assets(req('/outside/secret.txt'), at());
      assert.equal(viaDir.status, 404);
    }
  } finally {
    f.cleanup();
  }
});

test("only the window's own origin (or the browser itself) gets the files", async () => {
  const f = fixture();
  try {
    const assets = dirAssets(f.root);
    const hub = remoteHubOrigin('h1');
    // A remote hub's window gets the same files at its own origin.
    assert.equal((await assets(req('/assets/index-abc.js', { origin: hub, initiatorOrigin: hub }), at(hub))).status, 200);
    for (const initiatorOrigin of ['null', 'https://example.com', hub, `https://x.${new URL(APP_ORIGIN).host}`]) {
      const res = await assets(req('/assets/index-abc.js', { initiatorOrigin }), at());
      assert.equal(res.status, 403, initiatorOrigin);
      assert.equal(((await res.json()) as { error: string }).error, 'origin_not_allowed');
    }
    assert.equal((await assets(req('/', { initiatorOrigin: APP_ORIGIN, origin: hub }), at(hub))).status, 403);
    assert.equal((await assets(req('/', { method: 'POST' }), at())).status, 405);
  } finally {
    f.cleanup();
  }
});

test('without the built UI the answer says so', async () => {
  const f = fixture();
  try {
    rmSync(join(f.root, 'index.html'));
    const res = await dirAssets(f.root)(req('/'), at());
    assert.equal(res.status, 404);
    const gone = await dirAssets(join(f.base, 'nowhere'))(req('/assets/index-abc.js'), at());
    assert.equal(gone.status, 404);
  } finally {
    f.cleanup();
  }
});

test('bufferView returns a zero-copy Uint8Array slice and dirAssets honors non-zero Buffer byteOffset', async () => {
  const backing = Buffer.from('XXhello-worldYY');
  const slice = backing.subarray(2, 13);
  const view = bufferView(slice);
  assert.equal(view.buffer, backing.buffer);
  assert.equal(view.byteOffset, slice.byteOffset);
  assert.equal(view.byteLength, slice.byteLength);
  assert.equal(Buffer.from(view).toString('utf8'), 'hello-world');
  // Mutating the underlying Buffer reflects immediately in the view (zero copy).
  slice[0] = 0x48; // 'H'
  assert.equal(view[0], 0x48);

  const f = fixture();
  try {
    const assets = dirAssets(f.root, {
      fs: {
        realpath: (p, cb) => fs.realpath(p, cb),
        stat: (p, cb) => fs.stat(p, cb),
        readFile: (_p, cb) => cb(null, Buffer.from('PADconsole.log(9)PAD').subarray(3, 17)),
      },
    });
    const res = await assets(req('/assets/index-abc.js'), at());
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Content-Length'), '14');
    assert.equal(await res.text(), 'console.log(9)');
  } finally {
    f.cleanup();
  }
});

test('dirAssets caches verified immutable assets/* paths, evicts on deletion/EISDIR, enforces bound, and never caches root files or failures', async () => {
  const f = fixture();
  const counts = { realpath: 0, stat: 0, readFile: 0 };
  const countedFs: DirAssetsFs = {
    realpath: (p, cb) => {
      counts.realpath++;
      fs.realpath(p, cb);
    },
    stat: (p, cb) => {
      counts.stat++;
      fs.stat(p, cb);
    },
    readFile: (p, cb) => {
      counts.readFile++;
      fs.readFile(p, cb);
    },
  };
  try {
    const assets = dirAssets(f.root, { fs: countedFs, maxCachedPaths: 2 });

    // 1. First read of an immutable asset verifies realRoot + realpath + stat + readFile.
    const first = await assets(req('/assets/index-abc.js'), at());
    assert.equal(first.status, 200);
    assert.equal(await first.text(), 'console.log(1)');
    assert.equal(counts.realpath, 2); // root + asset
    assert.equal(counts.stat, 1);
    assert.equal(counts.readFile, 1);

    // 2. Repeat read hits the verified path cache and skips realpath & stat completely.
    const second = await assets(req('/assets/index-abc.js'), at());
    assert.equal(second.status, 200);
    assert.equal(await second.text(), 'console.log(1)');
    assert.equal(counts.realpath, 2);
    assert.equal(counts.stat, 1);
    assert.equal(counts.readFile, 2);

    // 3. Deleting a cached asset returns 404 and evicts its cache entry so a later read re-verifies.
    rmSync(join(f.root, 'assets', 'index-abc.js'));
    const deleted = await assets(req('/assets/index-abc.js'), at());
    assert.equal(deleted.status, 404);
    assert.equal(counts.realpath, 2);
    assert.equal(counts.stat, 1);
    assert.equal(counts.readFile, 3);

    writeFileSync(join(f.root, 'assets', 'index-abc.js'), 'console.log(2)');
    const recreated = await assets(req('/assets/index-abc.js'), at());
    assert.equal(recreated.status, 200);
    assert.equal(await recreated.text(), 'console.log(2)');
    assert.equal(counts.realpath, 3);
    assert.equal(counts.stat, 2);
    assert.equal(counts.readFile, 4);

    // 4. Replacing a cached asset with a directory (EISDIR) returns 404, evicts cache, and stays uncached.
    rmSync(join(f.root, 'assets', 'index-abc.js'));
    mkdirSync(join(f.root, 'assets', 'index-abc.js'));
    assert.equal((await assets(req('/assets/index-abc.js'), at())).status, 404);
    assert.equal(counts.readFile, 5);
    assert.equal((await assets(req('/assets/index-abc.js'), at())).status, 404);
    assert.equal(counts.realpath, 4);
    assert.equal(counts.stat, 3);
    assert.equal(counts.readFile, 5);

    // 5. Bounded cache (maxCachedPaths = 2) evicts the least-recently used entry.
    const rpBeforeBound = counts.realpath;
    const stBeforeBound = counts.stat;
    assert.equal((await assets(req('/assets/style.css'), at())).status, 200);
    assert.equal((await assets(req('/assets/vt.wasm'), at())).status, 200);
    assert.equal(counts.realpath, rpBeforeBound + 2);
    assert.equal(counts.stat, stBeforeBound + 2);
    // Touch style.css so vt.wasm becomes LRU, then load font@2x.woff2 to evict vt.wasm.
    assert.equal((await assets(req('/assets/style.css'), at())).status, 200);
    assert.equal(counts.realpath, rpBeforeBound + 2);
    assert.equal((await assets(req('/assets/font@2x.woff2'), at())).status, 200);
    assert.equal(counts.realpath, rpBeforeBound + 3);
    assert.equal((await assets(req('/assets/style.css'), at())).status, 200);
    assert.equal(counts.realpath, rpBeforeBound + 3, 'style.css remained cached');
    assert.equal((await assets(req('/assets/vt.wasm'), at())).status, 200);
    assert.equal(counts.realpath, rpBeforeBound + 4, 'evicted vt.wasm re-verified via realpath');

    // 6. Mutable root files (index.html, licenses.md) are never cached.
    const rpBeforeRoot = counts.realpath;
    const stBeforeRoot = counts.stat;
    assert.equal(await (await assets(req('/'), at())).text(), INDEX);
    writeFileSync(join(f.root, 'index.html'), '<!doctype html><title>updated</title>');
    assert.equal(await (await assets(req('/'), at())).text(), '<!doctype html><title>updated</title>');
    assert.equal(await (await assets(req('/licenses.md'), at())).text(), '# licenses');
    assert.equal(await (await assets(req('/licenses.md'), at())).text(), '# licenses');
    assert.equal(counts.realpath, rpBeforeRoot + 4);
    assert.equal(counts.stat, stBeforeRoot + 4);

    // 7. Misses and symlinks outside root are never cached.
    const rpBeforeMiss = counts.realpath;
    assert.equal((await assets(req('/assets/future.js'), at())).status, 404);
    writeFileSync(join(f.root, 'assets', 'future.js'), 'ready()');
    assert.equal(await (await assets(req('/assets/future.js'), at())).text(), 'ready()');
    assert.equal(counts.realpath, rpBeforeMiss + 2);

    if (process.platform !== 'win32') {
      symlinkSync(join(f.base, 'secret.txt'), join(f.root, 'assets', 'leak.txt'));
      const rpBeforeLink = counts.realpath;
      assert.equal((await assets(req('/assets/leak.txt'), at())).status, 404);
      assert.equal((await assets(req('/assets/leak.txt'), at())).status, 404);
      assert.equal(counts.realpath, rpBeforeLink + 2);
    }
  } finally {
    f.cleanup();
  }
});
