import { registerProviderPanel, type ProviderPanel } from '../ai/panels';
import { localParts } from '../core/hubPlugins.gen';
import { followWindows } from '@workspace/ui/window';
import { Puzzle } from 'lucide-react';
import type { ComponentType } from 'react';
import { localModulePath, type LocalizedLabel, type LocalPackage } from '@workspace/hub-contract/plugins';
import { bindHubPlugin } from '../core/hubPlugins';
import { packageLabel, type MessageKey } from '../i18n/runtime';
import { createLucideIcon } from '../plugin-host/icons';
import { lazyPlugin, manifestBase, type LazyPluginStub } from '../plugin-host/lazy';
import type { PluginDef } from '../plugin-host/api';
import { mountResidents, type ResidentInstaller } from '../plugin-host/platform/resident';
import { workbenchCore, workbenchGroups, type LoadGroup } from './workbenchSdk.gen';

interface Module {
  panelIcon?: PluginDef['icon'];
  loadPanel?: () => Promise<ComponentType>;
  loadPlugin?: () => Promise<PluginDef>;
  manifest?: LazyPluginStub;
  plugin?: PluginDef;
  install?: ResidentInstaller;
  panels?: ProviderPanel[];
  localParts?: { manifest: LazyPluginStub; loadPlugin: () => Promise<PluginDef> }[];
  messagesEn?: Record<string, string>;
  messagesZh?: Record<string, string>;
  stylesheet?: string;
}

const loaded = new Map<string, unknown>(Object.entries(workbenchCore));
function get(name: string) {
  if (!loaded.has(name)) throw Error('unresolved workbench export: ' + name);
  return loaded.get(name);
}
async function load(names: readonly string[]) {
  const groups = new Set<LoadGroup>();
  for (const name of names) {
    if (loaded.has(name)) continue;
    const group = workbenchGroups.get(name);
    if (!group) throw Error('unknown workbench export: ' + name);
    groups.add(group);
  }
  await Promise.all(
    [...groups].map(async (resolve) => {
      for (const [name, value] of Object.entries(await resolve())) loaded.set(name, value);
    }),
  );
}
Object.defineProperty(globalThis, Symbol.for('workbench.sdk'), { configurable: true, value: Object.freeze({ get }) });

function attachStylesheet(css: string) {
  return followWindows((target) => {
    const style = target.document.createElement('style');
    style.textContent = css;
    target.document.head.append(style);
    return () => style.remove();
  });
}

/** Builds a lazy panel plugin synchronously from `LocalPackage` metadata so
 * startup does zero fetch/eval of `dist/ui.mjs` or lazy SDK chunk loading
 * until the panel is opened. */
export function workbenchPanelPackage(
  pack: LocalPackage,
  importModule: (url: string) => Promise<Module> = (url) => import(/* @vite-ignore */ url),
) {
  const { id, digest, workbench } = pack;
  if (!workbench?.panel) throw Error('missing workbench panel entry');
  const title = (id + '.title') as MessageKey;
  const description = (id + '.description') as MessageKey;
  const command = 'view.panel.' + id;
  const icon: PluginDef['icon'] = workbench.panelIcon ? createLucideIcon(workbench.panelIcon as never) : Puzzle;
  const labels: Array<{ dispose(): void }> = [];
  const addLabel = (key: string, label: LocalizedLabel | undefined) => {
    if (label) labels.push(packageLabel(key, label, true));
  };
  addLabel(title, pack.title);
  addLabel(description, pack.description);
  addLabel('command.' + command, workbench.panelLabel);
  if (pack.toggle === `plugins.${id}.enabled`) {
    addLabel(`settings.plugins.${id}.enabled`, pack.title);
    addLabel(`settings.plugins.${id}.enabled.desc`, pack.description);
  }
  let disposed = false;
  let removeStyles: (() => void) | undefined;
  let moduleLoad: Promise<Module> | undefined;
  const panel = { id, title, command, icon, editorExtensions: workbench.editorExtensions };
  const stub: LazyPluginStub = {
    id,
    title,
    description,
    icon,
    enableSetting: pack.toggle,
    panels: [panel],
  };
  const plugin = lazyPlugin(stub, async () => {
    await load(workbench.imports);
    if (disposed) throw Error('workbench package disposed');
    const url = localModulePath(id, digest, 'ui');
    moduleLoad ??= importModule(url).then((mod) => {
      if (!mod.panelIcon || typeof mod.loadPanel !== 'function') throw Error('invalid plugin panel');
      if (disposed) throw Error('workbench package disposed');
      for (const [key, en] of Object.entries(mod.messagesEn ?? {})) {
        labels.push(packageLabel(key, { en, 'zh-CN': mod.messagesZh?.[key] }, true));
      }
      if (mod.stylesheet && !removeStyles) removeStyles = attachStylesheet(mod.stylesheet);
      return mod;
    });
    let mod: Module;
    try {
      mod = await moduleLoad;
    } catch (err) {
      moduleLoad = undefined;
      throw err;
    }
    const component = await mod.loadPanel!();
    if (disposed) throw Error('workbench package disposed');
    const resolvedIcon = mod.panelIcon ?? icon;
    return { ...manifestBase(stub), icon: resolvedIcon, panels: [{ ...panel, icon: resolvedIcon, component }] };
  });
  if (pack.workspace) bindHubPlugin(plugin);
  return {
    plugin,
    digest,
    dispose() {
      disposed = true;
      removeStyles?.();
      removeStyles = undefined;
      for (const label of labels) label.dispose();
      labels.length = 0;
    },
  };
}

export async function workbenchPackage(
  pack: LocalPackage,
  importModule: (url: string) => Promise<Module> = (url) => import(/* @vite-ignore */ url),
) {
  const { id, digest, workbench } = pack;
  if (!workbench) throw Error('missing workbench entry');
  if (workbench.panel) return () => workbenchPanelPackage(pack, importModule);
  const upfront = workbench.mode === 'lazy' ? (workbench.manifestImports ?? workbench.imports) : workbench.imports;
  await load(upfront);
  const url = localModulePath(id, digest, 'ui');
  const mod: Module = await importModule(url);
  const resident = workbench.mode === 'resident' || workbench.mode === 'settings';
  let plugin: PluginDef | undefined;
  if (resident) {
    if (typeof mod.install !== 'function') throw Error('missing resident installer');
  } else if (workbench.mode === 'lazy') {
    if (mod.manifest?.id !== id || typeof mod.loadPlugin !== 'function') throw Error('invalid lazy entry');
    const loadPlugin = mod.loadPlugin;
    plugin = lazyPlugin({ ...mod.manifest }, async () => {
      await load(workbench.imports);
      return loadPlugin();
    });
  } else {
    if (mod.plugin?.id !== id) throw Error('workbench identity mismatch');
    // Reinstallation may use the browser's cached ES module. Give each
    // activation a distinct owner even when the program is byte-identical.
    plugin = { ...mod.plugin };
  }
  if (plugin && pack.workspace) bindHubPlugin(plugin);
  const parts = (mod.localParts ?? []).map((part) => {
    if (localParts.get(part.manifest.id) !== id) throw Error('unknown local capability');
    const partPlugin = lazyPlugin({ ...part.manifest }, async () => {
      await load(workbench.imports);
      return part.loadPlugin();
    });
    bindHubPlugin(partPlugin);
    return partPlugin;
  });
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
      if (mod.stylesheet) removeStyles = attachStylesheet(mod.stylesheet);
      if (mod.install || mod.panels)
        detach = mountResidents((plan) => {
          mod.install?.(plan);
          for (const panel of mod.panels ?? []) registerProviderPanel(plan, { ...panel, owner: id });
        });
      return { plugin, parts, digest, dispose };
    } catch (err) {
      dispose();
      throw err;
    }
  };
}
