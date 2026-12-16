// Composer draft state, cross-window draft sync, and textarea auto-grow/selection lifecycle.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import type { ChatSource } from '@workspace/conversation/source';
import {
  acknowledgeDraft,
  draftOf,
  emptyDraft,
  grow,
  invalidateTextareaMetrics,
  isEmptyDraft,
  keepDraft,
  subscribeDraft,
  type ComposerDraft,
} from '@workspace/conversation/drafts';

export function useComposerDraft({
  source,
  inputRef,
  backdropRef,
  nextSelection,
  hasUserCaretRef,
  live,
  preview,
  setPreview,
  setCaret,
}: {
  source: ChatSource;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  backdropRef: RefObject<HTMLDivElement | null>;
  nextSelection: RefObject<{ start: number; end: number } | undefined>;
  hasUserCaretRef: RefObject<boolean>;
  live: RefObject<boolean>;
  preview: boolean;
  setPreview: Dispatch<SetStateAction<boolean>>;
  setCaret: Dispatch<SetStateAction<number>>;
}) {
  const [draft, setDraft] = useState(() => draftOf(source));
  // Async callbacks also need edits made before React's next render.
  const draftRef = useRef(draft);
  const display = useCallback((next: ComposerDraft) => {
    draftRef.current = next;
    setDraft(next);
  }, []);

  // Sync named drafts with peer windows (e.g. detached tab windows and docking
  // back) so unsent text survives moving a tab across windows.
  useEffect(() => {
    const id = source.id;
    if (!id) return;
    return subscribeDraft(id, (change) => {
      if (!live.current) return;
      if (change.kind === 'clear') {
        display(emptyDraft());
        setCaret(0);
        setPreview(false);
        return;
      }
      if (change.kind === 'reply' && !isEmptyDraft(draftRef.current)) return;
      if (change.preserveImages) change.draft.attachments = draftRef.current.attachments;
      display(change.draft);
    });
  }, [source.id, live, display, setCaret, setPreview]);

  // The field fits its text again when its width changes without the text
  // (the buttons beside it, the pane), which wraps it anew, and when the
  // window's height changes its max-height (a share of the viewport's).
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    const refit = () => {
      invalidateTextareaMetrics(el);
      grow(el);
    };
    let viewH = window.innerHeight;
    const onResize = () => {
      if (window.innerHeight === viewH) return;
      viewH = window.innerHeight;
      refit();
    };
    window.addEventListener('resize', onResize);
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined') {
      let width = el.clientWidth;
      observer = new ResizeObserver(() => {
        if (el.clientWidth === width) return;
        width = el.clientWidth;
        refit();
      });
      observer.observe(el);
    }
    return () => {
      window.removeEventListener('resize', onResize);
      observer?.disconnect();
    };
  }, [inputRef]);

  useLayoutEffect(() => {
    const el = inputRef.current;
    grow(el);
    if (el && backdropRef.current) backdropRef.current.scrollTop = el.scrollTop;
    if (el && nextSelection.current !== undefined) {
      el.setSelectionRange(nextSelection.current.start, nextSelection.current.end);
      setCaret(nextSelection.current.start);
      nextSelection.current = undefined;
    }
  }, [draft.text, preview, inputRef, backdropRef, nextSelection, setCaret]);

  const updateDraft = useCallback(
    (patch: Partial<ComposerDraft>) => {
      const next: ComposerDraft = { ...draftRef.current, ...patch };
      display(next);
      keepDraft(source, next);
    },
    [source, display],
  );

  const clear = useCallback(
    (sent: ComposerDraft | 'alreadyAccepted') => {
      const next =
        sent === 'alreadyAccepted' ? emptyDraft() : acknowledgeDraft(source, live.current ? draftRef.current : draftOf(source), sent);
      if (!next) return false;
      if (!live.current) return true;
      hasUserCaretRef.current = false;
      display(next);
      setCaret(0);
      setPreview(false);
      return true;
    },
    [source, hasUserCaretRef, live, display, setCaret, setPreview],
  );

  return { draft, draftRef, updateDraft, clear };
}

export type ChangeDraftText = (text: string, pos?: number, patch?: Partial<Omit<ComposerDraft, 'text'>>) => void;
