// Lightweight static manifest for the AI Usage plugin: shared by the lazy
// shell in plugins/index.ts and the full plugin in index.ts.
import { Gauge } from 'lucide-react';
import type { LazyPluginStub } from '@host/manifest';

export const usageManifest = {
  id: 'usage',
  title: 'usage.title',
  description: 'usage.description',
  icon: Gauge,
  settings: { section: 'usage', hasLayout: true, controlKeys: ['usage.prices'] },
  panels: [{ id: 'usage', title: 'usage.title', icon: Gauge, command: 'view.panel.usage' }],
  statusWidgets: [
    { id: 'usage.session', title: 'usage.session.title', priority: 25 },
    { id: 'usage', title: 'usage.title', setting: 'usage.statusBar', priority: 30 },
  ],
  receivesMessages: true,
} as const satisfies LazyPluginStub;
