import { expect, it, vi } from 'vitest';
import { fileCopyUri, workingCopies } from '../../../../renderer/src/editor/workingCopy';
import type { CodeEditor } from '../../../../renderer/src/editor/monaco';
import { serviceRegistry, FileEditorService } from '../../../../renderer/src/plugin-host/platform';
import { bindEditor, captureSelection, editorSaved, startEditorService } from '../editorService';

it('limits undoable edits and saves to the original focused pane, activation and document version', async () => {
  let version = 1,
    locked = false;
  const model = {
    getVersionId: () => version,
    getValue: () => 'abc',
    isDisposed: () => false,
    getPositionAt: (n: number) => ({ lineNumber: 1, column: n + 1 }),
    getOffsetAt: ({ column }: { column: number }) => column - 1,
    getLineCount: () => 1,
  };
  const listen = () => ({ dispose: vi.fn() });
  const editor = {
    getModel: () => model,
    getSelection: () => ({ getStartPosition: () => ({ column: 1 }), getEndPosition: () => ({ column: 3 }) }),
    onDidChangeModelContent: listen,
    onDidChangeCursorSelection: listen,
    pushUndoStop: vi.fn(),
    executeEdits: vi.fn(() => {
      version++;
      return true;
    }),
    setPosition: vi.fn(),
    revealLineInCenter: vi.fn(),
  } as unknown as CodeEditor;
  const first = startEditorService();
  const binding = { machine: 'a', pane: '1', path: '/a.tex', editor, readOnly: () => locked, save: vi.fn(async () => true) };
  const off = bindEditor(binding);
  const { api } = first;
  const listener = vi.fn();
  api.subscribe(listener);
  const s = api.current()!;
  expect([s.start, s.end, s.text]).toEqual([0, 2, 'abc']);
  expect(api.reveal(s, 1)).toBe(true);
  expect(editor.setPosition).toHaveBeenCalledWith({ lineNumber: 1, column: 1 });
  const uri = fileCopyUri('a', '/part.tex');
  const { copy, release: releaseInput } = workingCopies.acquire({ uri, m: 'a', path: '/part.tex', name: 'part.tex' }, '2');
  try {
    const opened = vi.fn();
    const cancelled = vi.fn();
    const foreign = vi.fn();
    const stopWaiting = api.onProjectInput(s, 'part.tex', opened);
    api.onProjectInput(s, 'part.tex', cancelled)();
    const stopForeign = api.onProjectInput(s, '../part.tex', foreign);
    let rev = 1;
    let changed = () => {};
    copy.attachModel({
      getValue: () => 'unsaved',
      getAlternativeVersionId: () => 1,
      getVersionId: () => rev,
      onDidChangeContent(fn) {
        changed = fn;
      },
      dispose: vi.fn(),
    });
    expect(opened).toHaveBeenCalledOnce();
    expect(opened.mock.calls[0][0].text).toBe('unsaved');
    expect(cancelled).not.toHaveBeenCalled();
    expect(foreign).not.toHaveBeenCalled();
    stopWaiting();
    stopForeign();
    expect(api.projectInput(s, '../part.tex')).toBeUndefined();
    expect(api.projectInput(s, '/part.tex')).toBeUndefined();
    const input = api.projectInput(s, 'part.tex')!;
    expect(input.text).toBe('unsaved');
    expect(input.valid()).toBe(true);
    const invalidated = vi.fn();
    const stop = input.subscribe(invalidated);
    rev++;
    changed();
    expect(invalidated).toHaveBeenCalledOnce();
    expect(input.valid()).toBe(false);
    stop();
    changed();
    expect(invalidated).toHaveBeenCalledOnce();
  } finally {
    releaseInput();
  }
  locked = true;
  expect(api.replace(s, 0, 2, 'd')).toBe(false);
  expect(await api.save(s)).toBe(false);
  locked = false;
  expect(api.replace(s, 0, 4, 'd')).toBe(false);
  expect(api.replace(s, 0, 2, 'd')).toBe(true);
  expect(editor.pushUndoStop).toHaveBeenCalledTimes(2);
  expect(await api.save(s)).toBe(false);
  const fresh = api.current()!;
  expect(await api.save(fresh)).toBe(true);
  editorSaved('a', '/a.tex');
  expect(listener).toHaveBeenCalledWith('saved');
  const main = bindEditor({ ...binding, path: '/papers/main.tex' });
  const project = api.captureProject(api.current()!)!;
  expect(project).toEqual({ machine: 'a', root: '/papers' });
  main();
  const chapter = bindEditor({ ...binding, path: '/papers/parts/one.tex' });
  const active = api.current()!;
  expect(api.currentVersion(active, project)).toBe(true);
  expect(api.currentVersion(active, { ...project })).toBe(false);
  expect(api.projectInput(active, '../another.tex', project)).toBeUndefined();
  chapter();
  const adjacent = bindEditor({ ...binding, path: '/papers-other/parts/one.tex' });
  expect(api.currentVersion(api.current()!, project)).toBe(false);
  adjacent();
  const release = bindEditor({ ...binding, machine: 'b', path: '/papers/main.tex' });
  expect(api.currentVersion(api.current()!, project)).toBe(false);
  off();
  expect(api.current()?.machine).toBe('b');
  expect(api.replace(fresh, 0, 1, 'x')).toBe(false);
  const other = api.current()!;
  first.dispose();
  const next = startEditorService();
  expect(api.current()).toBeUndefined();
  expect(next.api.replace(other, 0, 1, 'x')).toBe(false);
  release();
  expect(next.api.current()).toBeUndefined();
  next.dispose();
});

it('captures just one bounded range and retires it on the first editor change', () => {
  const range = { getStartPosition: () => 1, getEndPosition: () => 3 };
  const model = {
    getVersionId: () => 1,
    isDisposed: () => false,
    getOffsetAt: (position: number) => position,
    getValueInRange: vi.fn(() => 'bc'),
  };
  const events = new Map<string, () => void>();
  const listen = (kind: string) => (fn: () => void) => {
    events.set(kind, fn);
    return { dispose: () => events.delete(kind) };
  };
  const editor = {
    getModel: () => model,
    getSelections: () => [range],
    onDidChangeCursorSelection: listen('selection'),
    onDidChangeModelContent: listen('content'),
    onDidChangeModel: listen('model'),
  } as unknown as CodeEditor;
  const service = startEditorService();
  let registration = serviceRegistry.provide(FileEditorService, service.api);
  const unbind = bindEditor({ machine: 'm', pane: 'p', path: '/doc', editor, readOnly: () => false, save: async () => true });
  try {
    const old = captureSelection(editor)!;
    const previous = registration;
    registration = serviceRegistry.provide(FileEditorService, service.api);
    previous.dispose();
    expect(old.current()).toBe(false);
    expect(old.replace('stale')).toBe(false);
    for (const event of ['selection', 'content', 'model', 'focus']) {
      const target = captureSelection(editor)!;
      expect(target.text).toBe('bc');
      expect(target.current()).toBe(true);
      if (event === 'focus') unbind();
      else events.get(event)!();
      expect(target.signal.aborted).toBe(true);
      expect(target.current()).toBe(false);
      expect(target.replace('old')).toBe(false);
      expect(events.has('model')).toBe(false);
    }
    expect(model.getValueInRange).toHaveBeenCalledTimes(5);
  } finally {
    unbind();
    registration.dispose();
    service.dispose();
  }
});
