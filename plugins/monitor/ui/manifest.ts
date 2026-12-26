// Lightweight static manifest for the System Monitor plugin: shared by the
// lazy shell in plugins/index.ts and the full plugin in index.ts.
import { Activity } from 'lucide-react';
import type { LazyPluginStub } from '@host/manifest';

export const monitorManifest = {
  id: 'monitor',
  title: 'monitor.title',
  description: 'monitor.description',
  icon: Activity,
  activationEvents: ['onStartupFinished'],
  settings: { section: 'monitor' },
  panels: [{ id: 'monitor', title: 'monitor.taskManager', icon: Activity, command: 'view.panel.monitor', keepMounted: true }],
  overlays: [{ id: 'monitor.hover' }],
  statusWidgets: [{ id: 'monitor', title: 'monitor.title', setting: 'monitor.statusBar', priority: 30 }],
  newTabItems: [{ id: 'monitor', title: 'monitor.taskManager', icon: Activity, kind: true }],
  hasAgentContext: ['process'],
} as const satisfies LazyPluginStub;
