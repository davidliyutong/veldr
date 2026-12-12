// Program windows (docs/features/14-gui-windows.md) as a plugin: its tray in
// the status bar, pane header button, machine-scoped settings extra, hub state
// sync, auto-open listener, standalone window route, and palette items. It is
// turned on and off by its own setting, gui.enabled, which machines can also
// have of their own. NEVER statically imports GuiWindowPage or popup-only
// streaming/input modules so the popup chunk stays isolated.
import { createElement } from 'react';
import { AppWindow } from 'lucide-react';
import { actions } from '../../actions';
import { registerDebugHandle } from '../../debugHandle';
import { isDetachedWindow } from '../../detachedWindow';
import { t } from '../../i18n';
import { useStore } from '../../state/store';
import { isStandalonePage } from '../../windowMode';
import type { PaletteItem, PluginDef } from '../api';
import { initGuiAuto } from './auto';
import { enableGui } from './enable';
import { GuiTray, PaneGuiButton } from './GuiMenus';
import { GuiSettingsExtra } from './GuiSettingsExtra';
import { parseGuiPath } from './route';
import { useGui, type GuiState } from './state';

export const guiPlugin: PluginDef = {
  id: 'gui',
  title: 'plugins.gui.title',
  description: 'plugins.gui.description',
  icon: AppWindow,
  enableSetting: 'gui.enabled',
  activationEvents: ['onStartupFinished'],
  activate(ctx) {
    if (!isDetachedWindow() && !isStandalonePage()) {
      ctx.onDeactivate(initGuiAuto());
    }
    ctx.onDeactivate(registerDebugHandle('gui', useGui));
  },
  hubEvents: {
    gui: (msg) => {
      if (msg.state && typeof msg.state === 'object') {
        useGui.getState().setState(msg.state as GuiState);
      }
    },
  },
  // The windows of the terminal's programs: the last of a terminal's
  // plugin buttons to fold, since it is how a window opened (or wanting
  // attention) is found (plugins/api.ts).
  headerActions: [{ id: 'gui.pane', component: PaneGuiButton, priority: 50 }],
  statusItems: [{ id: 'gui', title: 'plugins.gui.title', component: GuiTray, priority: 40 }],
  settings: {
    section: 'gui',
    extra: GuiSettingsExtra,
    extraScope: 'machine',
    hiddenKeys: ['gui.gpuChoice'],
  },
  standaloneRoutes: [
    {
      id: 'gui',
      match: (pathname) => {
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
  paletteItems() {
    const items: PaletteItem[] = [];
    const f = actions.focusedContext();
    const focused = f?.terminal;
    if (f && focused && useGui.getState().machines[f.m]?.phase === 'ready') {
      items.push({ id: 'gui:pane', label: t('gui.action.enablePane'), run: () => void enableGui(f.m, [focused]) });
    }
    const machines = useStore.getState().machines;
    for (const st of Object.values(useGui.getState().machines)) {
      if (st.phase !== 'ready') continue;
      items.push({
        id: `gui:${st.m}`,
        label: t('gui.action.enableMachine', { m: machines[st.m]?.label ?? st.m }),
        run: () => void enableGui(st.m),
      });
    }
    return items;
  },
};
