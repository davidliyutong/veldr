// Global Vitest setup for the web UI unit suite (vite.config.ts test.setupFiles).
//
// Runs before each test file's imports. Only zero-app-dependency modules
// (envShim, consoleGuard, plugins/platform/services) are imported eagerly so
// test-file vi.mock() calls for ../lib/conn, ../host/desktop/bridge, etc.
// are ALWAYS applied before any app module evaluates. App-level singletons
// (docViewState, pluginHost, plugin registry, mediaCache, keptPanes,
// findTargets, access, dismissedAttention) are imported lazily in afterEach
// after all test mocks are installed.

import './envShim';

import { afterEach, beforeEach, vi } from 'vitest';
import type { Disposable } from '../plugins/platform/disposable';
import { serviceRegistry, type ServiceActivator, type ServiceToken } from '../plugins/platform/services';
import { assertNoUnexpectedConsole, installConsoleGuard } from './consoleGuard';

interface BaselineProvider {
  token: ServiceToken<unknown>;
  impl: unknown;
  disposable: Disposable;
}

// Track module-level serviceRegistry.provide() registrations (from production
// plugin modules like platform/gitAiHooks.ts, files/ops.ts, git/api.ts) vs
// test-time registrations, so afterEach disposes every test-scoped provider,
// listener, and activator while restoring module-level baselines cleanly.
const baselineProviders = new Map<string, BaselineProvider>();
const testDisposables: Array<() => void> = [];
let inTest = false;

const rawProvide = serviceRegistry.provide.bind(serviceRegistry);
const rawSubscribe = serviceRegistry.subscribe.bind(serviceRegistry);
const rawOnServiceRequest = serviceRegistry.onServiceRequest.bind(serviceRegistry);

serviceRegistry.provide = function trackedProvide<T>(token: ServiceToken<T>, impl: T): Disposable {
  const disp = rawProvide(token, impl);
  if (!inTest) {
    baselineProviders.set(token.id, { token: token as ServiceToken<unknown>, impl, disposable: disp });
  } else {
    testDisposables.push(() => disp.dispose());
  }
  return disp;
};

serviceRegistry.subscribe = function trackedSubscribe<T>(token: ServiceToken<T>, fn: (impl: T | undefined) => void): () => void {
  const unsub = rawSubscribe(token, fn);
  if (inTest) testDisposables.push(unsub);
  return unsub;
};

serviceRegistry.onServiceRequest = function trackedOnServiceRequest<T>(token: ServiceToken<T>, activator: ServiceActivator): Disposable {
  const disp = rawOnServiceRequest(token, activator);
  if (inTest) testDisposables.push(() => disp.dispose());
  return disp;
};

/** Temporarily removes a module-baseline service from the global
 * serviceRegistry for the current test; automatically restored in afterEach. */
export function removeGlobalServiceForTest<T>(token: ServiceToken<T>): void {
  const base = baselineProviders.get(token.id);
  if (base) base.disposable.dispose();
}

function restoreServiceRegistry(): void {
  while (testDisposables.length > 0) {
    const fn = testDisposables.pop()!;
    try {
      fn();
    } catch {
      /* ignore teardown errors */
    }
  }
  for (const [id, entry] of baselineProviders) {
    if (!Object.is(serviceRegistry.peek(entry.token), entry.impl)) {
      const disp = rawProvide(entry.token, entry.impl);
      baselineProviders.set(id, { ...entry, disposable: disp });
    }
  }
}

interface SingletonResetters {
  resetDocViewState: () => void;
  resetPluginHost: () => void;
  definePlugins: (list: never[]) => void;
  resetMediaCache: () => void;
  resetKeptPanes: () => void;
  resetFindTargets: () => void;
  resetAccessForTests: () => void;
  resetDismissed: () => void;
}

let cachedResetters: Promise<SingletonResetters> | undefined;
function loadResetters(): Promise<SingletonResetters> {
  return (cachedResetters ??= Promise.all([
    import('../lib/docViewState'),
    import('../plugins/platform/host'),
    import('../plugins/registry'),
    import('../lib/mediaCache'),
    import('../workbench/keptPanes'),
    import('../findTarget'),
    import('../access'),
    import('../attention/dismissedAttention'),
  ]).then(([doc, host, reg, media, kept, find, access, dismissed]) => ({
    resetDocViewState: doc.resetDocViewState,
    resetPluginHost: host.resetPluginHost,
    definePlugins: reg.definePlugins as (list: never[]) => void,
    resetMediaCache: media.resetMediaCache,
    resetKeptPanes: kept.resetKeptPanes,
    resetFindTargets: find.resetFindTargets,
    resetAccessForTests: access.resetAccessForTests,
    resetDismissed: dismissed.resetDismissed,
  })));
}

beforeEach(() => {
  // The root font size the desktop UI sets (appearance.ts: the UI font
  // size, 13 px by default); jsdom's own is 16 px.
  if (typeof document !== 'undefined') document.documentElement.style.fontSize = '13px';
  inTest = true;
  installConsoleGuard();
});

afterEach(async (ctx) => {
  const testFailed = ctx.task.result?.state === 'fail';
  try {
    if (vi.isFakeTimers()) {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
    const r = await loadResetters();
    r.resetPluginHost();
    r.definePlugins([]);
    restoreServiceRegistry();
    r.resetDocViewState();
    r.resetMediaCache();
    r.resetKeptPanes();
    r.resetFindTargets();
    r.resetAccessForTests();
    r.resetDismissed();
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.clear();
      } catch {
        /* ignore */
      }
      try {
        window.sessionStorage.clear();
      } catch {
        /* ignore */
      }
    }
  } finally {
    inTest = false;
    assertNoUnexpectedConsole(testFailed);
  }
});
