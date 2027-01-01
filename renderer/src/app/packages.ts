import { localParts } from '../core/hubPlugins.gen';
import { Puzzle } from 'lucide-react';
import { localModulePath, type LocalPackage } from '@workspace/hub-contract/plugins';
import type { WorkbenchContext } from '@workspace/services/plugin';
import type { LocalActions, WorkbenchActions } from '@workspace/services/extension';
import { bindHubPlugin, pluginRow, useHubPlugins, usePackageMounts } from '../core/hubPlugins';
import { apiFailure, answer, errorText, jsonInit, request } from '../lib/api';
import { locale } from '../i18n';
import { packageLabel } from '../i18n/runtime';
import { useStore } from '../state/store';
import type { PluginDef } from '../plugin-host/api';
import { workbenchPackage, workbenchPanelPackage } from './workbenchPackages';
import { mountResidents, type ResidentInstaller } from '../plugin-host/platform/resident';
import { currentPlugin } from '../plugin-host/catalog';
import { changePlugins } from '../plugin-host/registry';
import { localExtension } from '../plugin-host/extensions';
import { pluginHost, recordPluginError } from '../plugin-host/platform';

type Command = () => unknown;
type UiModule = { activate(api: WorkbenchContext): void | Promise<void> };

function register(pack: LocalPackage, load: (path: string) => Promise<UiModule>) {
  const { id, digest } = pack;
  const title = packageLabel(id + '.' + digest, pack.title ?? { en: id });
  const labels = new Map(pack.commands.map((c) => [c.id, packageLabel(c.id + '.' + digest, c.title)]));
  let active: { signal: AbortSignal; handlers: Map<string, Command> } | undefined;
  const run = (command: string) => {
    const lifetime = pluginHost.lifetime(id);
    if (!lifetime) return;
    // Commands belong to the declaration. A user can select one before
    // the module import finishes, but cannot carry it into a replacement.
    let started = active;
    void pluginHost
      .activate(id)
      .then((ready) => {
        if (!ready || lifetime !== pluginHost.lifetime(id)) return;
        started ??= active;
        if (started && !started.signal.aborted) return started.handlers.get(command)?.();
      })
      .catch((error) => {
        if (started?.signal.aborted || lifetime !== pluginHost.lifetime(id)) return;
        recordPluginError(id, error, command);
        useStore.getState().toast(errorText(error), undefined, undefined, 'error');
      });
  };
  const plugin: PluginDef = {
    id,
    title: title.id,
    icon: Puzzle,
    enableSetting: pack.toggle,
    commands: Object.fromEntries(
      [...labels].map(([key, label]) => [
        key,
        {
          label: label.id,
          run: () => run(key),
        },
      ]),
    ),
    async activate(ctx) {
      const { signal } = ctx;
      const handlers = new Map<string, Command>();
      const showInformationMessage = (text: string) => {
        signal.throwIfAborted();
        if (typeof text !== 'string') throw Error('invalid message');
        useStore.getState().toast(text);
      };
      const link = pack.extension
        ? localExtension<LocalActions, WorkbenchActions>(
            id,
            {
              showInformationMessage(text) {
                showInformationMessage(text);
                return { value: undefined };
              },
            },
            digest,
          )
        : undefined;
      const call = async (action: string, params?: unknown) => {
        signal.throwIfAborted();
        if (!link) throw Error('missing extension');
        const peer = await link.connect();
        return (await peer.call('invoke', { action, params }, { signal })).value;
      };
      ctx.onDeactivate(() => {
        if (active?.signal === signal) active = undefined;
        link?.dispose();
      });
      if (pack.ui) {
        const module = await load(localModulePath(id, digest, 'ui'));
        signal.throwIfAborted();
        await module.activate({
          id,
          version: pack.version,
          signal,
          get locale() {
            return locale;
          },
          showInformationMessage,
          call,
          onDeactivate: (fn) => ctx.onDeactivate(fn),
          async request(path, { machine, method = 'GET', body } = {}) {
            signal.throwIfAborted();
            if (!pack.workspace || !path.startsWith('/')) throw Error('invalid workspace request');
            const prefix = machine ? '/api/m/' + encodeURIComponent(machine) : '/api';
            const url = prefix + '/p/' + id + (path === '/' ? '' : path);
            return answer(await request(url, { ...jsonInit(method, body), signal }), apiFailure);
          },
          registerCommand(key, handler) {
            signal.throwIfAborted();
            if (!labels.has(key) || handlers.has(key) || typeof handler !== 'function') throw Error('invalid package command: ' + key);
            handlers.set(key, handler);
          },
        });
      } else for (const key of labels.keys()) handlers.set(key, () => call(key));
      signal.throwIfAborted();
      if (handlers.size !== labels.size) throw Error('unbound package command');
      active = { signal, handlers };
    },
  };
  if (pack.workspace) bindHubPlugin(plugin);
  return {
    plugin,
    digest,
    dispose() {
      title.dispose();
      for (const label of labels.values()) label.dispose();
    },
  };
}

/** Local approval supplies the catalog. The selected hub can only pair a
 * workspace implementation with the exact same locally installed ZIP. */
export function followPackages(
  sources: ReadonlyMap<string, PluginDef>,
  residents: ReadonlyMap<string, ResidentInstaller>,
  load: (path: string) => Promise<UiModule> = (path) => import(/* @vite-ignore */ path),
) {
  type Entry = { parts?: PluginDef[]; plugin?: PluginDef; digest: string; dispose: () => void };
  let disposed = false;
  const waiting = new Set<string>();
  const installed = new Map<string, Entry>();
  const pending = new Map<string, LocalPackage>();
  const mounts = new Map<string, { digest: string; state: 'mounted' | 'failed' }>();
  const publish = () => usePackageMounts.setState({ entries: new Map(mounts) });
  function update(packages: readonly LocalPackage[]) {
    // The device projects packages in dependency order. A workspace filter
    // may remove a provider. Its consumers must follow it across changes,
    // including a replacement that leaves their own ZIPs unchanged.
    waiting.clear();
    const next = new Map<string, LocalPackage>();
    const refresh = new Set<string>();
    for (const pack of packages) {
      if (pack.requires?.some((id) => !next.has(id))) continue;
      next.set(pack.id, pack);
      if (pack.requires?.some((id) => refresh.has(id)) || (installed.get(pack.id) ?? pending.get(pack.id))?.digest !== pack.digest)
        refresh.add(pack.id);
    }
    const invalid = (id: string) => !next.has(id) || refresh.has(id);
    for (const id of pending.keys()) if (invalid(id)) pending.delete(id);
    for (const id of mounts.keys())
      if (invalid(id)) {
        mounts.delete(id);
        publish();
      }
    const remove = [...installed].reverse().filter(([id]) => invalid(id));
    if (remove.length) {
      const owners = new Set<PluginDef>();
      for (const [id, entry] of remove) {
        const plugin = entry.plugin && currentPlugin(id);
        if (plugin) owners.add(plugin);
        for (const part of entry.parts ?? []) {
          const owner = currentPlugin(part.id);
          if (owner) owners.add(owner);
        }
      }
      if (owners.size) changePlugins(owners, []);
      for (const [key, entry] of remove) {
        installed.delete(key);
        entry.dispose();
      }
    }
    for (const pack of next.values()) {
      const { id, digest } = pack;
      if (installed.has(id) || pending.has(id)) continue;
      const missing = pack.requires?.find((provider) => !installed.has(provider));
      if (missing) {
        waiting.add(missing);
        continue;
      }
      const loading = { ...pack };
      pending.set(id, loading);
      const mount = (start: () => Entry) => {
        if (pending.get(id) !== loading) return;
        const entry = start();
        installed.set(id, entry);
        try {
          if (entry.plugin) changePlugins(new Set(), [entry.plugin, ...(entry.parts ?? [])]);
          if (pending.get(id) === loading) {
            pending.delete(id);
            mounts.set(id, { digest, state: 'mounted' });
            publish();
            if (waiting.delete(id))
              queueMicrotask(() => {
                if (!disposed) sync();
              });
          }
        } catch (error) {
          installed.delete(id);
          entry.dispose();
          throw error;
        }
      };
      const failed = (error: unknown) => {
        if (pending.get(id) !== loading) return;
        pending.delete(id);
        mounts.set(id, { digest, state: 'failed' });
        publish();
        console.warn('plugin catalog rejected', id, error);
      };
      const plugin = pack.workbench?.shipped ? sources.get(id) : undefined;
      const install = pack.workbench?.shipped ? residents.get(id) : undefined;
      try {
        if (plugin || install) {
          const parts = [...sources.values()].filter((part) => localParts.get(part.id) === id);
          mount(() => ({ plugin, parts, digest, dispose: install ? mountResidents(install) : () => {} }));
        } else if (pack.workbench?.panel) mount(() => workbenchPanelPackage(pack));
        else if (pack.workbench) void workbenchPackage(pack).then(mount).catch(failed);
        else mount(() => register(pack, load));
      } catch (err) {
        failed(err);
      }
    }
  }
  const sync = () => {
    const state = useHubPlugins.getState();
    update((state.local?.packages ?? []).filter((p) => !p.workspace || pluginRow(p.id, state)?.digest === p.digest));
  };
  const off = useHubPlugins.subscribe(sync);
  sync();
  return () => {
    disposed = true;
    off();
    // The enclosing catalog owns its plugin registrations. An older
    // Vite mount must not remove the new mount's owners with the same id.
    pending.clear();
    for (const entry of installed.values()) entry.dispose();
    installed.clear();
    mounts.clear();
    publish();
  };
}
