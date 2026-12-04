// Database Viewer plugin (backend/features/databases, docs/features/50-database-viewer.md):
// default OFF, provides a Database Explorer tab for PostgreSQL, MySQL,
// MongoDB and machine-side SQLite files opened from the File Explorer.
import { Database } from 'lucide-react';
import { actions } from '../../actions';
import type { PluginDef } from '../api';
import { DatabasesService } from '../platform';
import { databasesServiceApi, openDatabaseTab } from './api';
import { DatabasePane } from './DatabasePane';
import { DATABASES_OPEN_COMMAND, DATABASES_PLUGIN, DATABASES_VIEW, databaseViewTitle, sqlitePathOf } from './view';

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
  paneViews: {
    [DATABASES_VIEW]: {
      icon: Database,
      title: (_m, v) => databaseViewTitle(v),
      path: (_m, v) => sqlitePathOf(v),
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
