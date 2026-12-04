// Composer attachments hook: image paste/drop/pick, file chips, explorer row drops, and FilePicker popover.
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type Dispatch,
  type DragEvent,
  type RefObject,
  type SetStateAction,
} from 'react';
import { relativePosix } from '../../components/FilePicker';
import { useDismiss } from '../../components/useDismiss';
import { t } from '../../i18n';
import { carriesPaths, draggedPaths, takesPaths } from '../../pathsDrag';
import { formatBytes, MAX_ATTACHMENTS, MAX_FILE_ATTACHMENTS, readImage, type Attachment } from '../attach';
import { MAX_PROMPT } from '../model';
import type { ChatSource, FileSuggestion } from '../source';
import type { Failure } from './ComposerBanners';
import { clearGenOf, draftOf, keepDraft, type ComposerDraft } from './drafts';
import { attachErrorText } from './mentions';
import { placeConfigMenu, type ConfigMenuPlace } from './ModeControls';

export function useComposerAttachments({
  source,
  agent,
  base,
  viewOnly,
  textOnly,
  canImages,
  draftRef,
  live,
  inputRef,
  plusBtnRef,
  updateDraft,
  setAttachments,
  setAttachedFiles,
  setFailed,
  fail,
}: {
  source: ChatSource;
  agent: string;
  base?: { m: string; dir: string };
  viewOnly: boolean;
  textOnly: boolean;
  canImages: boolean;
  draftRef: RefObject<ComposerDraft>;
  live: RefObject<boolean>;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  plusBtnRef: RefObject<HTMLButtonElement | null>;
  updateDraft: (patch: Partial<ComposerDraft>) => ComposerDraft;
  setAttachments: Dispatch<SetStateAction<Attachment[]>>;
  setAttachedFiles: Dispatch<SetStateAction<FileSuggestion[]>>;
  setFailed: Dispatch<SetStateAction<Failure | undefined>>;
  fail: (message: string) => void;
}) {
  const [filePickerOpen, setFilePickerOpen] = useState(false);
  const [filePickerPlace, setFilePickerPlace] = useState<ConfigMenuPlace>();
  const [dragging, setDragging] = useState(false);
  const filePopRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (viewOnly && filePickerOpen) setFilePickerOpen(false);
  }, [viewOnly, filePickerOpen]);

  const closeFilePicker = useCallback(
    (returnFocus = false) => {
      setFilePickerOpen(false);
      if (returnFocus) plusBtnRef.current?.focus({ preventScroll: true });
    },
    [plusBtnRef],
  );

  useDismiss(filePickerOpen, filePopRef, () => closeFilePicker(false), plusBtnRef);

  const updateFilePickerPlace = useCallback(() => {
    const btn = plusBtnRef.current;
    if (!btn) return;
    setFilePickerPlace(
      placeConfigMenu(btn.getBoundingClientRect(), 360, { width: window.innerWidth, height: window.innerHeight }, 400, 340, 'left'),
    );
  }, [plusBtnRef]);

  useLayoutEffect(() => {
    if (!filePickerOpen) {
      setFilePickerPlace(undefined);
      return;
    }
    updateFilePickerPlace();
    window.addEventListener('resize', updateFilePickerPlace);
    window.addEventListener('scroll', updateFilePickerPlace, true);
    return () => {
      window.removeEventListener('resize', updateFilePickerPlace);
      window.removeEventListener('scroll', updateFilePickerPlace, true);
    };
  }, [filePickerOpen, updateFilePickerPlace]);

  const addFileChips = useCallback(
    (list: FileSuggestion[]) => {
      if (!list.length) return;
      const byPath = new Map(draftRef.current.attachedFiles.map((f) => [f.path, f]));
      for (const f of list) {
        if (f.path.startsWith('/')) byPath.set(f.path, f);
      }
      let next = [...byPath.values()];
      if (next.length > MAX_FILE_ATTACHMENTS) {
        fail(t('conversation.attach.tooManyFiles', { n: MAX_FILE_ATTACHMENTS }));
        next = next.slice(0, MAX_FILE_ATTACHMENTS);
      }
      updateDraft({ attachedFiles: next });
      setAttachedFiles(next);
    },
    [draftRef, fail, updateDraft, setAttachedFiles],
  );

  const replaceFileChips = useCallback(
    (list: FileSuggestion[]) => {
      const clean = list.filter((f) => f.path.startsWith('/'));
      let next = clean;
      if (clean.length > MAX_FILE_ATTACHMENTS) {
        fail(t('conversation.attach.tooManyFiles', { n: MAX_FILE_ATTACHMENTS }));
        next = clean.slice(0, MAX_FILE_ATTACHMENTS);
      } else {
        setFailed(undefined);
      }
      updateDraft({ attachedFiles: next });
      setAttachedFiles(next);
    },
    [fail, setFailed, updateDraft, setAttachedFiles],
  );

  const removeFileChip = useCallback(
    (path: string) => {
      const next = draftRef.current.attachedFiles.filter((x) => x.path !== path);
      updateDraft({ attachedFiles: next });
      setAttachedFiles(next);
    },
    [draftRef, updateDraft, setAttachedFiles],
  );

  const removeAttachment = useCallback(
    (id: string) => {
      const next = draftRef.current.attachments.filter((x) => x.id !== id);
      updateDraft({ attachments: next });
      setAttachments(next);
    },
    [draftRef, updateDraft, setAttachments],
  );

  const addFiles = useCallback(
    (list: File[]) => {
      if (!list.length || viewOnly) return;
      if (!canImages) return fail(t('conversation.attach.noImages', { agent }));
      const room = MAX_ATTACHMENTS - draftRef.current.attachments.length;
      if (room <= 0) return fail(t('conversation.attach.tooMany', { n: MAX_ATTACHMENTS }));
      const target = source;
      const gen = clearGenOf(target);
      Promise.allSettled(list.slice(0, room).map(readImage)).then((results) => {
        if (clearGenOf(target) !== gen) return;
        let error: string | undefined;
        const ok: Attachment[] = [];
        for (const r of results) {
          if (r.status === 'rejected') error ??= attachErrorText(r.reason, agent);
          else ok.push(r.value);
        }
        if (list.length > room) error ??= t('conversation.attach.tooMany', { n: MAX_ATTACHMENTS });
        const baseDraft = live.current ? draftRef.current : draftOf(target);
        // The images that keep the message within its limit.
        const out = baseDraft.attachments.slice();
        let bytes = out.reduce((n, a) => n + a.data.length, 0);
        for (const a of ok) {
          if (out.length >= MAX_ATTACHMENTS) {
            error ??= t('conversation.attach.tooMany', { n: MAX_ATTACHMENTS });
            continue;
          }
          if (bytes + a.data.length > MAX_PROMPT - (64 << 10)) {
            error ??= t('conversation.attach.promptTooLarge', { max: formatBytes(MAX_PROMPT) });
            continue;
          }
          bytes += a.data.length;
          out.push(a);
        }
        if (!live.current) {
          if (out.length !== baseDraft.attachments.length) keepDraft(target, { ...baseDraft, attachments: out });
          return;
        }
        updateDraft({ attachments: out });
        setAttachments(out);
        setFailed(error === undefined ? undefined : { text: error });
      });
    },
    [viewOnly, canImages, agent, draftRef, source, live, updateDraft, setAttachments, setFailed, fail],
  );

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    // A field of text alone takes a paste's text, as the field does.
    if (textOnly) return;
    const raw = Array.from(e.clipboardData?.files ?? []);
    const list = raw.length
      ? raw
      : Array.from(e.clipboardData?.items ?? [])
          .filter((item) => item.kind === 'file')
          .map((item) => item.getAsFile())
          .filter((f): f is File => f !== null);
    if (!list.length) return;
    if (!e.clipboardData.types.includes('text/plain')) e.preventDefault();
    addFiles(list);
  };

  const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files');
  // Rows of the file explorer of the chat's machine attach as files, as the
  // file picker attaches them (folders too: the agent reads them where they
  // are); rows of another machine are refused.
  const takesRows = (e: DragEvent) => !viewOnly && !!base?.m && takesPaths(e.dataTransfer, base.m);

  const onDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (textOnly) return;
    if (carriesPaths(e.dataTransfer)) {
      if (!takesRows(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      setDragging(true);
      return;
    }
    if (viewOnly || !hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = canImages ? 'copy' : 'none';
    setDragging(true);
  };

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    setDragging(false);
    if (textOnly) return;
    if (carriesPaths(e.dataTransfer)) {
      if (!takesRows(e)) return;
      e.preventDefault();
      const rows = draggedPaths(e.dataTransfer, base!.m);
      if (!rows) return;
      const dirs = new Set(rows.dirs);
      const root = base!.dir || '/';
      addFileChips(
        rows.paths.map((path) =>
          dirs.has(path) ? { path, label: relativePosix(root, path), isDir: true } : { path, label: relativePosix(root, path) },
        ),
      );
      inputRef.current?.focus();
      return;
    }
    if (viewOnly || !hasFiles(e)) return;
    e.preventDefault();
    addFiles(Array.from(e.dataTransfer.files));
  };

  return {
    filePickerOpen,
    setFilePickerOpen,
    filePickerPlace,
    filePopRef,
    closeFilePicker,
    dragging,
    setDragging,
    addFileChips,
    replaceFileChips,
    removeFileChip,
    addFiles,
    removeAttachment,
    onPaste,
    onDragOver,
    onDrop,
  };
}
