// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTransfers } from '@test/transfers';
import { install } from '..';
import { PreviewPane as WorkspacePreview } from '@host/previewView';
import { mountResidents } from '../../../../renderer/src/plugin-host/platform/resident';
import { useSettings } from '@host/settings';
import { act, Suspense } from 'react';
import { withTestRoot } from '@test/teardown';

const transfers = withTransfers();

vi.mock('../../../../renderer/src/lib/conn', () => ({ conn: { setTheme: () => {}, send: () => {}, connected: true } }));

import { MediaView } from '@host/media';
import { PreviewPane, PreviewPaneInHeader, previewDocView } from '../PreviewPane';
import { PaneHeader } from '../../../../renderer/src/components/PaneHeader';
import * as L from '@host/layout';
import { isItem, useMenu } from '@workspace/ui/contextMenu';
import { activeFindTarget, resetFindTargets } from '@host/findTarget';
import { docViewState, resetDocViewState } from '@host/docViewState';
import { useStore } from '../../../../renderer/src/state/store';
import { t } from '@host/i18n';
import { FakeHub, readyMachine, settle } from '@test/hub';
import { noteFocus, resetHistory } from '@host/paneHistory';
import { actions } from '@host/workspace';
import { FileWatchService, serviceRegistry } from '../../../../renderer/src/plugin-host/platform';

const machine = { ...readyMachine('m'), target: 'm.example', updated_at: 1 };
beforeEach(() => {
  resetDocViewState();
  useStore.setState({ machines: { m: machine }, order: ['m'] });
});
afterEach(() => {
  resetFindTargets();
  resetDocViewState();
  useMenu.setState({ menu: undefined });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const ui = withTestRoot();
async function flush() {
  for (let i = 0; i < 4; i++) await act(settle);
}
function textFile(text: string) {
  vi.stubGlobal('fetch', async () => new Response(text));
}
async function show(id: string, path: string) {
  await ui.render(<PreviewPane m="m" pane={`preview:${id}`} path={path} />);
  await flush();
}
async function openFind(id: string, query: string) {
  ui.host.querySelector<HTMLElement>('.preview')!.focus();
  const target = activeFindTarget();
  expect(target?.id).toBe(`pane:m:preview:${id}`);
  await act(async () => target!.open(query));
  return target!;
}
const marks = () => [...ui.host.querySelectorAll('mark.preview-find-mark')];

describe('PreviewPane content', () => {
  it('keeps the lazy layout renderer independent of Explorer and releases only its own registration', async () => {
    const previous = useSettings.getState();
    useSettings.setState({ values: { ...previous.values, 'plugins.files.enabled': { value: false, source: 'global' } } });
    textFile('quick look text');
    const old = mountResidents(install);
    const current = mountResidents(install);
    try {
      old();
      await ui.render(
        <Suspense fallback={null}>
          <WorkspacePreview m="m" pane="preview:resident" path="/srv/independent.txt" />
        </Suspense>,
      );
      await flush();
      expect(ui.host.textContent).toContain('quick look text');
      const missing = vi.fn(async () => new Response(null, { status: 404 }));
      vi.stubGlobal('fetch', missing);
      await act(async () => useStore.getState().upsertMachine({ ...machine, target: 'replacement.example' }));
      await flush();
      expect(missing).toHaveBeenCalled();
      expect(ui.host.textContent).not.toContain('quick look text');
      await act(async () => current());
      expect(ui.host.querySelector('.preview')).toBeNull();
    } finally {
      old();
      current();
      useSettings.setState(previous);
    }
  });

  it('clears stale cached text when a file turns binary on disk', async () => {
    let payload: string | Uint8Array<ArrayBuffer> = 'plain cached text';
    vi.stubGlobal('fetch', async () => new Response(payload));
    await show('p1', '/srv/data.txt');
    expect(ui.host.textContent).toContain('plain cached text');
    expect(ui.host.querySelector('.error')).toBeNull();

    // Unmount and remount after the file becomes binary (contains NUL bytes).
    payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]);
    // The next mount must also miss the evicted text.
    for (let i = 0; i < 2; i++) {
      await ui.unmount();
      await show('p1', '/srv/data.txt');
      expect(ui.host.querySelector('[data-preview-binary]')?.textContent).toContain(t('quicklook.binary'));
      expect(ui.host.querySelector('[data-preview-binary] button')?.textContent).toBe(t('preview.download'));
      expect(ui.host.textContent).not.toContain('plain cached text');
      expect(ui.host.querySelector('.text-preview')).toBeNull();
    }
  });

  it('asks whether a text shown again changed, and loads it again when it does', async () => {
    let listener: ((s: { exists: boolean; size: number; mtime: number }) => void) | undefined;
    serviceRegistry.provide(FileWatchService, {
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
    await show('p2', '/srv/notes.txt');
    expect(ui.host.textContent).toContain('one');
    await ui.render(<div />);
    await show('p2', '/srv/notes.txt');
    expect(ui.host.textContent).toContain('one');
    expect(asked).toEqual([undefined, 'W/"3-1"']);
    // The file changes: told (its first state, then the new one).
    await act(async () => listener!({ exists: true, size: 3, mtime: 1 }));
    file = { text: 'two!', mtime: 2 };
    await act(async () => listener!({ exists: true, size: 4, mtime: 2 }));
    await flush();
    expect(ui.host.textContent).toContain('two!');
    expect(asked).toHaveLength(3);
  });

  it('supports in-pane find with highlighting/stepping and body right-click context menu', async () => {
    textFile('Alpha beta ALPHA alpha.');
    await show('p3', '/srv/doc.txt');
    const body = ui.host.querySelector<HTMLElement>('.preview-body')!;
    await act(async () => body.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 10, clientY: 10 })));
    const labels = (useMenu.getState().menu?.entries ?? []).filter(isItem).map((i) => i.label);
    expect(labels).toEqual(expect.arrayContaining([t('quicklook.find'), t('quicklook.copyPath'), t('preview.download')]));
    const target = await openFind('p3', 'alpha');
    expect(marks()).toHaveLength(3);
    expect(marks()[0].classList.contains('current')).toBe(true);
    expect(ui.host.querySelector('.find-count')?.textContent).toBe('1 of 3');

    await act(async () => target.next?.());
    expect(marks()[1].classList.contains('current')).toBe(true);
    expect(ui.host.querySelector('.find-count')?.textContent).toBe('2 of 3');

    // Toggle Match Case -> only exact lowercase "alpha" matches.
    const caseBtn = ui.host.querySelector<HTMLButtonElement>(`button[aria-label="${t('find.matchCase')}"]`)!;
    await act(async () => caseBtn.click());
    expect(marks()).toHaveLength(1);
    expect(ui.host.querySelector('.find-count')?.textContent).toBe('1 of 1');

    // Close find removes highlights cleanly.
    await act(async () => target.close?.());
    expect(ui.host.querySelector('.find-bar')).toBeNull();
    expect(marks()).toHaveLength(0);
  });

  it('highlights rendered Markdown preview matches and cleans up cleanly on close and toggle', async () => {
    textFile('# Heading\n\nFind **needle** and another needle here.\n');
    await show('md1', '/srv/README.md');
    const target = await openFind('md1', 'needle');
    expect(marks()).toHaveLength(2);
    expect(ui.host.querySelector('.find-count')?.textContent).toBe('1 of 2');

    // Switching to raw source while find is open stays healthy and still highlights both matches.
    const toggle = ui.host.querySelector<HTMLButtonElement>(`button[aria-label="${t('preview.source')}"]`)!;
    await act(async () => toggle.click());
    expect(marks()).toHaveLength(2);

    await act(async () => target.close?.());
    expect(marks()).toHaveLength(0);
  });

  it('restores a text preview’s scroll in a new pane via DocumentViewStateStore', async () => {
    textFile('line\n'.repeat(200));
    vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockReturnValue(2000);
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(400);
    await show('s1', '/srv/long.txt');
    const body = ui.host.querySelector<HTMLElement>('.preview-body')!;
    body.scrollTop = 640;
    await act(async () => void body.dispatchEvent(new Event('scroll')));

    // Unmount flushes scroll state to Tier 2.
    await ui.unmount();
    expect(docViewState.getTier2('m', '/srv/long.txt', previewDocView)).toEqual({
      kind: 'preview',
      scrollTop: 640,
      ratio: 0.4,
    });

    await show('s2', '/srv/long.txt');
    expect(ui.host.querySelector<HTMLElement>('.preview-body')?.scrollTop).toBe(640);
  });
});

describe('PreviewPane in its pane', () => {
  it('starts a tracked download from the media toolbar', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ dir: { path: '/srv', is_dir: true }, entries: [] }));
    await show('p1', '/srv/clip.mp4');
    expect(ui.host.querySelector('a[href*="download=1"]')).toBeNull();
    await act(async () => ui.host.querySelector<HTMLButtonElement>(`button[aria-label="${t('preview.download')}"]`)!.click());
    expect(transfers.downloads).toEqual([{ m: 'm', paths: ['/srv/clip.mp4'] }]);
  });

  it('puts its actions into the pane’s header, Download among them', async () => {
    textFile('# Title\n');
    const leaf = { preview: { id: 'q1', path: '/srv/README.md' } };
    await ui.render(
      <div>
        <PaneHeader m="m" pane="preview:q1" leaf={leaf} ws="w" focused zoomed={false} />
        <PreviewPaneInHeader m="m" pane="preview:q1" path={leaf.preview.path} />
      </div>,
    );
    await flush();
    // No line of its own: its items are the header's, before the pane's own.
    expect(ui.host.querySelector('[data-pane-bar]')).toBeNull();
    const header = ui.host.querySelector('.pane-header')!;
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
          return Response.json({
            dir: { name: 'srv', path: '/srv', is_dir: true },
            entries: [
              { name: 'docs', is_dir: true, size: 0, mode: 0, mtime: 1 },
              { name: 'a.txt', is_dir: false, size: 2048, mode: 0, mtime: 1 },
            ],
          });
        return new Response('a folder', { status: 400, headers: { 'X-Error-Code': 'is_dir' } });
      }),
    );
    const hub = new FakeHub();
    hub.machine('m', [], {
      version: 2,
      workspaces: [
        { id: 'w', name: '', cwd: '', tabs: [{ root: { preview: { id: 'q2', path: '/srv' } }, focused: 'preview:q2' }], selected: 0 },
      ],
      selected: 0,
    });
    await hub.mount();
    await show('q2', '/srv');
    const rows = [...ui.host.querySelectorAll<HTMLElement>('.dir-list [role="row"][data-sel-id]')];
    expect(rows.map((r) => r.dataset.selId)).toEqual(['docs', 'a.txt']);
    expect(rows[1].textContent).toContain('2.0 KB');
    await act(async () => rows[0].click());
    await act(settle);
    expect(L.findLeaf(hub.layout('m')!, 'preview:q2')).toMatchObject({ preview: { path: '/srv/docs' } });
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
    await ui.render(<PreviewPane m="m" pane="preview:q3" path="/srv/x.log" />);
    expect(ui.host.querySelector('.ui-loading')).not.toBeNull();
    await act(async () => release());
    await flush();
    expect(ui.host.querySelector('.ui-loading')).toBeNull();
    const retry = ui.host.querySelector<HTMLButtonElement>('.preview-note [data-action="retry"]')!;
    expect(retry).not.toBeNull();
    fail = false;
    await act(async () => retry.click());
    await flush();
    expect(ui.host.textContent).toContain('fine');
    expect(ui.host.querySelector('.preview-note')).toBeNull();
  });

  it('shows Back/Forward header actions and Go Back in ErrorState when pane history exists, and expands ~/ links via machine home', async () => {
    resetHistory();
    const hub = new FakeHub();
    hub.machine('m', [], {
      version: 2,
      workspaces: [
        {
          id: 'w',
          name: '',
          cwd: '/srv',
          tabs: [{ root: { preview: { id: 'q4', path: '/srv/missing.md' } }, focused: 'preview:q4' }],
          selected: 0,
        },
      ],
      selected: 0,
    });
    await hub.mount();
    useStore.setState({
      machines: { m: { ...readyMachine('m', { info: { home: '/home/alice' } }), target: 'm.example', updated_at: 1 } },
      order: ['m'],
      machineId: 'm',
    });
    noteFocus({ m: 'm', pane: 'preview:q4', path: '/srv/index.md' });
    noteFocus({ m: 'm', pane: 'preview:q4', path: '/srv/missing.md' });
    vi.stubGlobal('fetch', async (url: string) => {
      const p = new URL(url, 'http://x').searchParams.get('path');
      if (p === '/srv/index.md') return new Response('[home](~/notes.md)\n', { status: 200 });
      return new Response('not found', { status: 404 });
    });

    try {
      const leaf = { preview: { id: 'q4', path: '/srv/missing.md' } };
      await ui.render(
        <div>
          <PaneHeader m="m" pane="preview:q4" leaf={leaf} ws="w" focused zoomed={false} />
          <PreviewPaneInHeader m="m" pane="preview:q4" path={leaf.preview.path} />
        </div>,
      );
      await flush();

      const header = ui.host.querySelector('.pane-header')!;
      const backBtn = header.querySelector<HTMLButtonElement>(`button[aria-label="${t('quicklook.nav.back')}"]`);
      const fwdBtn = header.querySelector<HTMLButtonElement>(`button[aria-label="${t('quicklook.nav.forward')}"]`);
      expect(backBtn).not.toBeNull();
      expect(fwdBtn).not.toBeNull();
      expect(fwdBtn?.getAttribute('aria-disabled')).toBe('true');

      // Clicking Go Back in ErrorState restores /srv/index.md in the layout.
      const errorBack = ui.host.querySelector<HTMLButtonElement>('.preview-note [data-action="back"]');
      expect(errorBack).not.toBeNull();
      await act(async () => errorBack!.click());
      await flush();
      expect(L.findLeaf(hub.layout('m')!, 'preview:q4')).toMatchObject({ preview: { path: '/srv/index.md' } });

      // Re-render at /srv/index.md and verify ~/notes.md expands against machine info.home.
      await ui.render(
        <div>
          <PaneHeader m="m" pane="preview:q4" leaf={{ preview: { id: 'q4', path: '/srv/index.md' } }} ws="w" focused zoomed={false} />
          <PreviewPaneInHeader m="m" pane="preview:q4" path="/srv/index.md" />
        </div>,
      );
      await flush();
      await vi.waitFor(() => expect(ui.host.querySelector('.markdown-preview a')).not.toBeNull(), { timeout: 5000 });
      const link = ui.host.querySelector<HTMLAnchorElement>('.markdown-preview a')!;
      expect(link.getAttribute('data-file-path')).toBe('/home/alice/notes.md');
      await act(async () => void link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
      await flush();
      expect(L.findLeaf(hub.layout('m')!, 'preview:q4')).toMatchObject({ preview: { path: '/home/alice/notes.md' } });
      expect(actions.goPaneInPane).toBeDefined();
    } finally {
      await ui.unmount();
      resetHistory();
    }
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
    await ui.render(<MediaView m="m" path="/srv/clip.mp4" />);
    const video = ui.host.querySelector('video')!;
    expect(video.className).toBe('preview-video');
    for (const ev of ['loadstart', 'progress', 'loadedmetadata', 'resize', 'waiting', 'progress', 'canplay']) {
      await act(async () => void video.dispatchEvent(new Event(ev)));
    }
    await act(async () => useStore.getState().upsertMachine({ ...machine, label: 'renamed' }));
    await ui.render(<MediaView m="m" path="/srv/clip.mp4" shown />);
    expect(ui.host.querySelector('video')).toBe(video);
  });
});
