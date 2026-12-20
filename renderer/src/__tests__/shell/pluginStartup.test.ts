// @vitest-environment jsdom
// The application owns the first registration in this window. The synthetic
// registries in startup.test must not pre-activate or replace any of it.
import { fakeHubPlugins } from '../fakeSettings';
import { expect, it } from 'vitest';
import '../../app/plugins';
import { resolveSettingsPage } from '../../plugin-host/settingsCatalog';
import { FileExplorerService, FileOpenerService, pluginHost, resolveService, serviceRegistry } from '../../plugin-host/platform';
import { allPlugins, ensurePluginLoaded, isPluginPending, isSettingHiddenByPlugin } from '../../plugin-host/registry';

it('resolves settings from the startup catalog and activates Git only when the explorer loads', async () => {
  expect(['webapps', 'providers', 'vscode', 'terminal', undefined].map(resolveSettingsPage)).toEqual([
    'webapps',
    'aiproviders',
    'codeServer',
    'terminal',
    undefined,
  ]);
  expect(serviceRegistry.peek(FileOpenerService)).toBeUndefined();
  fakeHubPlugins();
  expect(isSettingHiddenByPlugin('chat.lastModel.claude')).toBe(true);

  expect(isPluginPending('files')).toBe(false);
  expect(serviceRegistry.peek(FileOpenerService)).toBeDefined();
  expect(serviceRegistry.peek(FileExplorerService)).toBeUndefined();
  expect(isPluginPending('git')).toBe(true);
  expect(isPluginPending('usage')).toBe(true);
  expect(isPluginPending('chat')).toBe(true);

  const explorer = await resolveService(FileExplorerService);
  expect(explorer).toBeDefined();
  expect(serviceRegistry.peek(FileExplorerService)).toBeDefined();
  // A join alone could start Git and mask a missing onView:files event.
  expect(['activating', 'active']).toContain(pluginHost.getState('git'));
  expect(await pluginHost.activate('git')).toBe(true);
  expect(isPluginPending('git')).toBe(false);
  const { quickDiff } = await import('../../../../plugins/files/ui/quickDiff');
  expect(quickDiff()).toBeDefined();
  // The plugin itself, not its stub (which takes no messages).
  expect(typeof allPlugins().find((p) => p.id === 'git')?.onMessage).toBe('function');

  await Promise.all([ensurePluginLoaded('usage'), ensurePluginLoaded('chat')]);
  expect(isPluginPending('usage')).toBe(false);
  expect(isPluginPending('chat')).toBe(false);
});
