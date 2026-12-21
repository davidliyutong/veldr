import { bindHubPlugin } from '../core/hubPlugins';
import { lazyPlugin, type LazyPluginStub } from '../plugin-host/lazy';
import { beforeEach } from 'vitest';
import type { MessageKey } from '../i18n';
import type { PluginDef } from '../plugin-host/api';
import {
  createPluginHost,
  createServiceRegistry,
  serviceRegistry,
  type PluginHost,
  type PluginHostOptions,
  type ServiceRegistry,
  type ServiceToken,
} from '../plugin-host/platform';
import { definePlugins } from '../plugin-host/registry';
import { removeGlobalServiceForTest } from './setup';

export function unloadedPlugin(manifest: LazyPluginStub) {
  return lazyPlugin(manifest, async () => {
    throw Error('unexpected load of ' + manifest.id);
  });
}

const noopIcon = () => null;

/** Builds a minimal, valid PluginDef stub for tests that need a plugin
 * registered (e.g. for usePluginOn / isPluginOn / paneView) without pulling in
 * the full plugin implementation. */
export function stubPlugin(id: string, overrides: Partial<PluginDef> = {}): PluginDef {
  return {
    id,
    title: `${id}.title` as MessageKey,
    description: `${id}.description` as MessageKey,
    icon: noopIcon,
    ...overrides,
  };
}

export function stubHubPlugin(id: string, overrides?: Partial<PluginDef>): PluginDef {
  const plugin = stubPlugin(id, overrides);
  bindHubPlugin(plugin);
  return plugin;
}

// Expose the resolved target so a link test can check the menu context
// without loading any specific editor.
export const pathMenuPlugin = stubPlugin('pathtest', {
  menus: { file: ({ m, path }, { line, col }) => [{ label: [m, path, line, col].filter((v) => v !== undefined).join(':'), run() {} }] },
});

/** Registers explicit plugins in beforeEach (automatically reset by setup.ts
 * afterEach). Pass either a static list or a factory invoked before each test. */
export function withPlugins(plugins: readonly PluginDef[] | (() => readonly PluginDef[])): void {
  beforeEach(() => {
    const list = typeof plugins === 'function' ? plugins() : plugins;
    definePlugins([...list]);
  });
}

/** Provides a typed service double in beforeEach (automatically disposed and
 * restored by setup.ts afterEach). Replaces top-level serviceRegistry.provide()
 * and brittle vi.mock('../components/...') path mocks. */
export function withService<T>(token: ServiceToken<T>, impl: T | (() => T)): void {
  beforeEach(() => {
    const value = typeof impl === 'function' ? (impl as () => T)() : impl;
    serviceRegistry.provide(token, value);
  });
}

export function withoutService<T>(token: ServiceToken<T>): void {
  removeGlobalServiceForTest(token);
}

export interface IsolatedPlatform {
  services: ServiceRegistry;
  host: PluginHost;
  dispose(): void;
}

/** Creates an isolated ServiceRegistry + PluginHost pair with zero coupling to
 * global singletons. */
export function createIsolatedPlatform(opts: Omit<PluginHostOptions, 'services'> = {}): IsolatedPlatform {
  const services = createServiceRegistry();
  const host = createPluginHost({ ...opts, services });
  return {
    services,
    host,
    dispose() {
      host.reset();
      services.clear();
    },
  };
}

/** Flushes queued microtasks deterministically (safe under both real and fake
 * timers). */
export async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}
