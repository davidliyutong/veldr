// Voice dictation integration hook for the conversation composer.
import { useCallback, useEffect, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { registerComposerDictationTarget, useConversationAiHooks } from '../aiHooks';
import type { ComposerDraft } from './drafts';

export function useComposerDictation({
  composerTargetId,
  agent,
  viewOnly,
  inputRef,
  draftRef,
  hasUserCaretRef,
  nextSelection,
  setPreview,
  change,
}: {
  composerTargetId: string;
  agent: string;
  viewOnly: boolean;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  draftRef: RefObject<ComposerDraft>;
  hasUserCaretRef: RefObject<boolean>;
  nextSelection: RefObject<{ start: number; end: number } | undefined>;
  setPreview: Dispatch<SetStateAction<boolean>>;
  change: (v: string, pos?: number) => void;
}) {
  const ComposerSpeech = useConversationAiHooks((s) => s.composerSpeech);

  const insertDictatedText = useCallback(
    (snippet: string) => {
      if (!snippet) return { start: draftRef.current.text.length, end: draftRef.current.text.length, previousText: '' };
      const cur = draftRef.current.text;
      const el = inputRef.current;
      const focusedNow = typeof document !== 'undefined' && el !== null && document.activeElement === el;
      const useCaret = el !== null && (focusedNow || hasUserCaretRef.current);
      const start = useCaret ? (el.selectionStart ?? cur.length) : cur.length;
      const end = useCaret ? (el.selectionEnd ?? start) : start;
      const previousText = cur.slice(start, end);
      const next = cur.slice(0, start) + snippet + cur.slice(end);
      const pos = start + snippet.length;
      hasUserCaretRef.current = true;
      setPreview(false);
      nextSelection.current = { start: pos, end: pos };
      change(next, pos);
      queueMicrotask(() => inputRef.current?.focus());
      return { start, end: pos, previousText };
    },
    [change, draftRef, hasUserCaretRef, inputRef, nextSelection, setPreview],
  );

  const replaceDictatedRange = useCallback(
    (start: number, end: number, replacement: string): boolean => {
      const cur = draftRef.current.text;
      if (start < 0 || end < start || end > cur.length) return false;
      const next = cur.slice(0, start) + replacement + cur.slice(end);
      const pos = start + replacement.length;
      hasUserCaretRef.current = true;
      setPreview(false);
      nextSelection.current = { start: pos, end: pos };
      change(next, pos);
      queueMicrotask(() => inputRef.current?.focus());
      return true;
    },
    [change, draftRef, hasUserCaretRef, inputRef, nextSelection, setPreview],
  );

  const replaceDictatedDraft = useCallback(
    (value: string) => {
      hasUserCaretRef.current = true;
      setPreview(false);
      nextSelection.current = { start: value.length, end: value.length };
      change(value, value.length);
      queueMicrotask(() => inputRef.current?.focus());
    },
    [change, hasUserCaretRef, inputRef, nextSelection, setPreview],
  );

  useEffect(() => {
    return registerComposerDictationTarget({
      id: composerTargetId,
      label: agent,
      viewOnly,
      el: inputRef.current,
      focusedAt: document.activeElement === inputRef.current ? Date.now() : 0,
      getDraft: () => draftRef.current.text,
      insertText: insertDictatedText,
      replaceRange: replaceDictatedRange,
      caret: () => {
        const cur = draftRef.current.text;
        const el = inputRef.current;
        const useCaret = el !== null && (document.activeElement === el || hasUserCaretRef.current);
        return useCaret ? Math.min(el.selectionEnd ?? cur.length, cur.length) : cur.length;
      },
      setDraft: replaceDictatedDraft,
      focus: () => inputRef.current?.focus(),
    });
  }, [
    composerTargetId,
    agent,
    viewOnly,
    inputRef,
    draftRef,
    hasUserCaretRef,
    insertDictatedText,
    replaceDictatedRange,
    replaceDictatedDraft,
  ]);

  return { ComposerSpeech, insertDictatedText, replaceDictatedRange, replaceDictatedDraft };
}
