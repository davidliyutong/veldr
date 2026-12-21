import { commandWindow, isDomElement } from '@workspace/ui/window';
// The explorer's Properties (properties.ts): what the paths are and hold on
// their machine, in a popover anchored on the row they were asked for
// (docs/features/28-file-explorer.md): it says something about that row,
// asks nothing and changes nothing, so it stays beside it rather than
// covering the window as a dialog. Its text is a selection scope (⌘/Ctrl+A
// selects it alone). Mounted once with the plugin (a status bar item that
// draws nothing else); Escape or a press outside close it and stop the
// machine's walk.

import { useEffect, useMemo, useRef } from 'react';
import { Files, FolderTree, RefreshCw } from 'lucide-react';
import { t } from '@host/i18n';
import { CopyButton, IconButton, Popover, Tooltip, type PopoverAnchor } from '@workspace/ui';
import { followFile } from './gone';
import { revealInExplorer } from './ops';
import { FileIcon } from '@workspace/session-views/fileIcons';
import { selectScope } from '@workspace/session-views/selectionScope';
import {
  closeProperties,
  propertiesName,
  propertyNotes,
  propertyRows,
  refreshProperties,
  useProperties,
  type PropertiesRequest,
} from './properties';
import './files.css';

/** Where Properties asked from nowhere in particular opens (the editor's
 * menu): a little below the window's top, centered, as the palette. */
function topCenter(): { x: number; y: number } {
  return { x: Math.round(commandWindow().innerWidth / 2), y: Math.round(commandWindow().innerHeight * 0.12) };
}

function anchorOf(at: PropertiesRequest['anchor']): PopoverAnchor {
  if (!at) return topCenter();
  return isDomElement(at) ? { current: at } : at;
}

export function FileProperties() {
  const req = useProperties((s) => s.req);
  // The last shown, while it plays its exit.
  const last = useRef(req);
  if (req) last.current = req;
  const shown = req ?? last.current;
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
  const at = shown?.anchor;
  const anchor = useMemo(() => anchorOf(at), [at]);
  if (!shown) return null;
  const title = t('files.properties');
  const name = propertiesName(shown);
  const one = shown.paths.length === 1;
  const item = shown.usage?.items[0];
  const dir = one && (item ? !!item.is_dir : shown.dirs.includes(shown.paths[0]));
  const notes = propertyNotes(shown);
  const counting = !shown.usage && !shown.error;
  return (
    <Popover
      open={!!req}
      anchor={anchor}
      placement={at ? 'bottom start' : 'bottom'}
      label={title}
      className="files-props"
      data-files-props=""
      {...selectScope}
      onClose={() => closeProperties()}
    >
      <div className="files-props-body" aria-busy={counting}>
        <div className="files-props-head">
          {one ? <FileIcon name={name} kind={dir ? 'dir' : 'file'} link={!!item?.is_link} /> : <Files className="file-icon" aria-hidden />}
          <Tooltip content={one ? shown.paths[0] : undefined}>
            <span className="files-props-name ellipsis">{name}</span>
          </Tooltip>
          <IconButton
            icon={RefreshCw}
            label={t('files.refresh')}
            disabledReason={counting ? 'running' : undefined}
            onPress={() => void refreshProperties()}
          />
          {one && (
            <>
              <CopyButton text={shown.paths[0]} label={t('files.copyPath')} />
              <IconButton
                icon={FolderTree}
                label={t('files.revealInExplorer')}
                onPress={() => {
                  closeProperties();
                  revealInExplorer(shown.m, shown.paths[0]);
                }}
              />
            </>
          )}
        </div>
        <dl className="files-props-list">
          {propertyRows(shown).map((r) => (
            <div key={r.key} className="files-props-row" data-key={r.key}>
              <dt className="muted">{r.label}</dt>
              <dd>{r.value}</dd>
            </div>
          ))}
        </dl>
        {notes.map((n) => (
          <div key={n} className={`files-props-note small ${shown.error ? 'error' : 'muted'}`} role={shown.error ? 'alert' : undefined}>
            {n}
          </div>
        ))}
      </div>
    </Popover>
  );
}
