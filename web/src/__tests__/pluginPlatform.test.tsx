// @vitest-environment jsdom
//
// Tier-1 Plugin Platform tests: disposables, typed ServiceRegistry & lazy
// onService activation, canonical contracts, manifest capabilities, PluginHost
// lifecycle & sliding-window error circuit breaker, registry/lazy safeInvoke
// isolation, first-class overlays, and PluginBoundary / PluginSettingsBoundary
// suspension recovery.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Files } from 'lucide-react';
import { create } from 'zustand';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {} } }));

import { t } from '../i18n';
import { useSettings } from '../settings';
import { PluginBoundary } from '../components/PluginBoundary';
import {
  ChatImportService,
  combineDisposables,
  createPluginHost,
  createPluginManifest,
  createServiceRegistry,
  createServiceToken,
  DatabasesService,
  DisposableStore,
  FAULT_THRESHOLD,
  FAULT_WINDOW_MS,
  FileDecorationsService,
  FileExplorerService,
  GitAiHooksService,
  GitRepoService,
  hasCapability,
  isPluginSuspended,
  PluginCapabilityError,
  PluginFaultTracker,
  pluginHost,
  QuickDiffService,
  recordPluginError,
  resetPluginHost,
  resumePlugin,
  safeInvoke,
  serviceRegistry,
  toDisposable,
  useService,
  useSuspendedPlugins,
  type FileDecorationsApi,
  type PluginContext,
} from '../plugins/platform';
import { activateByEvent, PluginHost } from '../plugins/platform/host';
import {
  activeOverlays,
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
} from '../plugins/registry';
import { PaneHeader } from '../components/PaneHeader';
import { lazyPlugin } from '../plugins/lazy';
import type { PluginDef } from '../plugins/api';
import { fakeSettingsApi } from './fakeSettings';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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
    const Tok = createServiceToken<{ name: string }>('demo.service');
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
    const Tok = createServiceToken<{ ok: boolean }>('lazy.svc');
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

  it('useService subscribes reactively and triggers onServiceRequest on mount', async () => {
    const reg = createServiceRegistry();
    const Tok = createServiceToken<{ label: string }>('react.svc');
    const activator = vi.fn(() => {
      queueMicrotask(() => {
        reg.provide(Tok, { label: 'loaded' });
      });
    });
    reg.onServiceRequest(Tok, activator);

    function Consumer() {
      const svc = useService(Tok, reg);
      return createElement('div', { className: 'svc-out' }, svc ? svc.label : 'none');
    }

    await act(async () => {
      root.render(createElement(Consumer));
    });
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

  it('exports all 7 canonical service tokens with unique ids and Zustand-compatible store contracts', () => {
    const tokens = [
      FileDecorationsService,
      QuickDiffService,
      FileExplorerService,
      GitRepoService,
      GitAiHooksService,
      DatabasesService,
      ChatImportService,
    ];
    const ids = tokens.map((tok) => tok.id);
    expect(new Set(ids).size).toBe(7);
    expect(ids.every((id) => id.length > 0)).toBe(true);

    // Verify Zustand stores assign cleanly to ReadonlyServiceStore contract fields.
    const shownDirs = create<{ m?: string; dirs: readonly string[] }>(() => ({ dirs: [] }));
    const decVersion = create<{ v: number }>(() => ({ v: 0 }));
    const reg = createServiceRegistry();
    const impl: FileDecorationsApi = {
      registerProvider: () => () => {},
      refresh: () => {},
      onExplorerRefresh: () => () => {},
      setTreeNote: () => {},
      useShownDirs: shownDirs,
      useDecorationVersion: decVersion,
      isExcluded: () => false,
    };
    const d = reg.provide(FileDecorationsService, impl);
    expect(reg.get(FileDecorationsService)).toBe(impl);
    d.dispose();
  });
});

describe('PluginManifest, capabilities & PluginHost lifecycle', () => {
  it('defaults trusted plugins to all capabilities and sandboxed plugins to fail-closed', () => {
    const trusted = createPluginManifest({ id: 'alpha', activationEvents: ['onStartupFinished'] });
    expect(trusted.trustTier).toBe('trusted');
    expect(hasCapability(trusted, 'services:provide')).toBe(true);
    expect(hasCapability(trusted, 'services:consume')).toBe(true);

    const sandboxed = createPluginManifest({ id: 'beta', trustTier: 'sandboxed' });
    expect(sandboxed.trustTier).toBe('sandboxed');
    expect(sandboxed.capabilities).toEqual([]);
    expect(hasCapability(sandboxed, 'services:provide')).toBe(false);

    // Manifest is JSON-serializable for future worker/iframe hosts.
    expect(JSON.parse(JSON.stringify(trusted))).toEqual({
      id: 'alpha',
      trustTier: 'trusted',
      activationEvents: ['onStartupFinished'],
      capabilities: [...trusted.capabilities],
    });
  });

  it('enforces declared capabilities on PluginContext.services and cleans up on deactivate', async () => {
    const reg = createServiceRegistry();
    const host = createPluginHost({ services: reg });
    const Tok = createServiceToken<string>('cap.svc');

    // Consumer-only plugin cannot provide services.
    let capErr: unknown;
    host.register({
      id: 'readonly',
      capabilities: ['services:consume'],
      activate(ctx) {
        try {
          ctx.services.provide(Tok, 'nope');
        } catch (e) {
          capErr = e;
        }
      },
    });
    expect(await host.activate('readonly')).toBe(true);
    expect(capErr).toBeInstanceOf(PluginCapabilityError);

    // Provider plugin registers service and cleans up automatically on deactivate.
    let capturedCtx!: PluginContext;
    const deactivated = vi.fn();
    const hookDeactivate = vi.fn();
    host.register({
      id: 'provider',
      capabilities: ['services:provide'],
      activationEvents: ['onService:cap.svc'],
      activate(ctx) {
        capturedCtx = ctx;
        ctx.services.provide(Tok, 'hello');
        ctx.onDeactivate(deactivated);
      },
      deactivate: hookDeactivate,
    });

    // Requesting the service lazily triggers onService:cap.svc activation!
    expect(reg.get(Tok)).toBe('hello');
    await vi.waitFor(() => expect(host.getState('provider')).toBe('active'));
    expect(capturedCtx.signal.aborted).toBe(false);

    // Async lazy provider also activates on demand via onService:<id>.
    const AsyncTok = createServiceToken<string>('cap.async');
    host.register({
      id: 'asyncprov',
      capabilities: ['services:provide'],
      activationEvents: ['onService:cap.async'],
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
    const Tok = createServiceToken<number>('cb.svc');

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
    expect(host.faults.errorCount('flaky')).toBe(0);

    // 5 errors within 10s trip the circuit breaker.
    for (let i = 0; i < FAULT_THRESHOLD; i++) {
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
    expect(host.faults.errorCount('flaky')).toBe(0);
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
    expect(activeOverlays().map((o) => o.overlay.id)).toEqual(['demo.overlay']);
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
    expect(activeOverlays()).toEqual([]);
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
    expect(activeOverlays().map((o) => o.overlay.id)).toEqual(['demo.overlay']);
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

  it('lazyPlugin supports declarative activationEvents, overlays, and safeInvoke-wrapped callbacks', async () => {
    const Tok = createServiceToken<string>('lazy.demo');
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
        activationEvents: ['onStartupFinished', 'onService:lazy.demo'],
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
    expect(activeOverlays().map((o) => o.overlay.id)).toEqual(['lazydemo.modal']);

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

  it('resolve() awaits concurrent lazy onService activation, returns undefined when disabled, and GitAiHooksService is platform-hosted', async () => {
    const reg = createServiceRegistry();
    const host = createPluginHost({ services: reg, isEnabled: (id) => id === 'enabled-svc' });
    const EnabledTok = createServiceToken<string>('demo.enabled');
    const DisabledTok = createServiceToken<string>('demo.disabled');

    let loads = 0;
    host.register({
      id: 'enabled-svc',
      activationEvents: ['onService:demo.enabled'],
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
      activationEvents: ['onService:demo.disabled'],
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
    expect(await reg.resolve(DisabledTok)).toBeUndefined();
    expect(await reg.resolve(createServiceToken<string>('demo.missing'))).toBeUndefined();

    // GitAiHooksService is pre-provided by platform without loading Git.
    const hooks = serviceRegistry.peek(GitAiHooksService);
    expect(hooks).toBeDefined();
    hooks!.requestDiffJump({ machine: 'm', repo: '/r', path: 'a.ts', mode: 'worktree', startLine: 7 });
    expect(hooks!.consumeDiffJump({ machine: 'm', repo: '/r', path: 'a.ts', mode: 'worktree' })?.startLine).toBe(7);
    expect(hooks!.consumeDiffJump({ machine: 'm', repo: '/r', path: 'a.ts', mode: 'worktree' })).toBeUndefined();
  });
});
