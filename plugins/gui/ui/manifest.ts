// Lightweight static manifest for the Program Windows (gui) plugin:
// shared by the lazy shell in plugins/index.ts and the full plugin in index.ts
// so metadata, routes, and slot priorities never drift.
import { createElement } from 'react';
import { AppWindow } from 'lucide-react';
import type { LazyPluginStub } from '@host/manifest';
import { parseGuiPath } from './route';

export const guiManifest = {
  id: 'gui',
  title: 'plugins.gui.title',
  description: 'plugins.gui.description',
  icon: AppWindow,
  enableSetting: 'gui.enabled',
  activationEvents: ['onStartupFinished'],
  statusWidgets: [{ id: 'gui', title: 'plugins.gui.title', priority: 40 }],
  headerActions: [{ id: 'gui.pane', priority: 50 }],
  settings: { section: 'gui', hasExtra: true, extraScope: 'remote-machine', hiddenKeys: ['gui.gpuChoice'] },
  standaloneRoutes: [
    {
      id: 'gui',
      match: (pathname: string) => {
        const hit = parseGuiPath(pathname);
        return hit ? { m: hit.m, id: String(hit.id) } : undefined;
      },
      preloadFont: false,
      load: () =>
        import('./GuiWindowPage').then(
          (mod) =>
            ({ m, id }) =>
              createElement(mod.GuiWindowPage, { m, id: Number(id) }),
        ),
    },
  ],
  hubEventTypes: ['gui'],
  // Auto-open compares the first window set with the latest. A machine
  // whose window set is unchanged needs only its latest snapshot.
  snapshotKey(type, { state }) {
    if (type !== 'gui' || !state || typeof state !== 'object' || !('m' in state) || typeof state.m !== 'string') return;
    const ids =
      'windows' in state && Array.isArray(state.windows)
        ? state.windows.map((w) => (w && typeof w === 'object' && 'id' in w ? String(w.id) : ''))
        : [];
    return { scope: state.m, identity: JSON.stringify(ids) };
  },
} as const satisfies LazyPluginStub;
