// @vitest-environment jsdom
// Per-resource capability helpers (web/src/access.ts), live /ws {t: 'access'}
// updates, the users, grants, tags and pairing requests of Settings › Remote
// Access (components/remote), and per-machine capability
// gating in SettingsPage.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const connMock = vi.hoisted(() => ({ setTheme: () => {}, api: () => Promise.resolve({}), retry: vi.fn(), stop: vi.fn() }));
vi.mock('../lib/conn', () => ({ conn: connMock }));

import {
  applyConfigCapabilities,
  canAdmin,
  canAdminResource,
  canOperate,
  canOperateResource,
  canPerformOperation,
  canUseOperation,
  canUsePlugin,
  canView,
  canViewResource,
  levelAtLeast,
  loadCapabilities,
  notifyAccessChanged,
  resetAccessForTests,
  resourceCapability,
  useAccess,
  type CallerCapabilities,
} from '../access';
import { RemotePage } from '../components/remote/RemotePage';
import type { AccessGrant, AccessUser, PendingPairRequest, ResourceTag } from '../accessApi';
import { SettingsPage } from '../components/SettingsPage';
import { builtinDefaults, useSettings, type SettingState } from '../settings';
import { useDialog } from '../dialog';
import { useStore } from '../state/store';
import type { MachineState } from '../lib/machine';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLElement;
let root: Root;

const defaultSettingValues = (): Record<string, SettingState> => {
  const out: Record<string, SettingState> = {};
  for (const [k, v] of Object.entries(builtinDefaults)) out[k] = { value: v, source: 'default' };
  return out;
};

beforeEach(() => {
  resetAccessForTests();
  useStore.setState({ viewOnly: false, machines: {}, order: [], settingsTab: undefined });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  resetAccessForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const q = <T extends Element = HTMLElement>(sel: string) => host.querySelector<T>(sel);

const setInput = (el: HTMLInputElement | HTMLSelectElement, val: string) => {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, val);
  el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
};

describe('web/src/access.ts capability helpers', () => {
  it('evaluates ordered levels and per-resource capabilities cleanly', () => {
    expect([canView('view'), canView('operate'), canView('admin'), canView(null), canView(undefined)]).toEqual([
      true,
      true,
      true,
      false,
      false,
    ]);
    expect([canOperate('view'), canOperate('operate'), canOperate('admin'), canOperate(null)]).toEqual([false, true, true, false]);
    expect([canAdmin('view'), canAdmin('operate'), canAdmin('admin'), canAdmin(null)]).toEqual([false, false, true, false]);
    expect([levelAtLeast('admin', 'operate'), levelAtLeast('view', 'operate'), levelAtLeast(null, 'view')]).toEqual([true, false, false]);

    const caps: CallerCapabilities = {
      rev: 3,
      user: 'alice',
      client: 'remote',
      deviceClass: 'mobile',
      level: 'view',
      canAdmin: false,
      operations: { attention: true, chat: true, terminal: true, files: false, vault: false, access: false },
      machines: {
        'gpu-1': { level: 'operate', tags: ['gpu'], canView: true, canOperate: true, canAdmin: false },
        'prod-1': { level: 'view', tags: ['prod'], canView: true, canOperate: false, canAdmin: false },
      },
      workspaces: {
        'gpu-1/train': { level: 'admin', tags: ['ml'], canView: true, canOperate: true, canAdmin: true },
      },
      plugins: {
        git: { level: 'operate', tags: ['vcs'], canView: true, canOperate: true, canAdmin: false },
      },
    };

    expect(canOperateResource(caps, 'machine', 'gpu-1')).toBe(true);
    expect(canOperateResource(caps, 'machine', 'prod-1')).toBe(false);
    expect(canViewResource(caps, 'machine', 'prod-1')).toBe(true);
    expect(canAdminResource(caps, 'workspace', 'gpu-1/train')).toBe(true);
    expect(canOperateResource(caps, 'plugin', 'git')).toBe(true);
    // Unlisted machine falls back to global level ('view').
    expect(resourceCapability(caps, 'machine', 'unlisted')).toEqual({
      level: 'view',
      tags: [],
      canView: true,
      canOperate: false,
      canAdmin: false,
    });
    // Mobile device class restricts operations.
    expect(canPerformOperation(caps, 'chat')).toBe(true);
    expect(canPerformOperation(caps, 'terminal')).toBe(true);
    expect(canPerformOperation(caps, 'files')).toBe(false);
    expect(canPerformOperation(caps, 'vault')).toBe(false);
    expect(canPerformOperation(caps, 'access')).toBe(false);
  });

  // A viewer uses only the operations the hub names for view (terminals,
  // agents, chats, the shell): on a machine by its level there, and a
  // plugin by its category; a hub of an earlier release names none and
  // hides nothing.
  it('keeps out of sight what a viewer may not use', () => {
    const caps: CallerCapabilities = {
      rev: 1,
      user: 'bob',
      client: 'remote',
      deviceClass: 'desktop',
      level: 'view',
      canAdmin: false,
      operations: {},
      viewOperations: ['hub', 'attention', 'chat', 'terminal'],
      machines: { dev: { level: 'operate', tags: [], canView: true, canOperate: true, canAdmin: false } },
      workspaces: {},
      plugins: {
        files: { level: 'view', tags: [], canView: true, canOperate: false, canAdmin: false, operation: 'files' },
        chat: { level: 'view', tags: [], canView: true, canOperate: false, canAdmin: false, operation: 'chat' },
        theme: { level: 'view', tags: [], canView: true, canOperate: false, canAdmin: false },
      },
    };
    expect([canUseOperation(caps, 'terminal'), canUseOperation(caps, 'files'), canUseOperation(caps, 'files', 'dev')]).toEqual([
      true,
      false,
      true,
    ]);
    expect([canUsePlugin(caps, 'files'), canUsePlugin(caps, 'chat'), canUsePlugin(caps, 'theme'), canUsePlugin(caps, 'none')]).toEqual([
      false,
      true,
      true,
      true,
    ]);
    const { viewOperations: _, ...older } = caps;
    expect(canUsePlugin(older, 'files')).toBe(true);
    expect(canUsePlugin(null, 'files')).toBe(true);
  });

  it('populates store from /api/config (both full capabilities and legacy level-only)', async () => {
    applyConfigCapabilities({ level: 'view', client: 'remote', user: 'bob' });
    expect(useAccess.getState().capabilities).toMatchObject({
      user: 'bob',
      level: 'view',
      canAdmin: false,
      deviceClass: 'desktop',
    });

    const fullCaps: CallerCapabilities = {
      rev: 5,
      user: 'alice',
      client: 'remote',
      deviceClass: 'desktop',
      level: 'admin',
      canAdmin: true,
      operations: { access: true, files: true },
      machines: { local: { level: 'admin', tags: ['dev'], canView: true, canOperate: true, canAdmin: true } },
      workspaces: {},
      plugins: {},
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify(fullCaps), { status: 200 })),
    );
    const loaded = await loadCapabilities();
    expect(loaded).toEqual(fullCaps);
    expect(useAccess.getState().rev).toBe(5);
    expect(canAdminResource(useAccess.getState().capabilities, 'machine', 'local')).toBe(true);
  });
});

describe('Remote Access: users and access', () => {
  it('shows caller per-resource capability summary and admin-required note for non-admins', async () => {
    const caps: CallerCapabilities = {
      rev: 1,
      user: 'alice',
      client: 'remote',
      deviceClass: 'desktop',
      level: 'view',
      canAdmin: false,
      operations: { chat: true, files: true, access: true },
      machines: {
        'gpu-1': { level: 'operate', tags: ['gpu'], canView: true, canOperate: true, canAdmin: false },
      },
      workspaces: {},
      plugins: {},
    };
    useStore.getState().setMachines([{ id: 'gpu-1', label: 'GPU Box', kind: 'ssh', status: 'ready', enabled: true, updated_at: 0 }]);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === '/api/access/capabilities') return new Response(JSON.stringify(caps), { status: 200 });
        return new Response('{}', { status: 403 });
      }),
    );

    await act(async () => {
      root.render(createElement(RemotePage, { viewOnly: true, visit: 0, section: () => null }));
    });

    expect(host.textContent).toContain('alice');
    expect(q('[data-machine-cap="gpu-1"]')?.textContent).toContain('gpu');
    expect(q('[data-machine-cap="gpu-1"]')?.textContent).toContain('Operate');
    expect(host.textContent).toContain('Only an administrator of the Hub');
    expect(q('[role="tablist"]')).toBeNull();
  });

  it('lets admins manage users, tag-based grants, resource tags, and pending pairing requests with live reload', async () => {
    const state: {
      rev: number;
      users: AccessUser[];
      grants: AccessGrant[];
      resourceTags: ResourceTag[];
      pendingPairRequests: PendingPairRequest[];
    } = {
      rev: 1,
      users: [{ id: 'alice', name: 'Alice', defaultLevel: 'view', disabled: false, createdAt: 1, updatedAt: 1 }],
      grants: [{ subject: '*', tag: '*', level: 'admin' }],
      resourceTags: [{ kind: 'machine', resourceId: 'gpu-1', tag: 'gpu', createdAt: 1 }],
      pendingPairRequests: [
        {
          id: 'req-1',
          pubkey: 'pk_0123456789abcdef0123456789abcdef',
          deviceName: 'Alice iPhone',
          deviceClass: 'mobile',
          createdAt: Date.now(),
          expiresAt: Date.now() + 3_600_000,
        },
      ],
    };
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    const adminCaps = (): CallerCapabilities => ({
      rev: state.rev,
      user: 'boss',
      client: 'desktop',
      deviceClass: 'desktop',
      level: 'admin',
      canAdmin: true,
      operations: { access: true },
      machines: {
        'gpu-1': { level: 'admin', tags: state.resourceTags.map((t) => t.tag), canView: true, canOperate: true, canAdmin: true },
      },
      workspaces: {},
      plugins: {},
    });

    useStore.getState().setMachines([{ id: 'gpu-1', label: 'GPU Box', kind: 'ssh', status: 'ready', enabled: true, updated_at: 0 }]);

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({ method, url, body });

        if (url === '/api/access/capabilities') return new Response(JSON.stringify(adminCaps()), { status: 200 });
        if (url === '/api/access' && method === 'GET') {
          return new Response(
            JSON.stringify({
              rev: state.rev,
              readOnly: false,
              users: state.users,
              grants: state.grants,
              resourceTags: state.resourceTags,
              pendingPairRequests: state.pendingPairRequests,
              limits: { maxPendingPairRequests: 16, pairRequestTtlMs: 86_400_000 },
            }),
            { status: 200 },
          );
        }
        if (url === '/api/access/users' && method === 'POST') {
          state.rev++;
          const u = {
            id: body.id,
            name: body.name ?? body.id,
            defaultLevel: body.defaultLevel ?? null,
            disabled: false,
            createdAt: 2,
            updatedAt: 2,
          };
          state.users = [...state.users, u];
          return new Response(JSON.stringify({ rev: state.rev, user: u }), { status: 201 });
        }
        if (url.startsWith('/api/access/users/') && method === 'PATCH') {
          state.rev++;
          const uid = decodeURIComponent(url.slice('/api/access/users/'.length));
          state.users = state.users.map((u) => (u.id === uid ? { ...u, ...body } : u));
          return new Response(JSON.stringify({ rev: state.rev, user: state.users.find((u) => u.id === uid) }), { status: 200 });
        }
        if (url === '/api/access/grants' && method === 'PUT') {
          state.rev++;
          state.grants = [...state.grants, body];
          return new Response(JSON.stringify({ rev: state.rev, grant: body, grants: state.grants }), { status: 200 });
        }
        if (url === '/api/access/tags' && method === 'PUT') {
          state.rev++;
          state.resourceTags = body.tags.map((tag: string) => ({ kind: body.kind, resourceId: body.resourceId, tag, createdAt: 3 }));
          return new Response(JSON.stringify({ rev: state.rev, ...body }), { status: 200 });
        }
        if (url === '/api/access/pair-requests/req-1/approve' && method === 'POST') {
          state.rev++;
          state.pendingPairRequests = [];
          return new Response(
            JSON.stringify({
              rev: state.rev,
              approved: {
                requestId: 'req-1',
                pubkey: 'pk',
                deviceName: 'Alice iPhone',
                deviceClass: 'mobile',
                userId: body.user,
                approvedAt: 4,
              },
            }),
            { status: 200 },
          );
        }
        return new Response('{}', { status: 404 });
      }),
    );

    await act(async () => {
      root.render(createElement(RemotePage, { viewOnly: false, visit: 0, section: () => null }));
    });
    // Remote Access's tabs, and Users & Access's own (the kit's Tabs).
    const tab = (id: string) => q<HTMLButtonElement>(`[role="tab"][data-tab="${id}"], [role="tab"][data-value="${id}"]`)!;
    const choose = async (field: string, text: string) => {
      await act(async () => q<HTMLButtonElement>(`[data-field="${field}"] .picker-button`)!.click());
      const option = [...document.querySelectorAll<HTMLElement>('.picker [role=option]')].find((o) => o.textContent?.includes(text));
      expect(option).toBeDefined();
      await act(async () => option!.click());
    };
    await act(async () => tab('access').click());
    // A row of one of the page's tables (the kit's Table under data-table), by its key.
    const row = (table: string, key: string) =>
      [...host.querySelectorAll<HTMLElement>(`[data-table="${table}"] [role="row"][data-sel-id]`)].find(
        (r) => r.getAttribute('data-sel-id') === key,
      ) ?? null;

    // Users tab: create bob and disable alice.
    expect(row('users', 'alice')).not.toBeNull();
    await act(async () => {
      setInput(q<HTMLInputElement>('#access-user-id')!, 'bob');
      setInput(q<HTMLInputElement>('#access-user-name')!, 'Bob');
    });
    await act(async () => {
      q<HTMLFormElement>('.access-form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(row('users', 'bob')).not.toBeNull();

    // Disabling (from the row's menu) asks first.
    const { isItem, useMenu } = await import('../contextMenu');
    await act(async () => void row('users', 'alice')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
    const disable = useMenu
      .getState()
      .menu!.entries.filter(isItem)
      .find((e) => e.label === 'Disable')!;
    await act(async () => disable.run!());
    const req = useDialog.getState().current;
    expect(req?.kind).toBe('confirm');
    await act(async () => {
      useDialog.setState({ current: undefined });
      if (req?.kind === 'confirm') req.resolve(true);
    });
    await vi.waitFor(() => expect(row('users', 'alice')?.textContent).toContain('Disabled'));

    // Grants tab: add a multi-tag grant for bob (picked by his name) on gpu and prod.
    await act(async () => tab('grants').click());
    await choose('subject', 'Bob');
    await act(async () => {
      setInput(q<HTMLInputElement>('#access-grant-tag')!, 'gpu,prod');
    });
    await act(async () => q<HTMLButtonElement>('[data-field="level"] [role="radio"][data-value="operate"]')!.click());
    await act(async () => {
      q<HTMLFormElement>('.access-form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(row('grants', JSON.stringify(['bob', 'gpu,prod']))).not.toBeNull();
    expect(calls.find((c) => c.url === '/api/access/grants')?.body).toEqual({ subject: 'bob', tag: 'gpu,prod', level: 'operate' });

    // Resource Tags tab: gpu-1, by its name, starts with its tags as chips; prod is added.
    await act(async () => tab('tags').click());
    expect(q('[data-field="resource"] .picker-button')?.textContent).toContain('GPU Box');
    expect([...host.querySelectorAll('[data-chip]')].map((c) => c.getAttribute('data-chip'))).toEqual(['gpu']);
    await act(async () => {
      setInput(q<HTMLInputElement>('#access-tag-list')!, 'prod');
    });
    await act(async () => {
      q<HTMLFormElement>('.access-form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(row('tags', 'machine:gpu-1')?.textContent).toContain('prod');
    expect(calls.find((c) => c.url === '/api/access/tags')?.body).toEqual({ kind: 'machine', resourceId: 'gpu-1', tags: ['gpu', 'prod'] });

    // Pairing tab: approve req-1 for active user bob.
    await act(async () => tab('pairing').click());
    expect(row('requests', 'req-1')).not.toBeNull();
    await act(async () => {
      row('requests', 'req-1')!.querySelector<HTMLButtonElement>('[data-action="approve"]')!.click();
    });
    // It asks first, naming the device and the user it gets the access of.
    const approve = useDialog.getState().current;
    expect(approve?.kind === 'confirm' && approve.message).toContain('Bob');
    expect(calls.some((c) => c.url === '/api/access/pair-requests/req-1/approve')).toBe(false);
    await act(async () => {
      if (approve?.kind === 'confirm') approve.resolve(true);
    });
    await act(async () => new Promise((r) => setTimeout(r, 0)));
    expect(row('requests', 'req-1')).toBeNull();
    expect(calls.some((c) => c.url === '/api/access/pair-requests/req-1/approve' && (c.body as { user: string }).user === 'bob')).toBe(
      true,
    );

    // Live /ws {t: 'access'} notification triggers automatic reload.
    state.rev++;
    state.users = [
      ...state.users,
      { id: 'charlie', name: 'Charlie', defaultLevel: 'operate', disabled: false, createdAt: 5, updatedAt: 5 },
    ];
    await act(async () => {
      notifyAccessChanged({ rev: state.rev, kind: 'user' });
      await Promise.resolve();
    });
    await act(async () => tab('access').click());
    await act(async () => tab('users').click());
    expect(row('users', 'charlie')).not.toBeNull();
  });

  it('gates machine settings controls per-resource when user has view globally and operate on one tagged machine', async () => {
    const machines: MachineState[] = [
      { id: 'gpu-1', label: 'GPU Box', kind: 'ssh', target: 'u@gpu', status: 'ready', enabled: true, updated_at: 0 },
      { id: 'prod-1', label: 'Prod Box', kind: 'ssh', target: 'u@prod', status: 'ready', enabled: true, updated_at: 0 },
    ];
    useStore.getState().setMachines(machines);
    useStore.setState({ viewOnly: true });
    useSettings.setState({
      loaded: true,
      viewOnly: true,
      level: 'view',
      defs: [{ key: 'gui.enabled', type: 'bool', default: true, scope: 'remote-machine', section: 'gui', order: 10 }],
      sections: [{ id: 'gui', order: 10 }],
      values: defaultSettingValues(),
      problems: [],
      file: '',
    });
    applyConfigCapabilities({
      level: 'view',
      client: 'remote',
      user: 'alice',
      capabilities: {
        rev: 2,
        user: 'alice',
        client: 'remote',
        deviceClass: 'desktop',
        level: 'view',
        canAdmin: false,
        operations: { machines: true, settings: true },
        machines: {
          'gpu-1': { level: 'operate', tags: ['gpu'], canView: true, canOperate: true, canAdmin: false },
          'prod-1': { level: 'view', tags: ['prod'], canView: true, canOperate: false, canAdmin: false },
        },
        workspaces: {},
        plugins: {},
      },
    });

    await act(async () => {
      useStore.getState().openSettings({ machine: 'gpu-1' });
      root.render(createElement(SettingsPage));
    });
    // On gpu-1 (operate), machine controls are shown and view-only banner is absent.
    expect(q('.settings-note')).toBeNull();
    expect(host.textContent).toContain('Disable Machine');

    const disable = () =>
      [...host.querySelectorAll<HTMLButtonElement>('button')].find(
        (b) => !b.closest('.ui-action-measure, [data-folded]') && b.textContent?.includes('Disable Machine'),
      );
    expect(disable()?.getAttribute('aria-disabled')).toBeNull();

    // Switch to prod-1 (view only): view-only banner appears and machine
    // controls cannot act, saying why (docs/features/52).
    await act(async () => {
      useStore.getState().openSettings({ machine: 'prod-1' });
    });
    expect(q('.settings-note')).not.toBeNull();
    expect(disable()?.getAttribute('aria-disabled')).toBe('true');
  });
});
