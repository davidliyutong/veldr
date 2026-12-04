// Composer draft state, cross-window draft sync, and textarea auto-grow/selection lifecycle.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import type { Attachment } from '../attach';
import type { ChatSource, FileSuggestion } from '../source';
import {
  broadcastDraft,
  bumpClearGen,
  cloneDraft,
  draftOf,
  emptyDraft,
  grow,
  invalidateTextareaMetrics,
  isEmptyDraft,
  keepDraft,
  subscribeDraft,
  type ComposerDraft,
} from './drafts';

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
  const initialDraft = useRef<ComposerDraft | null>(null);
  if (initialDraft.current === null) initialDraft.current = draftOf(source);
  const draftRef = useRef<ComposerDraft>(initialDraft.current);
  const [text, setText] = useState(() => initialDraft.current!.text);
  const [attachments, setAttachments] = useState<Attachment[]>(() => initialDraft.current!.attachments);
  const [attachedFiles, setAttachedFiles] = useState<FileSuggestion[]>(() => initialDraft.current!.attachedFiles);
  const [mentions, setMentions] = useState<FileSuggestion[]>(() => initialDraft.current!.mentions);

  // Sync named drafts with peer windows (e.g. detached tab windows and docking
  // back) so unsent text survives moving a tab across windows.
  useEffect(() => {
    const id = source.id;
    if (!id) return;
    const off = subscribeDraft(id, (incoming, isReply, omitAttachments) => {
      if (!live.current) return;
      if (isReply && !isEmptyDraft(draftRef.current)) return;
      const next = incoming
        ? omitAttachments
          ? { ...cloneDraft(incoming), attachments: draftRef.current.attachments }
          : cloneDraft(incoming)
        : emptyDraft();
      draftRef.current = next;
      setText(next.text);
      if (!omitAttachments || !incoming) setAttachments(next.attachments);
      setAttachedFiles(next.attachedFiles);
      setMentions(next.mentions);
      if (!incoming) {
        setCaret(0);
        setPreview(false);
      }
    });
    if (isEmptyDraft(draftRef.current)) broadcastDraft({ type: 'need', id });
    return off;
  }, [source.id, live, setCaret, setPreview]);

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
  }, [text, preview, inputRef, backdropRef, nextSelection, setCaret]);

  const updateDraft = useCallback(
    (patch: Partial<ComposerDraft>) => {
      const next: ComposerDraft = { ...draftRef.current, ...patch };
      draftRef.current = next;
      keepDraft(source, next);
      return next;
    },
    [source],
  );

  const clear = useCallback(() => {
    hasUserCaretRef.current = false;
    bumpClearGen(source);
    const empty = emptyDraft();
    draftRef.current = empty;
    keepDraft(source, empty);
    if (!live.current) return;
    setText('');
    setCaret(0);
    setAttachments([]);
    setAttachedFiles([]);
    setMentions([]);
    setPreview(false);
  }, [source, hasUserCaretRef, live, setCaret, setPreview]);

  return {
    draftRef,
    text,
    setText,
    attachments,
    setAttachments,
    attachedFiles,
    setAttachedFiles,
    mentions,
    setMentions,
    updateDraft,
    clear,
  };
}
