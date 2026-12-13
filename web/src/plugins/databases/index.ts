// Database Viewer plugin (backend/features/databases, docs/features/50-database-viewer.md):
// default OFF, provides a Database Explorer tab for PostgreSQL, MySQL,
// MongoDB and machine-side SQLite files opened from the File Explorer.
import { useCallback, useSyncExternalStore } from 'react';
import { actions } from '../../actions';
import type { PluginView } from '../../workbench/layout';
import type { PluginDef } from '../api';
import { manifestBase, manifestSettings } from '../lazy';
import { DatabasesService, FileWatchService, useService } from '../platform';
import { databasesServiceApi, openDatabaseTab } from './api';
import { DatabasePane } from './DatabasePane';
import { databasesManifest } from './manifest';
import { databasesMessage } from './state';
import { DATABASES_OPEN_COMMAND, DATABASES_VIEW, sqlitePathOf } from './view';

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
  ...manifestBase(databasesManifest),
  settings: manifestSettings(databasesManifest.settings),
  activate(ctx) {
    ctx.services.provide(DatabasesService, databasesServiceApi);
  },
  onMessage(m, data) {
    databasesMessage(m, data);
  },
  paneViews: {
    [DATABASES_VIEW]: {
      ...databasesManifest.paneViews[DATABASES_VIEW],
      useGone: useDatabaseSqliteGone,
      component: DatabasePane,
    },
  },
  commands: {
    [DATABASES_OPEN_COMMAND]: {
      ...databasesManifest.commands[DATABASES_OPEN_COMMAND],
      run() {
        const c = actions.focusedContext();
        if (c) void openDatabaseTab(c.m);
      },
    },
  },
  newTabItems: () => [{ ...databasesManifest.newTabItems[0], run: (m) => void openDatabaseTab(m) }],
};
