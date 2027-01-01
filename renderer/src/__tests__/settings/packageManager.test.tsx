// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTestRoot } from '@test/teardown';
import { resetTasks, tasks } from '@workspace/ui/tasks';
import { packageRoutes, type PackagePreview, type PackageSnapshot, type PluginSource } from '@workspace/hub-contract/plugins';
import { useHubPlugins } from '../../core/hubPlugins';
import { useSettings } from '../../core/settings';
import { t } from '../../i18n';
import { useAccess } from '../../platform/access';
import { useStore } from '../../state/store';
import { PackageSources } from '../../components/settings/PackageSources';
import { PackageReview } from '../../components/settings/PackageReview';
import { PluginsPage } from '../../components/settings/PluginsPage';
import { resetPackageWork, usePackageManager, type PackageManager } from '../../components/settings/packageManager';

const DIGEST = 'a'.repeat(64);
const SIGNER = 'b'.repeat(64);

function makeSnapshot(overrides: Partial<PackageSnapshot> = {}): PackageSnapshot {
  return {
    hubId: 'hub-1',
    bootId: 'boot-1',
    catalogRevision: 1,
    canChange: true,
    headless: false,
    hostAPI: '1.0.0',
    plugins: [],
    processes: [],
    nodes: [],
    ...overrides,
  };
}

function makePreview(overrides: Partial<PackagePreview> = {}): PackagePreview {
  return {
    id: 'sample',
    version: '1.0.0',
    digest: DIGEST,
    signer: SIGNER,
    entries: ['hub'],
    ...overrides,
  };
}

function makeSources(): PluginSource[] {
  return [
    {
      id: 'builtin',
      kind: 'directory',
      location: '/opt/plugins',
      unavailable: false,
      rejected: [],
      packages: [
        {
          ...makePreview(),
          source: 'builtin',
          defaultInstall: false,
        },
      ],
    },
  ];
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

describe('packageManager workOwner persistence', () => {
  const ui = withTestRoot();
  const initialAccess = useAccess.getState();
  const initialHubPlugins = useHubPlugins.getState();

  beforeEach(() => {
    resetPackageWork();
    resetTasks();
    useAccess.setState(initialAccess, true);
    useStore.setState({ connected: true, toasts: [] });
    useSettings.setState({ loaded: true, defs: [], sections: [], values: {}, problems: [] } as never);
    useHubPlugins.setState({
      document: {
        hubId: 'hub-1',
        bootId: 'boot-1',
        revision: 1,
        catalogRevision: 1,
        capabilities: [],
        generation: 1,
        hubRestartRequired: false,
        plugins: [],
      },
      local: undefined,
    });
  });

  afterEach(async () => {
    await act(async () => {
      ui.unmount();
    });
    resetPackageWork();
    resetTasks();
    useAccess.setState(initialAccess, true);
    useHubPlugins.setState(initialHubPlugins, true);
    useStore.setState({ toasts: [] });
    vi.unstubAllGlobals();
  });

  it('offers the same version again after an unavailable ZIP leaves storage without a catalog revision', async () => {
    const installed = { ...makePreview({ digest: 'd'.repeat(64) }), applied: false, shipped: false, state: 'unavailable' as const };
    let present = true;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url === packageRoutes.workspace + '/sources') {
        const sources = makeSources();
        if (present) sources[0]!.packages[0]!.blocked = 'version';
        return Response.json(sources);
      }
      if (url !== packageRoutes.workspace) return new Response(null, { status: 404 });
      if (init?.method === 'POST') {
        present = false;
        return Response.json({ ok: true });
      }
      return Response.json(makeSnapshot({ plugins: present ? [installed] : [] }));
    });
    let manager!: PackageManager;
    function Harness() {
      manager = usePackageManager('workspace');
      return createElement(PackageSources, { manager, query: '', remote: false });
    }
    await ui.renderAsync(createElement(Harness));
    await flush();
    const row = () => ui.host.querySelector('[data-source-package="sample"]');
    expect(row()?.textContent).toContain(t('plugins.sources.noUpdate'));
    act(() => manager.uninstall(installed));
    await act(async () => manager.confirm());
    await flush();
    expect(manager.data?.snapshot.plugins).toEqual([]);
    expect(row()?.querySelector('[data-source-install]')?.textContent).toContain(t('plugins.pack.install'));
  });

  it('reviews an authorized registry key change once and submits the exact approved digest', async () => {
    const old = makePreview({ digest: 'c'.repeat(64), signer: 'd'.repeat(64), version: '0.9.0' });
    const snapshot = makeSnapshot({ plugins: [{ ...old, source: 'registry', applied: true, shipped: false, state: 'active' }] });
    let approval;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url !== packageRoutes.workspace) return new Response(null, { status: 404 });
      if (init?.method !== 'POST') return Response.json(snapshot);
      approval = JSON.parse(new Headers(init.headers).get('X-Plugin-Review')!);
      return Response.json({ ok: true });
    });
    let manager!: PackageManager;
    function Harness() {
      manager = usePackageManager('workspace');
      return createElement(PackageReview, { manager, remote: true });
    }
    await ui.renderAsync(createElement(Harness));
    await flush();
    await act(async () => manager.inspect({ pack: { ...makePreview(), source: 'registry', defaultInstall: false }, location: 'registry' }));
    const dialog = document.querySelector('[data-package-review="update"]');
    expect(dialog?.textContent).toContain(t('plugins.pack.official'));
    expect(dialog?.textContent).not.toContain(SIGNER);
    await act(async () => manager.confirm());
    expect(approval).toMatchObject({ action: 'update', source: 'registry', digest: DIGEST, approval: DIGEST, previous: old.digest });
    expect(approval).not.toHaveProperty('unsigned');
  });

  it('keeps ZIP upload/install running across Settings unmount, moves task to background, and delivers completion toast', async () => {
    const postGate = deferred<Response>();
    let postSignal: AbortSignal | undefined;
    let inventoryReads = 0;

    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url === packageRoutes.workspace && (!init?.method || init.method === 'GET')) {
        inventoryReads++;
        return Response.json(makeSnapshot());
      }
      if (url === packageRoutes.inspect && init?.method === 'POST') {
        return Response.json(makePreview());
      }
      if (url === packageRoutes.workspace && init?.method === 'POST') {
        postSignal = init.signal ?? undefined;
        return postGate.promise;
      }
      return new Response('not found', { status: 404 });
    });

    let mgr!: PackageManager;
    function Harness() {
      mgr = usePackageManager('workspace');
      return createElement('div', { 'data-step': mgr.operation.step, 'data-busy': String(mgr.busy) });
    }

    await ui.renderAsync(createElement(Harness));
    await flush();
    expect(inventoryReads).toBeGreaterThanOrEqual(1);

    // Pick & inspect a ZIP file.
    act(() => mgr.pick());
    const zip = new File([new Uint8Array([1, 2, 3, 4])], 'sample.zip', { type: 'application/zip' });
    await act(async () => {
      await mgr.inspect(zip);
    });
    expect(mgr.operation.step).toBe('review');

    // Start confirm() upload/install.
    let confirmPromise!: Promise<void>;
    await act(async () => {
      confirmPromise = mgr.confirm();
      await Promise.resolve();
    });
    expect(postSignal?.aborted).toBe(false);
    expect(tasks()).toHaveLength(1);
    expect(tasks()[0]!.background).toBe(false);

    // Leave Settings (unmount) while upload is still in flight.
    await act(async () => {
      ui.unmount();
    });
    expect(postSignal?.aborted).toBe(false);
    expect(tasks()).toHaveLength(1);
    expect(tasks()[0]!.background).toBe(true);

    // Server commits while unmounted -> toast MUST fire and task completes.
    await act(async () => {
      postGate.resolve(Response.json({ ok: true }));
      await confirmPromise;
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(tasks()).toHaveLength(0);
    expect(useStore.getState().toasts).toContainEqual(expect.objectContaining({ msg: t('plugins.pack.done', { id: 'sample' }) }));

    // Remounting shows idle state and triggers a fresh inventory read.
    const beforeRemount = inventoryReads;
    await ui.renderAsync(createElement(Harness));
    await flush();
    expect(inventoryReads).toBeGreaterThan(beforeRemount);
    expect(mgr.operation.step).toBe('idle');
  });

  it('toasts upload failures when PluginsPage is unmounted and retains failure state on remount', async () => {
    const postGate = deferred<Response>();
    let postSignal: AbortSignal | undefined;

    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url === packageRoutes.workspace && (!init?.method || init.method === 'GET')) {
        return Response.json(makeSnapshot());
      }
      if (url === packageRoutes.inspect && init?.method === 'POST') {
        return Response.json(makePreview());
      }
      if (url === packageRoutes.workspace && init?.method === 'POST') {
        postSignal = init.signal ?? undefined;
        return postGate.promise;
      }
      return new Response('not found', { status: 404 });
    });

    await ui.renderAsync(createElement(PluginsPage));
    await flush();

    // Trigger ZIP pick + inspect via the hidden file input on PluginsPage.
    const installBtn = ui.host.querySelector<HTMLButtonElement>('[data-plugin-install]')!;
    await act(async () => installBtn.click());
    const input = ui.host.querySelector<HTMLInputElement>('[data-plugin-zip]')!;
    const zip = new File([new Uint8Array([9, 8, 7])], 'sample.zip', { type: 'application/zip' });
    Object.defineProperty(input, 'files', { value: [zip], configurable: true });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(document.querySelector('[data-package-review="install"]')).not.toBeNull();

    // Confirm install, then immediately leave PluginsPage before POST finishes.
    const confirmBtn = document.querySelector<HTMLButtonElement>('[data-package-review="install"] button.primary')!;
    await act(async () => {
      confirmBtn.click();
      await Promise.resolve();
    });
    expect(postSignal?.aborted).toBe(false);

    await act(async () => {
      ui.unmount();
    });
    expect(postSignal?.aborted).toBe(false);

    // Server rejects install while unmounted -> global error toast fires.
    await act(async () => {
      postGate.resolve(Response.json({ error: 'activation' }, { status: 400 }));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(useStore.getState().toasts).toContainEqual(expect.objectContaining({ msg: t('plugins.pack.error.activation'), kind: 'error' }));

    // Remounting PluginsPage displays the retained failure dialog until dismissed.
    await ui.renderAsync(createElement(PluginsPage));
    await flush();
    expect(document.querySelector('[data-package-error="activation"]')).not.toBeNull();
  });

  it('keeps sources() and inspect() alive across unmount and shows settled listing/review on remount', async () => {
    const sourcesGate = deferred<Response>();
    const inspectGate = deferred<Response>();
    let sourcesSignal: AbortSignal | undefined;
    let inspectSignal: AbortSignal | undefined;

    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url === packageRoutes.workspace && (!init?.method || init.method === 'GET')) {
        return Response.json(makeSnapshot());
      }
      if (url === packageRoutes.workspace + '/sources' && init?.method === 'POST') {
        sourcesSignal = init.signal ?? undefined;
        return sourcesGate.promise;
      }
      if (url === packageRoutes.inspect && init?.method === 'POST') {
        inspectSignal = init.signal ?? undefined;
        return inspectGate.promise;
      }
      return new Response('not found', { status: 404 });
    });

    let mgr!: PackageManager;
    function Harness() {
      mgr = usePackageManager('workspace');
      return createElement('div', null, mgr.operation.step);
    }

    await ui.renderAsync(createElement(Harness));
    await flush();

    let sourcesPromise!: Promise<boolean>;
    await act(async () => {
      sourcesPromise = mgr.sources();
      await Promise.resolve();
    });
    expect(sourcesSignal?.aborted).toBe(false);
    await act(async () => {
      ui.unmount();
    });
    expect(sourcesSignal?.aborted).toBe(false);

    await act(async () => {
      sourcesGate.resolve(Response.json(makeSources()));
      expect(await sourcesPromise).toBe(true);
    });

    await ui.renderAsync(createElement(Harness));
    await flush();
    expect(mgr.listing).toHaveLength(1);
    expect(mgr.listing![0]!.id).toBe('builtin');

    // Now test inspect() surviving unmount and retaining review on remount.
    act(() => mgr.pick());
    const zip = new File([new Uint8Array([1, 2])], 'sample.zip', { type: 'application/zip' });
    let inspectPromise!: Promise<void>;
    await act(async () => {
      inspectPromise = mgr.inspect(zip);
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(inspectSignal?.aborted).toBe(false);
    await act(async () => {
      ui.unmount();
    });
    expect(inspectSignal?.aborted).toBe(false);

    await act(async () => {
      inspectGate.resolve(Response.json(makePreview()));
      await inspectPromise;
    });

    await ui.renderAsync(createElement(Harness));
    await flush();
    expect(mgr.operation.step).toBe('review');
    if (mgr.operation.step === 'review') expect(mgr.operation.review.pack.id).toBe('sample');
  });
});
