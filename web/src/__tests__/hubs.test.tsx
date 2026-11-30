// @vitest-environment jsdom
//
// Tests for Desktop Remote Mode UI components & remote settings split:
// - <HubSwitcher /> lists local + paired hubs, flags unknown future address
//   kinds as "Update desktop app", switches hubs, toggles notifications,
//   removes hubs, and handles SSH pairing + P6 pending approval + stderr.
// - <RemoteDisconnectBanner /> shows Retry, Switch to Local, and SSH stderr
//   on disconnect, and clear states for revoked / upgrade_required / key_mismatch.
// - <PairedDevicesPage /> loads /api/devices + pending P6 pair requests,
//   revokes devices, approves/rejects pair requests, and gates on admin access.
// - web/src/settings.ts splits load/save between /api/ui/settings (local) and
//   /api/backend/settings (remote) when hostCaps().mode === 'remote'.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createDesktopHost, setHostForTest } from '../host';
import type { DesktopShell, HubListSnapshot, HubStatusEvent, PairSshResult } from '../host/contract';
import { HubSwitcher, PairedDevicesPage, RemoteDisconnectBanner } from '../components/hubs';
import { useAccess } from '../access';
import { applySettings, loadSettings, setSetting, useSettings } from '../settings';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeDesktopShellWithHubs(opts: {
  mode?: 'local' | 'remote';
  snapshot: HubListSnapshot;
  onSwitch?: (hubId: string) => Promise<boolean>;
  onReconnect?: (hubId: string) => Promise<boolean>;
  onRemove?: (hubId: string) => Promise<boolean>;
  onNotifications?: (hubId: string, enabled: boolean) => Promise<boolean>;
  onPairSsh?: (args: { target: string; instance?: string; name?: string; serverPubkey?: string }) => Promise<PairSshResult>;
}): { shell: DesktopShell; emitStatus: (ev: HubStatusEvent) => void } {
  let statusCb: ((ev: HubStatusEvent) => void) | undefined;
  const shell: DesktopShell = {
    mode: opts.mode ?? 'local',
    onCommand: () => () => {},
    pathForFile: () => '',
    setDisabledCommands: () => {},
    setUnsaved: () => {},
    onCloseRequest: () => () => {},
    answerClose: () => {},
    materials: [],
    notifications: {
      supported: async () => true,
      show: async () => true,
      close: () => {},
      setBadgeCount: () => {},
      onClick: () => () => {},
    },
    windows: {
      openTab: async () => true,
      focusMain: () => {},
      isOverMain: async () => false,
    },
    browser: {
      onOpen: () => () => {},
      onKeyUp: () => () => {},
      create: async () => ({ ok: true }),
      place: () => {},
    },
    profiles: {
      deletePartition: async () => true,
      sync: async () => ({ ok: true, profiles: [] }),
    },
    vscode: {
      open: async () => true,
      place: () => {},
      destroy: () => {},
      focus: () => {},
      reparent: async () => true,
      onFocus: () => () => {},
    },
    hubs: {
      list: async () => opts.snapshot,
      pairSsh: async (args) => (opts.onPairSsh ? opts.onPairSsh(args) : { ok: false, error: 'ssh_failed' }),
      remove: async (id) => (opts.onRemove ? opts.onRemove(id) : true),
      switchWindowHub: async (id) => (opts.onSwitch ? opts.onSwitch(id) : true),
      reconnect: async (id) => (opts.onReconnect ? opts.onReconnect(id) : true),
      setNotifications: async ({ hubId, enabled }) => (opts.onNotifications ? opts.onNotifications(hubId, enabled) : true),
      onStatus: (fn) => {
        statusCb = fn;
        return () => {
          if (statusCb === fn) statusCb = undefined;
        };
      },
    },
  };
  return { shell, emitStatus: (ev) => statusCb?.(ev) };
}

describe('hubs UI components & remote settings split', () => {
  let container: HTMLElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    setHostForTest(undefined);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('HubSwitcher lists paired hubs, flags unknown future kinds as Update desktop app, switches hubs, and handles SSH pairing', async () => {
    const switched: string[] = [];
    const snap: HubListSnapshot = {
      activeHubId: 'local',
      devicePubkey: 'aa'.repeat(32),
      hubs: [
        {
          id: 'lab',
          name: 'Lab Box',
          address: { kind: 'ssh', target: 'dev@lab' },
          pubkey: '11'.repeat(32),
          notifications: true,
          build: '2.0.0',
          apiVersion: 1,
          supportedAddress: true,
          state: 'connected',
        },
        {
          id: 'future',
          name: 'Future Relay',
          address: { kind: 'quic-v9', endpoint: 'quic://x' },
          pubkey: '22'.repeat(32),
          notifications: false,
          supportedAddress: false,
          state: 'unsupported_address',
        },
      ],
    };

    const pairCalls: unknown[] = [];
    const { shell } = makeDesktopShellWithHubs({
      mode: 'local',
      snapshot: snap,
      onSwitch: async (id) => {
        switched.push(id);
        return true;
      },
      onPairSsh: async (args) => {
        pairCalls.push(args);
        return { ok: false, error: 'ssh_failed', stderr: 'Permission denied (publickey).' };
      },
    });
    setHostForTest(createDesktopHost(shell));

    await act(async () => {
      root.render(createElement(HubSwitcher));
    });

    const trigger = container.querySelector('[data-testid="hub-switcher-trigger"]') as HTMLButtonElement;
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger.click();
    });

    const popover = container.querySelector('[data-testid="hub-switcher-popover"]');
    expect(popover).not.toBeNull();
    expect(popover!.textContent).toContain('Lab Box');
    expect(popover!.textContent).toContain('Future Relay');
    expect(popover!.textContent).toContain('Update desktop app');

    // Unsupported future hub switch button is disabled.
    const futureBtn = container.querySelector('[data-hub-id="future"] .hub-switcher-select') as HTMLButtonElement;
    expect(futureBtn.disabled).toBe(true);

    // Clicking supported hub triggers switchWindowHub.
    const labBtn = container.querySelector('[data-hub-id="lab"] .hub-switcher-select') as HTMLButtonElement;
    await act(async () => {
      labBtn.click();
    });
    expect(switched).toEqual(['lab']);

    // Reopen and test SSH pair error stderr display.
    await act(async () => {
      trigger.click();
    });
    const pairToggle = container.querySelector('[data-testid="hub-pair-toggle"]') as HTMLButtonElement;
    await act(async () => {
      pairToggle.click();
    });
    const targetInput = container.querySelector('#hub-pair-target') as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(targetInput, 'alice@gpu');
      targetInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const form = container.querySelector('[data-testid="hub-pair-form"]') as HTMLFormElement;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(pairCalls).toEqual([{ target: 'alice@gpu' }]);
    expect(container.querySelector('.hub-pair-stderr')?.textContent).toContain('Permission denied');
  });

  it('RemoteDisconnectBanner shows retry, switch-to-local, and ssh stderr on disconnect and hides when connected', async () => {
    const reconnected: string[] = [];
    const switched: string[] = [];
    const snap: HubListSnapshot = {
      activeHubId: 'lab',
      devicePubkey: 'aa'.repeat(32),
      hubs: [
        {
          id: 'lab',
          name: 'Lab Box',
          address: { kind: 'ssh', target: 'dev@lab' },
          pubkey: '11'.repeat(32),
          notifications: true,
          supportedAddress: true,
          state: 'disconnected',
          stderr: 'ssh: connect to host lab port 22: Connection refused',
        },
      ],
    };

    const { shell, emitStatus } = makeDesktopShellWithHubs({
      mode: 'remote',
      snapshot: snap,
      onReconnect: async (id) => {
        reconnected.push(id);
        return true;
      },
      onSwitch: async (id) => {
        switched.push(id);
        return true;
      },
    });
    setHostForTest(createDesktopHost(shell));

    await act(async () => {
      root.render(createElement(RemoteDisconnectBanner));
    });

    const banner = container.querySelector('[data-testid="remote-disconnect-banner"]');
    expect(banner).not.toBeNull();
    expect(banner!.getAttribute('data-hub-state')).toBe('disconnected');
    expect(container.querySelector('[data-testid="remote-banner-stderr"]')?.textContent).toContain('Connection refused');

    const retryBtn = container.querySelector('[data-testid="remote-banner-retry"]') as HTMLButtonElement;
    await act(async () => {
      retryBtn.click();
    });
    expect(reconnected).toEqual(['lab']);

    const localBtn = container.querySelector('[data-testid="remote-banner-switch-local"]') as HTMLButtonElement;
    await act(async () => {
      localBtn.click();
    });
    expect(switched).toEqual(['local']);

    // When status becomes connected, banner hides cleanly.
    await act(async () => {
      emitStatus({ hubId: 'lab', state: 'connected' });
    });
    expect(container.querySelector('[data-testid="remote-disconnect-banner"]')).toBeNull();
  });

  it('PairedDevicesPage lists paired devices, revokes devices, and approves pending P6 pair requests', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      calls.push(`${method} ${url}`);
      if (url === '/api/access/capabilities') {
        return Response.json({
          rev: 1,
          user: 'owner',
          client: 'desktop',
          deviceClass: 'desktop',
          level: 'admin',
          canAdmin: true,
          operations: {},
          machines: {},
          workspaces: {},
          plugins: {},
        });
      }
      if (url === '/api/devices' && method === 'GET') {
        return Response.json({
          hubId: 'hub-prod',
          pubkey: 'ab'.repeat(32),
          rev: 1,
          readOnly: false,
          maxDevices: 32,
          devices: [
            {
              id: 'dev-mac',
              pubkey: 'cd'.repeat(32),
              name: 'MacBook Pro',
              user: 'owner',
              deviceClass: 'desktop',
              createdAt: 1000,
              lastSeen: 2000,
            },
          ],
        });
      }
      if (url === '/api/devices/dev-mac' && method === 'DELETE') {
        return Response.json({ rev: 2, revoked: 'dev-mac', disconnected: 1 });
      }
      if (url === '/api/access' && method === 'GET') {
        return Response.json({
          rev: 1,
          readOnly: false,
          users: [{ id: 'alice', name: 'Alice', defaultLevel: 'operate', disabled: false, createdAt: 1, updatedAt: 1 }],
          grants: [],
          resourceTags: [],
          pendingPairRequests: [
            {
              id: 'req-1',
              pubkey: 'ef'.repeat(32),
              deviceName: 'Alice Laptop',
              deviceClass: 'desktop',
              createdAt: Date.now(),
              expiresAt: Date.now() + 3_600_000,
            },
          ],
          limits: { maxPendingPairRequests: 16, pairRequestTtlMs: 86_400_000 },
        });
      }
      if (url === '/api/access/pair-requests/req-1/approve' && method === 'POST') {
        return Response.json({ rev: 2, approved: { requestId: 'req-1', userId: 'alice' } });
      }
      return Response.json({ error: 'not_found' }, { status: 404 });
    });

    useAccess.setState({
      capabilities: {
        rev: 1,
        user: 'owner',
        client: 'desktop',
        deviceClass: 'desktop',
        level: 'admin',
        canAdmin: true,
        operations: {},
        machines: {},
        workspaces: {},
        plugins: {},
      },
    });

    await act(async () => {
      root.render(createElement(PairedDevicesPage, { visit: 1, viewOnly: false, section: () => null }));
    });

    expect(container.textContent).toContain('hub-prod');
    expect(container.textContent).toContain('MacBook Pro');
    expect(container.textContent).toContain('Alice Laptop');

    const revokeBtn = container.querySelector('[data-testid="revoke-device-dev-mac"]') as HTMLButtonElement;
    await act(async () => {
      revokeBtn.click();
    });
    expect(calls).toContain('DELETE /api/devices/dev-mac');

    const approveBtn = container.querySelector('[data-testid="approve-pair-req-1"]') as HTMLButtonElement;
    await act(async () => {
      approveBtn.click();
    });
    expect(calls).toContain('POST /api/access/pair-requests/req-1/approve');
  });

  it('settings.ts splits load and save between /api/ui/settings and /api/backend/settings in remote mode', async () => {
    const { shell } = makeDesktopShellWithHubs({
      mode: 'remote',
      snapshot: { activeHubId: 'lab', devicePubkey: 'aa'.repeat(32), hubs: [] },
    });
    setHostForTest(createDesktopHost(shell));

    const calls: Array<{ method: string; url: string; body?: string }> = [];
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? init.body : undefined;
      calls.push({ method, url, body });
      if (url === '/api/ui/settings' && method === 'GET') {
        return Response.json({
          sections: [{ id: 'appearance', order: 1 }],
          definitions: [
            { key: 'appearance.theme', section: 'appearance', order: 1, owner: 'ui', scope: 'app', type: 'string', default: 'dark' },
          ],
          values: { 'appearance.theme': { value: 'light', source: 'global' } },
          problems: [],
          level: 'admin',
          file: '/local/settings.json',
          client: 'desktop',
        });
      }
      if (url === '/api/backend/settings' && method === 'GET') {
        return Response.json({
          sections: [{ id: 'machines', order: 2 }],
          definitions: [
            { key: 'machines.autoConnect', section: 'machines', order: 1, owner: 'backend', scope: 'app', type: 'bool', default: true },
          ],
          values: { 'machines.autoConnect': { value: false, source: 'global' } },
          problems: [],
          level: 'operate',
          file: '/remote/settings.json',
          client: 'desktop',
        });
      }
      if (url === '/api/ui/settings' && method === 'PUT') {
        return Response.json({ values: { 'appearance.theme': { value: 'dark', source: 'global' } }, problems: [] });
      }
      if (url === '/api/backend/settings' && method === 'PUT') {
        return Response.json({ values: { 'machines.autoConnect': { value: true, source: 'global' } }, problems: [] });
      }
      return Response.json({ error: 'unexpected' }, { status: 404 });
    });

    await loadSettings();
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(['GET /api/ui/settings', 'GET /api/backend/settings']);
    expect(useSettings.getState().values['appearance.theme']?.value).toBe('light');
    expect(useSettings.getState().values['machines.autoConnect']?.value).toBe(false);

    // Updating a ui-owned setting hits /api/ui/settings and preserves backend keys.
    await setSetting('appearance.theme', 'dark');
    expect(calls.at(-1)?.url).toBe('/api/ui/settings');
    expect(useSettings.getState().values['appearance.theme']?.value).toBe('dark');
    expect(useSettings.getState().values['machines.autoConnect']?.value).toBe(false);

    // Updating a backend-owned setting hits /api/backend/settings and preserves ui keys.
    await setSetting('machines.autoConnect', true);
    expect(calls.at(-1)?.url).toBe('/api/backend/settings');
    expect(useSettings.getState().values['machines.autoConnect']?.value).toBe(true);
    expect(useSettings.getState().values['appearance.theme']?.value).toBe('dark');

    // Partial WS updates with owner filter never clobber the other half.
    applySettings({ values: { 'appearance.theme': { value: 'system', source: 'global' } }, problems: [] }, 'ui');
    expect(useSettings.getState().values['appearance.theme']?.value).toBe('system');
    expect(useSettings.getState().values['machines.autoConnect']?.value).toBe(true);
  });

  it('remote loadSettings returns false & stays view-only when /api/backend/settings fails transiently, and /ws backend pushes never overwrite ui keys before defs load', async () => {
    const { shell } = makeDesktopShellWithHubs({
      mode: 'remote',
      snapshot: { activeHubId: 'lab', devicePubkey: 'aa'.repeat(32), hubs: [] },
    });
    setHostForTest(createDesktopHost(shell));

    // Reset settings store to fresh boot state (empty defs).
    useSettings.setState({
      loaded: false,
      sections: [],
      defs: [],
      values: { 'appearance.theme': { value: 'light', source: 'global' } },
      problems: [],
      viewOnly: false,
      level: 'operate',
      file: '',
      client: 'browser',
    });

    // 1. Even with defs === [], a /ws backend push containing BOTH ui and backend
    //    keys must NOT overwrite ui-owned `appearance.theme` (falls back to registry.settingOwners).
    applySettings(
      {
        values: {
          'appearance.theme': { value: 'dark', source: 'global' },
          'machines.download': { value: false, source: 'global' },
        },
        problems: [],
      },
      'backend',
    );
    expect(useSettings.getState().values['appearance.theme']?.value).toBe('light');
    expect(useSettings.getState().values['machines.download']?.value).toBe(false);

    // 2. Partial remote load: /api/ui/settings returns 200 (local desktop `admin`),
    //    while /api/backend/settings returns 503 while SSH is still connecting.
    let backendOnline = false;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url === '/api/ui/settings' && (!init?.method || init.method === 'GET')) {
        return Response.json({
          sections: [{ id: 'appearance', order: 1 }],
          definitions: [
            { key: 'appearance.theme', section: 'appearance', order: 1, owner: 'ui', scope: 'app', type: 'string', default: 'dark' },
          ],
          values: { 'appearance.theme': { value: 'light', source: 'global' } },
          problems: [],
          level: 'admin',
          file: '/local/settings.json',
          client: 'desktop',
        });
      }
      if (url === '/api/backend/settings' && (!init?.method || init.method === 'GET')) {
        if (!backendOnline) return Response.json({ error: 'hub_disconnected' }, { status: 503 });
        return Response.json({
          sections: [{ id: 'machines', order: 2 }],
          definitions: [
            { key: 'machines.download', section: 'machines', order: 1, owner: 'backend', scope: 'app', type: 'bool', default: true },
          ],
          values: { 'machines.download': { value: true, source: 'global' } },
          problems: [],
          level: 'operate',
          file: '/remote/settings.json',
          client: 'desktop',
        });
      }
      if (url === '/api/ui/settings' && init?.method === 'PUT') {
        return Response.json({ values: { 'appearance.theme': { value: 'dark', source: 'global' } }, problems: [] });
      }
      return Response.json({ error: 'unexpected' }, { status: 404 });
    });

    const firstOk = await loadSettings();
    // Must return false so retryFailedBootstrap() retries once /ws connects!
    expect(firstOk).toBe(false);
    // UI settings applied immediately for theme/locale rendering...
    expect(useSettings.getState().values['appearance.theme']?.value).toBe('light');
    // ...but local `ui.level === 'admin'` MUST NOT be promoted to remote backend authorization!
    expect(useSettings.getState().level).toBe('view');
    expect(useSettings.getState().viewOnly).toBe(true);

    // Once backend comes online, retry succeeds and populates backend defs & actual remote level.
    backendOnline = true;
    const secondOk = await loadSettings();
    expect(secondOk).toBe(true);
    expect(useSettings.getState().defs.some((d) => d.key === 'machines.download')).toBe(true);
    expect(useSettings.getState().level).toBe('operate');
    expect(useSettings.getState().viewOnly).toBe(false);

    // Even with defs cleared again, setSetting('appearance.theme', ...) routes to /api/ui/settings via registry fallback.
    useSettings.setState({ defs: [] });
    const err = await setSetting('appearance.theme', 'dark');
    expect(err).toBeUndefined();
    expect(useSettings.getState().values['appearance.theme']?.value).toBe('dark');
  });
});
