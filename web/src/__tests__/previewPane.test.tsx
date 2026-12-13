// @vitest-environment jsdom
//
// PreviewPane binary reload behavior: if a previously cached text file turns
// binary on disk, stale text is cleared and evicted rather than remaining
// visible below the binary notice. MediaView's video keeps one box while it
// loads.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {}, send: () => {}, connected: true } }));

import { MediaView } from '../components/MediaView';
import { PreviewPane, PreviewPaneInHeader, previewDocView } from '../components/PreviewPane';
import { PaneHeader } from '../components/PaneHeader';
import { terms } from '../state/terms';
import * as L from '../workbench/layout';
import { isItem, useMenu } from '../contextMenu';
import { activeFindTarget, resetFindTargets } from '../findTarget';
import { docViewState, resetDocViewState } from '../lib/docViewState';
import { useStore } from '../state/store';
import type { MachineState, MachineStatus } from '../lib/machine';
import { t } from '../i18n';
import { settle } from './fakeTerms';
import { FileWatchService, serviceRegistry } from '../plugins/platform';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const machine = (id: string, status: MachineStatus): MachineState =>
  ({
    id,
    label: id,
    kind: 'ssh',
    target: `${id}.example`,
    enabled: status !== 'disabled',
    status,
    updated_at: 1,
  }) as MachineState;

describe('PreviewPane binary transition', () => {
  let host: HTMLDivElement;
  let root: Root;

  const flush = async () => {
    for (let i = 0; i < 4; i++) await act(async () => void (await settle()));
  };

  beforeEach(() => {
    resetDocViewState();
    useStore.setState({ machines: { m: machine('m', 'ready') }, order: ['m'], viewOnly: false });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    resetFindTargets();
    resetDocViewState();
    useMenu.setState({ menu: undefined });
    vi.unstubAllGlobals();
  });

  it('clears stale cached text when a file turns binary on disk', async () => {
    let payload: string | Uint8Array<ArrayBuffer> = 'plain cached text';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(payload, { status: 200 })),
    );

    await act(async () => {
      root.render(createElement(PreviewPane, { m: 'm', pane: 'preview:p1', path: '/srv/data.txt' }));
    });
    await flush();
    expect(host.textContent).toContain('plain cached text');
    expect(host.querySelector('.error')).toBeNull();

    // Unmount and remount after the file becomes binary (contains NUL bytes).
    payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]);
    await act(async () => root.unmount());
    root = createRoot(host);
    await act(async () => {
      root.render(createElement(PreviewPane, { m: 'm', pane: 'preview:p1', path: '/srv/data.txt' }));
    });
    await flush();
    expect(host.querySelector('[data-preview-binary]')?.textContent).toContain(t('preview.binary'));
    // What can be done with it: download it.
    expect(host.querySelector('[data-preview-binary] button')?.textContent).toBe(t('preview.download'));
    expect(host.textContent).not.toContain('plain cached text');
    expect(host.querySelector('.text-preview')).toBeNull();

    // A subsequent remount does not re-hydrate the evicted stale text either.
    await act(async () => root.unmount());
    root = createRoot(host);
    await act(async () => {
      root.render(createElement(PreviewPane, { m: 'm', pane: 'preview:p1', path: '/srv/data.txt' }));
    });
    await flush();
    expect(host.querySelector('[data-preview-binary]')?.textContent).toContain(t('preview.binary'));
    expect(host.textContent).not.toContain('plain cached text');
  });

  // A text file shown again is shown at once and only asked whether it
  // changed (If-None-Match: 304); a change the pane follows
  // (FileWatchService.followFile) loads it again.
  it('asks whether a text shown again changed, and loads it again when it does', async () => {
    let listener: ((s: { exists: boolean; size: number; mtime: number }) => void) | undefined;
    const disposeWatch = serviceRegistry.provide(FileWatchService, {
      followFile: (_m, _p, l) => {
        listener = l;
        return () => {};
      },
      useFileGone: () => false,
      useFileGoneLabel: () => undefined,
    });
    let file = { text: 'one', mtime: 1 };
    const asked: Array<string | undefined> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const inm = (init?.headers as Record<string, string>)['If-None-Match'];
        asked.push(inm);
        const etag = `W/"${file.text.length.toString(16)}-${file.mtime.toString(16)}"`;
        if (inm === etag) return new Response(null, { status: 304, headers: { ETag: etag } });
        return new Response(file.text, { status: 200, headers: { ETag: etag } });
      }),
    );
    try {
      const mount = async () => {
        await act(async () => root.render(createElement(PreviewPane, { m: 'm', pane: 'preview:p2', path: '/srv/notes.txt' })));
        await flush();
      };
      await mount();
      expect(host.textContent).toContain('one');
      await act(async () => root.render(createElement('div')));
      await mount();
      expect(host.textContent).toContain('one');
      expect(asked).toEqual([undefined, 'W/"3-1"']);
      // The file changes: told (its first state, then the new one).
      await act(async () => listener!({ exists: true, size: 3, mtime: 1 }));
      file = { text: 'two!', mtime: 2 };
      await act(async () => listener!({ exists: true, size: 4, mtime: 2 }));
      await flush();
      expect(host.textContent).toContain('two!');
      expect(asked).toHaveLength(3);
    } finally {
      await act(async () => disposeWatch.dispose());
    }
  });

  it('supports in-pane find with highlighting/stepping and body right-click context menu', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('Alpha beta ALPHA alpha.', { status: 200 })),
    );
    await act(async () => {
      root.render(createElement(PreviewPane, { m: 'm', pane: 'preview:p3', path: '/srv/doc.txt' }));
    });
    await flush();

    // Right-click preview body opens context menu with Find, Copy Path, Download.
    const body = host.querySelector<HTMLElement>('.preview-body')!;
    await act(async () => body.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 10, clientY: 10 })));
    const items = (useMenu.getState().menu?.entries ?? []).filter(isItem);
    expect(items.map((i) => i.label)).toContain(t('preview.find'));
    expect(items.map((i) => i.label)).toContain(t('preview.copyPath'));
    expect(items.map((i) => i.label)).toContain(t('preview.download'));

    // Trigger Find via FindTarget (focus inside preview pane).
    host.querySelector<HTMLElement>('.preview')!.focus();
    const target = activeFindTarget();
    expect(target?.id).toBe('pane:m:preview:p3');
    await act(async () => target!.open('alpha'));

    const marks = () => [...host.querySelectorAll('mark.preview-find-mark')];
    expect(marks()).toHaveLength(3);
    expect(marks()[0].classList.contains('current')).toBe(true);
    expect(host.querySelector('.find-count')?.textContent).toBe('1 of 3');

    await act(async () => target!.next?.());
    expect(marks()[1].classList.contains('current')).toBe(true);
    expect(host.querySelector('.find-count')?.textContent).toBe('2 of 3');

    // Toggle Match Case -> only exact lowercase "alpha" matches.
    const caseBtn = host.querySelector<HTMLButtonElement>(`button[aria-label="${t('find.matchCase')}"]`)!;
    await act(async () => caseBtn.click());
    expect(marks()).toHaveLength(1);
    expect(host.querySelector('.find-count')?.textContent).toBe('1 of 1');

    // Close find removes highlights cleanly.
    await act(async () => target!.close?.());
    expect(host.querySelector('.find-bar')).toBeNull();
    expect(marks()).toHaveLength(0);
  });

  it('highlights rendered Markdown preview matches and cleans up cleanly on close and toggle', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('# Heading\n\nFind **needle** and another needle here.\n', { status: 200 })),
    );
    await act(async () => {
      root.render(createElement(PreviewPane, { m: 'm', pane: 'preview:md1', path: '/srv/README.md' }));
    });
    await flush();

    host.querySelector<HTMLElement>('.preview')!.focus();
    const target = activeFindTarget();
    await act(async () => target!.open('needle'));
    expect(host.querySelectorAll('mark.preview-find-mark')).toHaveLength(2);
    expect(host.querySelector('.find-count')?.textContent).toBe('1 of 2');

    // Switching to raw source while find is open stays healthy and still highlights both matches.
    const toggle = host.querySelector<HTMLButtonElement>(`button[aria-label="${t('preview.source')}"]`)!;
    await act(async () => toggle.click());
    expect(host.querySelectorAll('mark.preview-find-mark')).toHaveLength(2);

    await act(async () => target!.close?.());
    expect(host.querySelectorAll('mark.preview-find-mark')).toHaveLength(0);
  });

  it('persists and restores text and directory preview scroll across unmount/remount via DocumentViewStateStore', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('line\n'.repeat(200), { status: 200 })),
    );
    await act(async () => {
      root.render(createElement(PreviewPane, { m: 'm', pane: 'preview:s1', path: '/srv/long.txt' }));
    });
    await flush();

    const body = host.querySelector<HTMLElement>('.preview-body')!;
    Object.defineProperty(body, 'scrollHeight', { value: 2000, configurable: true });
    Object.defineProperty(body, 'clientHeight', { value: 400, configurable: true });
    body.scrollTop = 640;
    await act(async () => void body.dispatchEvent(new Event('scroll')));

    // Unmount flushes scroll state to Tier 2.
    await act(async () => root.unmount());
    expect(docViewState.getTier2('m', '/srv/long.txt', previewDocView)).toEqual({
      kind: 'preview',
      scrollTop: 640,
      ratio: 0.4,
    });

    // Reopen in a brand-new preview pane: restores saved scrollTop automatically!
    const proto = HTMLElement.prototype;
    Object.defineProperty(proto, 'scrollHeight', { value: 2000, configurable: true });
    Object.defineProperty(proto, 'clientHeight', { value: 400, configurable: true });
    try {
      root = createRoot(host);
      await act(async () => {
        root.render(createElement(PreviewPane, { m: 'm', pane: 'preview:s2', path: '/srv/long.txt' }));
      });
      await flush();
      expect(host.querySelector<HTMLElement>('.preview-body')?.scrollTop).toBe(640);
    } finally {
      delete (proto as { scrollHeight?: number }).scrollHeight;
      delete (proto as { clientHeight?: number }).clientHeight;
    }
  });
});

// A preview's controls are its pane's header's (one row): its file's
// actions, folding with the pane's own; a folder is the kit's List; a
// first read shows that it loads, a failure offers to try again, and a file
// of bytes says what can be done with it.
describe('PreviewPane in its pane', () => {
  let host: HTMLDivElement;
  let root: Root;
  const flush = async () => {
    for (let i = 0; i < 4; i++) await act(async () => void (await settle()));
  };
  beforeEach(() => {
    resetDocViewState();
    useStore.setState({ machines: { m: machine('m', 'ready') }, order: ['m'], viewOnly: false });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    resetFindTargets();
    useMenu.setState({ menu: undefined });
    vi.unstubAllGlobals();
  });

  it('puts its actions into the pane’s header, Download among them', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('# Title\n', { status: 200 })),
    );
    const leaf = { preview: { id: 'q1', path: '/srv/README.md' } };
    await act(async () =>
      root.render(
        createElement(
          'div',
          null,
          createElement(PaneHeader, { m: 'm', pane: 'preview:q1', leaf, ws: 'w', focused: true, zoomed: false }),
          createElement(PreviewPaneInHeader, { m: 'm', pane: 'preview:q1', path: '/srv/README.md' }),
        ),
      ),
    );
    await flush();
    // No line of its own: its items are the header's, before the pane's own.
    expect(host.querySelector('[data-pane-bar]')).toBeNull();
    const header = host.querySelector('.pane-header')!;
    const labels = [...header.querySelectorAll('.pane-actions button')].map((b) => b.getAttribute('aria-label'));
    expect(labels.slice(0, 2)).toEqual([t('preview.source'), t('preview.download')]);
    expect(labels).toContain(t('command.pane.close'));
  });

  it('lists a folder with the kit’s List, a click showing the entry', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const u = new URL(url, 'http://x');
        if (u.pathname === '/api/m/m/list')
          return new Response(
            JSON.stringify({
              dir: { name: 'srv', path: '/srv', is_dir: true },
              entries: [
                { name: 'docs', is_dir: true, size: 0, mode: 0, mtime: 1 },
                { name: 'a.txt', is_dir: false, size: 2048, mode: 0, mtime: 1 },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        return new Response('a folder', { status: 400, headers: { 'X-Error-Code': 'is_dir' } });
      }),
    );
    const shown: string[] = [];
    const mutate = vi.spyOn(terms, 'mutate').mockImplementation((_m, fn) => {
      const next = fn({
        version: 2,
        workspaces: [{ id: 'w', name: '', cwd: '', tabs: [{ root: { preview: { id: 'q2', path: '/srv' } } }], selected: 0 }],
        selected: 0,
      } as L.Layout);
      const leaf = L.findLeaf(next, 'preview:q2');
      if (leaf && L.isPreviewLeaf(leaf)) shown.push(leaf.preview.path);
      return true;
    });
    try {
      await act(async () => root.render(createElement(PreviewPane, { m: 'm', pane: 'preview:q2', path: '/srv' })));
      await flush();
      const rows = [...host.querySelectorAll<HTMLElement>('.dir-list [role="row"][data-sel-id]')];
      expect(rows.map((r) => r.dataset.selId)).toEqual(['docs', 'a.txt']);
      expect(rows[1].textContent).toContain('2.0 KB');
      await act(async () => rows[0].click());
      expect(shown).toEqual(['/srv/docs']);
    } finally {
      mutate.mockRestore();
    }
  });

  it('says that it loads, and a failure offers to try again', async () => {
    let fail = true;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        await gate;
        return fail
          ? new Response(JSON.stringify({ error: 'io', message: 'input/output error' }), { status: 500 })
          : new Response('fine', { status: 200 });
      }),
    );
    await act(async () => root.render(createElement(PreviewPane, { m: 'm', pane: 'preview:q3', path: '/srv/x.log' })));
    expect(host.querySelector('.ui-loading')).not.toBeNull();
    await act(async () => release());
    await flush();
    expect(host.querySelector('.ui-loading')).toBeNull();
    const retry = host.querySelector<HTMLButtonElement>('.preview-note [data-action="retry"]')!;
    expect(retry).not.toBeNull();
    fail = false;
    await act(async () => retry.click());
    await flush();
    expect(host.textContent).toContain('fine');
    expect(host.querySelector('.preview-note')).toBeNull();
  });
});

// A video of a machine arrives slowly; the element reports 300×150 until
// its metadata, then the picture's size. Sized by those (max-width and
// max-height, centered), its box jumped while it loaded: it takes the
// body's box from the first frame instead, and the element stays.
describe('MediaView video', () => {
  // Node's file system, without its types in the browser project; the
  // tests run in the web UI's directory.
  const fsModule = 'node:fs';
  const rules = async (file: string) => {
    const fs = (await import(/* @vite-ignore */ fsModule)) as { readFileSync(p: string, enc: 'utf8'): string };
    const text = fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const out: Array<{ selectors: string[]; body: Record<string, string> }> = [];
    for (const m of text.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const body = Object.fromEntries(
        m[2]
          .split(';')
          .map((d) => d.split(':').map((s) => s.trim()))
          .filter((d) => d.length === 2 && d[0]),
      );
      out.push({ selectors: m[1].split(',').map((s) => s.trim().replace(/\s+/g, ' ')), body });
    }
    return out;
  };

  it('takes the body’s box from its first frame, whatever size it reports', async () => {
    const css = await rules('src/styles/panes.css');
    const video = css.filter((r) => r.selectors.some((s) => /\bvideo\b|\.preview-video\b/.test(s)));
    expect(video.map((r) => r.selectors)).toEqual([['.preview-body > .preview-video']]);
    expect(video[0].body).toMatchObject({ position: 'absolute', inset: '0', width: '100%', height: '100%' });
    expect(video[0].body).not.toHaveProperty('max-width');
    expect(video[0].body).not.toHaveProperty('margin');
  });

  it('keeps its element while the video loads and the page draws again', async () => {
    useStore.setState({ machines: { m: machine('m', 'ready') }, order: ['m'], viewOnly: false });
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(MediaView, { m: 'm', path: '/srv/clip.mp4' })));
      const video = host.querySelector('video')!;
      expect(video.className).toBe('preview-video');
      for (const ev of ['loadstart', 'progress', 'loadedmetadata', 'resize', 'waiting', 'progress', 'canplay']) {
        await act(async () => void video.dispatchEvent(new Event(ev)));
      }
      await act(async () => useStore.getState().upsertMachine({ ...machine('m', 'ready'), label: 'renamed' }));
      await act(async () => root.render(createElement(MediaView, { m: 'm', path: '/srv/clip.mp4', shown: true })));
      expect(host.querySelector('video')).toBe(video);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
