// Attached file chips, image thumbnail strip (with object-URL cleanup), and workspace FilePicker popover.
import { lazy, memo, Suspense, useEffect, useMemo, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { FileIcon } from '../../fileIcons';
import { t } from '../../i18n';
import { attachmentBlob, formatBytes, type Attachment } from '../attach';
import type { FileSuggestion } from '../source';
import { baseNameOf } from './drafts';
import type { ConfigMenuPlace } from './ModeControls';

/** The machine's file browser, loaded when the popover first opens: a client
 * that never browses a machine's files (the Mobile PWA) does not load it. */
const FilePicker = lazy(() => import('../../components/FilePicker').then((m) => ({ default: m.FilePicker })));

/** Renders a single attached image thumbnail via URL.createObjectURL and
 * revokes the object URL automatically on removal or unmount. */
const AttachmentThumb = memo(function AttachmentThumb({
  attachment,
  viewOnly,
  onRemove,
}: {
  attachment: Attachment;
  viewOnly: boolean;
  onRemove: (id: string) => void;
}) {
  const url = useMemo(() => {
    if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
      return `data:${attachment.mimeType};base64,${attachment.data}`;
    }
    return URL.createObjectURL(attachmentBlob(attachment));
  }, [attachment.id, attachment.mimeType, attachment.data, attachment.blob]);

  useEffect(() => {
    if (!url.startsWith('blob:') || typeof URL === 'undefined' || typeof URL.revokeObjectURL !== 'function') return;
    return () => URL.revokeObjectURL(url);
  }, [url]);

  return (
    <figure className="conv-attachment" role="listitem" title={`${attachment.name} · ${formatBytes(attachment.size)}`}>
      <img src={url} alt={attachment.name} />
      {!viewOnly && (
        <button
          type="button"
          className="conv-attachment-remove"
          aria-label={t('conversation.attach.remove', { name: attachment.name })}
          onClick={() => onRemove(attachment.id)}
        >
          <X aria-hidden />
        </button>
      )}
    </figure>
  );
});

export function AttachmentStrip({
  attachedFiles,
  attachments,
  viewOnly,
  onRemoveFile,
  onRemoveAttachment,
}: {
  attachedFiles: readonly FileSuggestion[];
  attachments: readonly Attachment[];
  viewOnly: boolean;
  onRemoveFile: (path: string) => void;
  onRemoveAttachment: (id: string) => void;
}) {
  return (
    <>
      {attachedFiles.length > 0 && (
        <div className="conv-file-chips" role="list" aria-label={t('conversation.attach.filesLabel')}>
          {attachedFiles.map((f) => (
            <span key={f.path} className="conv-file-chip" role="listitem" title={f.path}>
              <FileIcon name={baseNameOf(f.label)} kind={f.isDir ? 'dir' : 'file'} />
              <span className="conv-file-chip-label ellipsis">{f.label}</span>
              {!viewOnly && (
                <button
                  type="button"
                  className="conv-file-chip-remove"
                  aria-label={t('conversation.attach.remove', { name: f.label })}
                  onClick={() => onRemoveFile(f.path)}
                >
                  <X aria-hidden />
                </button>
              )}
            </span>
          ))}
        </div>
      )}
      {attachments.length > 0 && (
        <div className="conv-attachments" role="list" aria-label={t('conversation.attach.label')}>
          {attachments.map((a) => (
            <AttachmentThumb key={a.id} attachment={a} viewOnly={viewOnly} onRemove={onRemoveAttachment} />
          ))}
        </div>
      )}
    </>
  );
}

export function FilePickerPopover({
  popRef,
  place,
  base,
  attachedFiles,
  onSelect,
  onClose,
}: {
  popRef: RefObject<HTMLDivElement | null>;
  place: ConfigMenuPlace | undefined;
  base: { m: string; dir: string };
  attachedFiles: readonly FileSuggestion[];
  onSelect: (list: FileSuggestion[]) => void;
  onClose: () => void;
}) {
  return createPortal(
    <div
      ref={popRef}
      className="conv-file-picker-popover"
      data-float=""
      style={
        place
          ? {
              left: place.left,
              ...(place.top !== undefined ? { top: place.top } : { bottom: place.bottom }),
            }
          : { visibility: 'hidden' }
      }
      onMouseDown={(e) => e.stopPropagation()}
    >
      <Suspense fallback={null}>
        <FilePicker m={base.m} rootDir={base.dir} selected={attachedFiles.map((f) => f.path)} onSelect={onSelect} onClose={onClose} />
      </Suspense>
    </div>,
    document.body,
  );
}
