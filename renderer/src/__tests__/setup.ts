// Global Vitest setup for the web UI unit suite (vite.config.ts test.setupFiles).
//
// Record resets when the suite imports a singleton. Loading the entire
// application from teardown defeats isolation and can outlive the test.
import './envShim';
import '../i18n';

import { afterEach, beforeEach, vi } from 'vitest';
import type { Disposable } from '../plugin-host/platform/disposable';
import { serviceRegistry, type ServiceActivator, type ServiceToken } from '../plugin-host/platform/services';
import { assertNoUnexpectedConsole, installConsoleGuard } from './consoleGuard';

interface BaselineProvider {
  token: ServiceToken<unknown>;
  impl: unknown;
  disposable: Disposable;
}

// Track services installed at module load vs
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

serviceRegistry.subscribe = function trackedSubscribe<T>(
  token: ServiceToken<T>,
  fn: (impl: T | undefined) => void,
  requestOnRegistration?: boolean,
): () => void {
  const unsub = rawSubscribe(token, fn, requestOnRegistration);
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

// A mock can keep returning the original module after vi.resetModules().
// Register each evaluated instance instead, without changing module identity.
declare global {
  var registerRendererReset: (phase: 'host' | 'catalog' | 'state', reset: () => void) => void;
}
const resets = {
  host: new Set<() => void>(),
  catalog: new Set<() => void>(),
  state: new Set<() => void>(),
};
globalThis.registerRendererReset = (phase, reset) => resets[phase].add(reset);

beforeEach(() => {
  // The root font size the desktop UI sets (appearance.ts: the UI font
  // size, 13 px by default); jsdom's own is 16 px.
  if (typeof document !== 'undefined') document.documentElement.style.fontSize = '13px';
  inTest = true;
  installConsoleGuard();
});

afterEach((ctx) => {
  const testFailed = ctx.task.result?.state === 'fail';
  try {
    if (vi.isFakeTimers()) {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
    for (const reset of resets.host) reset();
    for (const reset of resets.catalog) reset();
    restoreServiceRegistry();
    for (const reset of resets.state) reset();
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
