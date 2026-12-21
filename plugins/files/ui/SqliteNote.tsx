// What the editor pane shows for a SQLite database (EditorPane.tsx: a file
// that is not text, or too large, whose first bytes are SQLite's header) in
// place of "not a text file": Open in Database Viewer, which turns the pane
// into the database viewer of the file (read-only until its editing is
// turned on there); while the databases plugin is off, the switch that turns
// it on. The download every file that is not text offers follows
// (children).
import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { EDITOR_VIEW, FILES_PLUGIN } from './view';
import { Database, Power } from 'lucide-react';
import { t } from '@host/i18n';
import { useStore } from '@host/windowState';
import { enablePlugin, usePluginOn } from '@host/registry';
import { DatabasesService } from '@host/services';
import { captureServiceAction } from '@host/actionContext';
import { EmptyState } from '@workspace/ui';

const DATABASES_PLUGIN_ID = DatabasesService.pluginId;

export function SqliteNote({ m, pane, path, children }: { m: string; pane: string; path: string; children?: ReactNode }) {
  const on = usePluginOn(DATABASES_PLUGIN_ID, m);

  const name = path.slice(path.lastIndexOf('/') + 1) || path;
  const turnOn = async () => {
    const error = await enablePlugin(DATABASES_PLUGIN_ID, m);
    if (error) useStore.getState().toast(error, undefined, undefined, 'error');
  };
  const opening = useRef<symbol | undefined>(undefined);
  useLayoutEffect(
    () => () => {
      opening.current = undefined;
    },
    [m, pane, path, on],
  );
  const openInViewer = async () => {
    if (opening.current || !on) return;
    const attempt = Symbol();
    opening.current = attempt;
    try {
      const open = captureServiceAction(m, FILES_PLUGIN, DatabasesService, (db) => {
        if (opening.current === attempt) db.showSqliteInPane(m, pane, { plugin: FILES_PLUGIN, kind: EDITOR_VIEW, path });
      });
      await open?.();
    } finally {
      if (opening.current === attempt) opening.current = undefined;
    }
  };
  return (
    <div className="files-editor-note" data-note="sqlite">
      <EmptyState
        action={
          <div className="files-editor-actions">
            {on ? (
              <button className="btn primary" onClick={() => void openInViewer()}>
                <Database /> {t('files.openInDatabaseViewer')}
              </button>
            ) : (
              <button className="btn primary" onClick={() => void turnOn()}>
                <Power /> {t('files.sqlite.turnOn')}
              </button>
            )}
            {children}
          </div>
        }
      >
        <p>{t('files.sqlite', { name })}</p>
        {!on && <p>{t('files.sqlite.pluginOff')}</p>}
      </EmptyState>
    </div>
  );
}
