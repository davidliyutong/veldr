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
import { showSqliteInPane } from '../databases/api';
import { DATABASES_PLUGIN } from '../databases/view';

export function SqliteNote({ m, pane, path, children }: { m: string; pane: string; path: string; children?: ReactNode }) {
  const on = usePluginOn(DATABASES_PLUGIN);
  const viewOnly = useStore((s) => s.viewOnly);
  const name = path.slice(path.lastIndexOf('/') + 1) || path;
  const turnOn = async () => {
    const error = await setPluginSwitch(DATABASES_PLUGIN, true);
    if (error) useStore.getState().toast(error, undefined, undefined, 'error');
  };
  return (
    <div className="files-editor-note muted">
      <p>{t('files.sqlite', { name })}</p>
      {!on && <p>{t('files.sqlite.pluginOff')}</p>}
      <div className="files-editor-actions">
        {on ? (
          <button className="btn primary" onClick={() => showSqliteInPane(m, pane, path)}>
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
    </div>
  );
}
