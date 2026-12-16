// The page owns one hub listener and one set of local UI subscriptions.
// Only the main window announces agent activity.
import { conn } from '../lib/conn';
import { onUiEvent, startUiChannel } from '../lib/uiChannel';
import { useStore } from '../state/store';
import { applySettings, loadSettings } from '../core/settings';
import { applyKeybindings, loadKeybindings } from '../commands/keybindings';
import { notifyAccessChanged } from '../platform/access';
import { pluginHubEvent, pluginMessage } from '../plugin-host/registry';
import { loadConfig, retryFailedBootstrap, startBootstrap } from './bootstrap';

type Events = Parameters<typeof conn.start>[0];

export function startWindowConnection(onAgent: Events['onAgent'] = () => {}) {
  const boot = startBootstrap();
  let hadConnection = false;
  let session = 0;
  const stop = conn.start({
    onMachines: (list) => useStore.getState().setMachines(list),
    onMachine: (st) => useStore.getState().upsertMachine(st),
    onAgent,
    onConnection(connected) {
      const started = ++session;
      useStore.getState().setConnected(connected);
      if (!connected) return;
      if (hadConnection) {
        notifyAccessChanged({});
        void loadSettings();
        void loadKeybindings();
        void loadConfig();
      } else {
        hadConnection = true;
        void retryFailedBootstrap(boot, () => session === started);
      }
    },
    onSettings: (msg) => applySettings(msg, 'backend'),
    onAccess: notifyAccessChanged,
    onPlugin: (plugin, m, data) => pluginMessage(plugin, m, data),
    onUnhandledEvent: (type, msg) => pluginHubEvent(type, msg),
  });
  // UI settings and keybindings always come from the local hub.
  const offSettings = onUiEvent('ui.settings', (msg) => applySettings(msg, 'ui'));
  const offKeys = onUiEvent('keybindings', (msg) => applyKeybindings(msg));
  const offChannel = startUiChannel();
  return () => {
    session++;
    stop?.();
    offSettings();
    offKeys();
    offChannel();
  };
}
