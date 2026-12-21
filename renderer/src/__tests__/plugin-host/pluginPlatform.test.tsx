// @vitest-environment jsdom
//
// Plugin Platform tests: disposables, typed ServiceRegistry & lazy
// onService activation, canonical contracts, PluginHost
// lifecycle & sliding-window error circuit breaker, registry/lazy safeInvoke
// isolation, first-class overlays, and PluginBoundary / PluginSettingsBoundary
// suspension recovery.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Files } from 'lucide-react';

import { t } from '../../i18n';
import { useSettings } from '../../core/settings';
import { PluginBoundary } from '../../plugin-host/PluginBoundary';
import {
  bindService,
  combineDisposables,
  createPluginHost,
  createServiceRegistry,
  DisposableStore,
  FAULT_THRESHOLD,
  FAULT_WINDOW_MS,
  FileExplorerService,
  GitAiHooksService,
  isPluginSuspended,
  PluginFaultTracker,
  pluginHost,
  pluginService,
  recordPluginError,
  resetPluginHost,
  resumePlugin,
  safeInvoke,
  serviceRegistry,
  toDisposable,
  useService,
  useSuspendedPlugins,
  type PluginContext,
} from '../../plugin-host/platform';
import { activateByEvent, PluginHost } from '../../plugin-host/platform/host';
import {
  activePanels,
  activePlugins,
  commandOfOffPlugin,
  definePlugins,
  describeView,
  paneView,
  pluginCommand,
  pluginMessage,
  PluginOverlays,
  PluginSettingsBoundary,
} from '../../plugin-host/registry';
import { PaneHeader } from '../../components/PaneHeader';
import { lazyPlugin } from '../../plugin-host/lazy';
import type { PluginDef } from '../../plugin-host/api';
import { fakeSettingsApi } from '../fakeSettings';

const setSettingVal = (key: string, value: boolean) =>
  useSettings.setState((s) => ({ values: { ...s.values, [key]: { value, source: 'global' } } }));

describe('disposables', () => {
  it('toDisposable is idempotent', () => {
    const fn = vi.fn();
    const d = toDisposable(fn);
    d.dispose();
    d.dispose();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('bounds owned callbacks and returns capacity on early disposal', () => {
    const store = new DisposableStore(1);
    const cleanup = vi.fn();
    const first = store.addFn(cleanup);
    expect(() => store.addFn(cleanup)).toThrow('capacity');
    expect(cleanup).toHaveBeenCalledTimes(1);
    first.dispose();
    first.dispose();
    expect(store.size).toBe(0);
    store.addFn(cleanup);
    store.dispose();
    expect(cleanup).toHaveBeenCalledTimes(3);
  });

  it('DisposableStore disposes in LIFO order, isolates errors, and auto-disposes late additions', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const order: string[] = [];
    const store = new DisposableStore();
    store.add(toDisposable(() => order.push('first')));
    store.add(
      toDisposable(() => {
        order.push('boom');
        throw new Error('dispose boom');
      }),
    );
    store.addFn(() => order.push('third'));
    expect(store.size).toBe(3);
    expect(store.isDisposed).toBe(false);

    // clear() disposes items without marking store disposed.
    store.clear();
    expect(order).toEqual(['third', 'boom', 'first']);
    expect(store.size).toBe(0);
    expect(store.isDisposed).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);

    // Refuses self-addition.
    expect(() => store.add(store)).toThrow();

    // dispose() is idempotent and auto-disposes items added afterwards.
    const alive = vi.fn();
    store.addFn(alive);
    store.dispose();
    store.dispose();
    expect(alive).toHaveBeenCalledTimes(1);
    expect(store.isDisposed).toBe(true);

    const late = vi.fn();
    store.addFn(late);
    expect(late).toHaveBeenCalledTimes(1);
    expect(store.size).toBe(0);

    // combineDisposables isolates errors too.
    const cOrder: string[] = [];
    const combined = combineDisposables(
      toDisposable(() => cOrder.push('a')),
      toDisposable(() => {
        throw new Error('mid');
      }),
      toDisposable(() => cOrder.push('c')),
    );
    combined.dispose();
    combined.dispose();
    expect(cOrder).toEqual(['c', 'a']);
  });
});

describe('ServiceRegistry', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  });

  it('provides, subscribes, cleans up on dispose, and guards against stale disposal', () => {
    const reg = createServiceRegistry();
    const Tok = pluginService<{ name: string }>('demo', 'service');
    const seen: Array<{ name: string } | undefined> = [];
    const off = reg.subscribe(Tok, (impl) => seen.push(impl));

    expect(reg.get(Tok)).toBeUndefined();
    const implA = { name: 'A' };
    const dA = reg.provide(Tok, implA);
    expect(reg.get(Tok)).toBe(implA);
    expect(seen).toEqual([implA]);

    // Replacing provider notifies subscribers; disposing the stale registration does not clobber B.
    const implB = { name: 'B' };
    const dB = reg.provide(Tok, implB);
    expect(reg.get(Tok)).toBe(implB);
    dA.dispose();
    expect(reg.get(Tok)).toBe(implB);

    dB.dispose();
    expect(reg.get(Tok)).toBeUndefined();
    expect(seen).toEqual([implA, implB, undefined]);

    off();
    reg.provide(Tok, implA);
    expect(seen).toHaveLength(3);
  });

  it('triggers onServiceRequest lazily on get() and deduplicates in-flight async activations', async () => {
    const reg = createServiceRegistry();
    const Tok = pluginService<{ ok: boolean }>('lazy', 'svc');
    let resolveLoad!: () => void;
    const activator = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveLoad = () => {
            reg.provide(Tok, { ok: true });
            resolve();
          };
        }),
    );
    reg.onServiceRequest(Tok, activator);

    expect(reg.get(Tok)).toBeUndefined();
    expect(reg.get(Tok)).toBeUndefined();
    expect(activator).toHaveBeenCalledTimes(1);

    resolveLoad();
    await Promise.resolve();
    expect(reg.get(Tok)).toEqual({ ok: true });
    expect(activator).toHaveBeenCalledTimes(1);
  });

  it('releases every waiter when a service hook retires, even during invocation', async () => {
    const reg = createServiceRegistry();
    const token = pluginService<string>('retired');
    const never = () => new Promise<void>(() => {});
    const hook = reg.onServiceRequest(token, never);
    const a = reg.resolve(token);
    const b = reg.resolve(token);
    hook.dispose();
    // Retired waiters must not pick up a new provider in the next microtask.
    const replacement = reg.provide(token, 'replacement');
    expect(await Promise.all([a, b])).toEqual([undefined, undefined]);
    replacement.dispose();
    const self = reg.onServiceRequest(token, () => {
      self.dispose();
      return never();
    });
    expect(await reg.resolve(token)).toBeUndefined();
    reg.setDefaultActivator(never);
    const c = reg.resolve(token);
    reg.setDefaultActivator(undefined);
    expect(await c).toBeUndefined();
    reg.onServiceRequest(token, never);
    const d = reg.resolve(token);
    reg.clear();
    expect(await d).toBeUndefined();
  });

  it('detaches a cold request when its secondary loader retires inside another registration', async () => {
    const reg = createServiceRegistry();
    const token = pluginService<string>('secondary');
    const never = () => new Promise<void>(() => {});
    const nested = vi.fn();
    const first = vi.fn();
    reg.setDefaultActivator(async () => {
      reg.onServiceRequest(token, first);
      const hook = reg.onServiceRequest(token, () => {
        void reg.resolve(token).then(nested);
        return never();
      });
      reg.onServiceRequest(token, () => hook.dispose());
    });
    expect(await reg.resolve(token)).toBeUndefined();
    expect(nested).toHaveBeenCalledWith(undefined);
    expect(first).toHaveBeenCalledOnce();
    expect(reg.resources()).toMatchObject({ pending: 0, waiting: 0, retired: 1 });
  });

  it('separates shared service loads from their cancellable waiters in the resource snapshot', async () => {
    let tick = 10;
    const reg = createServiceRegistry(() => tick);
    const token = pluginService<string>('private', 'service');
    const abort = new AbortController();
    const hook = reg.onServiceRequest(token, () => new Promise<void>(() => {}));
    const a = reg.resolve(token, abort.signal);
    const b = reg.resolve(token);
    reg.get(token);
    reg.request(token);
    tick += 20;
    expect(reg.resources()).toMatchObject({ hooks: 1, pending: 1, waiting: 2, oldestPendingMs: 20 });
    expect(JSON.stringify(reg.resources())).not.toContain('private');
    abort.abort();
    expect(reg.resources()).toMatchObject({ pending: 1, waiting: 1 });
    // A publication can be replaced before the loader completes.
    reg.provide(token, 'same');
    reg.provide(token, 'same');
    expect(reg.resources()).toMatchObject({ pending: 1, waiting: 0 });
    hook.dispose();
    expect(reg.resources()).toMatchObject({ hooks: 0, pending: 0, waiting: 0, oldestPendingMs: 0, retired: 1 });
    expect(await Promise.all([a, b])).toEqual([undefined, undefined]);
  });

  it('restores an already mounted consumer when a lazy provider returns', async () => {
    const reg = createServiceRegistry();
    const token = pluginService<string>('mounted');
    const old = reg.provide(token, 'original');
    function View() {
      return createElement('div', null, useService(token, reg) ?? 'absent');
    }
    await act(async () => root.render(createElement(View)));
    expect(host.textContent).toBe('original');
    await act(async () => old.dispose());
    const removed = vi.fn();
    const load = vi.fn(() => {
      reg.provide(token, 'replacement');
    });
    await act(async () => {
      reg.onServiceRequest(token, removed).dispose();
      reg.onServiceRequest(token, load);
    });
    expect(removed).not.toHaveBeenCalled();
    expect(load).toHaveBeenCalledTimes(1);
    expect(host.textContent).toBe('replacement');
  });

  it('does not replay a displaced notification after a nested A to B to A change', () => {
    const reg = createServiceRegistry();
    const token = pluginService<string>('nested');
    const off = reg.subscribe(token, () => {
      off();
      reg.provide(token, 'B');
      reg.provide(token, 'A');
    });
    const seen: string[] = [];
    reg.subscribe(token, (value) => seen.push(value!));
    reg.provide(token, 'A');
    expect(seen).toEqual(['B', 'A']);
  });

  it('useService subscribes reactively and triggers onServiceRequest on mount', async () => {
    const reg = createServiceRegistry();
    const Tok = pluginService<{ label: string }>('react', 'svc');
    const activator = vi.fn(() => {
      queueMicrotask(() => {
        reg.provide(Tok, { label: 'loaded' });
      });
    });
    reg.onServiceRequest(Tok, activator);

    function Consumer({ enabled }: { enabled: boolean }) {
      const svc = useService(enabled ? Tok : undefined, reg);
      return createElement('div', { className: 'svc-out' }, svc ? svc.label : 'none');
    }

    await act(async () => root.render(createElement(Consumer, { enabled: false })));
    expect(activator).not.toHaveBeenCalled();
    await act(async () => root.render(createElement(Consumer, { enabled: true })));
    expect(activator).toHaveBeenCalledTimes(1);
    expect(host.querySelector('.svc-out')?.textContent).toBe('loaded');

    let d2!: ReturnType<typeof reg.provide>;
    await act(async () => {
      d2 = reg.provide(Tok, { label: 'updated' });
    });
    expect(host.querySelector('.svc-out')?.textContent).toBe('updated');

    await act(async () => {
      d2.dispose();
    });
    expect(host.querySelector('.svc-out')?.textContent).toBe('none');
  });
});

describe('PluginHost lifecycle', () => {
  it('does not deliver a replaced provider or an unsubscribed callback later in the same notification', () => {
    const reg = createServiceRegistry();
    const token = pluginService<string>('swap');
    const seen: string[] = [];
    const listener = vi.fn();
    reg.subscribe(token, (value) => {
      if (value === 'old') {
        off();
        reg.provide(token, 'new');
      }
    });
    const off = reg.subscribe(token, listener);
    reg.subscribe(token, (value) => seen.push(value!));
    reg.provide(token, 'old');
    expect(listener).not.toHaveBeenCalled();
    expect(seen).toEqual(['new']);
    const first = reg.subscribe(token, listener);
    const second = reg.subscribe(token, listener);
    first();
    first();
    reg.provide(token, 'latest');
    expect(listener).toHaveBeenCalledExactlyOnceWith('latest');
    second();
  });

  it('keeps only the latest binding when mounting or releasing a service publishes a replacement', async () => {
    const reg = createServiceRegistry();
    const host = createPluginHost({ services: reg });
    const key = pluginService<string>('replace');
    const seen: string[] = [];
    reg.provide(key, 'a');
    host.register({
      id: 'consumer',
      activate(ctx) {
        bindService(ctx, key, (value, owned) => {
          seen.push('+' + value);
          if (value === 'a') reg.provide(key, 'b');
          owned.addFn(() => {
            seen.push('-' + value);
            if (value === 'b') reg.provide(key, 'd');
          });
        });
      },
    });
    await host.activate('consumer');
    reg.provide(key, 'c');
    reg.provide(key, 'd');
    host.deactivate('consumer');
    expect(seen).toEqual(['+a', '+b', '-a', '-b', '+d', '-d', '+d', '-d']);
    expect(reg.resources().subscriptions).toBe(0);
  });

  it('revocation during a synchronous lazy service lookup invalidates its return value and queued activators', async () => {
    const reg = createServiceRegistry();
    const host = createPluginHost({ services: reg });
    const token = pluginService<string>('consumer', 'reentry');
    const queued = vi.fn();
    let ctx!: PluginContext;
    reg.onServiceRequest(token, () => host.deactivate('consumer'));
    host.register({
      id: 'consumer',
      activate(c) {
        ctx = c;
        c.services.onServiceRequest(token, queued);
      },
    });
    await host.activate('consumer');
    reg.onServiceRequest(token, () => {
      reg.provide(token, 'late');
    });
    expect(ctx.services.get(token)).toBeUndefined();
    expect(queued).not.toHaveBeenCalled();
    expect(reg.get(token)).toBe('late');
  });

  it('releases a revoked consumer without waiting for another owner to finish activating', async () => {
    const reg = createServiceRegistry();
    const host = createPluginHost({ services: reg });
    const token = pluginService<string>('pending');
    let release!: () => void;
    reg.onServiceRequest(
      token,
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    let ctx!: PluginContext;
    host.register({
      id: 'consumer',
      activate(c) {
        ctx = c;
      },
    });
    await host.activate('consumer');
    const done = vi.fn();
    const pending = ctx.services.resolve(token).then(done);
    host.deactivate('consumer');
    await Promise.resolve();
    await Promise.resolve();
    const resolved = done.mock.calls.length;
    release();
    await pending;
    expect(resolved).toBe(1);
    expect(done).toHaveBeenCalledExactlyOnceWith(undefined);
  });

  it('accounts for pending and active plugin resources, including early release and replacement', async () => {
    let tick = 0;
    const host = createPluginHost({ services: createServiceRegistry(), now: () => tick });
    const id = 'private-provider';
    const token = pluginService<string>(id, 'token');
    const baseline = host.resources();
    let registered!: { dispose(): void };
    let ready!: () => void;
    const gate = new Promise<void>((finish) => {
      ready = finish;
    });
    host.register({
      id,
      activate(c) {
        c.services.subscribe(token, () => {});
        registered = c.services.provide(token, 'private-data');
        c.onDeactivate(() => {});
        return gate;
      },
    });
    const activating = host.activate(id);
    tick += 450;
    expect(host.resources()).toMatchObject({ activating: 1, oldestActivationMs: 450, disposables: 3 });
    expect(JSON.stringify(host.resources())).not.toContain('private');
    registered.dispose();
    expect(host.resources().disposables).toBe(2);
    ready();
    await activating;
    expect(host.resources()).toMatchObject({ active: 1, activating: 0, oldestActivationMs: 0, disposables: 2 });
    host.register({ id });
    expect(host.resources()).toEqual(baseline);
  });

  it('discards service results after a consumer is deactivated', async () => {
    const reg = createServiceRegistry();
    const host = createPluginHost({ services: reg });
    const token = pluginService<string>('test', 'late');
    let ctx!: PluginContext;
    host.register({
      id: 'consumer',
      activate(c) {
        ctx = c;
      },
    });
    await host.activate('consumer');
    reg.provide(token, 'first');
    const original = ctx.services.resolve(token);
    reg.provide(token, 'first');
    expect(await original).toBeUndefined();
    expect(await ctx.services.resolve(token)).toBe('first');
    const pending = ctx.services.resolve(token);
    host.deactivate('consumer');
    expect(await pending).toBeUndefined();
    expect(ctx.services.peek(token)).toBeUndefined();
    expect(ctx.services.get(token)).toBeUndefined();
    expect(ctx.services.has(token)).toBe(false);
  });

  it('rejects both kinds of registration from a different built-in service owner', async () => {
    const reg = createServiceRegistry();
    const host = createPluginHost({ services: reg });
    let ctx!: PluginContext;
    host.register({
      id: 'other',
      activate(c) {
        ctx = c;
      },
    });
    await host.activate('other');
    expect(() => ctx.services.provide(GitAiHooksService, {} as never)).toThrow('owned by git');
    expect(() => ctx.services.onServiceRequest(FileExplorerService, () => {})).toThrow('owned by files');
    expect(reg.resources()).toMatchObject({ providers: 0, hooks: 0 });
    host.deactivate('other');
  });

  it('activates on service demand and cleans up on deactivate', async () => {
    const reg = createServiceRegistry();
    const host = createPluginHost({ services: reg });
    const Tok = pluginService<string>('provider', 'sync');

    let capturedCtx!: PluginContext;
    const deactivated = vi.fn();
    const hookDeactivate = vi.fn();
    host.register({
      id: 'provider',
      activationEvents: [`onService:${Tok.id}`],
      activate(ctx) {
        capturedCtx = ctx;
        ctx.services.provide(Tok, 'hello');
        ctx.onDeactivate(deactivated);
      },
      deactivate: hookDeactivate,
    });

    expect(reg.get(Tok)).toBe('hello');
    await vi.waitFor(() => expect(host.getState('provider')).toBe('active'));
    expect(capturedCtx.signal.aborted).toBe(false);

    // Async lazy provider also activates on demand via onService:<id>.
    const AsyncTok = pluginService<string>('asyncprov', 'async');
    host.register({
      id: 'asyncprov',
      activationEvents: [`onService:${AsyncTok.id}`],
      load: async () => ({
        activate(ctx) {
          ctx.services.provide(AsyncTok, 'async-ready');
        },
      }),
    });
    expect(reg.get(AsyncTok)).toBeUndefined();
    await vi.waitFor(() => expect(reg.peek(AsyncTok)).toBe('async-ready'));
    expect(host.getState('asyncprov')).toBe('active');

    host.deactivate('provider');
    expect(host.getState('provider')).toBe('deactivated');
    expect(capturedCtx.signal.aborted).toBe(true);
    expect(capturedCtx.disposables.isDisposed).toBe(true);
    expect(deactivated).toHaveBeenCalledTimes(1);
    expect(hookDeactivate).toHaveBeenCalledTimes(1);
    expect(reg.peek(Tok)).toBeUndefined();
  });

  it('circuit breaker tracks sliding 10s window, suspends at 5 faults, aborts/disposes, and resumes cleanly', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let clock = 1000;
    const reg = createServiceRegistry();
    const host: PluginHost = createPluginHost({ services: reg, now: () => clock });
    const Tok = pluginService<number>('flaky', 'svc');

    let activations = 0;
    let lastSignal: AbortSignal | undefined;
    const onDeactivate = vi.fn();

    host.register({
      id: 'flaky',
      activationEvents: ['onStartupFinished'],
      activate(ctx) {
        activations++;
        lastSignal = ctx.signal;
        ctx.services.provide(Tok, activations);
        ctx.onDeactivate(onDeactivate);
      },
    });

    await host.activateByEvent('onStartupFinished');
    expect(host.getState('flaky')).toBe('active');
    expect(reg.peek(Tok)).toBe(1);

    // 4 errors within window do NOT suspend.
    for (let i = 0; i < FAULT_THRESHOLD - 1; i++) {
      const out = host.safeInvoke(
        'flaky',
        'op',
        () => {
          throw new Error(`err-${i}`);
        },
        'fallback',
      );
      expect(out).toBe('fallback');
      clock += 1000;
    }
    expect(host.faults.isSuspended('flaky')).toBe(false);
    expect(host.getState('flaky')).toBe('active');

    // Advance past FAULT_WINDOW_MS so earlier errors age out of the sliding window.
    clock += FAULT_WINDOW_MS + 1;
    for (let i = 0; i < FAULT_THRESHOLD; i++) {
      expect(host.getState('flaky')).toBe('active');
      host.safeInvoke('flaky', 'op', () => {
        throw new Error(`burst-${i}`);
      });
      clock += 500;
    }

    expect(host.faults.isSuspended('flaky')).toBe(true);
    expect(host.getState('flaky')).toBe('suspended');
    expect(lastSignal?.aborted).toBe(true);
    expect(onDeactivate).toHaveBeenCalledTimes(1);
    expect(reg.peek(Tok)).toBeUndefined();

    // Subsequent safeInvoke calls are suppressed without invoking fn.
    const suppressedFn = vi.fn(() => 'should-not-run');
    expect(host.safeInvoke('flaky', 'op', suppressedFn, 'suppressed')).toBe('suppressed');
    expect(suppressedFn).not.toHaveBeenCalled();

    // Resuming clears fault history and cleanly re-activates with a fresh signal.
    expect(await host.resume('flaky')).toBe(true);
    expect(host.faults.isSuspended('flaky')).toBe(false);
    expect(host.faults.lastError('flaky')).toBeUndefined();
    expect(host.getState('flaky')).toBe('active');
    expect(activations).toBe(2);
    expect(lastSignal?.aborted).toBe(false);
    expect(reg.peek(Tok)).toBe(2);
    expect(warn).toHaveBeenCalled();
  });

  it('PluginFaultTracker keeps referentially stable suspendedIds snapshots for useSyncExternalStore', () => {
    const tracker = new PluginFaultTracker({ threshold: 2 });
    const s0 = tracker.suspendedIds();
    expect(s0).toEqual([]);
    tracker.recordError('p1', new Error('e1'));
    expect(tracker.suspendedIds()).toBe(s0);
    tracker.recordError('p1', new Error('e2'));
    const s1 = tracker.suspendedIds();
    expect(s1).toEqual(['p1']);
    expect(tracker.suspendedIds()).toBe(s1);
    tracker.resume('p1');
    expect(tracker.suspendedIds()).toEqual([]);
  });
});

describe('registry, lazyPlugin, overlays & PluginBoundary integration', () => {
  let domHost: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    fakeSettingsApi();
    resetPluginHost();
    useSettings.setState({ values: {} });
    domHost = document.createElement('div');
    document.body.append(domHost);
    root = createRoot(domHost);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    act(() => root.unmount());
    domHost.remove();
    resetPluginHost();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('excludes suspended plugins from active panels, overlays, commands, messages, headerActions, and paneView until resumed', async () => {
    const cmdRun = vi.fn();
    const onMsg = vi.fn();
    const HeaderBtn = () => createElement('button', { className: 'hdr-btn' }, 'H');
    const OverlayEl = () => createElement('div', { className: 'ov-el' }, 'O');

    const demo: PluginDef = {
      id: 'demo',
      title: 'plugins.gui.title',
      icon: Files,
      panels: [{ id: 'demo', title: 'plugins.gui.title', icon: Files, component: () => createElement('div') }],
      overlays: [{ id: 'demo.overlay', component: OverlayEl }],
      headerActions: [HeaderBtn],
      commands: { 'demo.act': { enabled: () => true, labelMany: 'menu.closeTabs', run: cmdRun } },
      paneViews: {
        v: {
          icon: Files,
          title: () => 'Demo View',
          path: () => '/a/b',
          directory: () => '/a',
          preview: () => true,
          menu: () => [{ label: 'item', run: () => {} }],
          component: () => createElement('div'),
        },
      },
      onMessage: onMsg,
    };

    definePlugins([demo]);
    expect(activePlugins().map((p) => p.id)).toEqual(['demo']);
    expect(activePanels().map((p) => p.id)).toEqual(['demo']);
    // Its name on several targets is passed on with it.
    expect(pluginCommand('demo.act')?.labelMany).toBe('menu.closeTabs');
    expect(paneView('demo', 'v').on).toBe(true);

    await act(async () => {
      root.render(
        createElement(
          'div',
          null,
          createElement(PaneHeader, { m: 'm', pane: 't1', leaf: { terminal: 't1' }, ws: 'w', focused: true, zoomed: false }),
          createElement(PluginOverlays),
        ),
      );
    });
    expect(domHost.querySelector('.hdr-btn')).not.toBeNull();
    expect(domHost.querySelector('.ov-el')).not.toBeNull();

    // Trip circuit breaker with 5 faults.
    await act(async () => {
      for (let i = 0; i < FAULT_THRESHOLD; i++) recordPluginError('demo', new Error(`fault-${i}`));
    });
    expect(isPluginSuspended('demo')).toBe(true);
    expect(activePlugins()).toEqual([]);
    expect(activePanels()).toEqual([]);
    expect(pluginCommand('demo.act')).toBeUndefined();
    expect(commandOfOffPlugin('demo.act')).toBe(true);
    expect(paneView('demo', 'v').on).toBe(false);
    expect(domHost.querySelector('.hdr-btn')).toBeNull();
    expect(domHost.querySelector('.ov-el')).toBeNull();

    pluginMessage('demo', 'm', { ignored: true });
    expect(onMsg).not.toHaveBeenCalled();

    // Resume restores all surfaces reactively.
    await act(async () => {
      await resumePlugin('demo');
    });
    expect(isPluginSuspended('demo')).toBe(false);
    expect(activePlugins().map((p) => p.id)).toEqual(['demo']);
    expect(activePanels().map((p) => p.id)).toEqual(['demo']);
    expect(domHost.querySelector('.hdr-btn')).not.toBeNull();
    expect(domHost.querySelector('.ov-el')).not.toBeNull();

    pluginMessage('demo', 'm', { delivered: true });
    expect(onMsg).toHaveBeenCalledWith('m', { delivered: true });
  });

  it('wraps paneView accessors and onMessage with safeInvoke and trips circuit breaker on repeated throws', () => {
    const crashing: PluginDef = {
      id: 'crasher',
      title: 'plugins.gui.title',
      icon: Files,
      paneViews: {
        bad: {
          icon: Files,
          iconFor: () => {
            throw new Error('icon boom');
          },
          title: () => {
            throw new Error('title boom');
          },
          path: () => {
            throw new Error('path boom');
          },
          directory: () => {
            throw new Error('dir boom');
          },
          preview: () => {
            throw new Error('preview boom');
          },
          menu: () => {
            throw new Error('menu boom');
          },
          component: () => createElement('div'),
        },
      },
      onMessage: () => {
        throw new Error('msg boom');
      },
    };
    definePlugins([crashing]);
    const v = { id: '1', plugin: 'crasher', kind: 'bad' };
    const { def } = paneView('crasher', 'bad');
    expect(def).toBeDefined();
    expect(describeView('m', v)).toMatchObject({ title: 'crasher', path: undefined, directory: undefined, preview: false });
    // That already produced 4 faults (title, path, directory, preview).
    expect(isPluginSuspended('crasher')).toBe(false);
    // 5th fault from menu() trips the circuit breaker!
    expect(def!.menu!('m', v)).toEqual([]);
    expect(isPluginSuspended('crasher')).toBe(true);
    // Subsequent safeInvoke / iconFor / message are suppressed cleanly.
    expect(def!.iconFor!('m', v)).toBeUndefined();
    expect(() => pluginMessage('crasher', 'm', {})).not.toThrow();
  });

  it('discards a cancelled overlay load and mounts only the next activation', async () => {
    let release!: (value: PluginDef) => void;
    const pending = new Promise<PluginDef>((done) => {
      release = done;
    });
    const base = { id: 'delayed', title: 'plugins.gui.title' as const, icon: Files };
    const loaded = (text: string): PluginDef => ({
      ...base,
      overlays: [{ id: 'dialog', component: () => createElement('span', null, text) }],
    });
    const load = vi.fn().mockReturnValueOnce(pending).mockResolvedValue(loaded('current'));
    const stub = lazyPlugin({ ...base, overlays: [{ id: 'dialog' }] }, load);
    definePlugins([stub]);
    await act(async () => root.render(createElement(PluginOverlays)));
    expect(load).toHaveBeenCalledTimes(1);
    await act(async () => setSettingVal('plugins.delayed.enabled', false));
    await act(async () => setSettingVal('plugins.delayed.enabled', true));
    expect(domHost.textContent).toBe('current');
    await act(async () => release(loaded('retired')));
    expect(domHost.textContent).toBe('current');
    expect(load).toHaveBeenCalledTimes(2);
    expect(pluginHost.faults.lastError('delayed')).toBeUndefined();
  });

  it('lazyPlugin supports declarative activationEvents, overlays, and safeInvoke-wrapped callbacks', async () => {
    const Tok = pluginService<string>('lazydemo', 'demo');
    const OverlayBody = () => createElement('div', { className: 'lazy-overlay-body' }, 'mounted');
    const activated = vi.fn();

    const realPlugin: PluginDef = {
      id: 'lazydemo',
      title: 'plugins.gui.title',
      icon: Files,
      overlays: [{ id: 'lazydemo.modal', component: OverlayBody }],
      activate(ctx) {
        activated();
        ctx.services.provide(Tok, 'provided-by-lazy');
      },
      paneViews: {
        doc: {
          icon: Files,
          title: () => {
            throw new Error('real title throw');
          },
          component: () => createElement('div'),
        },
      },
    };

    const stub = lazyPlugin(
      {
        id: 'lazydemo',
        title: 'plugins.gui.title',
        icon: Files,
        activationEvents: ['onStartupFinished', `onService:${Tok.id}`],
        overlays: [{ id: 'lazydemo.modal' }],
        paneViews: {
          doc: {
            icon: Files,
            title: () => {
              throw new Error('stub title throw');
            },
          },
        },
      },
      async () => realPlugin,
    );

    definePlugins([stub]);

    // Stub callback error is isolated via safeInvoke.
    expect(stub.paneViews!.doc.title('m', { id: 'd1', plugin: 'lazydemo', kind: 'doc' })).toBe('lazydemo');

    // Declarative activation event loads the lazy plugin and runs activate(ctx).
    await activateByEvent('onStartupFinished');
    expect(activated).toHaveBeenCalledTimes(1);
    expect(serviceRegistry.peek(Tok)).toBe('provided-by-lazy');

    // Rendering PluginOverlays mounts the real overlay component.
    await act(async () => {
      root.render(createElement(PluginOverlays));
    });
    expect(domHost.querySelector('.lazy-overlay-body')?.textContent).toBe('mounted');

    // Disabling via setting cleanly deactivates the plugin and unregisters its service.
    setSettingVal('plugins.lazydemo.enabled', false);
    expect(pluginHost.getState('lazydemo')).toBe('deactivated');
    expect(serviceRegistry.peek(Tok)).toBeUndefined();
  });

  it('PluginBoundary and PluginSettingsBoundary report faults, show suspended recovery UI, and resume cleanly', async () => {
    let shouldCrash = true;
    const CrashingView = () => {
      if (shouldCrash) throw new Error('render boom');
      return createElement('div', { className: 'recovered-view' }, 'ok');
    };

    definePlugins([
      {
        id: 'buggy',
        title: 'plugins.gui.title',
        icon: Files,
      },
    ]);

    function SuspendedTracker() {
      const ids = useSuspendedPlugins();
      return createElement('span', { className: 'suspended-list' }, ids.join(','));
    }

    await act(async () => {
      root.render(
        createElement(
          'div',
          null,
          createElement(SuspendedTracker),
          createElement(PluginSettingsBoundary, { plugin: 'Buggy', pluginId: 'buggy', resetKey: 'k1' }, createElement(CrashingView)),
        ),
      );
    });

    // First 4 crashes show standard retry UI, not yet suspended.
    for (let i = 1; i < FAULT_THRESHOLD; i++) {
      expect(isPluginSuspended('buggy')).toBe(false);
      expect(domHost.querySelector('[data-plugin-suspended]')).toBeNull();
      const btn = domHost.querySelector<HTMLButtonElement>('.plugin-error button')!;
      await act(async () => btn.click());
    }

    // 5th crash trips the circuit breaker and enters suspended recovery mode.
    expect(isPluginSuspended('buggy')).toBe(true);
    expect(domHost.querySelector('.suspended-list')?.textContent).toBe('buggy');
    const suspendedBanner = domHost.querySelector('[data-plugin-suspended="buggy"]')!;
    expect(suspendedBanner).not.toBeNull();
    expect(suspendedBanner.textContent).toContain(t('plugins.crashed', { plugin: 'Buggy', error: 'render boom' }));

    // Fixing the component and clicking Resume clears suspension and recovers rendering.
    shouldCrash = false;
    const resumeBtn = suspendedBanner.querySelector<HTMLButtonElement>('button')!;
    await act(async () => resumeBtn.click());
    expect(isPluginSuspended('buggy')).toBe(false);
    expect(domHost.querySelector('.suspended-list')?.textContent).toBe('');
    expect(domHost.querySelector('.recovered-view')?.textContent).toBe('ok');

    // Compact PluginBoundary also recovers from external suspension cleanly.
    await act(async () => {
      root.render(createElement(PluginBoundary, { plugin: 'Buggy', pluginId: 'buggy', compact: true }, createElement(CrashingView)));
    });
    expect(domHost.querySelector('.recovered-view')).not.toBeNull();
    await act(async () => {
      for (let i = 0; i < FAULT_THRESHOLD; i++)
        safeInvoke('buggy', 'bg', () => {
          throw new Error('bg boom');
        });
    });
    const compactBtn = domHost.querySelector<HTMLButtonElement>('button[data-plugin-suspended="buggy"]')!;
    expect(compactBtn).not.toBeNull();
    expect(compactBtn.getAttribute('aria-label')).toContain('bg boom');
    await act(async () => compactBtn.click());
    expect(isPluginSuspended('buggy')).toBe(false);
    expect(domHost.querySelector('.recovered-view')).not.toBeNull();
  });

  it('shares the activation with synchronous state observers and releases waiters on cancellation', async () => {
    const host = createPluginHost({ services: createServiceRegistry() });
    let release!: () => void;
    const pending = new Promise<void>((r) => {
      release = r;
    });
    const load = vi.fn(async () => {
      await pending;
      return {};
    });
    host.register({ id: 'pending', load });
    let observer: Promise<boolean> | undefined;
    const off = host.subscribeState(() => {
      if (host.getState('pending') !== 'activating') return;
      off();
      observer = host.activate('pending');
    });
    const first = host.activate('pending');
    expect(load).toHaveBeenCalledTimes(1);
    host.deactivate('pending');
    try {
      await expect(Promise.all([first, observer])).resolves.toEqual([false, false]);
    } finally {
      release();
    }
  });

  it.each(['unregister', 'replace', 'reset'] as const)(
    'cannot reactivate a retiring entry from a cleanup callback during %s',
    async (mode) => {
      const host = createPluginHost({ services: createServiceRegistry() });
      const live = new Set<AbortSignal>();
      let attempt: Promise<boolean> | undefined;
      host.register({
        id: 'retiring',
        activate(ctx) {
          live.add(ctx.signal);
          ctx.onDeactivate(() => {
            live.delete(ctx.signal);
            attempt = host.activate('retiring');
          });
        },
      });
      await host.activate('retiring');
      if (mode === 'unregister') host.unregister('retiring');
      else if (mode === 'replace') host.register({ id: 'retiring' });
      else host.reset();
      expect(await attempt).toBe(false);
      expect(live.size).toBe(0);
      expect(host.getState('retiring')).toBe(mode === 'replace' ? 'registered' : undefined);
    },
  );

  it('reset also prevents cleanup from activating an unseen replacement', async () => {
    const host = createPluginHost({ services: createServiceRegistry() });
    const run = vi.fn();
    host.register({
      id: 'old',
      activate(ctx) {
        ctx.onDeactivate(() => {
          host.register({ id: 'new', activate: run });
          void host.activate('new');
        });
      },
    });
    await host.activate('old');
    host.reset();
    expect(run).not.toHaveBeenCalled();
    expect(host.getState('new')).toBeUndefined();
    host.register({ id: 'new', activate: run });
    expect(await host.activate('new')).toBe(true);
    expect(run).toHaveBeenCalledOnce();
  });

  it('does not deliver the remainder of a startup event to a same-name replacement', async () => {
    const host = createPluginHost({ services: createServiceRegistry() });
    const run = vi.fn();
    host.register({
      id: 'early',
      activationEvents: ['onStartupFinished'],
      activate() {
        host.register({ id: 'later', activationEvents: ['onService:next'], activate: run });
      },
    });
    host.register({ id: 'later', activationEvents: ['onStartupFinished'] });
    await host.activateByEvent('onStartupFinished');
    expect(run).not.toHaveBeenCalled();
    await host.activateByEvent('onService:next');
    expect(run).toHaveBeenCalledOnce();
  });

  it('a failing callback cannot suspend a replacement installed synchronously', () => {
    const host = createPluginHost({ services: createServiceRegistry(), threshold: 1 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      host.register({ id: 'owner' });
      host.safeInvoke('owner', 'run', () => {
        host.register({ id: 'owner' });
        throw Error('old callback');
      });
      expect(host.getState('owner')).toBe('registered');
      expect(host.faults.lastError('owner')).toBeUndefined();
    } finally {
      warn.mockRestore();
    }
  });

  it('keeps a replacement registered from an old cleanup hook', async () => {
    const host = createPluginHost({ services: createServiceRegistry() });
    const next = vi.fn();
    host.register({
      id: 'replace',
      activate(ctx) {
        ctx.onDeactivate(() => host.register({ id: 'replace', activate: next }));
      },
    });
    await host.activate('replace');
    host.unregister('replace');
    expect(await host.activate('replace')).toBe(true);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('ignores a superseded activation (unregister %s)', async (remove) => {
    const host = createPluginHost({ services: createServiceRegistry(), isEnabled: () => true });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const old = vi.fn(),
      current = vi.fn();
    host.register({
      id: 'same',
      load: async () => {
        await gate;
        return { activate: old };
      },
    });
    const pending = host.activate('same');
    if (remove) host.unregister('same');
    host.register({ id: 'same', activate: current });
    release();
    expect(await pending).toBe(false);
    expect(await host.activate('same')).toBe(true);
    expect(old).not.toHaveBeenCalled();
    expect(current).toHaveBeenCalledOnce();
  });

  it('carries the first service request through a plugin import and its own lazy loader', async () => {
    const reg = createServiceRegistry();
    const host = createPluginHost({ services: reg });
    const token = pluginService<string>('nested', 'load');
    let release!: () => void;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    let started!: () => void;
    const loading = new Promise<void>((done) => {
      started = done;
    });
    const load = vi.fn(async (ctx: PluginContext) => {
      started();
      await gate;
      ctx.services.provide(token, 'ready');
    });
    host.register({
      id: 'nested',
      activationEvents: [`onService:${token.id}`],
      load: async () => ({
        activate(ctx) {
          ctx.services.onServiceRequest(token, () => load(ctx));
        },
      }),
    });
    const a = reg.resolve(token);
    const b = reg.resolve(token);
    await loading;
    expect(load).toHaveBeenCalledTimes(1);
    expect(reg.resources().waiting).toBe(2);
    release();
    expect(await Promise.all([a, b])).toEqual(['ready', 'ready']);
    expect(reg.resources()).toMatchObject({ pending: 0, waiting: 0 });
    host.deactivate('nested');
    expect(reg.resources().hooks).toBe(0);
  });

  it('resolve() awaits concurrent lazy onService activation and returns undefined when disabled', async () => {
    const reg = createServiceRegistry();
    const host = createPluginHost({ services: reg, isEnabled: (id) => id === 'enabled-svc' });
    const EnabledTok = pluginService<string>('enabled-svc', 'demo');
    const DisabledTok = pluginService<string>('disabled-svc', 'demo');

    let loads = 0;
    host.register({
      id: 'enabled-svc',
      activationEvents: [`onService:${EnabledTok.id}`],
      load: async () => {
        loads++;
        await Promise.resolve();
        return {
          activate(ctx) {
            ctx.services.provide(EnabledTok, 'ready-value');
          },
        };
      },
    });
    host.register({
      id: 'disabled-svc',
      activationEvents: [`onService:${DisabledTok.id}`],
      load: async () => ({
        activate(ctx) {
          ctx.services.provide(DisabledTok, 'never');
        },
      }),
    });

    // Concurrent resolve() calls coalesce onto a single lazy activation.
    const [a, b] = await Promise.all([reg.resolve(EnabledTok), reg.resolve(EnabledTok)]);
    expect(a).toBe('ready-value');
    expect(b).toBe('ready-value');
    expect(loads).toBe(1);

    // Disabled or absent service resolves immediately to undefined without hanging.
    expect(reg.get(DisabledTok)).toBeUndefined();
    expect(await reg.resolve(DisabledTok)).toBeUndefined();
    expect(reg.peek(DisabledTok)).toBeUndefined();
    expect(await reg.resolve(pluginService<string>('demo', 'missing'))).toBeUndefined();
  });
});
