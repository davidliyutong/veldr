// Database Viewer plugin (plugins/databases, docs/features/50-database-viewer.md):
// default OFF, provides a Database Explorer tab for PostgreSQL, MySQL,
// MongoDB and machine-side SQLite files opened from the File Explorer.
import { useCallback, useSyncExternalStore } from 'react';
import { actions } from '@host/workspace';
import type { PluginView } from '@host/layout';
import type { PluginDef } from '@host/contributions';
import { manifestBase } from '@host/manifest';
import { DatabasesService, FileWatchService, useService } from '@host/services';
import { databasesServiceApi, openDatabaseTab } from './api';
import { DatabasePane } from './DatabasePane';
import { databasesManifest } from './manifest';
import { bindDatabaseReads, databasesMessage, resyncDatabases } from './state';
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
  activate(ctx) {
    ctx.onDeactivate(bindDatabaseReads(ctx.signal));
    ctx.services.provide(DatabasesService, databasesServiceApi);
  },
  onMessageGap: resyncDatabases,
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
