// The explorer's Properties dialog (properties.ts): what the paths are and
// hold on their machine. Mounted once with the plugin (a status bar item
// that draws nothing else); Escape, Close or the backdrop close it and stop
// the machine's walk.

import { useEffect } from 'react';
import { Files, FolderTree, RefreshCw } from 'lucide-react';
import { t } from '../../i18n';
import { CopyButton, Dialog } from '../../ui';
import { followFile } from './gone';
import { revealInExplorer } from './ops';
import { FileIcon } from '../../fileIcons';
import { closeProperties, propertiesName, propertyNotes, propertyRows, refreshProperties, useProperties } from './properties';
import './files.css';

export function FileProperties() {
  const req = useProperties((s) => s.req);
  const singlePath = req?.paths.length === 1 ? req.paths[0] : undefined;
  const singleMachine = req?.paths.length === 1 ? req.m : undefined;
  useEffect(() => {
    if (!singleMachine || !singlePath) return;
    let seen: string | undefined;
    return followFile(
      singleMachine,
      singlePath,
      (s) => {
        const v = s.exists ? `${s.size}:${s.mtime}:${s.rev ?? ''}` : 'gone';
        if (seen !== undefined && seen !== v) void refreshProperties();
        seen = v;
      },
      { notifyGone: true },
    );
  }, [singleMachine, singlePath]);
  if (!req) return null;
  const title = t('files.properties');
  const name = propertiesName(req);
  const one = req.paths.length === 1;
  const item = req.usage?.items[0];
  const dir = one && (item ? !!item.is_dir : req.dirs.includes(req.paths[0]));
  const notes = propertyNotes(req);
  return (
    <Dialog title={title} onCancel={closeProperties} className="files-props">
      <div className="dialog-body" aria-busy={!req.usage && !req.error}>
        <div className="files-props-head" title={one ? req.paths[0] : undefined}>
          {one ? <FileIcon name={name} kind={dir ? 'dir' : 'file'} link={!!item?.is_link} /> : <Files className="file-icon" aria-hidden />}
          <span className="files-props-name ellipsis">{name}</span>
          <button
            type="button"
            className="icon"
            title={t('files.refresh')}
            aria-label={t('files.refresh')}
            disabled={!req.usage && !req.error}
            onClick={() => void refreshProperties()}
          >
            <RefreshCw />
          </button>
          {one && (
            <>
              <CopyButton text={req.paths[0]} label={t('files.copyPath')} />
              <button
                type="button"
                className="icon"
                title={t('files.revealInExplorer')}
                aria-label={t('files.revealInExplorer')}
                onClick={() => {
                  closeProperties();
                  revealInExplorer(req.m, req.paths[0]);
                }}
              >
                <FolderTree />
              </button>
            </>
          )}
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
    </Dialog>
  );
}
