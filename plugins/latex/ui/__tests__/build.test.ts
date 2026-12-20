import { afterEach, expect, it, vi } from 'vitest';
import * as api from '@host/http';
import type {
  EditorInput,
  EditorSnapshot,
  FileEditorApi,
  FileWatchApi,
  FollowedFileState,
} from '../../../../renderer/src/plugin-host/platform';
import { inputs } from '../../shared/contract';
import { buildProject, sourceOf, toSource, toPreview, DetachedSource, GraphicsUnavailable, InputLimit } from '../build';

const scope = { machine: 'one', root: '/papers' };
const captureProject = () => scope;
const main: EditorSnapshot = {
  path: '/papers/论文.tex',
  machine: 'one',
  pane: 'p',
  text: 'Title\n\\input{section}\\include{part/章节}',
  version: 1,
  readOnly: false,
  start: 6,
  end: 6,
};
afterEach(() => {
  vi.restoreAllMocks();
});

it('only follows literal, non-commented local TeX references', () => {
  expect([
    ...inputs(String.raw`\input{a} % \include{b}
  \include{dir/文档.tex}\% \input{./part}
  \input{../blocked}\input{.secret}\input{/x}\input{\macro}\input{refs.bib}\\input{escape}`).sources,
  ]).toEqual(['a.tex', 'dir/文档.tex', 'part.tex']);
});

it('prevents a figure build on an older node and drops a late PDF if an observed file changed', async () => {
  const ctl = new AbortController();
  const source = {
    ...main,
    text: String.raw`\includegraphics[width=8pt]{./fig/图.png}
  \includegraphics{fig/图.png}\includegraphics{foo\%bar.jpg}
  \includegraphics{../x.pdf}\includegraphics{\macro.png} % \includegraphics{ignored.png}`,
  };
  const editor = { captureProject, currentVersion: () => true, projectInput: () => undefined } as unknown as FileEditorApi;
  const stale = vi.fn(() => ctl.abort());
  const seen = { size: 45, mtime: 888, stamp: 'a'.repeat(32) };
  const release = vi.fn();
  const watch = {
    followFile: (_, path, fn) => {
      expect(path).toBe('/papers/fig/图.png');
      fn!({ ...seen, exists: true });
      return release;
    },
  } satisfies Pick<FileWatchApi, 'followFile'>;
  const request = vi.spyOn(api, 'request').mockResolvedValue(
    Response.json({
      version: 'late',
      locations: [],
      graphics: [{ ...seen, name: 'fig/图.png', stamp: 'b'.repeat(32) }],
    }),
  );
  const run = (graphics: boolean) => buildProject(source, editor, watch, ctl.signal, stale, undefined, { graphics });
  await expect(run(false)).rejects.toBeInstanceOf(GraphicsUnavailable);
  expect(request).not.toHaveBeenCalled();
  await expect(run(true)).rejects.toBeInstanceOf(DetachedSource);
  expect(JSON.parse(String(request.mock.calls[0][1]?.body)).graphics).toEqual({ root: '/papers', names: ['fig/图.png'] });
  expect(stale).toHaveBeenCalledOnce();
  expect(release).toHaveBeenCalledOnce();
});

it('captures unsaved siblings and nested on-disk references once and owns the subscriptions', async () => {
  const ctl = new AbortController();
  const release = vi.fn();
  const input = { text: 'changed\\input{part/章节}', valid: () => true, subscribe: () => release };
  const editor = {
    onProjectInput: () => () => {},
    currentVersion: () => true,
    captureProject,
    projectInput: (_: unknown, name: string) => (name === 'section.tex' ? input : undefined),
  } as unknown as FileEditorApi;
  let update!: (s: FollowedFileState) => void;
  const watch = {
    followFile: (m, path, fn) => {
      expect([m, path]).toEqual(['one', '/papers/part/章节.tex']);
      update = fn!;
      return release;
    },
  } satisfies Pick<FileWatchApi, 'followFile'>;
  const request = vi
    .spyOn(api, 'request')
    .mockResolvedValueOnce(Response.json({ text: '\\input{论文}', size: 14, mtime: 123, stamp: 'a'.repeat(32) }))
    .mockResolvedValueOnce(Response.json({ version: 'build', locations: [] }));
  const stale = vi.fn(() => ctl.abort());
  const key = '1'.repeat(32);
  const { project } = await buildProject(main, editor, watch, ctl.signal, stale, undefined, {
    graphics: true,
    onCompile: () => ({ 'X-Task-Trace': key }),
  });
  expect(new Headers(request.mock.calls[0][1]?.headers).has('X-Task-Trace')).toBe(false);
  expect(new Headers(request.mock.calls[1][1]?.headers).get('X-Task-Trace')).toBe(key);
  expect(request.mock.calls.map((a) => a[0])).toEqual(['/api/m/one/p/latex/source', '/api/m/one/p/latex/compile']);
  expect(JSON.parse(String(request.mock.calls[1][1]?.body))).toEqual({
    main: '论文.tex',
    files: [
      { name: '论文.tex', text: main.text },
      { name: 'section.tex', text: input.text },
      { name: 'part/章节.tex', text: '\\input{论文}' },
    ],
  });
  expect(sourceOf(project, { ...main, machine: 'two' })).toBeUndefined();
  expect(sourceOf(project, { ...main, path: '/papers/part/章节.tex' })).toBe('part/章节.tex');
  update({ exists: true, size: 14, mtime: 123 });
  expect(stale).not.toHaveBeenCalled();
  update({ exists: true, size: 14, mtime: 123, stamp: 'a'.repeat(32) });
  expect(stale).not.toHaveBeenCalled();
  update({ exists: true, size: 14, mtime: 123, stamp: 'b'.repeat(32) });
  expect(stale).toHaveBeenCalledOnce();
  expect(release).toHaveBeenCalledTimes(2);
});

it('rebuilds the original root from a nested active document with the same basename', async () => {
  const active = { ...main, path: '/papers/part/论文.tex', text: 'unsaved chapter' };
  const target = { scope, main: '论文.tex' };
  const editor = {
    currentVersion: (s: EditorSnapshot, origin: unknown) => s === active && origin === scope,
    projectInput: () => undefined,
    onProjectInput: () => () => {},
  } as unknown as FileEditorApi;
  const req = vi
    .spyOn(api, 'request')
    .mockResolvedValueOnce(Response.json({ text: 'Updated\\input{part/论文}', size: 26, mtime: 5 }))
    .mockResolvedValueOnce(Response.json({ version: 'build', locations: [] }))
    .mockResolvedValueOnce(Response.json({ text: 'Independent', size: 11, mtime: 6 }));
  const ctl = new AbortController();
  const run = () => buildProject(active, editor, { followFile: () => () => {} }, ctl.signal, () => ctl.abort(), target);
  try {
    await run();
    expect(JSON.parse(String(req.mock.calls[0][1]?.body))).toEqual({ root: '/papers', name: '论文.tex' });
    expect(JSON.parse(String(req.mock.calls[1][1]?.body))).toEqual({
      main: '论文.tex',
      files: [
        { name: '论文.tex', text: 'Updated\\input{part/论文}' },
        { name: 'part/论文.tex', text: active.text },
      ],
    });
    await expect(run()).rejects.toBeInstanceOf(DetachedSource);
    expect(req).toHaveBeenCalledTimes(3);
  } finally {
    ctl.abort();
  }
});

it('drops late source and compiler replies after edits, including edits undone during the request', async () => {
  for (const text of [main.text, 'no include']) {
    const ctl = new AbortController();
    const editor = {
      currentVersion: vi.fn().mockReturnValue(true),
      captureProject,
      projectInput: () => undefined,
      onProjectInput: () => () => {},
    } as unknown as FileEditorApi;
    const req = vi.spyOn(api, 'request').mockImplementation(async () => {
      vi.mocked(editor.currentVersion).mockReturnValue(false);
      return Response.json({ text: 'late', pdf: 'late' });
    });
    await expect(
      buildProject({ ...main, text }, editor, { followFile: () => () => {} }, ctl.signal, () => ctl.abort()),
    ).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(req).toHaveBeenCalledOnce();
    req.mockRestore();
  }
});

it.each(['reading', 'compiling', 'preview'] as const)('tracks a sibling first opened while %s', async (stage) => {
  const ctl = new AbortController();
  let attached!: (input: EditorInput) => void;
  let edited!: () => void;
  const stopOpen = vi.fn(),
    stopContent = vi.fn(),
    stopDisk = vi.fn();
  const editor = {
    currentVersion: () => true,
    captureProject,
    projectInput: () => undefined,
    onProjectInput: (_: EditorSnapshot, name: string, fn: typeof attached) => {
      expect(name).toBe('chapter.tex');
      attached = fn;
      return stopOpen;
    },
  } as unknown as FileEditorApi;
  const input: EditorInput = {
    text: stage === 'reading' ? 'newer' : 'original',
    valid: () => true,
    subscribe(fn) {
      edited = fn;
      return stopContent;
    },
  };
  const request = vi.spyOn(api, 'request').mockImplementation(async (url) => {
    if (String(url).endsWith('/source')) {
      if (stage === 'reading') attached(input);
      return Response.json({ text: 'original', mtime: 12, size: 8 });
    }
    if (stage === 'compiling') {
      attached(input);
      edited();
    }
    return Response.json({ version: 'v1', locations: [] });
  });
  const job = buildProject({ ...main, text: String.raw`\input{chapter}` }, editor, { followFile: () => stopDisk }, ctl.signal, () =>
    ctl.abort(),
  );
  if (stage === 'preview') {
    expect((await job).result.version).toBe('v1');
    attached(input);
    expect(ctl.signal.aborted).toBe(false);
    edited();
    expect(ctl.signal.aborted).toBe(true);
  } else await expect(job).rejects.toMatchObject({ name: 'AbortError' });
  expect(request).toHaveBeenCalledTimes(stage === 'reading' ? 1 : 2);
  expect(stopOpen).toHaveBeenCalledOnce();
  expect(stopContent).toHaveBeenCalledOnce();
  expect(stopDisk).toHaveBeenCalledTimes(stage === 'reading' ? 0 : 1);
});

it('bounds fan-out before loading siblings and selects only the current page and source line', async () => {
  const editor = {
    currentVersion: () => true,
    captureProject,
    projectInput: () => undefined,
    onProjectInput: () => () => {},
  } as unknown as FileEditorApi;
  const req = vi.spyOn(api, 'request');
  const text = Array.from({ length: 32 }, (_, i) => '\\input{' + i + '}').join('');
  await expect(buildProject({ ...main, text }, editor, undefined, new AbortController().signal, vi.fn())).rejects.toBeInstanceOf(
    InputLimit,
  );
  expect(req).not.toHaveBeenCalled();
  const point = { page: 2, x: 100, y: 300, version: 'x' };
  const row = { file: '论文.tex', line: 2, width: 10, height: 10, ...point };
  expect(toPreview([row], row.file, main)).toBe(row);
  expect(toPreview([row], 'other.tex', main)).toBeUndefined();
  expect(toSource([row], { ...point, x: 106 })).toBe(row);
  expect(toSource([row], { ...point, page: 1 })).toBeUndefined();
  expect(toSource([row], { ...point, y: 500 })).toBeUndefined();
});
