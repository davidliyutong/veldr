// Database Viewer plugin (backend/features/databases, docs/features/50-database-viewer.md):
// default OFF, provides a Database Explorer tab for PostgreSQL, MySQL,
// MongoDB and machine-side SQLite files opened from the File Explorer.
import { useCallback, useSyncExternalStore } from 'react';
import { Database } from 'lucide-react';
import { actions } from '../../actions';
import type { PluginView } from '../../term/layout';
import type { PluginDef } from '../api';
import { DatabasesService, FileWatchService, useService } from '../platform';
import { databasesServiceApi, openDatabaseTab } from './api';
import { DatabasePane } from './DatabasePane';
import { databasesMessage } from './state';
import { DATABASES_OPEN_COMMAND, DATABASES_PLUGIN, DATABASES_VIEW, databaseViewTitle, sqlitePathOf } from './view';

function useDatabaseSqliteGone(m: string, v: PluginView): string | undefined {
  const watch = useService(FileWatchService);
  const p = sqlitePathOf(v) ?? '';
  const subscribe = useCallback(
    (onStoreChange: () => void) => (watch?.subscribeFileGone && p ? watch.subscribeFileGone(m, p, onStoreChange) : () => {}),
    [watch, m, p],
  );
  const getSnapshot = useCallback(() => (watch?.getFileGoneLabel && p ? watch.getFileGoneLabel(m, p) : undefined), [watch, m, p]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export const databasesPlugin: PluginDef = {
  id: DATABASES_PLUGIN,
  title: 'databases.title',
  description: 'databases.description',
  icon: Database,
  settings: { section: DATABASES_PLUGIN },
  activationEvents: ['onService:databases'],
  activate(ctx) {
    ctx.services.provide(DatabasesService, databasesServiceApi);
  },
  onMessage(m, data) {
    databasesMessage(m, data);
  },
  paneViews: {
    [DATABASES_VIEW]: {
      icon: Database,
      title: (_m, v) => databaseViewTitle(v),
      path: (_m, v) => sqlitePathOf(v),
      useGone: useDatabaseSqliteGone,
      component: DatabasePane,
    },
  },
  commands: {
    [DATABASES_OPEN_COMMAND]: {
      enabled: () => !!actions.focusedContext(),
      run() {
        const c = actions.focusedContext();
        if (c) void openDatabaseTab(c.m);
      },
    },
  },
  newTabItems: () => [{ id: DATABASES_PLUGIN, title: 'databases.title', icon: Database, run: (m) => void openDatabaseTab(m) }],
};
