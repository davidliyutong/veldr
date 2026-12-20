import { followWindows } from '@workspace/ui/window';
import type { ComponentType } from 'react';
import { localModulePath, type LocalPackage } from '@workspace/hub-contract/plugins';
import { bindHubPlugin } from '../core/hubPlugins';
import { packageLabel, type MessageKey } from '../i18n/runtime';
import { lazyPlugin, manifestBase, type LazyPluginStub } from '../plugin-host/lazy';
import type { PluginDef } from '../plugin-host/api';
import { mountResidents, type ResidentInstaller } from '../plugin-host/platform/resident';
import { workbenchModules } from './workbenchSdk.gen';

interface Module {
  loadPanel?: () => Promise<ComponentType>;
  loadPlugin?: () => Promise<PluginDef>;
  manifest?: LazyPluginStub;
  plugin?: PluginDef;
  install?: ResidentInstaller;
  messagesEn?: Record<string, string>;
  messagesZh?: Record<string, string>;
  stylesheet?: string;
}

const loaded = new Map<string, unknown>();
function get(name: string) {
  if (!loaded.has(name)) throw Error('unresolved workbench export: ' + name);
  return loaded.get(name);
}
async function load(name: string) {
  const resolve = workbenchModules.get(name);
  if (!resolve) throw Error('unknown workbench export: ' + name);
  const module = await resolve();
  loaded.set(name, module);
  return module;
}
Object.defineProperty(globalThis, Symbol.for('workbench.sdk'), { configurable: true, value: Object.freeze({ get }) });

export async function workbenchPackage(pack: LocalPackage) {
  const { id, digest, workbench } = pack;
  if (!workbench) throw Error('missing workbench entry');
  await Promise.all([...workbench.imports, ...(workbench.panel ? ['lucide-react'] : [])].map(load));
  const url = localModulePath(id, digest, 'ui');
  const mod: Module = await import(/* @vite-ignore */ url);
  const resident = workbench.mode === 'resident' || workbench.mode === 'settings';
  let plugin: PluginDef | undefined;
  if (resident) {
    if (typeof mod.install !== 'function') throw Error('missing resident installer');
  } else if (workbench.panel) {
    const icon = (get('lucide-react') as Record<string, PluginDef['icon']>)[workbench.panel];
    const title = (id + '.title') as MessageKey;
    const { loadPanel } = mod;
    if (!icon || typeof loadPanel !== 'function') throw Error('invalid plugin panel');
    const panel = { id, title, command: 'view.panel.' + id, icon, editorExtensions: workbench.editorExtensions };
    const stub: LazyPluginStub = {
      id,
      title,
      description: (id + '.description') as MessageKey,
      icon,
      enableSetting: pack.toggle,
      panels: [panel],
    };
    plugin = lazyPlugin(stub, async () => ({ ...manifestBase(stub), panels: [{ ...panel, component: await loadPanel() }] }));
  } else if (workbench.mode === 'lazy') {
    if (mod.manifest?.id !== id || typeof mod.loadPlugin !== 'function') throw Error('invalid lazy entry');
    plugin = lazyPlugin({ ...mod.manifest }, mod.loadPlugin);
  } else {
    if (mod.plugin?.id !== id) throw Error('workbench identity mismatch');
    // Reinstallation may use the browser's cached ES module. Give each
    // activation a distinct owner even when the program is byte-identical.
    plugin = { ...mod.plugin };
  }
  if (plugin && pack.workspace) bindHubPlugin(plugin);
  return () => {
    const labels = Object.entries(mod.messagesEn ?? {}).map(([key, en]) => packageLabel(key, { en, 'zh-CN': mod.messagesZh?.[key] }, true));
    let detach: (() => void) | undefined;
    let removeStyles: (() => void) | undefined;
    const dispose = () => {
      detach?.();
      removeStyles?.();
      for (const label of labels) label.dispose();
    };
    try {
      if (mod.stylesheet) {
        const css = mod.stylesheet;
        removeStyles = followWindows((target) => {
          const style = target.document.createElement('style');
          style.textContent = css;
          target.document.head.append(style);
          return () => style.remove();
        });
      }
      if (resident) detach = mountResidents(mod.install!);
      return { plugin, digest, dispose };
    } catch (err) {
      dispose();
      throw err;
    }
  };
}
