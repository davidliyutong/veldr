// Unified test fixtures for the web UI suite (P1 #5).
//
// Eliminates global singleton & implicit-init coupling across tests:
// - withPlugins([...]): explicit per-test plugin registration, auto-reset in afterEach.
// - withService(token, impl) / withoutService(token): scoped global service doubles.
// - stubPlugin(id, overrides): minimal valid PluginDef without importing heavy modules.
// - createIsolatedPlatform(): fresh createServiceRegistry() + createPluginHost().
// - createTestApp(): component harness with explicit plugins, isolated or scoped
//   services, FakeHub/store setup, React root, and deterministic teardown.

import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach } from 'vitest';
import type { MessageKey } from '../i18n';
import type { MachineState } from '../lib/machine';
import type { PluginDef } from '../plugins/api';
import {
  createPluginHost,
  createServiceRegistry,
  serviceRegistry,
  type Disposable,
  type PluginHost,
  type PluginHostOptions,
  type ServiceRegistry,
  type ServiceToken,
} from '../plugins/platform';
import { definePlugins } from '../plugins/registry';
import { useStore } from '../state/store';
import type { FakeHub } from './fakeTerms';
import { removeGlobalServiceForTest } from './setup';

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

/** Removes a service from the global serviceRegistry for each test in a suite
 * (or the current test if called inside an it() block), restored in afterEach. */
export function withoutService<T>(token: ServiceToken<T>, scope: 'suite' | 'test' = 'test'): void {
  if (scope === 'suite') {
    beforeEach(() => {
      removeGlobalServiceForTest(token);
    });
  } else {
    removeGlobalServiceForTest(token);
  }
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

export interface ServiceBinding<T = unknown> {
  token: ServiceToken<T>;
  impl: T;
}

export function bindService<T>(token: ServiceToken<T>, impl: T): ServiceBinding<T> {
  return { token, impl };
}

export interface CreateTestAppOptions {
  /** Plugins registered for this app instance (default: none). */
  plugins?: readonly PluginDef[];
  /** Service doubles provided into the app's registry (and global registry unless isolatedOnly). */
  services?: readonly ServiceBinding[];
  /** Isolated ServiceRegistry created alongside the app (always present). */
  isolatedOnly?: boolean;
  /** Machines seeded into useStore. */
  machines?: MachineState[];
  /** Machine selected in useStore (defaults to machines[0]?.id). */
  selectedMachine?: string;
  /** View-only flag in useStore (default: false). */
  viewOnly?: boolean;
  /** Optional FakeHub installed onto the page model. */
  hub?: FakeHub;
}

export interface TestApp {
  readonly host: HTMLDivElement;
  readonly root: Root;
  readonly services: ServiceRegistry;
  readonly pluginHost: PluginHost;
  render(element: ReactElement): Promise<void>;
  flush(rounds?: number): Promise<void>;
  dispose(): Promise<void>;
}

/** Creates a self-contained DOM + React + plugin + store test harness with an
 * isolated ServiceRegistry and explicit plugin/service registration. */
export function createTestApp(opts: CreateTestAppOptions = {}): TestApp {
  const platform = createIsolatedPlatform();
  const globalDisposables: Disposable[] = [];

  if (opts.plugins) {
    definePlugins([...opts.plugins]);
  }
  if (opts.services) {
    for (const { token, impl } of opts.services) {
      platform.services.provide(token, impl);
      if (!opts.isolatedOnly) {
        globalDisposables.push(serviceRegistry.provide(token, impl));
      }
    }
  }
  if (opts.hub) {
    opts.hub.install();
  }
  const store = useStore.getState();
  if (opts.viewOnly !== undefined) store.setViewOnly(opts.viewOnly);
  if (opts.machines) {
    store.setMachines(opts.machines);
    const selected = opts.selectedMachine ?? opts.machines[0]?.id;
    if (selected) store.selectMachine(selected);
  }

  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  let disposed = false;

  return {
    host,
    root,
    services: platform.services,
    pluginHost: platform.host,
    async render(element: ReactElement) {
      await act(async () => {
        root.render(element);
      });
    },
    async flush(rounds = 6) {
      await act(async () => {
        await flushMicrotasks(rounds);
      });
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      await act(async () => {
        root.unmount();
      });
      host.remove();
      for (const d of globalDisposables) d.dispose();
      globalDisposables.length = 0;
      platform.dispose();
    },
  };
}

/** Registers a suite-scoped TestApp automatically disposed in afterEach. */
export function useTestApp(factory: () => CreateTestAppOptions = () => ({})): () => TestApp {
  let app: TestApp | undefined;
  beforeEach(() => {
    app = createTestApp(factory());
  });
  afterEach(async () => {
    await app?.dispose();
    app = undefined;
  });
  return () => {
    if (!app) throw new Error('useTestApp: accessed outside a running test');
    return app;
  };
}
