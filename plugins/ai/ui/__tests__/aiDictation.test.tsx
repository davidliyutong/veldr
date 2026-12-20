// @vitest-environment jsdom
// Dictation into Monaco editors: editable editors of files and working tree
// diffs register as targets (read-only ones take nothing,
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
import { act } from 'react';

type SpeechCallbacks = {
  onSegment?: (t: string) => void;
  onFinal?: (t: string) => void;
  onLevel?: (rms: number) => void;
  onError?: (msg: string) => void;
};
/** Each recording the dictation opened: its callbacks, whether it was
 * stopped or cancelled, and the last words a stop brings. */
const speech = vi.hoisted(() => ({
  recordings: [] as Array<{
    cb: SpeechCallbacks;
    stopped: boolean;
    cancelled: boolean;
    tail: string;
    stopError?: string;
    holdStop?: Promise<void>;
  }>,
}));
vi.mock('../speechClient', () => ({
  startSpeechSession: vi.fn(async (cb: SpeechCallbacks) => {
    const r: {
      cb: SpeechCallbacks;
      stopped: boolean;
      cancelled: boolean;
      tail: string;
      stopError?: string;
      holdStop?: Promise<void>;
    } = {
      cb,
      stopped: false,
      cancelled: false,
      tail: '',
    };
    speech.recordings.push(r);
    return {
      stop: async () => {
        r.stopped = true;
        if (r.holdStop) await r.holdStop;
        if (r.stopError) {
          cb.onError?.(r.stopError);
          return '';
        }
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

import { APP_SLUG } from '@workspace/client-core/brand';
import { registerComposerDictationTarget } from '@workspace/session-views/conversation/aiHooks';
import { registerTerminalDictationTarget } from '@host/terminalHooks';
import { aiStatus, mountRoot, render, seedSettings, unmountRoot } from './fixtures';
import { MAX_EVENTS, type AiClientEvent } from '../../shared/contract';
import { notifyMonacoEditorCreated, type MonacoEditorMount, type MonacoSurface } from '../../../../renderer/src/editor/monacoHooks';
import { editorMenu } from '../../../../renderer/src/editor/monacoMenu';
import { isItem, type MenuEntry } from '@workspace/ui/contextMenu';
import { t } from '@host/i18n';
import { keyLabel } from '@workspace/input/keys';
import { setToastSink } from '@workspace/ui/toast';
import { tooltipText } from '@workspace/ui/testing';
import { AiHostBridge, SpeechHostBridge } from '../HostBridge';
import { speechPlugin } from '../index';
import {
  changedPart,
  dictationComposerSent,
  prepareDictationSend,
  RECORDING_ROTATE_MS,
  SILENCE_PAUSE_MS,
  spaced,
  useDictation,
} from '../dictation';
import { DictationHud } from '../DictationHud';
import { toggleDictation } from '../MicButton';
import { attachEditorDictation, useEditorDictationTargets } from '../editorDictation';
import { AI_EVENTS_BATCH, AI_EVENTS_FLUSH_MS, AI_EVENTS_MAX_QUEUED, bindAiEvents, recordAiEvent } from '../events';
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
  const modelChanges = new Set<() => void>();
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
    onDidChangeModel: (cb: () => void) => {
      modelChanges.add(cb);
      return {
        dispose() {
          modelChanges.delete(cb);
        },
      };
    },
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
    addAction: vi.fn((_action: { id: string; precondition?: string; contextMenuGroupId?: string; run(): void }) => ({ dispose: () => {} })),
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
    switchModel(next: FakeModel) {
      model = next;
      for (const cb of modelChanges) cb();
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

const polishStatus = aiStatus(['polish']);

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
let stopEvents: () => void;

const postedBatches = (): AiClientEvent[][] =>
  fetchCalls()
    .filter(([url]) => url === '/api/p/ai/events')
    .map(([, init]) => JSON.parse(String(init!.body)).events);

beforeEach(() => {
  seedSettings({ 'plugins.ai.enabled': true, 'purpose.ai.speech': 'local/sensevoice-int8' });
  useAi.setState({ status: undefined, overlay: undefined });
  stopEvents = bindAiEvents();
  speech.recordings.length = 0;
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));
});

afterEach(async () => {
  await act(async () => useDictation.getState().cancel());
  for (const h of handles.splice(0)) h.dispose();
  for (const e of editors.splice(0)) e.dispose();
  stopEvents();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('editors as dictation targets', () => {
  it('registers editable surfaces (files, a diff’s right side) and unregisters them', () => {
    const file = editorTarget(new FakeModel('a', '/repo/src/main.ts'), 'file');
    const right = editorTarget(new FakeModel('b', '/repo/lib/util.go', 'model-2'), 'diff-right');
    const left = editorTarget(new FakeModel('d', '/repo/old.ts', 'model-4'), 'diff-left');
    expect(left.h).toBeUndefined();
    const targets = useEditorDictationTargets.getState().targets;
    expect(Object.keys(targets)).toHaveLength(2);
    expect(targets[file.h!.target.id].label).toBe('main.ts');
    expect(targets[right.h!.target.id].label).toBe('util.go');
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

  it('ends speech when the same editor attaches another document', async () => {
    const first = new FakeModel('first');
    const next = new FakeModel('second');
    const { f, h } = editorTarget(first);
    await useDictation.getState().start({ kind: 'editor', id: h!.target.id, label: 'main.ts' });
    const recording = speech.recordings[0]!;
    f.switchModel(next);
    f.switchModel(first);
    recording.cb.onFinal?.('late');
    await settleDictation();
    expect(recording.cancelled).toBe(true);
    expect(f.editor.executeEdits).not.toHaveBeenCalled();
    expect(useDictation.getState().phase).toBe('idle');
  });

  it('writes nothing into a read-only editor, checked again at each sentence', async () => {
    const model = new FakeModel('locked');
    const { f, h } = editorTarget(model);
    await act(async () => useDictation.getState().start({ kind: 'editor', id: h!.target.id, label: 'main.ts' }));
    f.setReadOnly(true);
    await say('more');
    expect(f.editor.executeEdits).not.toHaveBeenCalled();
    expect(model.value).toBe('locked');
    expect(useDictation.getState()).toMatchObject({ phase: 'listening', error: expect.any(String) });
    expect(h!.target.insert('x')).toBeUndefined();
    window.dispatchEvent(new Event('pagehide'));
    expect(postedBatches()).toEqual([]);
  });

  it('adds each sentence at the cursor, polished with the text before as context, and learns what the text became when it ends', async () => {
    seedSettings({ 'plugins.ai.enabled': true, 'purpose.ai.speech': 'local/sensevoice-int8', 'ai.speech.autoPolish': true });
    useAi.setState({ status: polishStatus });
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
    await act(async () => useDictation.getState().start());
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
    window.dispatchEvent(new Event('pagehide'));
    expect(postedBatches().flat()).toEqual([
      { type: 'dictation.polish', chars: 15, surface: 'editor' },
      { type: 'dictation.insert', chars: 15, surface: 'editor' },
      { type: 'dictation.polish', chars: 17, surface: 'editor' },
      { type: 'dictation.insert', chars: 18, surface: 'editor' },
    ]);
    // The user corrects the text, then ends: what was heard and what it became is kept.
    model.type(' Done');
    await act(async () => useDictation.getState().finish());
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
  beforeEach(async () => {
    mountRoot();
    await render(
      <>
        <AiHostBridge />
        <SpeechHostBridge />
      </>,
    );
  });
  afterEach(unmountRoot);

  it('adds Dictate beside Explain and Translate, which dictates into that editor and pauses it; the editor going away ends it', async () => {
    const model = new FakeModel('');
    const f = fakeEditor(model);
    editors.push(f);
    await act(async () => {
      notifyMonacoEditorCreated(mountOf(f, 'file'));
    });
    const actions = f.editor.addAction.mock.calls.map(([action]) => action);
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

  it('puts Explain and Translate in the menu of every editor (files, both sides of a diff) and its command palette', async () => {
    vi.spyOn(globalThis, 'fetch').mockReturnValue(new Promise<Response>(() => {}));
    for (const surface of ['file', 'diff-left', 'diff-right'] as const) {
      const f = fakeEditor(new FakeModel('one\ntwo words\nthree'));
      editors.push(f);
      await act(async () => {
        notifyMonacoEditorCreated(mountOf(f, surface));
      });
      // Actions of the palette only: the editor's menu is the app's.
      const actions = f.editor.addAction.mock.calls.map(([action]) => action);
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
function fakeComposer(id = 'chat-1', draft = '', field?: HTMLTextAreaElement) {
  const c = { draft, caret: draft.length };
  const off = registerComposerDictationTarget({
    id,
    label: 'Claude',
    viewOnly: false,
    el: field ?? null,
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
    focus: () => field?.focus(),
  });
  return { c, off, target: { kind: 'chat' as const, id, label: 'Claude' } };
}

describe('a dictation session', () => {
  const offs: Array<() => void> = [];
  beforeEach(async () => {
    mountRoot();
    await render(<DictationHud />);
  });
  afterEach(async () => {
    await unmountRoot();
    for (const off of offs.splice(0)) off();
  });

  function composerField(id: string) {
    const field = document.createElement('textarea');
    document.body.append(field);
    const { off, target } = fakeComposer(id, '', field);
    offs.push(off, () => field.remove());
    return { field, target };
  }

  function terminal(terminal: string, label: string, focusedAt: number, bracketed?: boolean) {
    const id = `local\0${terminal}`;
    const pasted: string[] = [];
    const backspaces: number[] = [];
    offs.push(
      registerTerminalDictationTarget({
        id,
        machine: 'local',
        terminal,
        label,
        el: null,
        focusedAt,
        bracketedPaste: bracketed === undefined ? undefined : () => bracketed,
        insertText: (s) => pasted.push(s),
        sendBackspaces: (n) => backspaces.push(n),
        focus: () => {},
      }),
    );
    return { target: { kind: 'terminal' as const, id, label }, pasted, backspaces };
  }

  it('keeps speech and late recording callbacks with their original composer registration', async () => {
    const old = fakeComposer('reused');
    offs.push(old.off);
    await act(async () => useDictation.getState().start(old.target));
    const recording = speech.recordings[0]!;
    let next!: ReturnType<typeof fakeComposer>;
    await act(async () => {
      next = fakeComposer('reused');
      offs.push(next.off);
      await useDictation.getState().start(next.target);
      old.off();
      recording.cb.onFinal?.('late');
    });
    expect(recording.cancelled).toBe(true);
    await say('current');
    expect(next.c.draft).toBe('current');
    expect(old.c.draft).toBe('');
  });

  it('ignores a delayed chat receipt from an older dictation on the same composer', async () => {
    const { off, target } = fakeComposer();
    offs.push(off);
    await act(async () => useDictation.getState().start(target));
    await say('first');
    const accept = prepareDictationSend(target.id)!;
    await act(async () => {
      useDictation.getState().cancel();
      await useDictation.getState().start(target);
    });
    await say('second');
    act(() => accept('first'));
    expect(useDictation.getState().recent).toEqual(['second']);
    expect(useDictation.getState().canUndo).toBe(true);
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
    await act(async () => useDictation.getState().start(target));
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
    await act(async () => useDictation.getState().resume());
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
    const { field, target } = composerField('chat-2');
    await act(async () => useDictation.getState().start(target));
    const where = document.querySelector<HTMLElement>('[data-dictation-target]')!;
    expect(where.getAttribute('aria-label')).toBe(t('ai.speech.goesTo', { target: `${t('ai.speech.target.chat')} · Claude` }));
    // Undo has nothing to take back yet: it says so rather than being grey.
    await act(async () => useDictation.getState().pause());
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
      await act(async () => useDictation.getState().start(target));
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
    const { field, target } = composerField('chat-3');
    const shown: Array<{ msg: string; action?: { label: string; run(): void } }> = [];
    setToastSink((msg, action) => (shown.push({ msg, action }), shown.length));
    try {
      await act(async () => useDictation.getState().start(target));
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
      await act(async () => useDictation.getState().start(target));
      const hint = document.querySelector('.ai-dictation-hint');
      expect(hint?.closest('.ai-dictation-head')).toBeTruthy();
      expect(hint?.textContent).toMatch(/to pause$/);
      expect(document.querySelector('.ai-dictation-foot')!.textContent).not.toMatch(/to pause/);
      const buttons = () => [...document.querySelectorAll('.ai-dictation-foot > button')].map((b) => b.textContent);
      const live = buttons();
      // Paused: no hint, the same row of buttons but Resume for Pause.
      await act(async () => useDictation.getState().pause());
      expect(document.querySelector('.ai-dictation-hint')).toBeNull();
      expect(buttons()).toHaveLength(live.length);
    } finally {
      await act(async () => usePushToTalk.setState({ mode: undefined, key: undefined }));
      await act(async () => useDictation.getState().cancel());
    }
  });

  it('takes back the last sentence, polishes what it added in place (taken back too), and learns from the message sent', async () => {
    await act(async () => {
      useAi.setState({ status: polishStatus });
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
    await act(async () => useDictation.getState().start(target));
    await say('um fix the bug');
    await say('and add tests');
    await act(async () => expect(useDictation.getState().undo()).toBe(true));
    expect(c.draft).toBe('Context: um fix the bug');
    await say('and add tests');
    await act(async () => {
      await useDictation.getState().polish();
    });
    expect(c.draft).toBe('Context: Fix the bug and add tests.');
    await act(async () => expect(useDictation.getState().undo()).toBe(true));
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
    await act(async () => useDictation.getState().start(target));
    await say('hello there');
    await act(async () => useDictation.getState().finish());
    dictationComposerSent('chat-2', c.draft);
    expect(fetchCalls().some((call) => String(call[0]) === '/api/p/ai/dictation/habits')).toBe(false);

    await act(async () => {
      useAi.setState({ status: polishStatus });
    });
    await act(async () => useDictation.getState().start(target));
    await say('general kenobi');
    await act(async () => useDictation.getState().cancel());
    expect(fetchCalls().some((call) => String(call[0]) === '/api/p/ai/dictation/habits')).toBe(false);
    dictationComposerSent('chat-2', 'hello there General Kenobi');
    const habit = fetchCalls().find((call) => String(call[0]) === '/api/p/ai/dictation/habits');
    expect(JSON.parse(String(habit?.[1]?.body))).toMatchObject({ raw: 'general kenobi', final: 'General Kenobi' });
  });

  it("collects a terminal's text until Insert, Done inserts the rest, and Undo backspaces one line until the user types there", async () => {
    const { target, pasted, backspaces } = terminal('t1', 'claude-cli', 50);
    await act(async () => useDictation.getState().start(target));
    await say('git');
    await say('status');
    expect(pasted).toEqual([]);
    expect(useDictation.getState().buffer).toBe('git status');
    await act(async () => expect(useDictation.getState().insertBuffer()).toBe(true));
    expect(pasted).toEqual(['git status']);
    await act(async () => expect(useDictation.getState().undo()).toBe(true));
    expect(backspaces).toEqual([10]);
    await say('ls');
    await act(async () => {
      useDictation.getState().insertBuffer();
      useDictation.getState().clearTerminalUndo('local\0t1');
    });
    expect(useDictation.getState().canUndo).toBe(false);
    await say('pwd');
    await act(async () => useDictation.getState().finish());
    expect(pasted).toEqual(['git status', 'ls', 'pwd']);
    expect(useDictation.getState().phase).toBe('idle');
  });

  it('pauses itself after a minute without speech (the HUD stays), and a recording past nine minutes goes on in a new one', async () => {
    vi.useFakeTimers();
    const intervalSpy = vi.spyOn(globalThis, 'setInterval');
    const { off, target } = fakeComposer('chat-3', '');
    offs.push(off);
    await act(async () => useDictation.getState().start(target));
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
    expect(useDictation.getState()).toMatchObject({ phase: 'paused', auto: true });
    expect(document.querySelector('.ai-dictation')?.textContent).toContain(t('ai.speech.autoPaused'));
    await act(async () => useDictation.getState().resume());
    expect(useDictation.getState().phase).toBe('listening');
    expect('auto' in useDictation.getState()).toBe(false);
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
    await act(async () => useDictation.getState().start(b.target));
    expect(useDictation.getState().target?.id).toBe('chat-b');
    await say('two');
    expect([a.c.draft, b.c.draft]).toEqual(['one', 'two']);
  });

  it('switching targets preserves pending terminal text in HUD review without auto-inserting into the old terminal', async () => {
    const { target: termATarget, pasted: pastedA } = terminal('term-a', 'Term A', 10, true);
    const { target: termBTarget, pasted: pastedB } = terminal('term-b', 'Term B', 20, true);
    const chatC = fakeComposer('chat-c');
    offs.push(chatC.off);

    // Dictate into Term A (buffered, NOT yet inserted), then switch to Term B.
    await act(async () => useDictation.getState().start(termATarget));
    await say('rm -rf /tmp/old');
    expect(pastedA).toEqual([]);
    await act(async () => useDictation.getState().start(termBTarget));
    // Old terminal received NOTHING; HUD stays paused in review state targeted at Term B with pending buffer preserved.
    expect(pastedA).toEqual([]);
    expect(pastedB).toEqual([]);
    expect(useDictation.getState()).toMatchObject({
      phase: 'paused',
      target: { kind: 'terminal', id: 'local\0term-b' },
      buffer: 'rm -rf /tmp/old',
    });
    // Explicit Insert writes into the NEW target (Term B), never Term A.
    await act(async () => expect(useDictation.getState().insertBuffer()).toBe(true));
    expect(pastedA).toEqual([]);
    expect(pastedB).toEqual(['rm -rf /tmp/old']);

    // Switch from Term A to Chat C with trailing audio flushed on stop: still zero bytes to Term A, HUD shows review + Insert for Chat C.
    await act(async () => useDictation.getState().start(termATarget));
    speech.recordings.at(-1)!.tail = 'echo hello';
    await act(async () => useDictation.getState().start(chatC.target));
    expect(pastedA).toEqual([]);
    expect(chatC.c.draft).toBe('');
    expect(useDictation.getState()).toMatchObject({
      phase: 'paused',
      target: { kind: 'chat', id: 'chat-c' },
      buffer: 'echo hello',
    });
    expect(document.body.querySelector('.ai-dictation-edit')).toBeTruthy();
    await act(async () => expect(useDictation.getState().insertBuffer()).toBe(true));
    expect(pastedA).toEqual([]);
    expect(chatC.c.draft).toBe('echo hello');

    // Switch from Term A to Term B and Esc/cancel discards pending text with zero inserts anywhere.
    await act(async () => useDictation.getState().start(termATarget));
    await say('discard me');
    await act(async () => useDictation.getState().start(termBTarget));
    expect(pastedA).toEqual([]);
    await act(async () => useDictation.getState().cancel());
    expect(pastedA).toEqual([]);
    expect(pastedB).toEqual(['rm -rf /tmp/old']);
  });

  it('updates HUD target and registration when moving a manually paused pending terminal buffer to another target', async () => {
    const termA = terminal('move-a', 'Term A', 10, true);
    const termB = terminal('move-b', 'Term B', 20, true);

    await act(async () => useDictation.getState().start(termA.target));
    await say('echo move-me');
    await act(async () => useDictation.getState().pause());
    expect(useDictation.getState()).toMatchObject({ phase: 'paused', auto: false, target: termA.target });

    await act(async () => useDictation.getState().start(termB.target));
    expect(useDictation.getState()).toMatchObject({
      phase: 'paused',
      auto: false,
      target: termB.target,
      buffer: 'echo move-me',
    });
    const where = document.querySelector<HTMLElement>('[data-dictation-target]')!;
    expect(where.getAttribute('aria-label')).toBe(t('ai.speech.goesTo', { target: `${t('ai.speech.target.terminal')} · Term B` }));

    await act(async () => expect(useDictation.getState().insertBuffer()).toBe(true));
    expect(termB.pasted).toEqual(['echo move-me']);
    expect(termA.pasted).toEqual([]);
  });

  it('inserts the trailing final utterance when finish() runs while pause() is still flushing', async () => {
    const term = terminal('flush-finish', 'zsh', 10, true);
    await act(async () => useDictation.getState().start(term.target));
    let release!: () => void;
    const rec = speech.recordings.at(-1)!;
    rec.tail = 'last words';
    rec.holdStop = new Promise<void>((r) => {
      release = r;
    });

    let pauseDone!: Promise<void>;
    let finishDone!: Promise<void>;
    await act(async () => {
      pauseDone = useDictation.getState().pause();
    });
    expect(useDictation.getState().phase).toBe('flushing');

    await act(async () => {
      finishDone = useDictation.getState().finish();
    });
    expect(useDictation.getState().phase).toBe('ending');
    expect(document.querySelector('.ai-dictation-state')?.textContent).toContain(t('ai.speech.flushing'));
    expect(speechPlugin.paletteItems?.()).toEqual([]);

    await act(async () => {
      release();
      await Promise.all([pauseDone, finishDone]);
    });
    expect(term.pasted).toEqual(['last words']);
    expect(useDictation.getState().phase).toBe('idle');
  });

  it('disables the Insert button and textarea Enter during flushing, switching, and ending phases', async () => {
    const termA = terminal('busy-insert-a', 'zsh', 10, true);
    const termB = terminal('busy-insert-b', 'bash', 20, true);
    await act(async () => useDictation.getState().start(termA.target));
    await say('echo hi');
    let release!: () => void;
    speech.recordings.at(-1)!.holdStop = new Promise<void>((r) => {
      release = r;
    });

    const insertBtn = () =>
      [...document.querySelectorAll<HTMLButtonElement>('.ai-dictation-foot > button')].find(
        (btn) => btn.textContent?.trim() === t('ai.speech.insert'),
      )!;
    const pressEnterInTextarea = () => {
      const area = document.querySelector<HTMLTextAreaElement>('.ai-dictation-edit')!;
      area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    };

    let pauseDone!: Promise<void>;
    await act(async () => {
      pauseDone = useDictation.getState().pause();
    });
    expect(useDictation.getState().phase).toBe('flushing');
    expect(insertBtn().getAttribute('aria-disabled')).toBe('true');
    await act(async () => {
      insertBtn().click();
      pressEnterInTextarea();
    });
    expect(termA.pasted).toEqual([]);

    let switchDone!: Promise<void>;
    await act(async () => {
      switchDone = useDictation.getState().start(termB.target);
    });
    expect(useDictation.getState().phase).toBe('switching');
    expect(insertBtn().getAttribute('aria-disabled')).toBe('true');
    await act(async () => {
      insertBtn().click();
      pressEnterInTextarea();
    });
    expect(termA.pasted).toEqual([]);
    expect(termB.pasted).toEqual([]);

    let finishDone!: Promise<void>;
    await act(async () => {
      finishDone = useDictation.getState().finish();
    });
    expect(useDictation.getState().phase).toBe('ending');
    expect(insertBtn().getAttribute('aria-disabled')).toBe('true');
    await act(async () => {
      insertBtn().click();
      pressEnterInTextarea();
    });
    expect(termA.pasted).toEqual([]);
    expect(termB.pasted).toEqual([]);

    await act(async () => {
      release();
      await Promise.all([pauseDone, switchDone, finishDone]);
    });
    expect(termA.pasted).toEqual(['echo hi']);
    expect(useDictation.getState().phase).toBe('idle');

    // Once paused (not busy), Insert is enabled again and inserts into the terminal.
    await act(async () => useDictation.getState().start(termA.target));
    await say('pwd');
    await act(async () => useDictation.getState().pause());
    expect(useDictation.getState().phase).toBe('paused');
    expect(insertBtn().getAttribute('aria-disabled')).toBeNull();
    await act(async () => insertBtn().click());
    expect(termA.pasted).toEqual(['echo hi', 'pwd']);
  });

  it('cancels an in-flight stopping recording immediately when Esc ends dictation during pause-flushing', async () => {
    const term = terminal('esc-flushing', 'zsh', 10, true);
    await act(async () => useDictation.getState().start(term.target));
    let release!: () => void;
    const rec = speech.recordings.at(-1)!;
    rec.tail = 'late words';
    rec.holdStop = new Promise<void>((r) => {
      release = r;
    });

    let pauseDone!: Promise<void>;
    await act(async () => {
      pauseDone = useDictation.getState().pause();
    });
    expect(useDictation.getState().phase).toBe('flushing');
    expect(rec.stopped).toBe(true);
    expect(rec.cancelled).toBe(false);

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(useDictation.getState().phase).toBe('idle');
    expect(rec.cancelled).toBe(true);

    await act(async () => {
      release();
      await pauseDone;
    });
    expect(term.pasted).toEqual([]);
    expect(useDictation.getState().buffer).toBe('');
    expect(useDictation.getState().phase).toBe('idle');
  });

  it('blocks toggle() from opening a second recording while finish() is awaiting the trailing final', async () => {
    const term = terminal('finish-toggle', 'zsh', 10, true);
    await act(async () => useDictation.getState().start(term.target));
    let release!: () => void;
    const rec = speech.recordings.at(-1)!;
    rec.tail = 'final phrase';
    rec.holdStop = new Promise<void>((r) => {
      release = r;
    });

    let finishDone!: Promise<void>;
    await act(async () => {
      finishDone = useDictation.getState().finish();
    });
    expect(useDictation.getState().phase).toBe('ending');
    expect(speech.recordings).toHaveLength(1);

    await act(async () => {
      await useDictation.getState().toggle();
    });
    expect(speech.recordings).toHaveLength(1);
    expect(useDictation.getState().phase).toBe('ending');

    await act(async () => {
      release();
      await finishDone;
    });
    expect(speech.recordings).toHaveLength(1);
    expect(term.pasted).toEqual(['final phrase']);
    expect(useDictation.getState().phase).toBe('idle');
  });

  it('allows resume() while flushing for pause so push-to-talk can overlap the next recording', async () => {
    const term = terminal('flush-resume', 'zsh', 10, true);
    await act(async () => useDictation.getState().start(term.target));
    let releaseFirst!: () => void;
    const first = speech.recordings.at(-1)!;
    first.tail = 'first part';
    first.holdStop = new Promise<void>((r) => {
      releaseFirst = r;
    });

    let pauseDone!: Promise<void>;
    await act(async () => {
      pauseDone = useDictation.getState().pause();
    });
    expect(useDictation.getState().phase).toBe('flushing');

    await act(async () => {
      await useDictation.getState().resume();
    });
    expect(speech.recordings).toHaveLength(2);
    expect(useDictation.getState().phase).toBe('listening');

    await act(async () => {
      releaseFirst();
      await pauseDone;
    });
    await settleDictation();
    // Completing the first stop delivers its tail without reverting the active second recording to paused.
    expect(useDictation.getState().phase).toBe('listening');
    expect(useDictation.getState().buffer).toBe('first part');
  });

  it('keeps target-switch handoff exclusive so start() and toggle() cannot open a recording on the old target', async () => {
    const a = fakeComposer('switch-a', '');
    const b = fakeComposer('switch-b', '');
    offs.push(a.off, b.off);
    await act(async () => useDictation.getState().start(a.target));
    let release!: () => void;
    const first = speech.recordings[0]!;
    first.holdStop = new Promise<void>((r) => {
      release = r;
    });

    let switchDone!: Promise<void>;
    await act(async () => {
      switchDone = useDictation.getState().start(b.target);
    });
    expect(useDictation.getState().phase).toBe('switching');
    expect(document.querySelector('.ai-dictation-state')?.textContent).toContain(t('ai.speech.flushing'));
    const resumeBtn = [...document.querySelectorAll<HTMLButtonElement>('.ai-dictation-foot > button')].find((btn) =>
      btn.textContent?.includes(t('ai.speech.resume')),
    )!;
    expect(resumeBtn.getAttribute('aria-disabled')).toBe('true');
    expect(speechPlugin.paletteItems?.().map((item) => item.id)).toEqual(['ai:dictation-end']);

    await act(async () => {
      await useDictation.getState().start();
      await useDictation.getState().toggle();
      toggleDictation(a.target);
    });
    expect(speech.recordings).toHaveLength(1);
    expect(useDictation.getState().phase).toBe('switching');

    await act(async () => {
      release();
      await switchDone;
    });
    expect(speech.recordings).toHaveLength(2);
    expect(useDictation.getState()).toMatchObject({ phase: 'listening', target: { id: 'switch-b' } });
  });

  it('pauses on the original target with no live recording when the switch destination unregisters mid-handoff', async () => {
    const a = fakeComposer('drop-a', '');
    const b = fakeComposer('drop-b', '');
    offs.push(a.off, b.off);
    await act(async () => useDictation.getState().start(a.target));
    let release!: () => void;
    const first = speech.recordings[0]!;
    first.holdStop = new Promise<void>((r) => {
      release = r;
    });

    let switchDone!: Promise<void>;
    await act(async () => {
      switchDone = useDictation.getState().start(b.target);
    });
    expect(useDictation.getState().phase).toBe('switching');

    await act(async () => {
      await useDictation.getState().start();
      await useDictation.getState().toggle();
      b.off();
    });
    expect(speech.recordings).toHaveLength(1);

    await act(async () => {
      release();
      await switchDone;
    });
    expect(speech.recordings).toHaveLength(1);
    expect(first.stopped).toBe(true);
    expect(useDictation.getState()).toMatchObject({ phase: 'paused', auto: false, target: { id: 'drop-a' } });
  });

  it('lets the latest target switch win when another target is chosen while handoff is pending', async () => {
    const a = fakeComposer('latest-a', '');
    const b = fakeComposer('latest-b', '');
    const c = fakeComposer('latest-c', '');
    offs.push(a.off, b.off, c.off);
    await act(async () => useDictation.getState().start(a.target));
    let release!: () => void;
    speech.recordings[0]!.holdStop = new Promise<void>((r) => {
      release = r;
    });

    let switchB!: Promise<void>;
    let switchC!: Promise<void>;
    await act(async () => {
      switchB = useDictation.getState().start(b.target);
      switchC = useDictation.getState().start(c.target);
    });
    expect(useDictation.getState().phase).toBe('switching');
    expect(speech.recordings).toHaveLength(1);

    await act(async () => {
      release();
      await Promise.all([switchB, switchC]);
    });
    expect(speech.recordings).toHaveLength(2);
    expect(useDictation.getState()).toMatchObject({ phase: 'listening', target: { id: 'latest-c' } });
  });

  it('surfaces errors reported by a stopping recording of the current session without losing them on pause', async () => {
    const a = fakeComposer('stop-err', '');
    offs.push(a.off);
    await act(async () => useDictation.getState().start(a.target));
    speech.recordings[0]!.stopError = 'boom';

    await act(async () => useDictation.getState().pause());
    expect(useDictation.getState()).toMatchObject({ phase: 'paused', auto: false, error: 'boom' });
    expect(document.querySelector('.ai-dictation')?.textContent).toContain('boom');
  });

  it('transitions to paused as soon as the paused recording stops, without waiting on an earlier rotated recording', async () => {
    vi.useFakeTimers();
    const a = fakeComposer('rotate-pause', '');
    offs.push(a.off);
    await act(async () => useDictation.getState().start(a.target));

    let releaseFirst!: () => void;
    const first = speech.recordings[0]!;
    first.holdStop = new Promise<void>((r) => {
      releaseFirst = r;
    });

    for (let elapsed = 0; elapsed < RECORDING_ROTATE_MS; elapsed += 30_000) {
      await act(async () => {
        speech.recordings.at(-1)!.cb.onLevel?.(0.5);
        await vi.advanceTimersByTimeAsync(30_000);
      });
    }
    expect(speech.recordings).toHaveLength(2);
    expect(first.stopped).toBe(true);
    expect(useDictation.getState().phase).toBe('listening');

    await act(async () => useDictation.getState().pause());
    expect(speech.recordings[1]!.stopped).toBe(true);
    expect(useDictation.getState()).toMatchObject({ phase: 'paused', auto: false });

    await act(async () => {
      releaseFirst();
      await Promise.resolve();
    });
  });

  it('sequences overlapping recording utterances in recording-start order', async () => {
    const term = terminal('order-term', 'zsh', 10, true);
    await act(async () => useDictation.getState().start(term.target));
    let releaseFirst!: () => void;
    const first = speech.recordings[0]!;
    first.tail = 'first';
    first.holdStop = new Promise<void>((r) => {
      releaseFirst = r;
    });

    let pauseDone!: Promise<void>;
    await act(async () => {
      pauseDone = useDictation.getState().pause();
    });
    expect(useDictation.getState().phase).toBe('flushing');

    await act(async () => {
      await useDictation.getState().resume();
    });
    expect(speech.recordings).toHaveLength(2);
    const second = speech.recordings[1]!;

    await act(async () => {
      second.cb.onSegment?.('second');
    });
    // Queued behind R1: working is already visible, buffer still waits for R1's tail.
    expect(useDictation.getState().working).toBe(1);
    expect(useDictation.getState().buffer).toBe('');

    await act(async () => {
      releaseFirst();
      await pauseDone;
    });
    await settleDictation();
    expect(useDictation.getState().buffer).toBe('first second');
    expect(useDictation.getState().working).toBe(0);
  });

  it('normalizes newlines to spaces for non-bracketed terminal paste and preserves them when bracketed paste is on', async () => {
    const plain = terminal('plain', 'sh', 30, false);
    const bracketed = terminal('bracket', 'zsh', 40, true);

    // Bracketed paste OFF: newlines are collapsed to single spaces and HUD shows plain-paste note.
    await act(async () => {
      await useDictation.getState().start(plain.target);
      useDictation.getState().setBuffer('echo one\necho two\r\necho three');
    });
    expect(document.body.querySelector('[data-note="plain-paste"]')).toBeTruthy();
    await act(async () => expect(useDictation.getState().insertBuffer()).toBe(true));
    expect(plain.pasted).toEqual(['echo one echo two echo three']);
    await act(async () => expect(useDictation.getState().undo()).toBe(true));
    expect(plain.backspaces).toEqual(['echo one echo two echo three'.length]);
    await act(async () => useDictation.getState().cancel());

    // Bracketed paste ON: newlines stay intact and plain-paste note is hidden.
    await act(async () => {
      await useDictation.getState().start(bracketed.target);
      useDictation.getState().setBuffer('echo one\necho two');
    });
    expect(document.body.querySelector('[data-note="plain-paste"]')).toBeNull();
    await act(async () => expect(useDictation.getState().insertBuffer()).toBe(true));
    expect(bracketed.pasted).toEqual(['echo one\necho two']);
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
  const event = (i: number): AiClientEvent => ({ type: 'complete.shown', id: String(i) });
  function record(count: number, first = 0) {
    const events = Array.from({ length: count }, (_, i) => event(first + i));
    events.forEach(recordAiEvent);
    return events;
  }

  /** A transport can still resolve after the plugin aborts its request. */
  function holdBatch() {
    let finish!: (response: Response) => void;
    fetchSpy.mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        finish = resolve;
      }),
    );
    record(AI_EVENTS_BATCH);
    return (status = 200) => finish(new Response(null, { status }));
  }

  it('waits for a small batch and drops a refusal without retrying', async () => {
    vi.useFakeTimers();
    fetchSpy.mockResolvedValueOnce(new Response(null, { status: 404 }));
    const insert: AiClientEvent = { type: 'dictation.insert', chars: 3, surface: 'chat' };
    recordAiEvent(insert);
    await vi.advanceTimersByTimeAsync(AI_EVENTS_FLUSH_MS - 1);
    expect(fetchSpy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchCalls()[0]).toMatchObject(['/api/p/ai/events', { method: 'POST', body: JSON.stringify({ events: [insert] }) }]);
    await vi.advanceTimersByTimeAsync(AI_EVENTS_FLUSH_MS);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('keeps the newest backlog during a slow POST, then sends it in order within the hub limit', async () => {
    vi.useFakeTimers();
    const finish = holdBatch();
    const backlog = record(AI_EVENTS_MAX_QUEUED + 10, AI_EVENTS_BATCH);
    await vi.advanceTimersByTimeAsync(AI_EVENTS_FLUSH_MS);
    expect(postedBatches().map((b) => b.length)).toEqual([AI_EVENTS_BATCH]);
    finish();
    await vi.advanceTimersByTimeAsync(AI_EVENTS_FLUSH_MS);
    const sent = postedBatches().slice(1);
    expect(sent.every((b) => b.length > 0 && b.length <= MAX_EVENTS)).toBe(true);
    expect(sent.flat()).toEqual(backlog.slice(-AI_EVENTS_MAX_QUEUED));
  });

  it('delays retries after a server error or disconnect even as more events arrive', async () => {
    vi.useFakeTimers();
    fetchSpy.mockResolvedValueOnce(new Response(null, { status: 503 })).mockRejectedValueOnce(new TypeError('offline'));
    const first = record(AI_EVENTS_BATCH);
    await vi.advanceTimersByTimeAsync(0);
    const all = [...first, ...record(MAX_EVENTS, first.length)];
    await vi.advanceTimersByTimeAsync(AI_EVENTS_FLUSH_MS - 1);
    expect(postedBatches()).toEqual([first]);
    await vi.advanceTimersByTimeAsync(AI_EVENTS_FLUSH_MS);
    expect(postedBatches()).toEqual([first, all.slice(0, MAX_EVENTS)]);
    await vi.advanceTimersByTimeAsync(1);
    expect(postedBatches().slice(2)).toEqual([all.slice(0, MAX_EVENTS), all.slice(MAX_EVENTS)]);
  });

  it('retires requests, timers and listeners without replaying a late failure into the next activation', async () => {
    vi.useFakeTimers();
    const finish = holdBatch();
    const obsolete = stopEvents;
    const signal = fetchCalls()[0][1]!.signal!;
    recordAiEvent(event(100));
    stopEvents = bindAiEvents();
    expect(signal.aborted).toBe(true);
    obsolete();
    recordAiEvent(event(200));
    finish(503);
    await vi.advanceTimersByTimeAsync(AI_EVENTS_FLUSH_MS * 2);
    expect(postedBatches().slice(1)).toEqual([[event(200)]]);
    recordAiEvent(event(300));
    stopEvents();
    recordAiEvent(event(400));
    window.dispatchEvent(new Event('pagehide'));
    await vi.advanceTimersByTimeAsync(AI_EVENTS_FLUSH_MS);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('bounds both beacons and keepalive requests and sends a hidden page’s backlog only once', async () => {
    const beacon = vi.fn<(url: string, body: Blob) => boolean>().mockReturnValueOnce(true).mockReturnValue(false);
    Object.defineProperty(navigator, 'sendBeacon', { value: beacon, configurable: true });
    try {
      const finish = holdBatch();
      const backlog = record(2 * MAX_EVENTS + 1, AI_EVENTS_BATCH);
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('pagehide'));
      finish();
      expect(beacon).toHaveBeenCalledTimes(3);
      const [url, blob] = beacon.mock.calls[0];
      expect(url).toBe('/api/p/ai/events');
      expect(blob.type).toBe('application/json');
      const data = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error);
        reader.readAsText(blob);
      });
      expect(JSON.parse(data)).toEqual({ events: backlog.slice(0, MAX_EVENTS) });
      expect(postedBatches().slice(1)).toEqual([backlog.slice(MAX_EVENTS, 2 * MAX_EVENTS), backlog.slice(2 * MAX_EVENTS)]);
      expect(
        fetchCalls()
          .slice(1)
          .every(([, init]) => init?.keepalive),
      ).toBe(true);
    } finally {
      delete (navigator as { sendBeacon?: unknown }).sendBeacon;
    }
  });
});
