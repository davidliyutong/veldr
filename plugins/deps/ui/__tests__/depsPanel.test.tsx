// @vitest-environment jsdom
import { fillInput } from '@workspace/ui/testing/input';
import { act } from 'react';
import { withTestRoot } from '@test/teardown';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useDialog } from '@workspace/ui/dialogState';
import { install } from '..';
import { SettingsPage } from '../../../../renderer/src/components/SettingsPage';
import { useSettings } from '@host/settings';
import { useStore } from '../../../../renderer/src/state/store';
import { DependenciesPanel } from '../DependenciesPanel';
import { en as depsEn } from '../i18n/en';
import { emitReconnect } from '@host/reconnect';
import { mountResidents } from '../../../../renderer/src/plugin-host/platform/resident';
import { pluginMessage } from '../../../../renderer/src/plugin-host/registry';
import { locale } from '@host/i18n';
import { hoverText } from '@test/hover';
import { installMessages, onDepsChanged, notifyDepsChanged, type DependencyDoctorReport, type DepsStatusResponse } from '../api';
import { resetDepsWork } from '../work';
import { resetTasks, tasks } from '@workspace/ui/tasks';

function makeStatus(overrides: Partial<DepsStatusResponse> = {}): DepsStatusResponse {
  return {
    channel: 'stable',
    manifestUrl: '',
    autoCheck: false,
    offline: false,
    lastCheckedAt: '2026-12-05T00:00:00Z',
    manifestSeq: 12,
    manifestPublishedAt: '2026-12-04T00:00:00Z',
    manifestExpiresAt: '2027-01-01T00:00:00Z',
    manifestChannel: 'stable',
    manifestActive: true,
    overrides: {},
    effective: {
      'claude-agent-sdk': {
        version: '0.3.322',
        file: 'claude-agent-sdk-0.3.322.tgz',
        integrity: 'sha512-abc',
        entrySha256: 'a'.repeat(64),
        source: 'compiled',
      },
      'subscription-gates': {
        version: 'claude>=2.1.0, codex>=0.172.0',
        gates: { claude: { minVersion: '2.1.0', verified: true } },
        source: 'compiled',
      },
      'code-server': { version: '4.144.0', source: 'compiled' },
      'ai-runtime': { version: '0.1.0', source: 'compiled' },
      'js-runtime': { version: '1.4.5', source: 'compiled' },
      'model-catalog': {
        version: 'abi-1-deadbeef',
        sha256: 'b'.repeat(64),
        source: 'compiled',
      },
    },
    ...overrides,
  };
}

function makeDoctor(overrides: Partial<DependencyDoctorReport> = {}): DependencyDoctorReport {
  return {
    overrideRevision: 'seen',
    generatedAt: '2026-12-05T00:00:00Z',
    channel: 'stable',
    manifestUrl: '',
    autoCheck: false,
    offline: false,
    manifest: {
      seq: 12,
      channel: 'stable',
      publishedAt: '2026-12-04T00:00:00Z',
      expiresAt: '2027-01-01T00:00:00Z',
      checkedAt: '2026-12-05T00:00:00Z',
      keyId: 'release-2026-v1',
      active: true,
    },
    dependencies: [
      {
        id: 'claude-agent-sdk',
        compiledVersion: '0.3.322',
        manifestVersion: '0.3.330',
        overrideVersion: null,
        effectiveVersion: '0.3.330',
        source: 'manifest',
        status: 'ok',
      },
      {
        id: 'code-server',
        compiledVersion: '4.144.0',
        manifestVersion: null,
        overrideVersion: null,
        effectiveVersion: '4.144.0',
        source: 'compiled',
        status: 'ok',
      },
      {
        id: 'js-runtime',
        compiledVersion: '1.4.5',
        manifestVersion: null,
        overrideVersion: null,
        effectiveVersion: '1.4.5',
        source: 'compiled',
        status: 'ok',
      },
    ],
    hubProviders: [
      {
        id: 'sub_claude',
        type: 'agent',
        enabled: true,
        available: true,
        isolation: 'strict',
      },
      {
        id: 'sub_kimi',
        type: 'agent',
        enabled: true,
        available: true,
        isolation: 'ephemeral_home',
      },
      {
        id: 'sub_agy',
        type: 'agent',
        enabled: true,
        available: false,
        isolation: 'opt_in',
        reason: 'opt_in_required',
      },
    ],
    machines: [
      {
        id: 'local',
        label: 'This computer',
        status: 'ready',
        platform: 'darwin/arm64',
        sdk: {
          state: 'ready',
          version: '0.3.330',
          checkedAt: '2026-12-05T00:00:00Z',
        },
        clis: [{ kind: 'claude', available: true, version: '2.1.5' }],
      },
    ],
    ...overrides,
  };
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

it('owns dependency notifications across failed startup and overlapping desktop installations', () => {
  const changed = vi.fn();
  const stop = onDepsChanged(changed);
  const notify = () => pluginMessage('deps', '', { t: 'changed' });
  const fail = () => {
    throw new Error('startup failed');
  };
  try {
    notify();
    expect(changed).not.toHaveBeenCalled();
    expect(() => mountResidents(installMessages, fail)).toThrow('startup failed');
    emitReconnect();
    expect(changed).not.toHaveBeenCalled();
    const first = mountResidents(installMessages);
    const next = mountResidents(installMessages);
    try {
      emitReconnect();
      expect(changed).toHaveBeenCalledTimes(1);
      first();
      first();
      notify();
      expect(changed).toHaveBeenCalledTimes(2);
    } finally {
      first();
      next();
    }
    notify();
    emitReconnect();
    expect(changed).toHaveBeenCalledTimes(2);
  } finally {
    stop();
  }
});

describe('DependenciesPanel', () => {
  const ui = withTestRoot();
  let currentStatus: DepsStatusResponse;
  let currentDoctor: DependencyDoctorReport;
  let calls: Array<{ method: string; url: string; body?: unknown }>;

  beforeEach(() => {
    resetDepsWork();
    resetTasks();
    useDialog.setState({ current: undefined });
    useStore.setState({ toasts: [], connected: true });
    currentStatus = makeStatus();
    currentDoctor = makeDoctor();
    calls = [];

    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ method, url, body });

      if (url === '/api/p/deps/doctor' && method === 'GET') {
        return new Response(JSON.stringify(currentDoctor), { status: 200 });
      }
      if (url === '/api/p/deps/check' && method === 'POST') {
        currentStatus = makeStatus({ manifestSeq: 13 });
        currentDoctor = makeDoctor({
          manifest: { ...currentDoctor.manifest, seq: 13 },
        });
        return new Response(
          JSON.stringify({
            ok: true,
            seq: 13,
            channel: 'stable',
            publishedAt: '2026-12-05T00:00:00Z',
            expiresAt: '2027-01-01T00:00:00Z',
            checkedAt: '2026-12-05T01:00:00Z',
            keyId: 'release-2026-v1',
            changed: [{ id: 'code-server', from: '4.144.0', to: '4.150.0' }],
            status: currentStatus,
          }),
          { status: 200 },
        );
      }
      if (url === '/api/p/deps/override' && method === 'PUT') {
        const reqBody = body as {
          id: 'code-server';
          version: string;
          reason?: string;
        };
        currentDoctor = makeDoctor({
          dependencies: currentDoctor.dependencies.map((d) =>
            d.id === reqBody.id
              ? {
                  ...d,
                  overrideVersion: reqBody.version,
                  effectiveVersion: reqBody.version,
                  source: 'override',
                  status: 'overridden',
                  override: {
                    pinnedAt: '2026-12-05T02:00:00Z',
                    pinnedBy: 'admin',
                    reason: reqBody.reason,
                    hasPrevious: false,
                  },
                }
              : d,
          ),
        });
        return new Response(
          JSON.stringify({
            ok: true,
            id: reqBody.id,
            override: {
              version: reqBody.version,
              pinnedAt: '2026-12-05T02:00:00Z',
              pinnedBy: 'admin',
              reason: reqBody.reason,
            },
            status: currentStatus,
          }),
          { status: 200 },
        );
      }
      if (url.startsWith('/api/p/deps/override/') && method === 'DELETE') {
        currentDoctor = makeDoctor();
        return new Response(
          JSON.stringify({
            ok: true,
            id: 'code-server',
            rolledBack: true,
            mode: 'removed',
            status: currentStatus,
          }),
          {
            status: 200,
          },
        );
      }
      return new Response(JSON.stringify({ error: 'not_found' }), {
        status: 404,
      });
    });
  });

  afterEach(() => {
    resetTasks();
    useDialog.setState({ current: undefined });
    useStore.setState({ toasts: [] });
    vi.unstubAllGlobals();
  });

  it('updates the Agent SDK in one action, asking before a version the app was not tested with', async () => {
    const answers = {
      '/api/p/deps/sdk/check': { version: '0.3.355' as string | null },
      '/api/p/deps/sdk/update': { ok: true },
    };
    const sent: unknown[] = [];
    const hub = globalThis.fetch;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (!(url in answers)) return hub(url, init);
      if (typeof init?.body === 'string') sent.push(JSON.parse(init.body));
      return Response.json(answers[url as keyof typeof answers]);
    });
    await ui.renderAsync(<DependenciesPanel />);
    await flush();
    const press = async () => {
      await act(async () => ui.host.querySelector<HTMLButtonElement>('[data-dep-update-btn]')!.click());
      await flush();
    };
    const answer = async (ok: boolean) => {
      await act(async () => (useDialog.getState().current as { resolve(ok: boolean): void }).resolve(ok));
      await flush();
    };
    const news = () => ui.host.querySelector('[data-deps-sdk-news]')?.textContent;

    await press();
    expect(useDialog.getState().current).toMatchObject({
      message: expect.stringContaining('0.3.322'),
    });
    await answer(false);
    expect([sent, news()]).toEqual([[], undefined]);

    await press();
    await answer(true);
    expect(sent).toEqual([{ version: '0.3.355', expectedRevision: 'seen' }]);
    expect(news()).toContain('0.3.355');

    answers['/api/p/deps/sdk/check'].version = null;
    await press();
    expect(news()).toContain('0.3.330');
  });

  it('mounts the panel alongside its settings in the system domain', async ({ onTestFinished }) => {
    const settings = useSettings.getState();
    const windowState = useStore.getState();
    onTestFinished(() => {
      useSettings.setState(settings, true);
      useStore.setState(windowState, true);
    });
    onTestFinished(mountResidents(install));
    const common = {
      owner: 'backend',
      scope: 'app',
      section: 'deps',
      group: 'depsChannel',
      admin: true,
    } as const;
    useSettings.setState({
      loaded: true,
      sections: [{ id: 'deps', order: 92, domain: 'system' }],
      defs: [
        {
          ...common,
          key: 'deps.channel',
          type: 'enum',
          enum: ['pinned', 'stable', 'beta'],
          default: 'pinned',
          order: 10,
        },
        {
          ...common,
          key: 'deps.autoCheck',
          type: 'bool',
          default: false,
          order: 12,
        },
      ],
    });
    useStore.getState().setConnected(true);
    useStore.getState().openSettings({ page: 'deps' });
    await ui.renderAsync(<SettingsPage />);
    await flush();
    expect(ui.host.querySelector('[data-domain="system"] [data-page="deps"]')?.textContent).toBe('Dependencies');
    for (const key of ['deps.channel', 'deps.autoCheck']) expect(ui.host.querySelector(`.setting[data-key="${key}"]`)).not.toBeNull();
    expect(ui.host.querySelector('[data-deps-manifest-seq]')?.textContent).toBe('#12');
    expect(ui.host.querySelector('[data-deps-table] [data-sel-id="code-server"]')).not.toBeNull();
    expect(ui.host.querySelector('[data-deps-fallback-section]')).toBeNull();
    expect(ui.host.querySelector('[data-deps-channel-summary] [data-action="check"]')!.getAttribute('aria-disabled')).toBeNull();
  });

  it('renders channel summary, managed dependencies table, and Dependency Doctor matrix (no fallback)', async () => {
    await ui.renderAsync(<DependenciesPanel />);
    await flush();

    expect(ui.host.querySelector('[data-deps-manifest-seq]')?.textContent).toBe('#12');
    expect(ui.host.querySelector('[data-deps-table] [data-sel-id="claude-agent-sdk"]')?.textContent).toContain('0.3.330');
    expect(ui.host.querySelector('[data-deps-table] [data-sel-id="code-server"]')?.textContent).toContain('4.144.0');
    expect(ui.host.querySelector('[data-deps-table] [data-sel-id="js-runtime"]')?.textContent).toContain(depsEn['deps.dep.js-runtime']);
    expect(ui.host.querySelector('[data-deps-table] [data-sel-id="js-runtime"]')?.textContent).toContain('1.4.5');
    expect(ui.host.querySelector('[data-deps-fallback-section]')).toBeNull();
    expect(ui.host.querySelector('[data-deps-doctor-machines] [data-sel-id="local"]')?.textContent).toContain('This computer');
    expect(ui.host.querySelector('[data-deps-doctor-machines] [data-sel-id="local"]')?.textContent).toContain('0.3.330');
    // Providers by name with their isolation in words, never their ids.
    const providers = ui.host.querySelector('[data-deps-doctor-providers]')?.textContent ?? '';
    expect(providers).toContain('Antigravity');
    expect(providers).toContain('Opt-in');
    expect(providers).not.toContain('sub_agy');
    expect(providers).not.toContain('opt_in');
    // The machine's connection in words.
    expect(ui.host.querySelector('[data-deps-doctor-machines] [data-sel-id="local"] [data-doctor-connection]')?.textContent).toBe('Online');
  });

  it('says times as how long ago, the exact time in a tooltip, never raw', async () => {
    vi.useFakeTimers({
      toFake: ['Date'],
      now: Date.parse('2026-12-05T03:00:00Z'),
    });
    try {
      currentDoctor = makeDoctor({
        dependencies: [
          {
            id: 'code-server',
            compiledVersion: '4.144.0',
            manifestVersion: null,
            overrideVersion: '4.150.0',
            effectiveVersion: '4.150.0',
            source: 'override',
            status: 'overridden',
            override: {
              pinnedAt: '2026-12-05T01:00:00Z',
              pinnedBy: 'admin',
              reason: 'hotfix',
              hasPrevious: false,
            },
          },
        ],
      });
      await ui.renderAsync(<DependenciesPanel />);
      await flush();

      const checked = ui.host.querySelector('[data-deps-last-checked] time') as HTMLTimeElement;
      expect(checked.textContent).toBe('3 hours ago');
      expect(checked.dateTime).toBe('2026-12-05T00:00:00Z');
      const pinned = ui.host.querySelector('[data-deps-table] [data-sel-id="code-server"] [data-dep-pinned]')?.textContent ?? '';
      expect(pinned).toBe('Pinned by admin 2 hours ago · hotfix');
      expect(ui.host.textContent).not.toContain('2026-12-05T');
      expect(ui.host.textContent).not.toContain('T00:00:00');
      // The exact time is the tooltip's.
      expect(hoverText(checked)).toBe(new Date('2026-12-05T00:00:00Z').toLocaleString(locale));
    } finally {
      vi.useRealTimers();
    }
  });

  it('translates statuses and failure codes, saying codes it does not know generically', async () => {
    currentDoctor = makeDoctor({
      dependencies: [
        {
          id: 'claude-agent-sdk',
          compiledVersion: '0.3.322',
          manifestVersion: '0.3.330',
          overrideVersion: null,
          effectiveVersion: '0.3.322',
          source: 'compiled',
          status: 'update_available',
        },
        {
          id: 'code-server',
          compiledVersion: '4.144.0',
          manifestVersion: null,
          overrideVersion: null,
          effectiveVersion: '4.144.0',
          source: 'compiled',
          // A state a newer hub may send.
          status: 'quarantined' as never,
        },
      ],
      machines: [
        {
          id: 'm1',
          label: 'Build box',
          status: 'auth_required',
          sdk: {
            state: 'failed',
            errorCode: 'sdk_unavailable',
            checkedAt: '2026-12-05T00:00:00Z',
          },
          clis: [
            { kind: 'claude', available: false },
            { kind: 'codex', available: true, version: '0.172.0' },
          ],
        },
        {
          id: 'm2',
          label: 'Lab',
          status: 'hibernating',
          sdk: { state: 'failed', errorCode: 'weird_new_code' },
          clis: [],
        },
      ],
    });
    await ui.renderAsync(<DependenciesPanel />);
    await flush();

    expect(ui.host.querySelector('[data-deps-table] [data-sel-id="claude-agent-sdk"] [data-dep-status]')?.textContent).toBe(
      'Update available',
    );
    expect(ui.host.querySelector('[data-deps-table] [data-sel-id="code-server"] [data-dep-status]')?.textContent).toBe('Unknown state');
    expect(ui.host.querySelector('[data-deps-table] [data-sel-id="code-server"]')?.textContent).not.toContain('quarantined');

    const m1 = ui.host.querySelector('[data-deps-doctor-machines] [data-sel-id="m1"]')!;
    expect(m1.querySelector('[data-doctor-connection]')?.textContent).toBe('Sign-in required');
    const sdkError = m1.querySelector('[data-doctor-sdk-error]') as HTMLElement;
    expect(sdkError.textContent).toBe('The agent’s SDK could not be installed on the machine.');
    expect(sdkError.dataset.code).toBe('sdk_unavailable');
    expect(hoverText(sdkError)).toContain('sdk_unavailable');
    expect(m1.querySelector('[data-doctor-clis]')?.textContent).toBe('Claude Code (missing), Codex 0.172.0');

    const m2 = ui.host.querySelector('[data-deps-doctor-machines] [data-sel-id="m2"]')!;
    expect(m2.querySelector('[data-doctor-connection]')?.textContent).toBe('Unknown');
    expect(m2.querySelector('[data-doctor-sdk-error]')?.textContent).toBe('The SDK could not be prepared on this machine.');
    expect(m2.textContent).not.toContain('weird_new_code');
    expect(m2.textContent).not.toContain('hibernating');
  });

  it('replaces an older read after a write and folds repeated notifications into one trailing report', async () => {
    const previous = globalThis.fetch;
    let finish!: (value: Response) => void;
    const old = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    let reads = 0;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url === '/api/p/deps/doctor' && ++reads === 2) return old;
      return previous(url, init);
    });
    await ui.renderAsync(<DependenciesPanel />);
    const seq = () => ui.host.querySelector('[data-deps-manifest-seq]')?.textContent;
    expect(seq()).toBe('#12');
    await act(async () => {
      notifyDepsChanged();
      notifyDepsChanged();
      notifyDepsChanged();
    });
    expect(reads).toBe(2);
    const check = ui.host.querySelector<HTMLButtonElement>('[data-deps-channel-summary] [data-action="check"]')!;
    await act(async () => check.click());
    expect(seq()).toBe('#13');
    await act(async () => finish(Response.json(makeDoctor())));
    expect(seq()).toBe('#13');
    expect(reads).toBe(3);
    expect(calls.some((c) => c.url === '/api/p/deps/status')).toBe(false);
  });

  it('runs Check for updates, overrides a version in a dialog, and rolls back', async () => {
    await ui.renderAsync(<DependenciesPanel />);
    await flush();

    // 1. Check for updates
    const checkBtn = ui.host.querySelector('[data-deps-channel-summary] [data-action="check"]') as HTMLButtonElement;
    expect(checkBtn.getAttribute('aria-disabled')).toBeNull();
    await act(async () => checkBtn.click());
    await flush();
    expect(calls.some((c) => c.method === 'POST' && c.url === '/api/p/deps/check')).toBe(true);
    expect(ui.host.querySelector('[data-deps-check-result]')?.textContent).toContain('#13');
    expect(ui.host.querySelector('[data-deps-check-result]')?.textContent).toContain('(Stable)');
    expect(ui.host.querySelector('[data-deps-manifest-seq]')?.textContent).toBe('#13');

    // 2. Override code-server in a dialog, not in the table's cell
    const overrideBtn = ui.host.querySelector('[data-dep-override-btn="code-server"]') as HTMLButtonElement;
    await act(async () => overrideBtn.click());
    const form = document.querySelector('[role="dialog"]') as HTMLFormElement;
    expect(form).not.toBeNull();
    expect(form.getAttribute('aria-label')).toBe('Override VS Code (code-server)');
    expect(form.getAttribute('data-dep-override-form')).toBe('code-server');
    expect(ui.host.querySelector('[data-dep-override-form]')).toBeNull();
    expect(form.querySelector('[data-dep-override-warning]')?.textContent).toContain('Manual overrides supersede');
    expect((form.querySelector('input[name="version"]') as HTMLInputElement).value).toBe('4.144.0');

    // Update version input via native value setter for React controlled input
    const versionInput = form.querySelector('input[name="version"]') as HTMLInputElement;
    await fillInput(versionInput, '4.155.0');
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();

    const putCall = calls.find((c) => c.method === 'PUT' && c.url === '/api/p/deps/override');
    expect(putCall?.body).toMatchObject({
      id: 'code-server',
      version: '4.155.0',
      expectedRevision: 'seen',
    });
    // Saved: the dialog closes and the row shows the override.
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(ui.host.querySelector('[data-deps-table] [data-sel-id="code-server"] [data-dep-status="overridden"]')?.textContent).toBe(
      'Overridden',
    );

    // 3. Rollback override: the row's actions are inline icon buttons, named
    // in their tooltips.
    const rollbackBtn = ui.host.querySelector('[data-dep-rollback-btn="code-server"]') as HTMLButtonElement;
    expect(rollbackBtn).not.toBeNull();
    expect(rollbackBtn.classList.contains('ui-icon-button')).toBe(true);
    expect(rollbackBtn.getAttribute('data-size')).toBe('sm');
    expect(rollbackBtn.getAttribute('aria-label')).toBe(depsEn['deps.override.rollback']);
    expect(ui.host.querySelector('[data-dep-override-btn="code-server"]')!.getAttribute('aria-label')).toBe(depsEn['deps.override.button']);
    await act(async () => rollbackBtn.click());
    // It asks first, naming who pinned it.
    const ask = useDialog.getState().current;
    expect(ask?.kind).toBe('confirm');
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    await act(async () => {
      if (ask?.kind === 'confirm') ask.resolve(true);
    });
    await flush();
    expect(calls.some((c) => c.method === 'DELETE' && c.url === '/api/p/deps/override/code-server?expectedRevision=seen')).toBe(true);
    expect(ui.host.querySelector('[data-dep-rollback-btn="code-server"]')).toBeNull();
  });

  it('cancels the override dialog without a request, and keeps it open with the error when saving fails', async () => {
    await ui.renderAsync(<DependenciesPanel />);
    await flush();

    const open = async () => {
      await act(async () => (ui.host.querySelector('[data-dep-override-btn="code-server"]') as HTMLButtonElement).click());
      return document.querySelector('[role="dialog"]') as HTMLFormElement;
    };
    // Cancel closes it.
    let dialog = await open();
    await act(async () => (dialog.querySelector('[data-dep-override-cancel]') as HTMLButtonElement).click());
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    // So does Escape.
    dialog = await open();
    await act(async () => dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);

    // A refused override keeps the dialog, with the reason in words.
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      calls.push({ method: init?.method ?? 'GET', url });
      return new Response(JSON.stringify({ error: 'offline', message: 'hub is offline' }), { status: 400 });
    });
    dialog = await open();
    await act(async () => {
      dialog.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(document.querySelector('[data-dep-override-error]')?.textContent).toBe(depsEn['deps.error.offline']);
  });

  it('explains an invalid manifest cache on a pinned channel', async () => {
    currentDoctor = makeDoctor({
      channel: 'pinned',
      manifestUrl: '',
      manifestCacheIssue: 'invalid',
    });
    await ui.renderAsync(<DependenciesPanel />);
    await flush();

    expect(ui.host.querySelector('[data-deps-airgap-note]')).not.toBeNull();
    expect(ui.host.textContent).toContain(depsEn['deps.error.manifest_cache_invalid']);
    const check = ui.host.querySelector('[data-deps-channel-summary] [data-action="check"]') as HTMLButtonElement;
    expect(check.getAttribute('aria-disabled')).toBe('true');
    expect(hoverText(check)).toContain(depsEn['deps.error.manifest_cache_invalid']);
  });

  it('uses no hardcoded colors in the panel and override dialog', async () => {
    await ui.renderAsync(<DependenciesPanel />);
    await flush();
    const overrideBtn = ui.host.querySelector('[data-dep-override-btn="claude-agent-sdk"]') as HTMLButtonElement;
    await act(async () => overrideBtn.click());
    for (const el of document.body.querySelectorAll('[style]')) {
      const styleAttr = el.getAttribute('style') ?? '';
      expect(styleAttr).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(styleAttr).not.toMatch(/\brgba?\s*\(/i);
    }
  });

  it('keeps checkDepsUpdates running across panel unmount, moves task to background, and shows results on remount', async () => {
    let finishCheck!: (res: Response) => void;
    let checkSignal: AbortSignal | undefined;
    const baseFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url === '/api/p/deps/check' && init?.method === 'POST') {
        checkSignal = init.signal ?? undefined;
        return new Promise<Response>((resolve) => {
          finishCheck = resolve;
        });
      }
      return baseFetch(url, init);
    });

    await ui.renderAsync(<DependenciesPanel />);
    await flush();

    const checkBtn = ui.host.querySelector<HTMLButtonElement>('[data-deps-channel-summary] [data-action="check"]')!;
    await act(async () => checkBtn.click());
    expect(checkSignal?.aborted).toBe(false);
    expect(tasks()).toHaveLength(1);
    expect(tasks()[0]!.background).toBe(false);

    // Switch Settings pages / leave Settings (unmounts DependenciesPanel).
    ui.unmount();
    expect(checkSignal?.aborted).toBe(false);
    expect(tasks()).toHaveLength(1);
    expect(tasks()[0]!.background).toBe(true);

    // Hub finishes while unmounted.
    currentStatus = makeStatus({ manifestSeq: 13 });
    currentDoctor = makeDoctor({
      manifest: { ...currentDoctor.manifest, seq: 13 },
    });
    await act(async () => {
      finishCheck(
        Response.json({
          ok: true,
          seq: 13,
          channel: 'stable',
          publishedAt: '2026-12-05T00:00:00Z',
          expiresAt: '2027-01-01T00:00:00Z',
          checkedAt: '2026-12-05T01:00:00Z',
          keyId: 'release-2026-v1',
          changed: [{ id: 'code-server', from: '4.144.0', to: '4.150.0' }],
          status: currentStatus,
        }),
      );
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(tasks()).toHaveLength(0);

    // Remounting shows the retained check result immediately.
    await ui.renderAsync(<DependenciesPanel />);
    await flush();
    expect(ui.host.querySelector('[data-deps-check-result]')?.textContent).toContain('#13');
    expect(ui.host.querySelector('[data-deps-manifest-seq]')?.textContent).toBe('#13');
  });

  it('keeps SDK update alive across unmount, bridges task progress, and toasts failures when hidden', async () => {
    let finishUpdate!: (res: Response) => void;
    let updateSignal: AbortSignal | undefined;
    const baseFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url === '/api/p/deps/sdk/check') return Response.json({ version: '0.3.355' });
      if (url === '/api/p/deps/sdk/update') {
        updateSignal = init?.signal ?? undefined;
        return new Promise<Response>((resolve) => {
          finishUpdate = resolve;
        });
      }
      return baseFetch(url, init);
    });

    await ui.renderAsync(<DependenciesPanel />);
    await flush();
    await act(async () => ui.host.querySelector<HTMLButtonElement>('[data-dep-update-btn]')!.click());
    await flush();
    const ask = useDialog.getState().current;
    expect(ask?.kind).toBe('confirm');

    // Unmount panel BEFORE user clicks Confirm in the dialog!
    ui.unmount();
    expect(useDialog.getState().current).toBe(ask);

    await act(async () => {
      if (ask?.kind === 'confirm') ask.resolve(true);
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(updateSignal?.aborted).toBe(false);
    expect(tasks()).toHaveLength(1);
    expect(tasks()[0]!.background).toBe(true);

    // Server fails while panel is still unmounted -> global error toast fires.
    await act(async () => {
      finishUpdate(Response.json({ error: 'offline' }, { status: 400 }));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(tasks()).toHaveLength(0);
    expect(useStore.getState().toasts).toContainEqual(
      expect.objectContaining({
        msg: depsEn['deps.error.offline'],
        kind: 'error',
      }),
    );

    // Remounting shows the retained error banner.
    await ui.renderAsync(<DependenciesPanel />);
    await flush();
    expect(ui.host.querySelector('[data-deps-error]')?.textContent).toBe(depsEn['deps.error.offline']);
  });

  it('does not abort setDepOverride or rollbackDepOverride on unmount and aborts on resident teardown', async () => {
    let finishOverride!: (res: Response) => void;
    let overrideSignal: AbortSignal | undefined;
    const baseFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url === '/api/p/deps/override' && init?.method === 'PUT') {
        overrideSignal = init.signal ?? undefined;
        return new Promise<Response>((resolve) => {
          finishOverride = resolve;
        });
      }
      return baseFetch(url, init);
    });

    const release = mountResidents(install);
    try {
      await ui.renderAsync(<DependenciesPanel />);
      await flush();

      await act(async () => ui.host.querySelector<HTMLButtonElement>('[data-dep-override-btn="code-server"]')!.click());
      const form = document.querySelector('[role="dialog"]') as HTMLFormElement;
      await fillInput(form.querySelector('input[name="version"]') as HTMLInputElement, '4.160.0');
      await act(async () => {
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      });
      expect(overrideSignal?.aborted).toBe(false);

      // Unmount panel while override save is in flight -> NOT aborted.
      ui.unmount();
      expect(overrideSignal?.aborted).toBe(false);

      // Resident teardown aborts active work.
      release();
      expect(overrideSignal?.aborted).toBe(true);
      finishOverride(Response.json({ ok: true }));
    } finally {
      release();
      resetDepsWork();
    }
  });
});
