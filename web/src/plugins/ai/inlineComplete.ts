// Inline completion in Monaco (docs/features/43-ai-assistant.md): ghost
// text in editable file editors (file:) and the working side of workspace
// diffs (git-r:), from the model of the purpose ai.complete (a local model
// or an API's completion endpoint). How it behaves follows Settings › AI
// Assistant › Inline completion:
// - it asks after ai.complete.debounceMs without typing, with
//   ai.complete.prefixLines before the cursor (at most 3 KiB) and
//   ai.complete.suffixLines after it (at most 1 KiB): the local engine
//   reads the whole context for every request, so less is faster;
// - a suggestion ends at the line's end unless it may go on
//   (ai.complete.multiline: auto goes on only from an empty line);
// - typing what the suggestion shown begins with keeps the rest of it
//   without asking again; text the suggestion repeats from after the
//   cursor is cut;
// - a focused editor loads the local model ahead of the first request; a
//   request that finds it still loading shows nothing;
// - a request is cancelled by typing, a cursor move, a model or tab
//   switch, blur, a hidden page or an IME composition, and its answer is
//   shown only while the document, cursor and model are as they were;
// - what happens to a suggestion shown (accepted, partly, dismissed) is
//   counted for the statistics (events.ts), never its text.
import type * as MonacoNs from 'monaco-editor';
import { useSettings } from '../../settings';
import { useStore } from '../../state/store';
import type { MonacoEditorMount } from '../monacoHooks';
import { aiApi, sliceUtf8Head, sliceUtf8Tail } from './api';
import { recordAiEvent } from './events';
import { useAi } from './state';

export const MAX_PREFIX_BYTES = 3 << 10;
export const MAX_SUFFIX_BYTES = 1 << 10;
/** The settings' defaults (backend/features/ai/settings.ts). */
export const COMPLETE_DEFAULTS = { debounceMs: 300, prefixLines: 40, suffixLines: 15, maxTokens: 64, multiline: 'auto' } as const;
/** How often a focused editor asks the hub to load the local model. */
const WARM_EVERY_MS = 30_000;

const ALLOWED_SCHEMES = new Set(['file', 'git-r']);

export interface CompleteTuning {
  debounceMs: number;
  prefixLines: number;
  suffixLines: number;
  maxTokens: number;
  multiline: 'auto' | 'never' | 'always';
}

/** The tuning in the settings, each value its default when unset. */
export function completeTuning(): CompleteTuning {
  const v = useSettings.getState().values;
  const num = (k: keyof CompleteTuning, d: number) => {
    const x = v[`ai.complete.${k}`]?.value;
    return typeof x === 'number' && Number.isFinite(x) ? x : d;
  };
  const m = v['ai.complete.multiline']?.value;
  return {
    debounceMs: num('debounceMs', COMPLETE_DEFAULTS.debounceMs),
    prefixLines: num('prefixLines', COMPLETE_DEFAULTS.prefixLines),
    suffixLines: num('suffixLines', COMPLETE_DEFAULTS.suffixLines),
    maxTokens: num('maxTokens', COMPLETE_DEFAULTS.maxTokens),
    multiline: m === 'never' || m === 'always' ? m : 'auto',
  };
}

export interface CompleteProviderDeps {
  /** Tests: the tuning (the settings' otherwise). */
  tuning?: () => CompleteTuning;
  isEnabled?: () => boolean;
  isViewOnly?: () => boolean;
  expectedModelVersion?: () => string;
  runComplete?: typeof aiApi.runComplete;
  warm?: () => void;
  record?: typeof recordAiEvent;
}

export interface EditorCompleteEntry {
  editor: MonacoNs.editor.IStandaloneCodeEditor;
  monaco: typeof MonacoNs;
  composing: boolean;
  /** Stable per-editor session identifier so keystrokes supersede only this editing session. */
  sessionId?: string;
  activeAbort?: AbortController;
}

function newCompleteSessionId(): string {
  const c = globalThis.crypto;
  if (c?.randomUUID) return c.randomUUID();
  return `fim-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

type ModelLike = {
  getValueInRange(r: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }): string;
  getLineCount(): number;
  getLineMaxColumn(line: number): number;
};

/** The code before the cursor (prefixLines, at most MAX_PREFIX_BYTES) and
 * after it (suffixLines, at most MAX_SUFFIX_BYTES). */
export function extractPrefixSuffix(
  model: ModelLike,
  pos: { lineNumber: number; column: number },
  lines: { prefixLines: number; suffixLines: number } = COMPLETE_DEFAULTS,
): { prefix: string; suffix: string } {
  const startLine = Math.max(1, pos.lineNumber - lines.prefixLines);
  const endLine = Math.min(model.getLineCount(), pos.lineNumber + lines.suffixLines);
  const rawPrefix = model.getValueInRange({
    startLineNumber: startLine,
    startColumn: 1,
    endLineNumber: pos.lineNumber,
    endColumn: pos.column,
  });
  const rawSuffix = model.getValueInRange({
    startLineNumber: pos.lineNumber,
    startColumn: pos.column,
    endLineNumber: endLine,
    endColumn: model.getLineMaxColumn(endLine),
  });
  return { prefix: sliceUtf8Tail(rawPrefix, MAX_PREFIX_BYTES), suffix: sliceUtf8Head(rawSuffix, MAX_SUFFIX_BYTES) };
}

/** Whether the suggestion may go past the cursor's line: never while code
 * follows the cursor on it; auto only from a line with nothing else. */
export function allowMultiline(prefix: string, suffix: string, mode: CompleteTuning['multiline']): boolean {
  const lineBefore = prefix.slice(prefix.lastIndexOf('\n') + 1);
  const lineAfter = suffix.split('\n', 1)[0] ?? '';
  if (lineAfter.trim()) return false;
  if (mode === 'never') return false;
  if (mode === 'always') return true;
  return lineBefore.trim() === '';
}

/** text without the end it repeats of what follows the cursor on its line. */
export function trimOverlap(text: string, suffix: string): string {
  const lineAfter = (suffix.split('\n', 1)[0] ?? '').trimEnd();
  if (!lineAfter) return text;
  for (let n = Math.min(lineAfter.length, text.length); n > 0; n--) {
    if (text.endsWith(lineAfter.slice(0, n))) return text.slice(0, text.length - n);
  }
  return text;
}

function waitDebounce(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(false);
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      resolve(false);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** The suggestion shown last, for typing through it. */
interface Shown {
  model: unknown;
  line: number;
  /** The line's text before the cursor when it was asked. */
  before: string;
  text: string;
  id?: string;
}

type Item = MonacoNs.languages.InlineCompletion & { completionId?: string };

/** A Monaco InlineCompletionsProvider bound to the tracked editable editors. */
export function createInlineCompletionsProvider(
  entries: Map<MonacoNs.editor.IStandaloneCodeEditor, EditorCompleteEntry>,
  deps: CompleteProviderDeps = {},
): MonacoNs.languages.InlineCompletionsProvider<MonacoNs.languages.InlineCompletions<Item>> {
  const tuning = deps.tuning ?? completeTuning;
  const isEnabled =
    deps.isEnabled ??
    (() => {
      if (!useSettings.getState().values['purpose.ai.complete']?.value) return false;
      const st = useAi.getState().status;
      return !st || Boolean(st.tasks.complete?.ready);
    });
  const isViewOnly = deps.isViewOnly ?? (() => useStore.getState().viewOnly);
  const expectedModelVersion = deps.expectedModelVersion ?? (() => useAi.getState().status?.tasks.complete?.model ?? '');
  const runComplete = deps.runComplete ?? aiApi.runComplete;
  const record = deps.record ?? recordAiEvent;
  const fallbackSessionIds = new WeakMap<EditorCompleteEntry, string>();
  const sessionIdOf = (entry: EditorCompleteEntry): string => {
    if (entry.sessionId) return entry.sessionId;
    let id = fallbackSessionIds.get(entry);
    if (!id) {
      id = newCompleteSessionId();
      fallbackSessionIds.set(entry, id);
    }
    return id;
  };
  let shown: Shown | undefined;

  const itemAt = (text: string, position: { lineNumber: number; column: number }, id?: string): Item => ({
    insertText: text,
    range: {
      startLineNumber: position.lineNumber,
      startColumn: position.column,
      endLineNumber: position.lineNumber,
      endColumn: position.column,
    },
    ...(id ? { completionId: id } : {}),
  });

  return {
    async provideInlineCompletions(model, position, _context, token) {
      if (!isEnabled() || isViewOnly()) return { items: [] };
      const scheme = model.uri?.scheme;
      if (!scheme || !ALLOWED_SCHEMES.has(scheme)) return { items: [] };

      let entry: EditorCompleteEntry | undefined;
      for (const e of entries.values()) {
        if (e.editor.getModel() === model) {
          entry = e;
          break;
        }
      }
      if (!entry || entry.composing) return { items: [] };
      const roOption = entry.monaco.editor.EditorOption?.readOnly;
      if (roOption !== undefined && entry.editor.getOption(roOption)) return { items: [] };

      const tune = tuning();
      const lineBefore = model.getValueInRange({
        startLineNumber: position.lineNumber,
        startColumn: 1,
        endLineNumber: position.lineNumber,
        endColumn: position.column,
      });
      // Typed what the suggestion shown begins with: the rest of it, at once.
      if (shown && shown.model === model && shown.line === position.lineNumber && lineBefore.startsWith(shown.before)) {
        const typed = lineBefore.slice(shown.before.length);
        if (typed && shown.text.startsWith(typed) && shown.text.length > typed.length) {
          return { items: [itemAt(shown.text.slice(typed.length), position, shown.id)] };
        }
      }

      const reqVersion = model.getVersionId();
      const { prefix, suffix } = extractPrefixSuffix(model, position, tune);
      if (!prefix.trim()) return { items: [] };
      const multiline = allowMultiline(prefix, suffix, tune.multiline);

      entry.activeAbort?.abort();
      const ac = new AbortController();
      entry.activeAbort = ac;
      const tokenSub = token.onCancellationRequested(() => ac.abort());

      try {
        const ok = await waitDebounce(tune.debounceMs, ac.signal);
        if (!ok || token.isCancellationRequested || entry.composing) return { items: [] };
        const curPos = entry.editor.getPosition();
        if (
          entry.editor.getModel() !== model ||
          model.getVersionId() !== reqVersion ||
          !curPos ||
          curPos.lineNumber !== position.lineNumber ||
          curPos.column !== position.column
        ) {
          return { items: [] };
        }

        const res = await runComplete(
          {
            filePath: model.uri?.path,
            codeLanguage: model.getLanguageId?.(),
            prefix,
            suffix,
            maxTokens: tune.maxTokens,
            multiline,
            sessionId: sessionIdOf(entry),
          },
          ac.signal,
        );

        if (ac.signal.aborted || token.isCancellationRequested || entry.composing) return { items: [] };
        const postPos = entry.editor.getPosition();
        const expectedVer = expectedModelVersion();
        if (
          entry.editor.getModel() !== model ||
          model.getVersionId() !== reqVersion ||
          !postPos ||
          postPos.lineNumber !== position.lineNumber ||
          postPos.column !== position.column ||
          (expectedVer && res.modelVersion && res.modelVersion !== expectedVer)
        ) {
          return { items: [] };
        }
        let text = multiline ? res.text : (res.text.split('\n', 1)[0] ?? '');
        text = trimOverlap(text, suffix);
        if (!multiline) text = text.replace(/\s+$/, '');
        if (!text.trim()) return { items: [] };
        shown = { model, line: position.lineNumber, before: lineBefore, text, id: res.completionId };
        return { items: [itemAt(text, position, res.completionId)] };
      } catch {
        // The model still loading (warming), a cancelled or failed request:
        // nothing now; the next keystroke asks again.
        return { items: [] };
      } finally {
        tokenSub.dispose();
        if (entry.activeAbort === ac) entry.activeAbort = undefined;
      }
    },
    handleItemDidShow(_completions, item) {
      if (item.completionId) record({ type: 'complete.shown', id: item.completionId });
    },
    handlePartialAccept(_completions, item, acceptedCharacters) {
      if (item.completionId) record({ type: 'complete.partial', id: item.completionId, chars: acceptedCharacters });
    },
    handleEndOfLifetime(_completions, item, reason) {
      if (!item.completionId) return;
      const kind = (reason as { kind?: number }).kind;
      // InlineCompletionEndOfLifeReasonKind: Accepted 0, Rejected 1, Ignored 2.
      const type = kind === 0 ? 'complete.accepted' : kind === 1 ? 'complete.rejected' : 'complete.ignored';
      record({ type, id: item.completionId, ...(kind === 0 ? { chars: String(item.insertText).length } : {}) });
      if (kind === 0 || kind === 1) shown = undefined;
    },
    disposeInlineCompletions() {
      // Nothing to dispose per completion list.
    },
  };
}

/** Coordinates the provider's registration across mounted file (file:)
 * and workspace diff-right (git-r:) editors, and loads the local model
 * when one of them gains focus. */
export function createInlineCompleteManager(deps: CompleteProviderDeps = {}) {
  const entries = new Map<MonacoNs.editor.IStandaloneCodeEditor, EditorCompleteEntry>();
  let providerDisp: MonacoNs.IDisposable | undefined;
  let registeredMonaco: typeof MonacoNs | undefined;
  let warmedAt = 0;
  const warm =
    deps.warm ??
    (() => {
      if (!useSettings.getState().values['purpose.ai.complete']?.value || useStore.getState().viewOnly) return;
      if (Date.now() - warmedAt < WARM_EVERY_MS) return;
      warmedAt = Date.now();
      void aiApi.warmComplete().catch(() => {});
    });

  const abortAll = () => {
    for (const e of entries.values()) {
      e.activeAbort?.abort();
      e.activeAbort = undefined;
    }
  };

  const onVisibility = () => {
    if (typeof document !== 'undefined' && document.hidden) abortAll();
  };
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);

  const ensureProvider = (monaco: typeof MonacoNs) => {
    if (providerDisp && registeredMonaco === monaco) return;
    providerDisp?.dispose();
    registeredMonaco = monaco;
    providerDisp = monaco.languages.registerInlineCompletionsProvider(
      [{ scheme: 'file' }, { scheme: 'git-r' }],
      createInlineCompletionsProvider(entries, deps),
    );
  };

  return {
    attach(mount: MonacoEditorMount): (() => void) | void {
      if (mount.surface !== 'file' && mount.surface !== 'diff-right') return;
      ensureProvider(mount.monaco);
      const entry: EditorCompleteEntry = {
        editor: mount.editor,
        monaco: mount.monaco,
        composing: false,
        sessionId: newCompleteSessionId(),
      };
      entries.set(mount.editor, entry);

      const abortPending = () => {
        entry.activeAbort?.abort();
        entry.activeAbort = undefined;
      };
      const disposables: Array<{ dispose(): void } | undefined> = [
        mount.editor.onDidCompositionStart?.(() => {
          entry.composing = true;
          abortPending();
        }),
        mount.editor.onDidCompositionEnd?.(() => {
          entry.composing = false;
        }),
        mount.editor.onDidChangeCursorPosition?.(() => abortPending()),
        mount.editor.onDidChangeModel?.(() => abortPending()),
        mount.editor.onDidChangeModelContent?.(() => abortPending()),
        mount.editor.onDidBlurEditorText?.(() => abortPending()),
        mount.editor.onDidFocusEditorText?.(() => warm()),
      ];

      return () => {
        abortPending();
        for (const d of disposables) d?.dispose();
        entries.delete(mount.editor);
      };
    },
    dispose() {
      abortAll();
      entries.clear();
      providerDisp?.dispose();
      providerDisp = undefined;
      registeredMonaco = undefined;
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
    },
  };
}
