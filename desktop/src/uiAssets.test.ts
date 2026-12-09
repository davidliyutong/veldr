// The UI's static files the shell serves its windows (uiAssets.ts): types,
// cache and security headers, HEAD, the app shell for client-side routes,
// 404 for a missing asset, and no file outside the root whatever the path.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appCSP } from './csp';
import { APP_ORIGIN, remoteHubOrigin } from './origin';
import type { InterceptedRequest } from './protocol';
import { dirAssets, fileOf, mimeOf } from './uiAssets';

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
    // The main window, a detached tab's window and a program window's page
    // (whatever the machine's id) are the app shell, with its policy.
    for (const path of [
      '/window/tab?m=local&pane=p1',
      '/m/x/gui/1',
      '/m/ssh%3A%2F%2Fuser%40host%3A22/gui/7',
      '/settings/',
      '/favicon.ico',
    ]) {
      const res = await assets(req(path), at());
      assert.equal(res.status, 200, path);
      assert.equal(await res.text(), INDEX, path);
      assert.equal(res.headers.get('Content-Type'), 'text/html; charset=utf-8', path);
      assert.equal(res.headers.get('Cache-Control'), 'no-cache', path);
      assert.equal(res.headers.get('Content-Security-Policy'), appCSP(), path);
    }
    for (const path of ['/assets/missing.js', '/assets/pdfjs', '/assets/a%2f..%2f..%2fsecret.txt']) {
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
      assert.ok(res.status === 200 ? body === INDEX : res.status === 404, `${path}: ${res.status}`);
    }
    // A malformed percent encoding names nothing.
    assert.equal((await assets(req('/%zz'), at())).status, 400);
    // A symbolic link that leads out of the root is no file of the UI.
    if (process.platform !== 'win32') {
      symlinkSync(join(f.base, 'secret.txt'), join(f.root, 'assets', 'leak.txt'));
      symlinkSync(f.base, join(f.root, 'outside'));
      assert.equal((await assets(req('/assets/leak.txt'), at())).status, 404);
      const viaDir = await assets(req('/outside/secret.txt'), at());
      assert.equal(await viaDir.text(), INDEX);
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
