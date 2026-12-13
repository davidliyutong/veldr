// Lightweight static manifest for the Terminal History plugin: shared by the
// lazy shell in plugins/index.ts and the full plugin in index.ts.
import { History } from 'lucide-react';
import type { LazyPluginStub } from '../lazy';

export const historyManifest = {
  id: 'history',
  title: 'history.title',
  description: 'history.description',
  icon: History,
  activationEvents: ['onStartupFinished'],
  settings: { section: 'history', hasExtra: true, extraInMachineScope: true, items: [{ label: 'history.settings.saved' }] },
  overlays: [{ id: 'history.follower' }],
} as const satisfies LazyPluginStub;
