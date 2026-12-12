// Attached file chips, image thumbnail strip (with object-URL cleanup), and workspace FilePicker popover.
import { lazy, memo, Suspense, useEffect, useMemo, type RefObject } from 'react';
import { X } from 'lucide-react';
import { FileIcon } from '../../fileIcons';
import { t } from '../../i18n';
import { attachmentBlob, formatBytes, type Attachment } from '../attach';
import type { FileSuggestion } from '../source';
import { baseNameOf } from './drafts';
import { IconButton, IconButtonSize } from '../../ui/IconButton';
import { Popover } from '../../ui/Popover';
import { Tooltip } from '../../ui/Tooltip';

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
    <figure className="conv-attachment" role="listitem">
      <Tooltip content={`${attachment.name} · ${formatBytes(attachment.size)}`}>
        <img src={url} alt={attachment.name} />
      </Tooltip>
      {!viewOnly && (
        <span className="conv-attachment-remove">
          <IconButton
            icon={X}
            label={t('conversation.attach.remove', { name: attachment.name })}
            data-remove=""
            onPress={() => onRemove(attachment.id)}
          />
        </span>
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
  // A chip's and a thumbnail's Remove are inline (IconButton's small size).
  return (
    <IconButtonSize.Provider value="sm">
      {attachedFiles.length > 0 && (
        <div className="ui-flow conv-file-chips" role="list" aria-label={t('conversation.attach.filesLabel')}>
          {attachedFiles.map((f) => (
            <span key={f.path} className="conv-file-chip" role="listitem">
              <FileIcon name={baseNameOf(f.label)} kind={f.isDir ? 'dir' : 'file'} />
              <Tooltip content={f.path}>
                <span className="conv-file-chip-label ellipsis">{f.label}</span>
              </Tooltip>
              {!viewOnly && (
                <IconButton
                  icon={X}
                  label={t('conversation.attach.remove', { name: f.label })}
                  data-remove=""
                  onPress={() => onRemoveFile(f.path)}
                />
              )}
            </span>
          ))}
        </div>
      )}
      {attachments.length > 0 && (
        <div className="ui-flow conv-attachments" role="list" aria-label={t('conversation.attach.label')}>
          {attachments.map((a) => (
            <AttachmentThumb key={a.id} attachment={a} viewOnly={viewOnly} onRemove={onRemoveAttachment} />
          ))}
        </div>
      )}
    </IconButtonSize.Provider>
  );
}

/** The machine's files to attach, in the kit's Popover at the `+` button:
 * its filter takes the keyboard (a form: Tab goes round it), Escape clears
 * the filter, then closes it; a press outside closes it; the keyboard goes
 * back to the `+` button when it closes from the keyboard. */
export function FilePickerPopover({
  anchor,
  base,
  attachedFiles,
  onSelect,
  onClose,
}: {
  anchor: RefObject<HTMLButtonElement | null>;
  base: { m: string; dir: string };
  attachedFiles: readonly FileSuggestion[];
  onSelect: (list: FileSuggestion[]) => void;
  /** keyboard: it closed from the keyboard (the `+` button takes it back). */
  onClose: (keyboard: boolean) => void;
}) {
  return (
    <Popover
      open
      anchor={anchor}
      placement="top start"
      role="none"
      label={t('conversation.filePicker.title')}
      className="conv-file-picker-popover"
      onClose={(reason) => onClose(reason === 'escape')}
    >
      <Suspense fallback={null}>
        <FilePicker
          m={base.m}
          rootDir={base.dir}
          selected={attachedFiles.map((f) => f.path)}
          onSelect={onSelect}
          onClose={() => onClose(true)}
        />
      </Suspense>
    </Popover>
  );
}
