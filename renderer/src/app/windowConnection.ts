// The page owns one hub listener and one set of local UI subscriptions.
// Only the main window announces agent activity.
import { uiFeed } from '../core/uiCapabilities';
import { pluginFeed } from '../core/hubPlugins';
import { conn } from '../lib/conn';
import { onUiEvent, startUiChannel } from '../lib/uiChannel';
import { useStore } from '../state/store';
import { applySettings, disconnectSettings, loadOwner } from '../core/settings';
import { applyKeybindings, loadKeybindings } from '../commands/keybindings';
import { notifyAccessChanged } from '../platform/access';
import { pluginHubEvent, pluginMessage } from '../plugin-host/registry';
import { loadConfig, retryFailedBootstrap, startBootstrap } from './bootstrap';

type Events = Parameters<typeof conn.start>[0];

export function startWindowConnection(onAgent: Events['onAgent'] = () => {}) {
  const boot = startBootstrap();
  let plugins: ReturnType<typeof pluginFeed> | undefined;
  let hadConnection = false;
  let session = 0;
  const stop = conn.start({
    onMachines: (list) => useStore.getState().setMachines(list),
    onMachine: (st) => useStore.getState().upsertMachine(st),
    onAgent,
    onConnection(connected) {
      const started = ++session;
      plugins?.close();
      plugins = connected ? pluginFeed() : undefined;
      useStore.getState().setConnected(connected);
      if (!connected) {
        disconnectSettings('backend');
        return;
      }
      if (hadConnection) {
        notifyAccessChanged({});
        void loadOwner.backend();
        void loadConfig();
      } else {
        hadConnection = true;
        void retryFailedBootstrap(boot, 'backend', () => session === started);
      }
    },
    onPlugins: (document) => plugins?.receive(document),
    onSettings: (msg) => applySettings(msg, 'backend'),
    onAccess: notifyAccessChanged,
    onPlugin: (plugin, m, data) => pluginMessage(plugin, m, data),
    onUnhandledEvent: (type, msg) => pluginHubEvent(type, msg),
  });
  // UI settings and keybindings always come from the local hub.
  const offSettings = onUiEvent('ui.settings', (msg) => applySettings(msg, 'ui'));
  const offKeys = onUiEvent('keybindings', (msg) => applyKeybindings(msg));
  let local: ReturnType<typeof uiFeed> | undefined;
  const offCapabilities = onUiEvent('ui.capabilities', (msg) => local?.receive(msg));
  let hadUi = false;
  const offChannel = startUiChannel({
    connection(open) {
      local?.close();
      local = open ? uiFeed() : undefined;
      if (!open) {
        disconnectSettings('ui');
        return;
      }
      if (hadUi) {
        void loadOwner.ui();
        void loadKeybindings();
      } else {
        const first = local;
        void retryFailedBootstrap(boot, 'ui', () => local === first);
      }
      hadUi = true;
    },
  });
  return () => {
    session++;
    plugins?.close();
    stop?.();
    offSettings();
    offKeys();
    offChannel();
    local?.close();
    local = undefined;
    offCapabilities();
    disconnectSettings('ui');
    disconnectSettings('backend');
  };
}
