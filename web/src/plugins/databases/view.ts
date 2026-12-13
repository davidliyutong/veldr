// The database viewer pane's leaf: {view: {id, plugin: 'databases', kind:
// 'explorer', connId?}} for the hub's saved connections, or {..., source:
// 'sqlite', path} for a SQLite file of the pane's machine. A layout holds
// these fields only, never passwords, credentials or connection strings
// (docs/features/50-database-viewer.md). Light enough for the plugin's lazy
// shell (plugins/index.ts) and the file explorer to import.
import { t } from '../../i18n';
import type { PluginView } from '../../workbench/layout';

/** The plugin's id, and the kind of its pane. */
export const DATABASES_PLUGIN = 'databases';
export const DATABASES_VIEW = 'explorer';
/** The source of a pane that shows a SQLite file of its machine. */
export const SQLITE_SOURCE = 'sqlite';
/** The command that opens a Database Explorer tab (declared in
 * backend/kernel/config/keybindings). */
export const DATABASES_OPEN_COMMAND = `${DATABASES_PLUGIN}.open`;

/** What a pane of the viewer's leaf holds besides its id. */
export type DatabasesViewFields = {
  plugin: typeof DATABASES_PLUGIN;
  kind: typeof DATABASES_VIEW;
  connId?: string;
  source?: typeof SQLITE_SOURCE;
  path?: string;
};

/** The fields of a pane showing the SQLite file at path. */
export function sqliteViewFields(path: string): DatabasesViewFields {
  return { plugin: DATABASES_PLUGIN, kind: DATABASES_VIEW, source: SQLITE_SOURCE, path };
}

/** The fields of a pane showing the saved connections, connId's chosen. */
export function connectionViewFields(connId?: string): DatabasesViewFields {
  return { plugin: DATABASES_PLUGIN, kind: DATABASES_VIEW, ...(connId ? { connId } : {}) };
}

/** The SQLite file a pane of the viewer shows; undefined for one showing
 * the saved connections. A layout is not trusted: only a non-empty string. */
export function sqlitePathOf(view: PluginView): string | undefined {
  return view.source === SQLITE_SOURCE && typeof view.path === 'string' && view.path ? view.path : undefined;
}

/** The saved connection a pane of the viewer has chosen, '' for none (or a
 * pane of a SQLite file). */
export function connIdOf(view: PluginView): string {
  return sqlitePathOf(view) === undefined && typeof view.connId === 'string' ? view.connId : '';
}

/** A pane's title: its SQLite file's name, else the connection's name when
 * the pane knows it, else the plugin's. */
export function databaseViewTitle(view: PluginView, connName?: string): string {
  const path = sqlitePathOf(view);
  if (path) {
    const clean = path.replace(/\/+$/, '');
    return clean.slice(clean.lastIndexOf('/') + 1) || clean || path;
  }
  return connName || t('databases.title');
}
