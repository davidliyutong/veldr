// @vitest-environment jsdom
//
// The media cache (state/mediaCache.ts): an image or PDF shown again comes
// from the cache and is only verified (If-None-Match, 304); a changed file
// replaces the copy and its old URL is revoked; loads of one file are one;
// the least recently shown go first but never one shown; files over the
// per-file cap are shown from their URL; a body that looks incomplete (a
// build still writing it) does not replace the copy; a failed check keeps
// it. And through MediaView: a pane unmounted and mounted again reads its
// file once.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';

vi.mock('../../lib/conn', () => ({ conn: { setTheme: () => {}, send: () => {}, connected: true } }));

import {
  INCOMPLETE_RETRY_MS,
  MAX_INCOMPLETE,
  MAX_MEDIA_BYTES,
  MAX_MEDIA_FILE_BYTES,
  REVOKE_DELAY_MS,
  acquire,
  looksComplete,
  mediaCacheStats,
  mediaLimits,
  mediaType,
  noteState,
  refresh,
  release,
  resetMediaCache,
} from '../../state/mediaCache';
import { applySession } from '../../platform/access';
import { emitReconnect } from '../../lib/reconnect';
import { REVALIDATE_MS } from '../../lib/files';
import { MediaView } from '../../components/MediaView';
import { useStore } from '../../state/store';
import type { MachineState } from '../../lib/machine';
import { settle } from '../fakeTerms';
import { t } from '../../i18n';

const enc = (s: string) => new TextEncoder().encode(s);
const PDF = (body: string) => enc(`%PDF-1.7\n${body}\n%%EOF\n`);

/** The files of machine m, and the requests for them. */
let files: Record<string, { body: Uint8Array; mtime: number }>;
let calls: Array<{ path: string; inm?: string }>;
let offline: boolean;
const etagOf = (f: { body: Uint8Array; mtime: number }) => `W/"${f.body.length.toString(16)}-${f.mtime.toString(16)}"`;

function stubFetch() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init?: RequestInit) => {
      const u = new URL(input, 'http://hub');
      const path = u.searchParams.get('path') ?? '';
      const inm = (init?.headers as Record<string, string> | undefined)?.['If-None-Match'];
      calls.push({ path, ...(inm ? { inm } : {}) });
      if (offline) throw new TypeError('Failed to fetch');
      const f = files[path];
      if (!f) return new Response('not found', { status: 404, headers: { 'X-Error-Code': 'not_found' } });
      const etag = etagOf(f);
      if (inm === etag) return new Response(null, { status: 304, headers: { ETag: etag } });
      const max = Number(u.searchParams.get('max_size') ?? Infinity);
      if (f.body.length > max) return new Response('too large', { status: 413 });
      return new Response(f.body.slice(), { status: 200, headers: { ETag: etag, 'Content-Length': String(f.body.length) } });
    }),
  );
}

const machine = (id: string): MachineState =>
  ({ id, label: id, kind: 'ssh', target: `${id}.example`, enabled: true, status: 'ready', updated_at: 1 }) as MachineState;

beforeEach(() => {
  files = {};
  calls = [];
  offline = false;
  resetMediaCache();
  mediaLimits.total = MAX_MEDIA_BYTES;
  mediaLimits.file = MAX_MEDIA_FILE_BYTES;
  useStore.setState({ machines: { m: machine('m') }, order: ['m'] });
  stubFetch();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetMediaCache();
});

describe('media cache', () => {
  it('clears held bytes after an explicit denial and never validates with the denied tag', async () => {
    files['/p/photo.gif'] = { body: enc('gif;'), mtime: 1 };
    const entry = acquire('m', '/p/photo.gif', 'image/gif');
    await refresh(entry);
    const revoke = vi.spyOn(URL, 'revokeObjectURL');
    const url = entry.snap.url;
    vi.stubGlobal('fetch', async () => new Response(null, { status: 403 }));
    await refresh(entry, true);
    expect(entry.snap.status).toBe('error');
    expect(entry.etag).toBeUndefined();
    expect(mediaCacheStats().bytes).toBe(0);
    expect(revoke).toHaveBeenCalledWith(url);
    release(entry);
  });

  it('cancels the last reader, ignores its late success and keeps other consumers alive', async () => {
    let signal: AbortSignal | undefined;
    let reply!: (r: Response) => void;
    vi.stubGlobal('fetch', (_url: string, init: RequestInit) => {
      signal = init.signal ?? undefined;
      return new Promise<Response>((r) => {
        reply = r;
      });
    });
    const first = acquire('m', '/p/x.gif', 'image/gif');
    const second = acquire('m', '/p/x.gif', 'image/gif');
    const pending = refresh(first);
    release(first);
    expect(signal?.aborted).toBe(false);
    release(second);
    expect(signal?.aborted).toBe(true);
    reply(new Response('old;'));
    await pending;
    expect(mediaCacheStats()).toEqual({ entries: 0, bytes: 0 });
    expect(first.snap.blob).toBeUndefined();
  });

  it.each([true, false])('bounds a chunked response without a length (git %s)', async (git) => {
    mediaLimits.file = 4;
    let cancelled = false;
    let count = 0;
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              if (++count > 6) controller.close();
              else controller.enqueue(enc('123'));
            },
            cancel() {
              cancelled = true;
            },
          }),
        ),
    );
    const entry = acquire('m', '/p/x.gif', 'image/gif', git ? '/api/m/m/p/git/raw' : undefined);
    await refresh(entry);
    expect(cancelled).toBe(true);
    expect(count).toBeLessThan(6);
    expect(entry.snap.status).toBe(git ? 'error' : 'direct');
    expect(mediaCacheStats().bytes).toBe(0);
    release(entry);
  });

  it('keeps images and PDFs by their extension, not video or audio', () => {
    expect(mediaType('/a/fig.PNG')).toBe('image/png');
    expect(mediaType('/a/paper.pdf')).toBe('application/pdf');
    expect(mediaType('/a/logo.svg')).toBe('image/svg+xml');
    expect(mediaType('/a/clip.mp4')).toBeUndefined();
    expect(mediaType('/a/song.mp3')).toBeUndefined();
    expect(mediaType('/a.dir/noext')).toBeUndefined();
  });

  it('a pane shown again shows its copy at once and only asks whether it changed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    files['/p/fig.png'] = { body: enc('PNG-one'), mtime: 1000 };
    const a = acquire('m', '/p/fig.png', 'image/png');
    await refresh(a);
    expect(a.snap.status).toBe('ready');
    expect(a.snap.blob?.type).toBe('image/png');
    const url = a.snap.url;
    expect(url).toMatch(/^blob:/);
    release(a);
    // Mounted again at once: no request, the same copy.
    const b = acquire('m', '/p/fig.png', 'image/png');
    expect(b.snap.url).toBe(url);
    await refresh(b);
    expect(calls).toHaveLength(1);
    // Later: verified with its ETag, 304 keeps it.
    await vi.advanceTimersByTimeAsync(REVALIDATE_MS);
    await refresh(b);
    expect(calls).toEqual([{ path: '/p/fig.png' }, { path: '/p/fig.png', inm: etagOf(files['/p/fig.png']) }]);
    expect(b.snap.url).toBe(url);
    release(b);
  });

  it('a changed file replaces the copy; the old URL is revoked a little later', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const revoked = vi.spyOn(URL, 'revokeObjectURL');
    files['/p/fig.svg'] = { body: enc('<svg>one</svg>'), mtime: 1000 };
    const e = acquire('m', '/p/fig.svg', 'image/svg+xml');
    await refresh(e);
    const old = e.snap.url!;
    files['/p/fig.svg'] = { body: enc('<svg>two!</svg>'), mtime: 2000 };
    await refresh(e, true);
    expect(e.snap.url).not.toBe(old);
    expect(e.snap.version).toBe('15-2000');
    expect(await e.snap.blob!.text()).toBe('<svg>two!</svg>');
    expect(revoked).not.toHaveBeenCalledWith(old);
    await vi.advanceTimersByTimeAsync(REVOKE_DELAY_MS);
    expect(revoked).toHaveBeenCalledWith(old);
    release(e);
  });

  it('loads of one file at once are one request', async () => {
    files['/p/paper.pdf'] = { body: PDF('one'), mtime: 1 };
    const a = acquire('m', '/p/paper.pdf', 'application/pdf');
    const b = acquire('m', '/p/paper.pdf', 'application/pdf');
    expect(a).toBe(b);
    await Promise.all([refresh(a), refresh(b), refresh(a, true)]);
    expect(calls).toHaveLength(1);
    // PDFs are handed over as bytes: no object URL.
    expect(a.snap.url).toBeUndefined();
    release(a);
    release(b);
  });

  it('the least recently shown go first, never one a pane shows; evicted URLs are revoked', async () => {
    const revoked = vi.spyOn(URL, 'revokeObjectURL');
    mediaLimits.total = 25;
    for (const n of ['a', 'b', 'c', 'd']) files[`/p/${n}.gif`] = { body: enc(`${n}-gif-1234;`), mtime: 1 };
    const shown = acquire('m', '/p/a.gif', 'image/gif');
    await refresh(shown);
    const b = acquire('m', '/p/b.gif', 'image/gif');
    await refresh(b);
    const bUrl = b.snap.url;
    release(b);
    expect(mediaCacheStats()).toEqual({ entries: 2, bytes: 22 });
    const c = acquire('m', '/p/c.gif', 'image/gif');
    await refresh(c);
    release(c);
    // Over budget: b (shown least recently and not on screen) goes; a stays.
    expect(mediaCacheStats()).toEqual({ entries: 2, bytes: 22 });
    expect(revoked).toHaveBeenCalledWith(bUrl);
    const again = acquire('m', '/p/b.gif', 'image/gif');
    expect(again.snap.status).toBe('loading');
    release(again);
    // A pane shows more than the budget: kept while shown.
    const d = acquire('m', '/p/d.gif', 'image/gif');
    await refresh(d);
    expect(shown.snap.status).toBe('ready');
    expect(d.snap.status).toBe('ready');
    release(d);
    release(shown);
  });

  it('a file over the per-file cap is shown from its URL and not kept', async () => {
    mediaLimits.file = 8;
    files['/p/big.png'] = { body: enc('0123456789abcdef'), mtime: 5 };
    const e = acquire('m', '/p/big.png', 'image/png');
    await refresh(e);
    expect(e.snap).toEqual({ status: 'direct', version: undefined });
    expect(mediaCacheStats().bytes).toBe(0);
    // Its watch says it changed: the pane's URL changes with the version.
    noteState(e, { exists: true, size: 20, mtime: 6 });
    expect(e.snap).toEqual({ status: 'direct', version: '20-6' });
    release(e);
    expect(mediaCacheStats().entries).toBe(0);
  });

  it('a PDF a build is still writing does not replace the copy shown; read again, then shown', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    files['/p/paper.pdf'] = { body: PDF('first'), mtime: 1000 };
    const e = acquire('m', '/p/paper.pdf', 'application/pdf');
    await refresh(e);
    const first = e.snap.blob;
    // Half written: the header, not the end.
    files['/p/paper.pdf'] = { body: enc('%PDF-1.7\nhalf of it'), mtime: 2000 };
    noteState(e, { exists: true, size: files['/p/paper.pdf'].body.length, mtime: 2000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(e.snap.blob).toBe(first);
    expect(calls).toHaveLength(2);
    // The build finishes (the same version, as a slow writer's stat may say).
    files['/p/paper.pdf'] = { body: PDF('second'), mtime: 2000 };
    await vi.advanceTimersByTimeAsync(INCOMPLETE_RETRY_MS);
    expect(calls).toHaveLength(3);
    expect(await e.snap.blob!.text()).toContain('second');
    release(e);
  });

  it('a version that stays incomplete is read at most a few times', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    files['/p/paper.pdf'] = { body: PDF('first'), mtime: 1000 };
    const e = acquire('m', '/p/paper.pdf', 'application/pdf');
    await refresh(e);
    files['/p/paper.pdf'] = { body: enc('%PDF-1.7 broken'), mtime: 2000 };
    noteState(e, { exists: true, size: 15, mtime: 2000 });
    await vi.advanceTimersByTimeAsync(INCOMPLETE_RETRY_MS * (MAX_INCOMPLETE + 2));
    expect(calls).toHaveLength(1 + MAX_INCOMPLETE);
    noteState(e, { exists: true, size: 15, mtime: 2000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(1 + MAX_INCOMPLETE);
    expect(await e.snap.blob!.text()).toContain('first');
    release(e);
  });

  it('a failed check keeps the copy: a file removed while a build writes it, a machine away', async () => {
    files['/p/fig.png'] = { body: enc('png'), mtime: 1 };
    const e = acquire('m', '/p/fig.png', 'image/png');
    await refresh(e);
    const url = e.snap.url;
    delete files['/p/fig.png'];
    await refresh(e, true);
    expect(e.snap).toMatchObject({ status: 'ready', url });
    offline = true;
    await refresh(e, true);
    expect(e.snap).toMatchObject({ status: 'ready', url });
    release(e);
    // Never read: the failure is shown.
    const gone = acquire('m', '/p/none.png', 'image/png');
    offline = false;
    await refresh(gone);
    expect(gone.snap.status).toBe('error');
    release(gone);
  });

  it('its watch reads the file again only for another version', async () => {
    files['/p/fig.webp'] = { body: enc('png'), mtime: 1 };
    const e = acquire('m', '/p/fig.webp', 'image/webp');
    await refresh(e);
    noteState(e, { exists: true, size: 3, mtime: 1 });
    noteState(e, { exists: false, size: 0, mtime: 0 });
    await settle();
    expect(calls).toHaveLength(1);
    files['/p/fig.webp'] = { body: enc('png2'), mtime: 2 };
    noteState(e, { exists: true, size: 4, mtime: 2 });
    await vi.waitFor(() => expect(e.snap.version).toBe('4-2'));
    expect(calls).toHaveLength(2);
    release(e);
  });
});

// A version of a file in a repository (src, the Git plugin's raw route,
// whose ETag names the blob): an entry apart from the file's own, read from
// its URL, its version that ETag, verified (304 keeps it), replaced whole
// by another version even when it does not look complete (a blob is never
// half written), and never shown from its URL: one too large fails.
describe('entries read from a URL of their own', () => {
  const raw = (path: string) => `/api/m/m/p/git/raw?${new URLSearchParams({ repo: '/r', path, source: 'head' })}`;
  let blobs: Record<string, { body: Uint8Array; tag: string }>;
  beforeEach(() => {
    blobs = {};
    const fileFetch = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init?: RequestInit) => {
        const u = new URL(input, 'http://hub');
        if (!u.pathname.endsWith('/raw')) return fileFetch(input, init);
        const inm = (init?.headers as Record<string, string> | undefined)?.['If-None-Match'];
        const path = u.searchParams.get('path')!;
        calls.push({ path: `raw:${path}`, ...(inm ? { inm } : {}) });
        const b = blobs[path];
        if (!b) return new Response('{"error":"not_found"}', { status: 404 });
        if (b.body.length > 8) return new Response('{"error":"too_large"}', { status: 413 });
        if (inm === b.tag) return new Response(null, { status: 304, headers: { ETag: b.tag } });
        return new Response(b.body.slice(), { headers: { ETag: b.tag } });
      }),
    );
  });

  it('a version kept by its URL, verified by its blob, never shown from its URL', async () => {
    files['/r/fig.png'] = { body: enc('PNG-w'), mtime: 1 };
    blobs['fig.png'] = { body: enc('PNG-h'), tag: '"aaa"' };
    const file = acquire('m', '/r/fig.png', 'image/png');
    const version = acquire('m', '/r/fig.png', 'image/png', raw('fig.png'));
    expect(version).not.toBe(file);
    await refresh(version);
    expect(version.snap).toMatchObject({ status: 'ready', version: '"aaa"' });
    expect(new TextDecoder().decode(await version.snap.blob!.arrayBuffer())).toBe('PNG-h');
    await refresh(version, true);
    expect(calls).toEqual([{ path: 'raw:fig.png' }, { path: 'raw:fig.png', inm: '"aaa"' }]);
    expect(version.snap.version).toBe('"aaa"');
    // Another version, no PNG's end in it: shown all the same.
    blobs['fig.png'] = { body: enc('PNG-i'), tag: '"bbb"' };
    await refresh(version, true);
    expect(version.snap.version).toBe('"bbb"');
    expect(new TextDecoder().decode(await version.snap.blob!.arrayBuffer())).toBe('PNG-i');
    // Too large for the hub to send: it fails, its URL is not shown.
    blobs['big.png'] = { body: enc('PNG-too-large'), tag: '"ccc"' };
    const big = acquire('m', '/r/big.png', 'image/png', raw('big.png'));
    await refresh(big);
    expect(big.snap.status).toBe('error');
    for (const e of [file, version, big]) release(e);
  });
});

describe('complete files', () => {
  it('knows a PDF, PNG, GIF and JPEG cut short', () => {
    expect(looksComplete('application/pdf', PDF('x'))).toBe(true);
    expect(looksComplete('application/pdf', enc('%PDF-1.7 no end'))).toBe(false);
    expect(looksComplete('application/pdf', enc('no header %%EOF'))).toBe(false);
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
    expect(looksComplete('image/png', png)).toBe(true);
    expect(looksComplete('image/png', png.subarray(0, 10))).toBe(false);
    expect(looksComplete('image/gif', enc('GIF89a;'))).toBe(true);
    expect(looksComplete('image/gif', enc('GIF89a'))).toBe(false);
    expect(looksComplete('image/jpeg', new Uint8Array([0xff, 0xd8, 1, 2, 0xff, 0xd9, 0, 0]))).toBe(true);
    expect(looksComplete('image/jpeg', new Uint8Array([0xff, 0xd8, 1, 2]))).toBe(false);
    expect(looksComplete('image/webp', enc('RIFF'))).toBe(true);
    expect(looksComplete('image/png', new Uint8Array())).toBe(false);
  });
});

describe('MediaView', () => {
  const ui = withTestRoot();
  const flush = async () => {
    for (let i = 0; i < 4; i++) await act(async () => void (await settle()));
  };

  it('shows loading while the file is read the first time', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise(() => {})),
    );
    await ui.renderAsync(createElement(MediaView, { m: 'm', path: '/p/slow.png' }));
    expect(ui.host.textContent).toBe(t('preview.loading'));
  });

  it('unmounted and mounted again, the image is shown at once and its file read once', async () => {
    files['/p/cat.png'] = { body: enc('png!'), mtime: 7 };
    await ui.renderAsync(createElement(MediaView, { m: 'm', path: '/p/cat.png' }));
    await flush();
    const src = ui.host.querySelector('img')?.getAttribute('src');
    expect(src).toMatch(/^blob:/);
    for (let i = 0; i < 3; i++) {
      await ui.renderAsync(createElement('div'));
      await ui.renderAsync(createElement(MediaView, { m: 'm', path: '/p/cat.png' }));
      // Shown at once from the cache.
      expect(ui.host.querySelector('img')?.getAttribute('src')).toBe(src);
      await flush();
    }
    expect(calls.filter((c) => !c.inm)).toHaveLength(1);
  });

  it('drops the mounted copy and validator when the session identity changes or the hub reconnects', async () => {
    files['/p/cat.png'] = { body: enc('png!'), mtime: 7 };
    applySession({ user: 'one' });
    await ui.renderAsync(createElement(MediaView, { m: 'm', path: '/p/cat.png' }));
    await flush();
    const url = ui.host.querySelector('img')?.getAttribute('src');
    expect(url).toMatch(/^blob:/);
    const revoke = vi.spyOn(URL, 'revokeObjectURL');
    await act(async () => applySession({ user: 'two' }));
    await flush();
    expect(revoke).toHaveBeenCalledWith(url);
    expect(ui.host.querySelector('img')?.getAttribute('src')).not.toBe(url);
    await act(async () => emitReconnect());
    await flush();
    expect(calls).toEqual(Array.from({ length: 3 }, () => ({ path: '/p/cat.png' })));
  });

  it('does not reuse an object URL after target replacement or remove and add in the same render', async () => {
    files['/p/demo.gif'] = { body: enc('test;'), mtime: 1 };
    await ui.renderAsync(createElement(MediaView, { m: 'm', path: '/p/demo.gif' }));
    await flush();
    const url = () => ui.host.querySelector('img')?.getAttribute('src');
    const original = url();
    files['/p/demo.gif'] = { body: enc('next;'), mtime: 1 };
    const replacement = { ...machine('m'), target: 'other.example' };
    await act(async () => useStore.setState({ machines: { m: replacement } }));
    await flush();
    expect(url()).toMatch(/^blob:/);
    expect(url()).not.toBe(original);
    const other = url();
    await act(async () => {
      useStore.setState({ machines: {} });
      useStore.setState({ machines: { m: replacement } });
    });
    await flush();
    expect(url()).toMatch(/^blob:/);
    expect(url()).not.toBe(other);
    expect(calls).toEqual(Array.from({ length: 3 }, () => ({ path: '/p/demo.gif' })));
  });

  it('a file that cannot be read says why', async () => {
    await ui.renderAsync(createElement(MediaView, { m: 'm', path: '/p/none.png' }));
    await flush();
    expect(ui.host.querySelector('.error')?.textContent).toMatch(/could not be read/);
    expect(ui.host.querySelector('img')).toBeNull();
  });
});
