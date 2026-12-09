// @vitest-environment jsdom
//
// The file explorer's selection count and Properties (plugins/files
// properties.ts, PropertiesDialog.tsx): what the rows selected are, the
// rows and notes the dialog shows of what the machine counted, the request
// that asks it and its end when the dialog closes, and the context menu's
// entry.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {}, send: () => {}, connected: true } }));
vi.mock('../plugins/monaco', () => ({ createEditor: vi.fn(), loadMonaco: vi.fn() }));

import { t } from '../i18n';
import { isItem } from '../contextMenu';
import { useStore } from '../state/store';
import { definePlugins } from '../plugins/registry';
import { filesPlugin } from '../plugins/files';
import type { Usage } from '../plugins/files/api';
import { menuFor } from '../plugins/files/ops';
import { useTree } from '../plugins/files/tree';
import {
  closeProperties,
  countsText,
  modeText,
  propertiesName,
  propertyNotes,
  propertyRows,
  selectionCounts,
  selectionText,
  showProperties,
  sizeText,
  useProperties,
  type PropertiesRequest,
} from '../plugins/files/properties';
import { FileProperties } from '../plugins/files/PropertiesDialog';
import { containSelections } from '../selectionScope';
import { isMac } from '../keys';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
definePlugins([filesPlugin]);

const usage = (o: Partial<Usage> = {}): Usage => ({
  items: [],
  files: 0,
  dirs: 0,
  links: 0,
  others: 0,
  size: 0,
  disk: 0,
  skipped: 0,
  unreadable: 0,
  ...o,
});
const rows = (req: PropertiesRequest) => Object.fromEntries(propertyRows(req).map((r) => [r.key, r.value]));

describe('selection count', () => {
  it('counts the files and folders the tree shows, saying both', () => {
    const kinds = new Map([
      ['/p/a', false],
      ['/p/b', false],
      ['/p/d', true],
    ]);
    expect(selectionCounts(['/p/a', '/p/b', '/p/d', '/p/hidden/x'], kinds)).toEqual({ files: 2, folders: 1 });
    expect(selectionText({ files: 2, folders: 1 })).toBe(
      `${t('files.selected', { n: 3 })} · ${t('files.count.files', { n: 2 })}, ${t('files.count.folder', { n: 1 })}`,
    );
    expect(selectionText({ files: 0, folders: 4 })).toBe(`${t('files.selected', { n: 4 })} · ${t('files.count.folders', { n: 4 })}`);
  });

  it('says counts, sizes and permissions as people read them', () => {
    expect(countsText({ file: 1, folder: 0, link: 2, other: 0 })).toBe(
      `${t('files.count.file', { n: 1 })}, ${t('files.count.links', { n: 2 })}`,
    );
    expect(countsText({ file: 0, folder: 0 })).toBe(t('files.props.empty'));
    expect(sizeText(12)).toBe('12 B');
    expect(sizeText(2048)).toBe(t('files.props.sizeValue', { size: '2.0 KB', bytes: (2048).toLocaleString('en') }));
    expect(modeText(0o755)).toBe('rwxr-xr-x (755)');
    expect(modeText(0o1777)).toBe('rwxrwxrwt (1777)');
    expect(modeText(0o4644)).toBe('rwSr--r-- (4644)');
  });
});

describe('Properties rows', () => {
  it('shows what one folder is, holds (itself left out), when it changed and its permissions', () => {
    const req: PropertiesRequest = { m: 'm', paths: ['/home/u/src'], dirs: ['/home/u/src'] };
    expect(propertiesName(req)).toBe('src');
    // Before the machine answers: what the tree knows, the totals counting.
    expect(rows(req)).toEqual({
      kind: t('files.props.kind.folder'),
      location: '/home/u',
      contains: t('files.props.counting'),
      size: t('files.props.counting'),
      disk: t('files.props.counting'),
    });
    req.usage = usage({
      items: [{ path: '/home/u/src', exists: true, is_dir: true, size: 96, mtime: 1_700_000_000_000, mode: 0o755 }],
      files: 12,
      dirs: 3,
      links: 1,
      size: 5000,
      disk: 8192,
    });
    const r = rows(req);
    expect(r.contains).toBe(countsText({ file: 12, folder: 2, link: 1 }));
    expect(r.size).toBe(sizeText(5000));
    expect(r.disk).toBe(sizeText(8192));
    expect(r.permissions).toBe('rwxr-xr-x (755)');
    expect(r.modified).toBeTruthy();
    expect(propertyNotes(req)).toEqual([]);
  });

  it('says "at least" and why when the machine stopped counting, and what it could not count', () => {
    const req: PropertiesRequest = {
      m: 'm',
      paths: ['/big'],
      dirs: [],
      usage: usage({
        items: [{ path: '/big', exists: true, is_dir: true, size: 4096, mtime: 1 }],
        files: 200_000,
        dirs: 1,
        size: 10,
        partial: 'entries',
        unreadable: 2,
        skipped: 1,
      }),
    };
    const r = rows(req);
    expect(r.contains).toBe(t('files.props.atLeast', { value: countsText({ file: 200_000 }) }));
    expect(r.size).toBe(t('files.props.atLeast', { value: '10 B' }));
    expect(propertyNotes(req)).toEqual([
      t('files.props.partial.entries'),
      t('files.props.unreadable', { n: 2 }),
      t('files.props.skipped', { n: 1 }),
    ]);
    expect(propertyNotes({ ...req, usage: usage({ partial: 'time' }) })).toEqual([t('files.props.partial.time')]);
  });

  it('shows a file, a link and a path no longer there as what they are', () => {
    const file = rows({
      m: 'm',
      paths: ['/p/a.txt'],
      dirs: [],
      usage: usage({ items: [{ path: '/p/a.txt', exists: true, size: 3, mtime: 1, mode: 0o644 }], files: 1, size: 3, disk: 4096 }),
    });
    expect([file.kind, file.contains, file.size, file.permissions]).toEqual([
      t('files.props.kind.file'),
      undefined,
      '3 B',
      'rw-r--r-- (644)',
    ]);
    const link = rows({
      m: 'm',
      paths: ['/p/l'],
      dirs: [],
      usage: usage({ items: [{ path: '/p/l', exists: true, is_link: true, size: 9, mtime: 1 }], links: 1, size: 9 }),
    });
    expect(link.kind).toBe(t('files.props.kind.link'));
    const gone = rows({ m: 'm', paths: ['/p/x'], dirs: [], usage: usage({ items: [{ path: '/p/x', exists: false, size: 0, mtime: 0 }] }) });
    expect(gone).toEqual({ kind: t('files.props.kind.missing'), location: '/p' });
  });

  it('shows several paths: what they are, their folder when they share one, and the totals', () => {
    const req: PropertiesRequest = {
      m: 'm',
      paths: ['/p/a', '/p/d', '/p/e'],
      dirs: ['/p/d', '/p/e'],
      usage: usage({
        items: [
          { path: '/p/a', exists: true, size: 1, mtime: 1 },
          { path: '/p/d', exists: true, is_dir: true, size: 1, mtime: 1 },
          { path: '/p/e', exists: true, is_dir: true, size: 1, mtime: 1 },
        ],
        files: 5,
        dirs: 4,
        size: 100,
      }),
    };
    expect(propertiesName(req)).toBe(t('files.items', { n: 3 }));
    expect(rows(req)).toEqual({
      selected: countsText({ file: 1, folder: 2 }),
      location: '/p',
      total: countsText({ file: 5, folder: 4 }),
      size: '100 B',
      disk: '0 B',
    });
    expect(rows({ ...req, paths: ['/p/a', '/q/b'], dirs: [] }).location).toBeUndefined();
  });
});

describe('Properties dialog', () => {
  let host: HTMLDivElement;
  let root: Root;
  let calls: Array<{ url: string; body: unknown; signal?: AbortSignal }>;
  let answer: (body: { paths: string[] }) => Promise<Response>;
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });

  beforeEach(async () => {
    calls = [];
    answer = async (b) =>
      json(
        usage({
          items: b.paths.map((path) => ({ path, exists: true, is_dir: true, size: 1, mtime: 1 })),
          files: 2,
          dirs: 1,
          size: 2048,
          disk: 8192,
        }),
      );
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ url: new URL(input, 'http://x').pathname, body, signal: init?.signal ?? undefined });
      return answer(body);
    });
    useStore.getState().setViewOnly(false);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root.render(createElement(FileProperties)));
  });
  afterEach(async () => {
    closeProperties();
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  const dialog = () => document.querySelector<HTMLElement>('.files-props');
  const value = (key: string) => dialog()?.querySelector(`.files-props-row[data-key="${key}"] dd`)?.textContent;

  it('asks the machine when opened and shows what it counted; Escape closes it', async () => {
    await act(async () => showProperties('m', ['/home/u/src'], () => true));
    expect(calls).toEqual([{ url: '/api/m/m/p/files/usage', body: { paths: ['/home/u/src'] }, signal: expect.any(AbortSignal) }]);
    expect(dialog()?.getAttribute('aria-label')).toBe(t('files.properties'));
    expect(value('contains')).toBe(countsText({ file: 2 }));
    expect(value('size')).toBe(sizeText(2048));
    await act(async () => dialog()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(dialog()).toBeNull();
  });

  it("selects all of the dialog's text, not the window's, from its buttons too", async () => {
    const off = containSelections(window);
    try {
      await act(async () => showProperties('m', ['/home/u/src'], () => true));
      for (const el of [document.activeElement!, dialog()!.querySelector('.modal-head button')!]) {
        const e = new KeyboardEvent('keydown', { key: 'a', metaKey: isMac, ctrlKey: !isMac, bubbles: true, cancelable: true });
        document.getSelection()!.removeAllRanges();
        el.dispatchEvent(e);
        expect(e.defaultPrevented).toBe(true);
        expect(document.getSelection()!.toString()).toBe(dialog()!.textContent);
      }
      expect(document.activeElement?.textContent).toBe(t('files.props.close'));
    } finally {
      off();
      document.getSelection()!.removeAllRanges();
    }
  });

  it('stops the walk when closed before the machine answers, and shows nothing it answers after', async () => {
    let release!: () => void;
    answer = async (b) => {
      await new Promise<void>((r) => (release = r));
      return json(usage({ items: b.paths.map((path) => ({ path, exists: true, size: 1, mtime: 1 })), files: 1 }));
    };
    let shown!: Promise<void>;
    await act(async () => {
      shown = showProperties('m', ['/a', '/b'], () => false);
    });
    expect(value('total')).toBe(t('files.props.counting'));
    expect(dialog()?.querySelector('.dialog-body')?.getAttribute('aria-busy')).toBe('true');
    await act(async () => dialog()!.querySelector<HTMLButtonElement>('.dialog-actions button')!.click());
    expect(calls[0].signal?.aborted).toBe(true);
    expect(dialog()).toBeNull();
    release();
    await act(async () => shown);
    expect(useProperties.getState().req).toBeUndefined();
  });

  it('says why nothing came: another walk running, an older node', async () => {
    answer = async () => json({ error: 'busy', message: 'busy' }, 429);
    await act(async () => showProperties('m', ['/a'], () => true));
    expect(dialog()?.querySelector('.files-props-note.error')?.textContent).toBe(t('files.props.busy'));
    expect(value('size')).toBe('—');
    answer = async () => json({ error: 'outdated', message: 'old' }, 400);
    await act(async () => showProperties('m', ['/a'], () => true));
    expect(dialog()?.querySelector('.files-props-note.error')?.textContent).toBe(t('files.error.outdated'));
  });

  it('is the last entry of the context menu, also on a view-only page, for the selection or the root', async () => {
    useTree.setState({ m: 'm', root: '/home/u/src', selection: [] });
    const isDir = (p: string) => p === '/home/u/src/lib';
    for (const viewOnly of [false, true]) {
      useStore.getState().setViewOnly(viewOnly);
      for (const paths of [['/home/u/src/lib', '/home/u/src/a.go'], []]) {
        const last = menuFor('m', paths, isDir).filter(isItem).at(-1)!;
        expect(last.label).toBe(t('files.properties'));
        await act(async () => {
          last.run?.();
          await new Promise((r) => setTimeout(r, 0));
        });
        expect(calls.at(-1)?.body).toEqual({ paths: paths.length ? paths : ['/home/u/src'] });
      }
    }
    expect(useProperties.getState().req?.dirs).toEqual(['/home/u/src']);
  });
});
