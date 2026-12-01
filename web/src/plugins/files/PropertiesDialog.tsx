// The explorer's Properties dialog (properties.ts): what the paths are and
// hold on their machine. Mounted once with the plugin (a status bar item
// that draws nothing else); Escape, Close or the backdrop close it and stop
// the machine's walk.

import { createPortal } from 'react-dom';
import { Files, X } from 'lucide-react';
import { t } from '../../i18n';
import { useClosable } from '../../dialogClose';
import { FileIcon } from '../../fileIcons';
import { closeProperties, propertiesName, propertyNotes, propertyRows, useProperties } from './properties';

export function FileProperties() {
  const req = useProperties((s) => s.req);
  // Close (Cmd+W) closes it, as Escape does.
  useClosable(closeProperties, !!req);
  if (!req) return null;
  const title = t('files.properties');
  const name = propertiesName(req);
  const one = req.paths.length === 1;
  const item = req.usage?.items[0];
  const dir = one && (item ? !!item.is_dir : req.dirs.includes(req.paths[0]));
  const notes = propertyNotes(req);
  return createPortal(
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && closeProperties()}>
      <div
        className="modal dialog files-props"
        role="dialog"
        aria-label={title}
        aria-busy={!req.usage && !req.error}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Escape') closeProperties();
        }}
      >
        <div className="modal-head">
          <span className="modal-title">{title}</span>
          <span className="spacer" />
          <button className="icon" title={t('dialog.cancel')} aria-label={t('dialog.cancel')} onClick={closeProperties}>
            <X />
          </button>
        </div>
        <div className="dialog-body">
          <div className="files-props-head" title={one ? req.paths[0] : undefined}>
            {one ? (
              <FileIcon name={name} kind={dir ? 'dir' : 'file'} link={!!item?.is_link} />
            ) : (
              <Files className="file-icon" aria-hidden />
            )}
            <span className="files-props-name ellipsis">{name}</span>
          </div>
          <dl className="files-props-list">
            {propertyRows(req).map((r) => (
              <div key={r.key} className="files-props-row" data-key={r.key}>
                <dt className="muted">{r.label}</dt>
                <dd>{r.value}</dd>
              </div>
            ))}
          </dl>
          {notes.map((n) => (
            <div key={n} className={`files-props-note small ${req.error ? 'error' : 'muted'}`} role={req.error ? 'alert' : undefined}>
              {n}
            </div>
          ))}
        </div>
        <div className="dialog-actions">
          <button className="primary" autoFocus onClick={closeProperties}>
            {t('files.props.close')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
