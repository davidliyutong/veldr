// Database Viewer plugin (PLAN.md §11.2, backend/features/databases):
// default OFF, provides a Database Explorer tab for PostgreSQL, MySQL,
// MongoDB and machine-side SQLite files opened from the File Explorer.
import { Database } from 'lucide-react';
import { actions } from '../../actions';
import type { PluginDef } from '../api';
import { databaseViewTitle, openDatabaseTab } from './api';
import { DatabasePane } from './DatabasePane';

export const databasesPlugin: PluginDef = {
  id: 'databases',
  title: 'databases.title',
  description: 'databases.description',
  icon: Database,
  settings: { section: 'databases' },
  paneViews: {
    explorer: {
      icon: Database,
      title: (_m, v) => databaseViewTitle(v),
      path: (_m, v) => (v.source === 'sqlite' && typeof v.path === 'string' && v.path ? v.path : undefined),
      component: DatabasePane,
    },
  },
  commands: {
    'databases.open': {
      enabled: () => !!actions.focusedContext(),
      run() {
        const c = actions.focusedContext();
        if (c) void openDatabaseTab(c.m);
      },
    },
  },
  newTabItems: () => [{ id: 'databases', title: 'databases.title', icon: Database, run: (m) => void openDatabaseTab(m) }],
};
