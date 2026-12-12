// Composer attachments hook: image paste/drop/pick, file chips, files and
// folders dropped or pasted (the kit's drop target: the explorer's rows, a
// folder's preview; cut with ⌘X), and whether the FilePicker popover is open.
import { useCallback, useEffect, useState, type ClipboardEvent, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { relativePosix } from '../../lib/paths';
import { t } from '../../i18n';
import { disabledReasonText } from '../../ui/disabled';
import { takePastedObjects, useDropTarget, type DropTargetOptions, type DropVerdict } from '../../ui/DropTarget';
import { pathRefs, type DragOffer } from '../../ui/objectTransfer';
import { formatBytes, MAX_ATTACHMENTS, MAX_FILE_ATTACHMENTS, readImage, type Attachment } from '../attach';
import { MAX_PROMPT } from '../model';
import type { ChatSource, FileSuggestion } from '../source';
import type { Failure } from './ComposerBanners';
import { clearGenOf, draftOf, keepDraft, type ComposerDraft } from './drafts';
import { attachErrorText } from './mentions';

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

  // Files and folders of the chat's machine attach as files, as the file
  // picker attaches them (folders too: the agent reads them where they
  // are); another machine's are refused, saying so. Files of the computer
  // attach as images.
  const describeDrop = (offer: DragOffer): DropVerdict => {
    if (textOnly) return undefined;
    if (viewOnly) return { refuse: disabledReasonText('viewOnly') };
    if (!offer.refs && !offer.kinds.size)
      return canImages ? t('conversation.drop.images') : { refuse: t('conversation.attach.noImages', { agent }) };
    if (!base?.m) return undefined;
    // From another window: checked at the drop.
    if (!offer.refs) return t('conversation.drop.attach');
    const p = pathRefs(offer.refs);
    if (!p || p.m !== base.m) return { refuse: t('conversation.drop.otherMachine') };
    return p.paths.length === 1 ? t('conversation.drop.attach') : t('conversation.drop.attachN', { n: p.paths.length });
  };
  const dropOptions: DropTargetOptions = {
    kinds: ['file', 'dir'],
    files: true,
    describe: describeDrop,
    onDrop: (d) => {
      if (!d.refs) return addFiles(Array.from(d.dataTransfer?.files ?? []));
      const p = pathRefs(d.refs);
      if (!p || !base) return;
      const root = base.dir || '/';
      addFileChips(
        p.paths.map((path) =>
          p.dirs.has(path) ? { path, label: relativePosix(root, path), isDir: true } : { path, label: relativePosix(root, path) },
        ),
      );
      inputRef.current?.focus();
    },
  };
  const drop = useDropTarget<HTMLDivElement>(dropOptions);

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    // A field of text alone takes a paste's text, as the field does.
    if (textOnly) return;
    // Files cut (⌘X) attach as their drop does.
    if (takePastedObjects(dropOptions, e)) return;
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

  return {
    filePickerOpen,
    setFilePickerOpen,
    closeFilePicker,
    drop,
    addFileChips,
    replaceFileChips,
    removeFileChip,
    addFiles,
    removeAttachment,
    onPaste,
  };
}
