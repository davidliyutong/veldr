// @vitest-environment jsdom
//
// Files and folders dropped or pasted on a terminal (objectDrops.ts): of
// its machine their paths go in, shell-quoted, where they are; another
// machine's files are copied into the terminal's folder first, through the
// page (read from their machine while they are uploaded), and their new
// paths go in; folders of another machine are left with a note; what
// cannot go in is refused, saying why. remoteEntries lists what another
// machine's paths hold, never following a link into a folder.

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeUpload } from './fakeUpload';
import { pathRef, type ObjectRef } from '../objects';
import type { DragOffer } from '../ui/objectTransfer';

vi.mock('../lib/conn', () => ({ conn: { send: () => {}, sendNow: () => {}, setTheme: () => {} } }));

/** What the machines hold: folders' listings and files' bytes. */
const LISTINGS: Record<string, Array<{ name: string; is_dir: boolean; size: number; is_link?: boolean }>> = {
  '/w': [
    { name: 'src', is_dir: true, size: 0 },
    { name: 'notes.md', is_dir: false, size: 5 },
    { name: 'it’s.txt', is_dir: false, size: 3 },
  ],
  '/w/src': [
    { name: 'deep', is_dir: true, size: 0 },
    { name: 'loop', is_dir: true, size: 0, is_link: true },
    { name: 'a.ts', is_dir: false, size: 2 },
  ],
  '/w/src/deep': [{ name: 'b.ts', is_dir: false, size: 1 }],
};
const reads: string[] = [];
const directCopies: Array<{ from: string; path: string; name?: string; dir?: string }> = [];
let hubSupportsCopyFrom = true;

/** The hub: listings and files of machine "local", hub-direct copies, uploads (FakeUpload). */
function hubFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const url = new URL(String(input), 'http://hub');
  if (url.pathname.endsWith('/upload')) return FakeUpload.fetch(input, init);
  if (url.pathname === '/api/m/ws2/copy-from') {
    if (!hubSupportsCopyFrom)
      return Promise.resolve(new Response('404 Not Found', { status: 404, headers: { 'Content-Type': 'text/plain' } }));
    const body = JSON.parse(String(init.body ?? '{}')) as { from: string; path: string; name?: string; dir?: string };
    if (body.path.endsWith('gone.md')) return Promise.resolve(Response.json({ error: 'not_found', message: 'not found' }, { status: 404 }));
    directCopies.push(body);
    const dest = `${body.dir ?? '/home/u/uploads'}/${body.name}`;
    const ndjson = [
      { t: 'progress', sent: 1, total: 2 },
      { t: 'sent', sent: 2, total: 2 },
      { t: 'done', stat: { name: body.name, size: 2, path: dest } },
    ]
      .map((l) => `${JSON.stringify(l)}\n`)
      .join('');
    return Promise.resolve(new Response(ndjson, { status: 200, headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8' } }));
  }
  const path = url.searchParams.get('path') ?? '';
  if (url.pathname === '/api/m/local/list') {
    const entries = LISTINGS[path];
    return Promise.resolve(
      entries
        ? Response.json({ dir: { name: path, path, is_dir: true }, entries })
        : Response.json({ error: 'not_found' }, { status: 404 }),
    );
  }
  if (url.pathname === '/api/m/local/file') {
    reads.push(path);
    if (path.endsWith('gone.md'))
      return Promise.resolve(new Response('Not Found', { status: 404, headers: { 'X-Error-Code': 'not_found' } }));
    return Promise.resolve(new Response('bytes'));
  }
  return Promise.resolve(Response.json({ error: 'not_found' }, { status: 404 }));
}

let store: typeof import('../state/store');
let drops: typeof import('../objectDrops');
let terms: typeof import('../state/terms').terms;
const toasts = () => store.useStore.getState().toasts.map((x) => x.msg);
const uploads = () => FakeUpload.requests.map((r) => decodeURIComponent(r.url));

beforeAll(async () => {
  store = await import('../state/store');
  drops = await import('../objectDrops');
  terms = (await import('../state/terms')).terms;
});

beforeEach(() => {
  vi.stubGlobal('fetch', hubFetch);
  FakeUpload.reset();
  FakeUpload.reply = (u) => {
    const q = new URL(u, 'http://hub').searchParams;
    return [200, { name: q.get('name'), size: 0, path: `${q.get('dir') ?? '/home/u/uploads'}/${q.get('name')}` }];
  };
  reads.length = 0;
  directCopies.length = 0;
  hubSupportsCopyFrom = true;
  vi.spyOn(terms, 'directory').mockReturnValue('/home/u/proj');
  store.useStore.setState({
    viewOnly: false,
    toasts: [],
    machines: {
      local: { id: 'local', label: 'Mac', kind: 'local', session: 'default', enabled: true, status: 'ready', info: { home: '/Users/u' } },
      ws2: { id: 'ws2', label: 'ws2', kind: 'ssh', session: 'default', enabled: true, status: 'ready', info: { home: '/home/u' } },
    },
  } as never);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const offer = (refs?: ObjectRef[], o: Partial<DragOffer> = {}): DragOffer => ({
  refs,
  kinds: new Set(refs?.map((r) => r.kind) ?? []),
  files: false,
  alt: false,
  ...o,
});

describe('a terminal says what a drop does', () => {
  const verdict = (o: DragOffer, m = 'ws2') => drops.terminalDropVerdict(m, 't1', o);

  it('for files and folders of its machine: their paths', () => {
    expect(verdict(offer([pathRef('ws2', '/home/u/a')]))).toBe('Insert its path');
    expect(verdict(offer([pathRef('ws2', '/home/u/a'), pathRef('ws2', '/home/u/d', true), pathRef('ws2', '/b')]))).toBe('Insert 3 paths');
  });

  it('for another machine’s files: where they are copied first; its folders are refused', () => {
    expect(verdict(offer([pathRef('local', '/w/notes.md'), pathRef('local', '/w/src', true)]))).toBe(
      'Copy 1 file(s) to ws2:~/proj, then insert the paths',
    );
    expect(verdict(offer([pathRef('local', '/w/src', true)]))).toEqual({
      refuse: 'Folders are not copied into a terminal of ws2: drop them on its explorer.',
    });
    vi.mocked(terms.directory).mockReturnValue(undefined);
    expect(verdict(offer([pathRef('local', '/w/notes.md')]))).toBe('Copy 1 file(s) to ws2, then insert the paths');
  });

  it('for the computer’s files, several machines’, another window’s, and a view-only page', () => {
    expect(verdict(offer(undefined, { files: true }))).toBe('Upload into ws2:~/proj, then insert the paths');
    expect(verdict(offer([pathRef('local', '/a'), pathRef('ws2', '/b')]))).toEqual({
      refuse: 'These are on several machines: drop those of one at a time.',
    });
    expect(verdict(offer(undefined, { kinds: new Set(['file']) }))).toBe('Insert the paths');
    store.useStore.setState({ viewOnly: true });
    expect(verdict(offer([pathRef('ws2', '/home/u/a')]))).toEqual({ refuse: 'This page is view only.' });
  });
});

describe('a terminal’s drop', () => {
  it('of its machine: the paths, shell-quoted, where they are', async () => {
    const text = await drops.terminalDropText('ws2', 't1', {
      refs: [pathRef('ws2', '/home/u/it’s here'), pathRef('ws2', "/home/u/o'k")],
      alt: false,
    });
    expect(text).toBe(`'/home/u/it’s here' '/home/u/o'\\''k' `);
    expect(uploads()).toEqual([]);
  });

  it('of another machine: its files copied directly on the hub into the terminal’s folder, the new paths pasted; folders left', async () => {
    const text = await drops.terminalDropText('ws2', 't1', {
      refs: [pathRef('local', '/w/notes.md'), pathRef('local', '/w/src', true), pathRef('local', '/w/it’s.txt')],
      alt: false,
    });
    expect(text).toBe(`/home/u/proj/notes.md '/home/u/proj/it’s.txt' `);
    expect(directCopies).toEqual([
      expect.objectContaining({
        from: 'local',
        path: '/w/notes.md',
        name: 'notes.md',
        dir: '/home/u/proj',
        uploadId: expect.any(String),
        sourceFingerprint: 'remote:local:/w/notes.md:5',
      }),
      expect.objectContaining({
        from: 'local',
        path: '/w/it’s.txt',
        name: 'it’s.txt',
        dir: '/home/u/proj',
        uploadId: expect.any(String),
        sourceFingerprint: 'remote:local:/w/it’s.txt:3',
      }),
    ]);
    expect(uploads()).toEqual([]);
    expect(reads).toEqual([]);
    expect(toasts()).toEqual(['Folders cannot be uploaded; 1 skipped.', 'Copying 2 file(s) from Mac to ws2:~/proj…']);
  });

  it('falls back to page-relayed streaming on older hubs without copy-from', async () => {
    hubSupportsCopyFrom = false;
    const text = await drops.terminalDropText('ws2', 't1', {
      refs: [pathRef('local', '/w/notes.md')],
      alt: false,
    });
    expect(text).toBe('/home/u/proj/notes.md ');
    expect(uploads()).toEqual(['/api/m/ws2/upload?name=notes.md&dir=/home/u/proj']);
    expect(reads).toEqual(['/w/notes.md']);
  });

  it('of a file its machine cannot read: says why, pastes nothing', async () => {
    LISTINGS['/w'].push({ name: 'gone.md', is_dir: false, size: 1 });
    try {
      const text = await drops.terminalDropText('ws2', 't1', { refs: [pathRef('local', '/w/gone.md')], alt: false });
      expect(text).toBeUndefined();
      expect(toasts().at(-1)).toMatch(/^Upload failed: /);
      expect(store.useStore.getState().toasts.at(-1)?.kind).toBe('error');
    } finally {
      LISTINGS['/w'].pop();
    }
  });
});

describe('what another machine’s paths hold', () => {
  it('is listed whole, links to folders not followed, what cannot be read counted', async () => {
    const { picked, unreadable } = await drops.remoteEntries('local', ['/w/src', '/w/notes.md', '/w/missing'], new Set(['/w/src']));
    expect(picked.map((e) => [e.rel, e.file?.size])).toEqual([
      ['src', undefined],
      ['src/deep', undefined],
      ['src/deep/b.ts', 1],
      ['src/a.ts', 2],
      ['notes.md', 5],
    ]);
    // The link to a folder, and a path not there.
    expect(unreadable).toBe(2);
  });

  it('stops past its limit', async () => {
    const { picked } = await drops.remoteEntries('local', ['/w/src'], new Set(['/w/src']), 2);
    expect(picked).toHaveLength(3);
  });
});
