import { useWindow } from '@workspace/ui/window';
// Composer draft state, cross-window draft sync, conflict/unsaved recovery, and textarea auto-grow/selection lifecycle.
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from 'react';
import { DraftEdits } from './editField';
import type { ChatSource } from '@workspace/conversation/source';
import {
  acknowledgeDraft,
  deliveryOf,
  draftOf,
  draftSyncStateOf,
  emptyDraft,
  grow,
  invalidateTextareaMetrics,
  isEmptyDraft,
  keepDraft,
  resolveDraftConflict,
  retryDraftSave,
  subscribeDraft,
  subscribeDraftSync,
  type ComposerDraft,
  type DraftSyncState,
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
  const window = useWindow();

  const [draft, setDraft] = useState(() => draftOf(source));
  // Async callbacks also need edits made before React's next render.
  const draftRef = useRef(draft);
  const [edits] = useState(() => new DraftEdits());
  const display = useCallback(
    (next: ComposerDraft, edited = false) => {
      if (!edited) edits.clear();
      draftRef.current = next;
      setDraft(next);
    },
    [edits],
  );

  const subscribeSync = useCallback(
    (onChange: () => void) => (source.id ? subscribeDraftSync(source.id, onChange) : () => {}),
    [source.id],
  );
  // Only re-render the composer when sync enters, changes, or leaves an actionable state
  // (conflict or unsaved), avoiding redundant re-renders on normal debounced flushes.
  const getSyncSnapshot = useCallback((): DraftSyncState | undefined => {
    const state = draftSyncStateOf(source);
    return state.kind === 'unsaved' || state.kind === 'conflict' ? state : undefined;
  }, [source]);
  const syncState = useSyncExternalStore(subscribeSync, getSyncSnapshot, getSyncSnapshot);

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
    (patch: Partial<ComposerDraft>, inputType?: string) => {
      const next = edits.apply(draftRef.current, patch, inputType);
      display(next, true);
      keepDraft(source, next);
    },
    [source, display, edits],
  );

  const retrySave = useCallback(() => {
    retryDraftSave(source);
  }, [source]);

  const resolveConflict = useCallback(
    (choice: 'mine' | 'theirs') => {
      const { draft: next } = resolveDraftConflict(source, choice);
      if (!live.current) return;
      display(next);
      if (choice === 'theirs') {
        hasUserCaretRef.current = false;
        setCaret(next.text.length);
        setPreview(false);
      }
    },
    [source, live, display, hasUserCaretRef, setCaret, setPreview],
  );

  const clear = useCallback(
    (sent: ComposerDraft | 'alreadyAccepted') => {
      let next: ComposerDraft | undefined;
      if (sent === 'alreadyAccepted') {
        const stored = draftOf(source);
        next = deliveryOf(stored) === deliveryOf(draftRef.current) ? emptyDraft() : stored;
      } else {
        next = acknowledgeDraft(source, live.current ? draftRef.current : draftOf(source), sent);
      }
      if (!next) return false;
      if (!live.current) return true;
      hasUserCaretRef.current = false;
      display(next);
      setCaret(next.text.length);
      setPreview(false);
      return true;
    },
    [source, hasUserCaretRef, live, display, setCaret, setPreview],
  );

  return { draft, draftRef, syncState, updateDraft, retrySave, resolveConflict, clear };
}

export type ChangeDraftText = (text: string, pos?: number, patch?: Partial<Omit<ComposerDraft, 'text'>>, inputType?: string) => void;
