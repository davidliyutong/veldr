// What the editor pane shows for a SQLite database (EditorPane.tsx: a file
// that is not text, or too large, whose first bytes are SQLite's header) in
// place of "not a text file": Open in Database Viewer, which turns the pane
// into the database viewer of the file (read-only until its editing is
// turned on there); while the databases plugin is off, the switch that turns
// it on. The download every file that is not text offers follows
// (children).
import type { ReactNode } from 'react';
import { Database, Power } from 'lucide-react';
import { t } from '../../i18n';
import { useStore } from '../../state/store';
import { setPluginSwitch, usePluginOn } from '../registry';
import { DatabasesService, resolveService, serviceRegistry } from '../platform';
import { EmptyState } from '../../ui';

const DATABASES_PLUGIN_ID = DatabasesService.id;

export function SqliteNote({ m, pane, path, children }: { m: string; pane: string; path: string; children?: ReactNode }) {
  const on = usePluginOn(DATABASES_PLUGIN_ID);
  const viewOnly = useStore((s) => s.viewOnly);
  const name = path.slice(path.lastIndexOf('/') + 1) || path;
  const turnOn = async () => {
    const error = await setPluginSwitch(DATABASES_PLUGIN_ID, true);
    if (error) useStore.getState().toast(error, undefined, undefined, 'error');
  };
  const openInViewer = () => {
    const db = serviceRegistry.get(DatabasesService);
    if (db) db.showSqliteInPane(m, pane, path);
    else void resolveService(DatabasesService).then((loaded) => loaded?.showSqliteInPane(m, pane, path));
  };
  return (
    <div className="files-editor-note" data-note="sqlite">
      <EmptyState
        action={
          <div className="files-editor-actions">
            {on ? (
              <button className="btn primary" onClick={openInViewer}>
                <Database /> {t('files.openInDatabaseViewer')}
              </button>
            ) : (
              !viewOnly && (
                <button className="btn primary" onClick={() => void turnOn()}>
                  <Power /> {t('files.sqlite.turnOn')}
                </button>
              )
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
