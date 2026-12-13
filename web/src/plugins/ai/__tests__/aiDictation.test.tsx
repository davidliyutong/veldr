// @vitest-environment jsdom
// Dictation into Monaco editors: editable editors of files, working tree
// diffs and scratchpads register as targets (read-only ones take nothing,
// checked again at the insert); the target of a dictation without one is
// the editor the keyboard is in (its hidden field inside the editor's
// element), else the target focused last; the text goes in at the cursor
// (after a selection, which stays) as one undo step of the editor
// (executeEdits between undo stops), and Undo takes it back only while the
// model is as the dictation left it. A dictation is a session that stays
// until Esc or Done: it adds each sentence heard, pauses and resumes,
// polishes with the text before as context, and teaches the hub what the
// user kept. Inserts, undos and polishes are recorded for the statistics
// and sent in batches. Push-to-talk works with an editor focused, and stays
// off in password fields.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

type SpeechCallbacks = {
  onSegment?: (t: string) => void;
  onFinal?: (t: string) => void;
  onReady?: (b: string) => void;
  onLevel?: (rms: number) => void;
};
/** Each recording the dictation opened: its callbacks, whether it was
 * stopped or cancelled, and the last words a stop brings. */
const speech = vi.hoisted(() => ({
  recordings: [] as Array<{ cb: SpeechCallbacks; stopped: boolean; cancelled: boolean; tail: string }>,
}));
vi.mock('../speechClient', () => ({
  startSpeechSession: vi.fn(async (cb: SpeechCallbacks) => {
    const r = { cb, stopped: false, cancelled: false, tail: '' };
    speech.recordings.push(r);
    cb.onReady?.('cpu');
    return {
      stop: async () => {
        r.stopped = true;
        if (r.tail) cb.onFinal?.(r.tail);
        return r.tail;
      },
      cancel: () => {
        r.cancelled = true;
      },
    };
  }),
}));

/** The recognizer ends an utterance of the recording open last. */
const say = async (text: string) => {
  await act(async () => {
    speech.recordings.at(-1)!.cb.onSegment?.(text);
  });
  await settleDictation();
};

/** Waits until every utterance heard went in. */
async function settleDictation() {
  for (let i = 0; i < 20 && useDictation.getState().working > 0; i++)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
}

import { APP_SLUG } from '../../../brand';
import { registerComposerDictationTarget } from '../../../conversation/aiHooks';
import { registerTerminalDictationTarget } from '../../../term/aiHooks';
import { builtinDefaults, useSettings } from '../../../settings';
import { useStore } from '../../../state/store';
import { notifyMonacoEditorCreated, type MonacoEditorMount, type MonacoSurface } from '../../monacoHooks';
import { editorMenu } from '../../monacoMenu';
import { isItem, type MenuEntry } from '../../../contextMenu';
import { t } from '../../../i18n';
import { keyLabel } from '../../../commands/keys';
import { setToastSink } from '../../../ui/toast';
import { tooltipText } from '../../../__tests__/tooltipText';
import { AiHostBridge } from '../HostBridge';
import { changedPart, dictationComposerSent, RECORDING_ROTATE_MS, SILENCE_PAUSE_MS, spaced, useDictation } from '../dictation';
import { DictationHud } from '../DictationHud';
import { attachEditorDictation, useEditorDictationTargets } from '../editorDictation';
import { AI_EVENTS_BATCH, AI_EVENTS_MAX_QUEUED, flushAiEvents, pendingAiEvents, recordAiEvent, resetAiEvents } from '../events';
import { installPushToTalk, usePushToTalk } from '../pushToTalk';
import { useAi } from '../state';
import { resolveActiveDictationTarget } from '../targets';

const READ_ONLY = 91;
type Pos = { lineNumber: number; column: number };
type Range = { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number };

/** A text model with offsets, undo and Monaco's alternative version (the
 * version a model returns to on undo). */
class FakeModel {
  id: string;
  uri: { path: string; toString(): string };
  value: string;
  private alt = 1;
  private next = 2;
  private history: Array<{ value: string; alt: number }> = [];
  private listeners = new Set<() => void>();
  constructor(value: string, path = '/repo/src/main.ts', id = 'model-1') {
    this.value = value;
    this.id = id;
    this.uri = { path, toString: () => `file://${path}` };
  }
  getValue() {
    return this.value;
  }
  getLanguageId() {
    return 'typescript';
  }
  getLineCount() {
    return this.value.split('\n').length;
  }
  getLineContent(n: number) {
    return this.value.split('\n')[n - 1];
  }
  getValueLength() {
    return this.value.length;
  }
  getOffsetAt(p: Pos) {
    const lines = this.value.split('\n');
    let off = 0;
    for (let i = 0; i < p.lineNumber - 1; i++) off += lines[i].length + 1;
    return off + p.column - 1;
  }
  getPositionAt(off: number): Pos {
    const before = this.value.slice(0, Math.max(0, Math.min(off, this.value.length))).split('\n');
    return { lineNumber: before.length, column: before[before.length - 1].length + 1 };
  }
  getValueInRange(r: Range) {
    return this.value.slice(
      this.getOffsetAt({ lineNumber: r.startLineNumber, column: r.startColumn }),
      this.getOffsetAt({ lineNumber: r.endLineNumber, column: r.endColumn }),
    );
  }
  getAlternativeVersionId() {
    return this.alt;
  }
  edit(r: Range, text: string) {
    const a = this.getOffsetAt({ lineNumber: r.startLineNumber, column: r.startColumn });
    const b = this.getOffsetAt({ lineNumber: r.endLineNumber, column: r.endColumn });
    this.history.push({ value: this.value, alt: this.alt });
    this.value = this.value.slice(0, a) + text + this.value.slice(b);
    this.alt = this.next++;
    for (const l of this.listeners) l();
  }
  /** The user typing at the end. */
  type(text: string) {
    const end = this.getPositionAt(this.value.length);
    this.edit({ startLineNumber: end.lineNumber, startColumn: end.column, endLineNumber: end.lineNumber, endColumn: end.column }, text);
  }
  undo() {
    const h = this.history.pop();
    if (!h) return;
    this.value = h.value;
    this.alt = h.alt;
    for (const l of this.listeners) l();
  }
  onDidChangeContent(cb: () => void) {
    this.listeners.add(cb);
    return { dispose: () => this.listeners.delete(cb) };
  }
}

/** A Monaco code editor over model, its element (with the hidden field
 * the keyboard is in) in the page. */
function fakeEditor(model: FakeModel, o: { readOnly?: boolean } = {}) {
  const dom = document.createElement('div');
  dom.className = 'monaco-editor';
  const input = document.createElement('textarea');
  dom.append(input);
  document.body.append(dom);
  dom.getBoundingClientRect = () => ({ left: 100, top: 50, right: 700, bottom: 650, width: 600, height: 600, x: 100, y: 50 }) as DOMRect;
  let readOnly = !!o.readOnly;
  let pos: Pos = model.getPositionAt(model.value.length);
  let sel: (Range & { isEmpty(): boolean }) | null = null;
  const focusCbs: Array<() => void> = [];
  const disposeCbs: Array<() => void> = [];
  const calls: string[] = [];
  const editor = {
    getModel: () => model,
    getPosition: () => pos,
    setPosition: (p: Pos) => {
      pos = p;
      sel = null;
    },
    getSelection: () =>
      sel ?? {
        startLineNumber: pos.lineNumber,
        startColumn: pos.column,
        endLineNumber: pos.lineNumber,
        endColumn: pos.column,
        isEmpty: () => true,
      },
    executeEdits: vi.fn((_source: string, edits: Array<{ range: Range; text: string }>) => {
      calls.push('executeEdits');
      for (const e of edits) model.edit(e.range, e.text);
      return true;
    }),
    pushUndoStop: vi.fn(() => {
      calls.push('pushUndoStop');
      return true;
    }),
    getOption: (opt: number) => (opt === READ_ONLY ? readOnly : undefined),
    getDomNode: () => dom,
    hasTextFocus: () => document.activeElement === input,
    getScrolledVisiblePosition: (p: Pos) => ({ top: (p.lineNumber - 1) * 18, left: (p.column - 1) * 8, height: 18 }),
    onDidFocusEditorText: (cb: () => void) => {
      focusCbs.push(cb);
      return { dispose: () => {} };
    },
    onDidChangeModel: () => ({ dispose: () => {} }),
    onDidScrollChange: () => ({ dispose: () => {} }),
    onDidLayoutChange: () => ({ dispose: () => {} }),
    onDidChangeCursorPosition: () => ({ dispose: () => {} }),
    onDidDispose: (cb: () => void) => {
      disposeCbs.push(cb);
      return { dispose: () => {} };
    },
    focus: () => input.focus(),
    // Monaco's own actions: none applies (no language service).
    getAction: () => null,
    addAction: vi.fn(() => ({ dispose: () => {} })),
    createContextKey: vi.fn((_k: string, v: boolean) => ({ set: vi.fn(), get: () => v })),
  };
  const monaco = {
    editor: { EditorOption: { readOnly: READ_ONLY } },
    languages: { registerInlineCompletionsProvider: () => ({ dispose: () => {} }) },
  };
  return {
    editor,
    monaco,
    dom,
    input,
    calls,
    select(r: Range) {
      sel = { ...r, isEmpty: () => false };
    },
    setReadOnly(v: boolean) {
      readOnly = v;
    },
    /** The keyboard goes into it. */
    focusIn() {
      input.focus();
      for (const cb of focusCbs) cb();
    },
    dispose() {
      for (const cb of disposeCbs) cb();
      dom.remove();
    },
  };
}

const mountOf = (f: ReturnType<typeof fakeEditor>, surface: MonacoSurface): MonacoEditorMount =>
  ({ monaco: f.monaco, editor: f.editor, surface }) as unknown as MonacoEditorMount;

/** The editor's context menu as it would open now. */
const menuOf = (f: ReturnType<typeof fakeEditor>): MenuEntry[] => editorMenu(f.monaco as never, f.editor as never);
const menuLabels = (f: ReturnType<typeof fakeEditor>) =>
  menuOf(f)
    .filter(isItem)
    .map((e) => e.label);
const menuItem = (f: ReturnType<typeof fakeEditor>, label: string) =>
  menuOf(f)
    .filter(isItem)
    .find((e) => e.label === label);

function seedSettings(overrides: Record<string, unknown> = {}) {
  const values: Record<string, { value: unknown; source: 'default' | 'global' }> = {};
  for (const [k, v] of Object.entries(builtinDefaults)) values[k] = { value: v, source: 'default' };
  for (const [k, v] of Object.entries(overrides)) values[k] = { value: v, source: 'global' };
  useSettings.setState({ values: values as never, viewOnly: false });
}

const handles: Array<{ dispose(): void }> = [];
const editors: Array<ReturnType<typeof fakeEditor>> = [];

function editorTarget(model: FakeModel, surface: MonacoSurface = 'file', o: { readOnly?: boolean } = {}) {
  const f = fakeEditor(model, o);
  editors.push(f);
  const h = attachEditorDictation(mountOf(f, surface));
  if (h) handles.push(h);
  return { f, h };
}

let fetchSpy: ReturnType<typeof vi.spyOn>;
/** The requests made, (url, init). */
const fetchCalls = () => fetchSpy.mock.calls as unknown as Array<[unknown, RequestInit | undefined]>;

beforeEach(() => {
  seedSettings({ 'plugins.ai.enabled': true, 'purpose.ai.speech': 'local/sensevoice-int8' });
  useStore.setState({ viewOnly: false });
  useAi.setState({ status: undefined, overlay: undefined });
  resetAiEvents();
  speech.recordings.length = 0;
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));
});

afterEach(async () => {
  await act(async () => {
    useDictation.getState().cancel();
  });
  for (const h of handles.splice(0)) h.dispose();
  for (const e of editors.splice(0)) e.dispose();
  resetAiEvents();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('editors as dictation targets', () => {
  it('registers editable surfaces (files, a diff’s right side, scratchpads) and unregisters them', () => {
    const file = editorTarget(new FakeModel('a', '/repo/src/main.ts'), 'file');
    const right = editorTarget(new FakeModel('b', '/repo/lib/util.go', 'model-2'), 'diff-right');
    const scratch = editorTarget(new FakeModel('c', '/1', 'model-3'), 'scratch');
    const left = editorTarget(new FakeModel('d', '/repo/old.ts', 'model-4'), 'diff-left');
    expect(left.h).toBeUndefined();
    const targets = useEditorDictationTargets.getState().targets;
    expect(Object.keys(targets)).toHaveLength(3);
    expect(targets[file.h!.target.id].label).toBe('main.ts');
    expect(targets[right.h!.target.id].label).toBe('util.go');
    expect(targets[scratch.h!.target.id].label).toBe('Scratchpad');
    file.h!.dispose();
    expect(useEditorDictationTargets.getState().targets[file.h!.target.id]).toBeUndefined();
  });

  it('resolves the editor the keyboard is in, else the target focused last; never a read-only editor', () => {
    const chatEl = document.createElement('textarea');
    document.body.append(chatEl);
    const offChat = registerComposerDictationTarget({
      id: 'chat-1',
      label: 'Claude',
      viewOnly: false,
      el: chatEl,
      focusedAt: Date.now() + 1000,
      getDraft: () => '',
      insertText: () => {},
      setDraft: () => {},
      focus: () => {},
    });
    try {
      const a = editorTarget(new FakeModel('one'));
      const ro = editorTarget(new FakeModel('two', '/repo/ro.ts', 'model-2'), 'file', { readOnly: true });
      // Never focused, nothing focused: the chat (focused last).
      expect(resolveActiveDictationTarget()).toMatchObject({ kind: 'chat', id: 'chat-1' });
      // The keyboard in the editor's hidden field: the editor, though the chat was focused later.
      a.f.focusIn();
      expect(resolveActiveDictationTarget()).toEqual({ kind: 'editor', id: a.h!.target.id, label: 'main.ts' });
      // A read-only editor is no target, even with the keyboard in it.
      ro.f.focusIn();
      expect(resolveActiveDictationTarget()?.id).not.toBe(ro.h!.target.id);
      // The keyboard elsewhere: the one focused last.
      chatEl.focus();
      expect(resolveActiveDictationTarget()).toMatchObject({ kind: 'chat' });
      (document.activeElement as HTMLElement).blur();
      a.h!.target.focusedAt = Date.now() + 5000;
      expect(resolveActiveDictationTarget()).toMatchObject({ kind: 'editor', id: a.h!.target.id });
    } finally {
      offChat();
      chatEl.remove();
    }
  });

  it('adds at the cursor, after a selection it keeps, as one undo step, undone only while nothing was edited since', () => {
    const model = new FakeModel('hello world');
    const { f, h } = editorTarget(model);
    f.select({ startLineNumber: 1, startColumn: 7, endLineNumber: 1, endColumn: 12 });
    const ins = h!.target.insert(' there')!;
    expect(model.value).toBe('hello world there');
    expect(ins).toMatchObject({ start: 11, text: ' there', previousText: '' });
    expect(f.editor.executeEdits).toHaveBeenCalledWith('ai-dictation', [
      { range: { startLineNumber: 1, startColumn: 12, endLineNumber: 1, endColumn: 12 }, text: ' there', forceMoveMarkers: true },
    ]);
    expect(f.calls).toEqual(['pushUndoStop', 'executeEdits', 'pushUndoStop']);
    expect(f.editor.getPosition()).toEqual({ lineNumber: 1, column: 18 });
    expect(h!.target.canUndo(ins)).toBe(true);
    // The user types: the model is no longer as the dictation left it.
    model.type('!');
    expect(h!.target.undo(ins)).toBe(false);
    expect(model.value).toBe('hello world there!');
  });

  it('puts polished text in place of dictated text while it is there, as one step', () => {
    const model = new FakeModel('x = ');
    const { h } = editorTarget(model);
    const ins = h!.target.insert('um the total')!;
    expect(h!.target.replaceText(ins.model, ins.start, 'um the totals', 'the total')).toBeUndefined();
    const polished = h!.target.replaceText(ins.model, ins.start, 'um the total', 'the total')!;
    expect(model.value).toBe('x = the total');
    expect(polished.version).toBe(model.getAlternativeVersionId());
    expect(h!.target.undo(polished)).toBe(true);
    expect(model.value).toBe('x = um the total');
    expect(h!.target.text()).toEqual({ model: 'model-1', value: 'x = um the total' });
  });

  it('writes nothing into a read-only editor, checked again at each sentence', async () => {
    const model = new FakeModel('locked');
    const { f, h } = editorTarget(model);
    await act(async () => {
      await useDictation.getState().start({ kind: 'editor', id: h!.target.id, label: 'main.ts' });
    });
    f.setReadOnly(true);
    await say('more');
    expect(f.editor.executeEdits).not.toHaveBeenCalled();
    expect(model.value).toBe('locked');
    expect(useDictation.getState()).toMatchObject({ phase: 'listening', error: expect.any(String) });
    expect(h!.target.insert('x')).toBeUndefined();
    expect(pendingAiEvents()).toEqual([]);
  });

  it('adds each sentence at the cursor, polished with the text before as context, and learns what the text became when it ends', async () => {
    seedSettings({ 'plugins.ai.enabled': true, 'purpose.ai.speech': 'local/sensevoice-int8', 'ai.speech.autoPolish': true });
    useAi.setState({ status: { tasks: { polish: { ready: true, provider: 'openai', model: 'm', cloud: true } } } as never });
    const polished: Record<string, string> = { 'um sum the totals': 'Sum the totals.', 'then return them': 'Then return them.' };
    fetchSpy.mockImplementation(async (url: unknown, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (String(url) === '/api/p/ai/run')
        return new Response(JSON.stringify({ task: 'polish', provider: 'openai', model: 'm', text: polished[body.text], durationMs: 1 }));
      return new Response('{}');
    });
    const model = new FakeModel('// ');
    const { f, h } = editorTarget(model);
    f.focusIn();
    await act(async () => {
      await useDictation.getState().start();
    });
    expect(useDictation.getState()).toMatchObject({ phase: 'listening', target: { kind: 'editor', id: h!.target.id } });
    await say('um sum the totals');
    await say('then return them');
    expect(model.value).toBe('// Sum the totals. Then return them.');
    const runs = fetchCalls()
      .filter((c) => String(c[0]) === '/api/p/ai/run')
      .map((c) => JSON.parse(String(c[1]?.body)));
    expect(runs[0]).toMatchObject({ task: 'polish', surface: 'editor', text: 'um sum the totals' });
    expect(runs[0].context).toBeUndefined();
    expect(runs[1]).toMatchObject({ text: 'then return them', context: 'Sum the totals.' });
    expect(pendingAiEvents()).toEqual([
      { type: 'dictation.polish', chars: 15, surface: 'editor' },
      { type: 'dictation.insert', chars: 15, surface: 'editor' },
      { type: 'dictation.polish', chars: 17, surface: 'editor' },
      { type: 'dictation.insert', chars: 18, surface: 'editor' },
    ]);
    // The user corrects the text, then ends: what was heard and what it became is kept.
    model.type(' Done');
    await act(async () => {
      await useDictation.getState().finish();
    });
    expect(useDictation.getState().phase).toBe('idle');
    const habit = fetchCalls().find((c) => String(c[0]) === '/api/p/ai/dictation/habits');
    expect(JSON.parse(String(habit?.[1]?.body))).toEqual({
      surface: 'editor',
      raw: 'um sum the totals then return them',
      final: 'Sum the totals. Then return them. Done',
    });
  });
});

describe('the host bridge in editors', () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it('adds Dictate beside Explain and Translate, which dictates into that editor and pauses it; the editor going away ends it', async () => {
    await act(async () => {
      root.render(createElement(AiHostBridge));
    });
    const model = new FakeModel('');
    const f = fakeEditor(model);
    editors.push(f);
    await act(async () => {
      notifyMonacoEditorCreated(mountOf(f, 'file'));
    });
    const actions = f.editor.addAction.mock.calls.map((c) => (c as unknown as [{ id: string; precondition?: string; run(): void }])[0]);
    const dictate = actions.find((a) => a.id === `${APP_SLUG}.ai.dictate`)!;
    expect(actions.map((a) => a.id)).toEqual([`${APP_SLUG}.ai.explain`, `${APP_SLUG}.ai.translate`, `${APP_SLUG}.ai.dictate`]);
    expect(dictate.precondition).toBe('!editorReadonly && aiDictationAvailable');
    expect(f.editor.createContextKey).toHaveBeenCalledWith('aiDictationAvailable', true);
    // In the editor's menu too, while the editor takes text.
    expect(menuLabels(f)).toContain(t('ai.menu.dictate'));
    f.setReadOnly(true);
    expect(menuLabels(f)).not.toContain(t('ai.menu.dictate'));
    f.setReadOnly(false);
    const id = Object.values(useEditorDictationTargets.getState().targets)[0].id;
    await act(async () => {
      dictate.run();
    });
    expect(useDictation.getState()).toMatchObject({ phase: 'listening', target: { kind: 'editor', id } });
    await say('hello');
    await say('world');
    expect(model.value).toBe('hello world');
    // Dictate again: it pauses, the dictation stays.
    await act(async () => {
      dictate.run();
    });
    expect(useDictation.getState().phase).toBe('paused');
    // The editor going away unregisters it and ends the dictation.
    await act(async () => {
      f.dispose();
    });
    expect(useEditorDictationTargets.getState().targets[id]).toBeUndefined();
    expect(useDictation.getState().phase).toBe('idle');
  });

  it('puts Explain and Translate in the menu of every editor (files, scratchpads, both sides of a diff) and its command palette', async () => {
    vi.spyOn(globalThis, 'fetch').mockReturnValue(new Promise<Response>(() => {}));
    await act(async () => {
      root.render(createElement(AiHostBridge));
    });
    for (const surface of ['file', 'scratch', 'diff-left', 'diff-right'] as const) {
      const f = fakeEditor(new FakeModel('one\ntwo words\nthree'));
      editors.push(f);
      await act(async () => {
        notifyMonacoEditorCreated(mountOf(f, surface));
      });
      // Actions of the palette only: the editor's menu is the app's.
      const actions = f.editor.addAction.mock.calls.map(
        (c) => (c as unknown as [{ id: string; precondition?: string; contextMenuGroupId?: string }])[0],
      );
      for (const id of [`${APP_SLUG}.ai.explain`, `${APP_SLUG}.ai.translate`]) {
        const a = actions.find((x) => x.id === id);
        expect(a, `${id} on ${surface}`).toMatchObject({ precondition: 'editorHasSelection' });
        expect(a?.contextMenuGroupId).toBeUndefined();
      }
      expect(menuLabels(f)).not.toContain(t('ai.menu.explain'));
      f.select({ startLineNumber: 2, startColumn: 1, endLineNumber: 2, endColumn: 4 });
      expect(menuLabels(f), surface).toEqual(expect.arrayContaining([t('ai.menu.explain'), t('ai.menu.translate')]));
    }
    // Explain from an editor's menu: the selection with its file, language and the lines around it.
    const f = editors[editors.length - 1];
    await act(async () => menuItem(f, t('ai.menu.explain'))!.run!());
    expect(useAi.getState().overlay).toMatchObject({
      task: 'explain',
      text: 'two',
      filePath: '/repo/src/main.ts',
      codeLanguage: 'typescript',
      surrounding: { before: 'one', after: 'three' },
    });
    // Translate of code: its comments.
    await act(async () => menuItem(f, t('ai.menu.translate'))!.run!());
    expect(useAi.getState().overlay).toMatchObject({
      task: 'translate',
      text: 'two',
      sourceHint: 'code_comment',
      codeLanguage: 'typescript',
    });
  });
});

/** A composer whose draft and cursor the test holds. */
function fakeComposer(id = 'chat-1', draft = '') {
  const c = { draft, caret: draft.length };
  const off = registerComposerDictationTarget({
    id,
    label: 'Claude',
    viewOnly: false,
    el: null,
    focusedAt: Date.now(),
    getDraft: () => c.draft,
    insertText: () => {},
    replaceRange: (start, end, rep) => {
      c.draft = c.draft.slice(0, start) + rep + c.draft.slice(end);
      c.caret = start + rep.length;
      return true;
    },
    caret: () => c.caret,
    setDraft: (v) => {
      c.draft = v;
    },
    focus: () => {},
  });
  return { c, off, target: { kind: 'chat' as const, id, label: 'Claude' } };
}

describe('a dictation session', () => {
  let host: HTMLDivElement;
  let root: Root;
  const offs: Array<() => void> = [];
  beforeEach(async () => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root.render(createElement(DictationHud)));
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    for (const off of offs.splice(0)) off();
  });

  it('joins sentences with a space only between words of scripts that use them, and tells what a text became', () => {
    expect(spaced('fix the bug', 'and test')).toBe(' and test');
    expect(spaced('修复这个问题', '然后测试')).toBe('然后测试');
    expect(spaced('end ', 'next')).toBe('next');
    expect(spaced('', 'first')).toBe('first');
    expect(changedPart('Context: ', 'Context: Fix it.')).toBe('Fix it.');
    expect(changedPart('a b', 'a X b')).toBe('X ');
  });

  it('stays until Esc or Done, adds each sentence at the cursor (never over a selection), pauses with Enter and resumes', async () => {
    const { c, off, target } = fakeComposer('chat-1', 'Context: ');
    offs.push(off);
    await act(async () => {
      await useDictation.getState().start(target);
    });
    await say('please fix the bug');
    await say('and add a test');
    expect(c.draft).toBe('Context: please fix the bug and add a test');
    expect(document.querySelector('.ai-dictation')?.textContent).toContain('and add a test');
    // Enter pauses (the composer gets nothing); the HUD stays.
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(useDictation.getState().phase).toBe('paused');
    expect(speech.recordings[0]!.stopped).toBe(true);
    expect(document.querySelector('.ai-dictation')).not.toBeNull();
    // Enter while paused is the composer's again.
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(useDictation.getState().phase).toBe('paused');
    // Resumed: the same dictation, a new recording.
    await act(async () => {
      await useDictation.getState().resume();
    });
    expect(speech.recordings).toHaveLength(2);
    // The user moved the cursor and typed: the next sentence goes at the cursor.
    c.draft = 'Note. ' + c.draft;
    c.caret = 'Note.'.length;
    await say('Then ship it.');
    expect(c.draft).toBe('Note. Then ship it. Context: please fix the bug and add a test');
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(useDictation.getState().phase).toBe('idle');
    expect(document.querySelector('.ai-dictation')).toBeNull();
    expect(speech.recordings[1]!.cancelled).toBe(true);
    expect(c.draft).toBe('Note. Then ship it. Context: please fix the bug and add a test');
  });

  it('says where the text goes, and gives the keyboard back to that pane when it closes with the keyboard in it', async () => {
    const field = document.createElement('textarea');
    document.body.append(field);
    const off = registerComposerDictationTarget({
      id: 'chat-2',
      label: 'Claude',
      viewOnly: false,
      el: field,
      focusedAt: Date.now(),
      getDraft: () => '',
      insertText: () => {},
      setDraft: () => {},
      focus: () => field.focus(),
    });
    offs.push(off, () => field.remove());
    await act(async () => {
      await useDictation.getState().start({ kind: 'chat', id: 'chat-2', label: 'Claude' });
    });
    const where = document.querySelector<HTMLElement>('[data-dictation-target]')!;
    expect(where.getAttribute('aria-label')).toBe(t('ai.speech.goesTo', { target: `${t('ai.speech.target.chat')} · Claude` }));
    // Undo has nothing to take back yet: it says so rather than being grey.
    await act(async () => {
      await useDictation.getState().pause();
    });
    const undoButton = [...document.querySelectorAll<HTMLButtonElement>('.ai-dictation-foot > button')].find((b) =>
      b.textContent?.includes(t('ai.speech.undo')),
    )!;
    expect(undoButton.disabled).toBe(false);
    expect(undoButton.getAttribute('aria-disabled')).toBe('true');
    // The keyboard in the HUD (its Done): closing gives it to the composer.
    const done = [...document.querySelectorAll<HTMLButtonElement>('.ai-dictation-foot > button')].find((b) =>
      b.textContent?.includes(t('ai.speech.done')),
    )!;
    act(() => done.focus());
    await act(async () => done.click());
    await act(async () => {});
    expect(document.querySelector('.ai-dictation')).toBeNull();
    expect(document.activeElement).toBe(field);
  });

  it('says that Esc discarded text not inserted yet, and offers Restore to reopen the paused HUD', async () => {
    const { off, target } = fakeComposer('chat-1', '');
    offs.push(off);
    const shown: Array<{ msg: string; action?: { label: string; run(): void } }> = [];
    setToastSink((msg, action) => (shown.push({ msg, action }), shown.length));
    try {
      await act(async () => {
        await useDictation.getState().start(target);
      });
      await act(async () => useDictation.getState().setBuffer('words not inserted'));
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      expect(useDictation.getState().phase).toBe('idle');
      expect(shown.at(-1)).toMatchObject({ msg: t('ai.speech.discarded'), action: { label: t('ai.speech.restoreDiscarded') } });
      await act(async () => shown.at(-1)!.action!.run());
      expect(useDictation.getState().phase).toBe('paused');
      expect(useDictation.getState().buffer).toBe('words not inserted');
      expect(useDictation.getState().target).toEqual(target);
    } finally {
      setToastSink(undefined);
    }
  });

  it('has a close button at the end of its head that does what Esc does', async () => {
    const field = document.createElement('textarea');
    document.body.append(field);
    const off = registerComposerDictationTarget({
      id: 'chat-3',
      label: 'Claude',
      viewOnly: false,
      el: field,
      focusedAt: Date.now(),
      getDraft: () => '',
      insertText: () => {},
      setDraft: () => {},
      focus: () => field.focus(),
    });
    offs.push(off, () => field.remove());
    const shown: Array<{ msg: string; action?: { label: string; run(): void } }> = [];
    setToastSink((msg, action) => (shown.push({ msg, action }), shown.length));
    try {
      await act(async () => {
        await useDictation.getState().start({ kind: 'chat', id: 'chat-3', label: 'Claude' });
      });
      await act(async () => useDictation.getState().setBuffer('words not inserted'));
      const close = document.querySelector<HTMLButtonElement>('.ai-dictation-head [data-dictation-close]')!;
      expect(close.closest('.ai-dictation-head')?.lastElementChild).toBe(close);
      expect(close.getAttribute('aria-label')).toBe(t('ai.close'));
      // Its hint names Esc, the key it stands for.
      expect(tooltipText(close)).toContain(keyLabel('escape'));
      act(() => close.focus());
      await act(async () => close.click());
      await act(async () => {});
      expect(useDictation.getState().phase).toBe('idle');
      expect(document.querySelector('.ai-dictation')).toBeNull();
      expect(speech.recordings.at(-1)!.cancelled).toBe(true);
      expect(shown.at(-1)).toMatchObject({ msg: t('ai.speech.discarded'), action: { label: t('ai.speech.restoreDiscarded') } });
      // Closed with the keyboard in it, the keyboard goes where the text went.
      expect(document.activeElement).toBe(field);
    } finally {
      setToastSink(undefined);
    }
  });

  // How push-to-talk's key pauses is one line of the head, so the buttons
  // below neither move nor wrap when it shows (a CJK hint is long).
  it("shows push-to-talk's hint in the head while listening, never among the buttons", async () => {
    const { off, target } = fakeComposer('chat-1', '');
    offs.push(off);
    await act(async () => usePushToTalk.setState({ mode: 'held', key: 'alt' }));
    try {
      await act(async () => {
        await useDictation.getState().start(target);
      });
      const hint = document.querySelector('.ai-dictation-hint');
      expect(hint?.closest('.ai-dictation-head')).toBeTruthy();
      expect(hint?.textContent).toMatch(/to pause$/);
      expect(document.querySelector('.ai-dictation-foot')!.textContent).not.toMatch(/to pause/);
      const buttons = () => [...document.querySelectorAll('.ai-dictation-foot > button')].map((b) => b.textContent);
      const live = buttons();
      // Paused: no hint, the same row of buttons but Resume for Pause.
      await act(async () => {
        await useDictation.getState().pause();
      });
      expect(document.querySelector('.ai-dictation-hint')).toBeNull();
      expect(buttons()).toHaveLength(live.length);
    } finally {
      await act(async () => usePushToTalk.setState({ mode: undefined, key: undefined }));
      await act(async () => useDictation.getState().cancel());
    }
  });

  it('takes back the last sentence, polishes what it added in place (taken back too), and learns from the message sent', async () => {
    await act(async () => {
      useAi.setState({ status: { tasks: { polish: { ready: true, provider: 'openai', model: 'm', cloud: true } } } as never });
    });
    fetchSpy.mockImplementation(async (url: unknown) =>
      String(url) === '/api/p/ai/run'
        ? new Response(
            JSON.stringify({ task: 'polish', provider: 'openai', model: 'm', text: 'Fix the bug and add tests.', durationMs: 1 }),
          )
        : new Response('{}'),
    );
    const { c, off, target } = fakeComposer('chat-1', 'Context: ');
    offs.push(off);
    await act(async () => {
      await useDictation.getState().start(target);
    });
    await say('um fix the bug');
    await say('and add tests');
    await act(async () => {
      expect(useDictation.getState().undo()).toBe(true);
    });
    expect(c.draft).toBe('Context: um fix the bug');
    await say('and add tests');
    await act(async () => {
      await useDictation.getState().polish();
    });
    expect(c.draft).toBe('Context: Fix the bug and add tests.');
    await act(async () => {
      expect(useDictation.getState().undo()).toBe(true);
    });
    expect(c.draft).toBe('Context: um fix the bug and add tests');
    await act(async () => {
      await useDictation.getState().polish();
    });
    // The user corrects it and sends: what was heard and what was sent.
    c.draft += '!';
    await act(async () => {
      dictationComposerSent('chat-1', c.draft);
      c.draft = '';
    });
    const habit = fetchCalls().find((call) => String(call[0]) === '/api/p/ai/dictation/habits');
    expect(JSON.parse(String(habit?.[1]?.body))).toEqual({
      surface: 'chat',
      raw: 'um fix the bug and add tests',
      final: 'Fix the bug and add tests.!',
    });
    // It goes on into the empty draft, with nothing to take back.
    expect(useDictation.getState()).toMatchObject({ phase: 'listening', canUndo: false });
    await say('next one');
    expect(c.draft).toBe('next one');
  });

  it('learns nothing while polishing is not set up, and a chat ended waits for its message', async () => {
    const { c, off, target } = fakeComposer('chat-2', '');
    offs.push(off);
    await act(async () => {
      await useDictation.getState().start(target);
    });
    await say('hello there');
    await act(async () => {
      await useDictation.getState().finish();
    });
    dictationComposerSent('chat-2', c.draft);
    expect(fetchCalls().some((call) => String(call[0]) === '/api/p/ai/dictation/habits')).toBe(false);

    await act(async () => {
      useAi.setState({ status: { tasks: { polish: { ready: true, provider: 'openai', model: 'm', cloud: true } } } as never });
    });
    await act(async () => {
      await useDictation.getState().start(target);
    });
    await say('general kenobi');
    await act(async () => {
      useDictation.getState().cancel();
    });
    expect(fetchCalls().some((call) => String(call[0]) === '/api/p/ai/dictation/habits')).toBe(false);
    dictationComposerSent('chat-2', 'hello there General Kenobi');
    const habit = fetchCalls().find((call) => String(call[0]) === '/api/p/ai/dictation/habits');
    expect(JSON.parse(String(habit?.[1]?.body))).toMatchObject({ raw: 'general kenobi', final: 'General Kenobi' });
  });

  it("collects a terminal's text until Insert, Done inserts the rest, and Undo backspaces one line until the user types there", async () => {
    const pasted: string[] = [];
    const backspaces: number[] = [];
    offs.push(
      registerTerminalDictationTarget(
        {
          id: 'local\0t1',
          machine: 'local',
          terminal: 't1',
          label: 'claude-cli',
          el: null,
          focusedAt: 50,
          insertText: (txt) => pasted.push(txt),
          sendBackspaces: (n) => backspaces.push(n),
          focus: () => {},
        },
        false,
      ),
    );
    const target = { kind: 'terminal' as const, id: 'local\0t1', label: 'claude-cli' };
    await act(async () => {
      await useDictation.getState().start(target);
    });
    await say('git');
    await say('status');
    expect(pasted).toEqual([]);
    expect(useDictation.getState().buffer).toBe('git status');
    await act(async () => {
      expect(useDictation.getState().insertBuffer()).toBe(true);
    });
    expect(pasted).toEqual(['git status']);
    await act(async () => {
      expect(useDictation.getState().undo()).toBe(true);
    });
    expect(backspaces).toEqual([10]);
    await say('ls');
    await act(async () => {
      useDictation.getState().insertBuffer();
      useDictation.getState().clearTerminalUndo('local\0t1');
    });
    expect(useDictation.getState().canUndo).toBe(false);
    await say('pwd');
    await act(async () => {
      await useDictation.getState().finish();
    });
    expect(pasted).toEqual(['git status', 'ls', 'pwd']);
    expect(useDictation.getState().phase).toBe('idle');
  });

  it('pauses itself after a minute without speech (the HUD stays), and a recording past nine minutes goes on in a new one', async () => {
    vi.useFakeTimers();
    const intervalSpy = vi.spyOn(globalThis, 'setInterval');
    const { off, target } = fakeComposer('chat-3', '');
    offs.push(off);
    await act(async () => {
      await useDictation.getState().start(target);
    });
    // Uses a single resettable timeout rather than a polling setInterval.
    expect(intervalSpy).not.toHaveBeenCalled();
    // Speech segment resets the silence timeout before it expires.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SILENCE_PAUSE_MS - 5_000);
      speech.recordings.at(-1)!.cb.onSegment?.('still speaking');
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(useDictation.getState().phase).toBe('listening');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SILENCE_PAUSE_MS);
    });
    expect(useDictation.getState()).toMatchObject({ phase: 'paused', autoPaused: true });
    expect(document.querySelector('.ai-dictation')).not.toBeNull();
    await act(async () => {
      await useDictation.getState().resume();
    });
    expect(useDictation.getState()).toMatchObject({ phase: 'listening', autoPaused: false });
    // Speech all along: no pause, a new recording at nine minutes.
    for (let t = 0; t < RECORDING_ROTATE_MS; t += 30_000) {
      await act(async () => {
        speech.recordings.at(-1)!.cb.onLevel?.(0.5);
        await vi.advanceTimersByTimeAsync(30_000);
      });
    }
    expect(speech.recordings).toHaveLength(3);
    expect(speech.recordings[1]!.stopped).toBe(true);
    expect(useDictation.getState().phase).toBe('listening');
    intervalSpy.mockRestore();
  });

  it("starting again (push-to-talk, the palette) goes on in the same dictation; another target's button starts a new one", async () => {
    const a = fakeComposer('chat-a', '');
    const b = fakeComposer('chat-b', '');
    offs.push(a.off, b.off);
    await act(async () => {
      await useDictation.getState().start(a.target);
      await useDictation.getState().pause();
      await useDictation.getState().start();
    });
    expect(useDictation.getState()).toMatchObject({ phase: 'listening', target: { id: 'chat-a' } });
    await say('one');
    await act(async () => {
      await useDictation.getState().start(b.target);
    });
    expect(useDictation.getState().target?.id).toBe('chat-b');
    await say('two');
    expect([a.c.draft, b.c.draft]).toEqual(['one', 'two']);
  });

  it('switching targets preserves pending terminal text in HUD review without auto-inserting into the old terminal', async () => {
    const pastedA: string[] = [];
    const pastedB: string[] = [];
    const chatC = fakeComposer('chat-c', '');
    offs.push(
      chatC.off,
      registerTerminalDictationTarget(
        {
          id: 'local\0term-a',
          machine: 'local',
          terminal: 'term-a',
          label: 'Term A',
          el: null,
          focusedAt: 10,
          bracketedPaste: () => true,
          insertText: (txt) => pastedA.push(txt),
          sendBackspaces: () => {},
          focus: () => {},
        },
        true,
      ),
      registerTerminalDictationTarget(
        {
          id: 'local\0term-b',
          machine: 'local',
          terminal: 'term-b',
          label: 'Term B',
          el: null,
          focusedAt: 20,
          bracketedPaste: () => true,
          insertText: (txt) => pastedB.push(txt),
          sendBackspaces: () => {},
          focus: () => {},
        },
        false,
      ),
    );
    const termATarget = { kind: 'terminal' as const, id: 'local\0term-a', label: 'Term A' };
    const termBTarget = { kind: 'terminal' as const, id: 'local\0term-b', label: 'Term B' };

    // Dictate into Term A (buffered, NOT yet inserted), then switch to Term B.
    await act(async () => {
      await useDictation.getState().start(termATarget);
    });
    await say('rm -rf /tmp/old');
    expect(pastedA).toEqual([]);
    await act(async () => {
      await useDictation.getState().start(termBTarget);
    });
    // Old terminal received NOTHING; HUD stays paused in review state targeted at Term B with pending buffer preserved.
    expect(pastedA).toEqual([]);
    expect(pastedB).toEqual([]);
    expect(useDictation.getState()).toMatchObject({
      phase: 'paused',
      target: { kind: 'terminal', id: 'local\0term-b' },
      buffer: 'rm -rf /tmp/old',
    });
    // Explicit Insert writes into the NEW target (Term B), never Term A.
    await act(async () => {
      expect(useDictation.getState().insertBuffer()).toBe(true);
    });
    expect(pastedA).toEqual([]);
    expect(pastedB).toEqual(['rm -rf /tmp/old']);

    // Switch from Term A to Chat C with trailing audio flushed on stop: still zero bytes to Term A, HUD shows review + Insert for Chat C.
    await act(async () => {
      await useDictation.getState().start(termATarget);
    });
    speech.recordings.at(-1)!.tail = 'echo hello';
    await act(async () => {
      await useDictation.getState().start(chatC.target);
    });
    expect(pastedA).toEqual([]);
    expect(chatC.c.draft).toBe('');
    expect(useDictation.getState()).toMatchObject({
      phase: 'paused',
      target: { kind: 'chat', id: 'chat-c' },
      buffer: 'echo hello',
    });
    expect(document.body.querySelector('.ai-dictation-edit')).toBeTruthy();
    await act(async () => {
      expect(useDictation.getState().insertBuffer()).toBe(true);
    });
    expect(pastedA).toEqual([]);
    expect(chatC.c.draft).toBe('echo hello');

    // Switch from Term A to Term B and Esc/cancel discards pending text with zero inserts anywhere.
    await act(async () => {
      await useDictation.getState().start(termATarget);
    });
    await say('discard me');
    await act(async () => {
      await useDictation.getState().start(termBTarget);
    });
    expect(pastedA).toEqual([]);
    await act(async () => {
      useDictation.getState().cancel();
    });
    expect(pastedA).toEqual([]);
    expect(pastedB).toEqual(['rm -rf /tmp/old']);
  });

  it('normalizes newlines to spaces for non-bracketed terminal paste and preserves them when bracketed paste is on', async () => {
    const plainPasted: string[] = [];
    const plainBackspaces: number[] = [];
    const bracketedPasted: string[] = [];
    offs.push(
      registerTerminalDictationTarget(
        {
          id: 'local\0plain',
          machine: 'local',
          terminal: 'plain',
          label: 'sh',
          el: null,
          focusedAt: 30,
          bracketedPaste: () => false,
          insertText: (txt) => plainPasted.push(txt),
          sendBackspaces: (n) => plainBackspaces.push(n),
          focus: () => {},
        },
        true,
      ),
      registerTerminalDictationTarget(
        {
          id: 'local\0bracket',
          machine: 'local',
          terminal: 'bracket',
          label: 'zsh',
          el: null,
          focusedAt: 40,
          bracketedPaste: () => true,
          insertText: (txt) => bracketedPasted.push(txt),
          sendBackspaces: () => {},
          focus: () => {},
        },
        false,
      ),
    );

    // Bracketed paste OFF: newlines are collapsed to single spaces and HUD shows plain-paste note.
    await act(async () => {
      await useDictation.getState().start({ kind: 'terminal', id: 'local\0plain', label: 'sh' });
      useDictation.getState().setBuffer('echo one\necho two\r\necho three');
    });
    expect(document.body.querySelector('[data-note="plain-paste"]')).toBeTruthy();
    await act(async () => {
      expect(useDictation.getState().insertBuffer()).toBe(true);
    });
    expect(plainPasted).toEqual(['echo one echo two echo three']);
    expect(plainPasted[0]).not.toMatch(/[\r\n]/);
    await act(async () => {
      expect(useDictation.getState().undo()).toBe(true);
    });
    expect(plainBackspaces).toEqual(['echo one echo two echo three'.length]);
    await act(async () => {
      useDictation.getState().cancel();
    });

    // Bracketed paste ON: newlines stay intact and plain-paste note is hidden.
    await act(async () => {
      await useDictation.getState().start({ kind: 'terminal', id: 'local\0bracket', label: 'zsh' });
      useDictation.getState().setBuffer('echo one\necho two');
    });
    expect(document.body.querySelector('[data-note="plain-paste"]')).toBeNull();
    await act(async () => {
      expect(useDictation.getState().insertBuffer()).toBe(true);
    });
    expect(bracketedPasted).toEqual(['echo one\necho two']);
  });
});

describe('push-to-talk', () => {
  it('starts with an editor focused, not in a password field', () => {
    vi.useFakeTimers();
    const onStart = vi.fn();
    const off = installPushToTalk({ isEnabled: () => true, onStart, onStop: () => {}, onCancel: () => {} });
    const f = fakeEditor(new FakeModel(''));
    editors.push(f);
    const pw = document.createElement('input');
    pw.type = 'password';
    document.body.append(pw);
    try {
      f.focusIn();
      f.input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt', bubbles: true }));
      vi.advanceTimersByTime(300);
      expect(onStart).toHaveBeenCalledTimes(1);
      f.input.dispatchEvent(new KeyboardEvent('keyup', { key: 'Alt', bubbles: true }));
      pw.focus();
      pw.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt', bubbles: true }));
      vi.advanceTimersByTime(300);
      expect(onStart).toHaveBeenCalledTimes(1);
    } finally {
      off();
      pw.remove();
    }
  });
});

describe('client events', () => {
  it('sends batches every 10 s or at 32, keeps at most 256, and drops refused batches quietly', async () => {
    vi.useFakeTimers();
    recordAiEvent({ type: 'dictation.insert', chars: 3, surface: 'chat' });
    expect(fetchSpy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/p/ai/events');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ events: [{ type: 'dictation.insert', chars: 3, surface: 'chat' }] });
    expect(pendingAiEvents()).toEqual([]);

    // A full batch goes at once.
    for (let i = 0; i < AI_EVENTS_BATCH; i++) recordAiEvent({ type: 'complete.shown', id: `s${i}` });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String((fetchSpy.mock.calls[1] as [string, RequestInit])[1].body)).events).toHaveLength(AI_EVENTS_BATCH);

    // An older hub (404) or the plugin off: dropped, not retried; the network down: kept.
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'plugin_disabled' }), { status: 404 }));
    recordAiEvent({ type: 'dictation.undo', chars: 1, surface: 'terminal' });
    await flushAiEvents();
    expect(pendingAiEvents()).toEqual([]);
    fetchSpy.mockRejectedValueOnce(new TypeError('offline'));
    recordAiEvent({ type: 'dictation.undo', chars: 2, surface: 'terminal' });
    await flushAiEvents();
    expect(pendingAiEvents()).toEqual([{ type: 'dictation.undo', chars: 2, surface: 'terminal' }]);

    // At most 256 wait (the oldest go first).
    resetAiEvents();
    fetchSpy.mockReturnValue(new Promise<Response>(() => {}));
    await flushAiEvents();
    recordAiEvent({ type: 'complete.shown', id: 'busy' });
    await vi.advanceTimersByTimeAsync(10_000);
    for (let i = 0; i < AI_EVENTS_MAX_QUEUED + 10; i++) recordAiEvent({ type: 'complete.ignored', id: `q${i}` });
    expect(pendingAiEvents()).toHaveLength(AI_EVENTS_MAX_QUEUED);
    expect(pendingAiEvents().at(-1)).toEqual({ type: 'complete.ignored', id: `q${AI_EVENTS_MAX_QUEUED + 9}` });
  });

  it('sends what waits when the page is hidden, and nothing from a viewer', () => {
    const beacon = vi.fn(() => true);
    Object.defineProperty(navigator, 'sendBeacon', { value: beacon, configurable: true });
    try {
      recordAiEvent({ type: 'dictation.insert', chars: 5, surface: 'editor' });
      window.dispatchEvent(new Event('pagehide'));
      expect(beacon).toHaveBeenCalledTimes(1);
      const [url, blob] = beacon.mock.calls[0] as unknown as [string, Blob];
      expect(url).toBe('/api/p/ai/events');
      expect(blob.type).toBe('application/json');
      expect(pendingAiEvents()).toEqual([]);

      useStore.setState({ viewOnly: true });
      recordAiEvent({ type: 'dictation.insert', chars: 5, surface: 'editor' });
      expect(pendingAiEvents()).toEqual([]);
    } finally {
      delete (navigator as { sendBeacon?: unknown }).sendBeacon;
    }
  });
});
