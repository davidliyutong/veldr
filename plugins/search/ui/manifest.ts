// Lightweight static manifest for the Project Search plugin: shared by the
// lazy shell in plugins/index.ts and the full plugin in index.ts.
import { TextSearch } from 'lucide-react';
import type { LazyPluginStub } from '@host/manifest';

export const searchManifest = {
  id: 'search',
  title: 'search.title',
  description: 'search.description',
  icon: TextSearch,
  settings: { section: 'search' },
  activationEvents: ['onService:search'],
  panels: [{ id: 'search', title: 'search.title', icon: TextSearch, command: 'view.panel.search', keepMounted: true }],
} as const satisfies LazyPluginStub;
