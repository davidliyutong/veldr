// Lightweight static manifest for the Database Viewer plugin: shared by the
// lazy shell in plugins/index.ts and the full plugin in index.ts.
import { Database } from 'lucide-react';
import { actions } from '@host/workspace';
import type { LazyPluginStub } from '@host/manifest';
import { DATABASES_OPEN_COMMAND, DATABASES_PLUGIN, DATABASES_VIEW, databaseViewTitle, sqlitePathOf } from './view';

export const databasesManifest = {
  id: DATABASES_PLUGIN,
  title: 'databases.title',
  description: 'databases.description',
  icon: Database,
  activationEvents: ['onService:databases'],
  settings: { section: DATABASES_PLUGIN },
  paneViews: {
    [DATABASES_VIEW]: {
      icon: Database,
      title: (_m, v) => databaseViewTitle(v),
      path: (_m, v) => sqlitePathOf(v),
      keepMounted: () => 'document' as const,
    },
  },
  commands: {
    [DATABASES_OPEN_COMMAND]: { enabled: () => !!actions.focusedContext() },
  },
  newTabItems: [{ id: DATABASES_PLUGIN, title: 'databases.title', icon: Database, kind: true }],
  receivesMessages: true,
} as const satisfies LazyPluginStub;
