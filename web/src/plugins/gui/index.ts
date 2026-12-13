// Program windows (docs/features/14-gui-windows.md) as a plugin: its tray in
// the status bar, pane header button, machine-scoped settings extra, hub state
// sync, auto-open listener, standalone window route, and palette items. It is
// turned on and off by its own setting, gui.enabled, which machines can also
// have of their own. NEVER statically imports GuiWindowPage or popup-only
// streaming/input modules so the popup chunk stays isolated.
import { actions } from '../../actions';
import { registerDebugHandle } from '../../debugHandle';
import { isDetachedWindow } from '../../workbench/detachedWindow';
import { t } from '../../i18n';
import { useStore } from '../../state/store';
import { isStandalonePage } from '../../windowMode';
import type { PaletteItem, PluginDef } from '../api';
import { manifestBase, manifestSettings } from '../lazy';
import { initGuiAuto } from './auto';
import { enableGui } from './enable';
import { GuiTray, PaneGuiButton } from './GuiMenus';
import { GuiSettingsExtra } from './GuiSettingsExtra';
import { guiManifest } from './manifest';
import { useGui, type GuiState } from './state';

export const guiPlugin: PluginDef = {
  ...manifestBase(guiManifest),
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
  headerActions: [{ ...guiManifest.headerActions[0], component: PaneGuiButton }],
  statusItems: [{ ...guiManifest.statusWidgets[0], component: GuiTray }],
  settings: manifestSettings(guiManifest.settings, { extra: GuiSettingsExtra }),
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
