import { useWindow } from '@workspace/ui/window';
// Voice dictation integration hook for the conversation composer.
import { useCallback, useLayoutEffect, useRef, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { registerComposerDictationTarget, useConversationAiHooks } from '../aiHooks';
import type { ComposerDraft } from '@workspace/conversation/drafts';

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
  const document = useWindow()?.document;

  const ComposerSpeech = useConversationAiHooks((s) => s.composerSpeech);

  const registration = useRef<ReturnType<typeof registerComposerDictationTarget>>(undefined);
  const changeAndFocus = useCallback(
    (value: string, pos: number) => {
      const owner = registration.current;
      change(value, pos);
      queueMicrotask(() => {
        if (owner?.current()) inputRef.current?.focus();
      });
    },
    [change, inputRef],
  );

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
      changeAndFocus(next, pos);
      return { start, end: pos, previousText };
    },
    [changeAndFocus, draftRef, hasUserCaretRef, inputRef, nextSelection, setPreview],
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
      changeAndFocus(next, pos);
      return true;
    },
    [changeAndFocus, draftRef, hasUserCaretRef, nextSelection, setPreview],
  );

  const replaceDictatedDraft = useCallback(
    (value: string) => {
      hasUserCaretRef.current = true;
      setPreview(false);
      nextSelection.current = { start: value.length, end: value.length };
      changeAndFocus(value, value.length);
    },
    [changeAndFocus, hasUserCaretRef, nextSelection, setPreview],
  );

  useLayoutEffect(() => {
    const handle = registerComposerDictationTarget({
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
    registration.current = handle;
    return () => {
      registration.current = undefined;
      handle();
    };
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

  return {
    activate: () => registration.current?.activate(),
    prepareSend: () => registration.current?.prepareSend(),
    ComposerSpeech,
    insertDictatedText,
    replaceDictatedRange,
    replaceDictatedDraft,
  };
}
