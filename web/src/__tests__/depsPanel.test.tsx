// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DependenciesPanel } from '../components/settings/DependenciesPanel';
import { depsEn } from '../i18n/deps.en';
import { depsZhCN } from '../i18n/deps.zh-CN';
import type { DependencyDoctorReport, DepsStatusResponse } from '../lib/depsApi';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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
      'model-catalog': { version: 'abi-1-deadbeef', sha256: 'b'.repeat(64), source: 'compiled' },
    },
    fallback: {
      enabled: true,
      preferred: '',
      available: true,
      recommended: 'sub_kimi',
      candidates: ['sub_kimi', 'sub_grok', 'local'],
      outcome: 'priority_selected',
    },
    ...overrides,
  };
}

function makeDoctor(overrides: Partial<DependencyDoctorReport> = {}): DependencyDoctorReport {
  return {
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
    fallback: {
      enabled: true,
      preferred: '',
      available: true,
      recommended: 'sub_kimi',
      candidates: ['sub_kimi', 'sub_grok', 'local'],
      outcome: 'priority_selected',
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
    ],
    hubProviders: [
      { id: 'sub_claude', type: 'agent', enabled: true, available: true, isolation: 'strict' },
      { id: 'sub_kimi', type: 'agent', enabled: true, available: true, isolation: 'ephemeral_home' },
      { id: 'sub_agy', type: 'agent', enabled: true, available: false, isolation: 'opt_in', reason: 'opt_in_required' },
    ],
    machines: [
      {
        id: 'local',
        label: 'This computer',
        status: 'ready',
        platform: 'darwin/arm64',
        sdk: { state: 'ready', version: '0.3.330', checkedAt: '2026-12-05T00:00:00Z' },
        clis: [{ kind: 'claude', available: true, version: '2.1.5' }],
      },
    ],
    ...overrides,
  };
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });
}

describe('DependenciesPanel', () => {
  let host: HTMLDivElement;
  let root: Root;
  let currentStatus: DepsStatusResponse;
  let currentDoctor: DependencyDoctorReport;
  let calls: Array<{ method: string; url: string; body?: unknown }>;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    currentStatus = makeStatus();
    currentDoctor = makeDoctor();
    calls = [];

    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ method, url, body });

      if (url === '/api/p/deps/status' && method === 'GET') {
        return new Response(JSON.stringify(currentStatus), { status: 200 });
      }
      if (url === '/api/p/deps/doctor' && method === 'GET') {
        return new Response(JSON.stringify(currentDoctor), { status: 200 });
      }
      if (url === '/api/p/deps/check' && method === 'POST') {
        currentStatus = makeStatus({ manifestSeq: 13 });
        currentDoctor = makeDoctor({ manifest: { ...currentDoctor.manifest, seq: 13 } });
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
        const reqBody = body as { id: 'code-server'; version: string; reason?: string };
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
            override: { version: reqBody.version, pinnedAt: '2026-12-05T02:00:00Z', pinnedBy: 'admin', reason: reqBody.reason },
            status: currentStatus,
          }),
          { status: 200 },
        );
      }
      if (url.startsWith('/api/p/deps/override/') && method === 'DELETE') {
        currentDoctor = makeDoctor();
        return new Response(JSON.stringify({ ok: true, id: 'code-server', rolledBack: true, mode: 'removed', status: currentStatus }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 });
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it('renders channel summary, managed dependencies table, fallback policy, and Dependency Doctor matrix', async () => {
    await act(async () => root.render(createElement(DependenciesPanel)));
    await flush();

    expect(host.querySelector('[data-deps-manifest-seq]')?.textContent).toBe('#12');
    expect(host.querySelector('[data-dep-row="claude-agent-sdk"]')?.textContent).toContain('0.3.330');
    expect(host.querySelector('[data-dep-row="code-server"]')?.textContent).toContain('4.144.0');
    expect(host.querySelector('[data-deps-fallback-recommended]')?.textContent).toBe('sub_kimi');
    expect(host.querySelector('[data-doctor-machine="local"]')?.textContent).toContain('This computer');
    expect(host.querySelector('[data-doctor-machine="local"]')?.textContent).toContain('0.3.330');
    expect(host.querySelector('[data-deps-doctor-providers]')?.textContent).toContain('sub_agy (opt_in)');
  });

  it('runs Check for updates, opens Override form with security warning, saves override, and rolls back', async () => {
    await act(async () => root.render(createElement(DependenciesPanel)));
    await flush();

    // 1. Check for updates
    const checkBtn = host.querySelector('[data-deps-check-btn]') as HTMLButtonElement;
    expect(checkBtn.disabled).toBe(false);
    await act(async () => checkBtn.click());
    await flush();
    expect(calls.some((c) => c.method === 'POST' && c.url === '/api/p/deps/check')).toBe(true);
    expect(host.querySelector('[data-deps-check-result]')?.textContent).toContain('#13');
    expect(host.querySelector('[data-deps-manifest-seq]')?.textContent).toBe('#13');

    // 2. Open inline Override form for code-server
    const overrideBtn = host.querySelector('[data-dep-override-btn="code-server"]') as HTMLButtonElement;
    await act(async () => overrideBtn.click());
    const form = host.querySelector('[data-dep-override-form="code-server"]') as HTMLFormElement;
    expect(form).not.toBeNull();
    expect(form.querySelector('[data-dep-override-warning]')?.textContent).toContain('Manual overrides supersede');

    // Update version input via native value setter for React controlled input
    const versionInput = form.querySelector('input[name="version"]') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(versionInput, '4.155.0');
      versionInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();

    const putCall = calls.find((c) => c.method === 'PUT' && c.url === '/api/p/deps/override');
    expect(putCall?.body).toMatchObject({ id: 'code-server', version: '4.155.0' });
    expect(host.querySelector('[data-dep-row="code-server"] [data-dep-status="overridden"]')).not.toBeNull();

    // 3. Rollback override
    const rollbackBtn = host.querySelector('[data-dep-rollback-btn="code-server"]') as HTMLButtonElement;
    expect(rollbackBtn).not.toBeNull();
    await act(async () => rollbackBtn.click());
    await flush();
    expect(calls.some((c) => c.method === 'DELETE' && c.url === '/api/p/deps/override/code-server')).toBe(true);
    expect(host.querySelector('[data-dep-rollback-btn="code-server"]')).toBeNull();
  });

  it('disables mutating controls in viewOnly / non-admin mode and on air-gapped pinned channel', async () => {
    currentStatus = makeStatus({ channel: 'pinned', manifestUrl: '' });
    await act(async () => root.render(createElement(DependenciesPanel, { viewOnly: true, isAdmin: false })));
    await flush();

    expect(host.querySelector('[data-deps-admin-note]')).not.toBeNull();
    expect(host.querySelector('[data-deps-airgap-note]')).not.toBeNull();
    expect((host.querySelector('[data-deps-check-btn]') as HTMLButtonElement).disabled).toBe(true);
    expect((host.querySelector('[data-dep-override-btn="code-server"]') as HTMLButtonElement).disabled).toBe(true);
  });

  it('keeps depsEn and depsZhCN translations in exact key parity and uses zero hardcoded colors in rendered styles', async () => {
    const enKeys = Object.keys(depsEn).sort();
    const zhKeys = Object.keys(depsZhCN).sort();
    expect(zhKeys).toEqual(enKeys);
    for (const k of enKeys) {
      expect(depsEn[k as keyof typeof depsEn].trim().length).toBeGreaterThan(0);
      expect(depsZhCN[k as keyof typeof depsZhCN].trim().length).toBeGreaterThan(0);
    }

    await act(async () => root.render(createElement(DependenciesPanel)));
    await flush();
    const overrideBtn = host.querySelector('[data-dep-override-btn="claude-agent-sdk"]') as HTMLButtonElement;
    await act(async () => overrideBtn.click());
    for (const el of host.querySelectorAll('[style]')) {
      const styleAttr = el.getAttribute('style') ?? '';
      expect(styleAttr).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(styleAttr).not.toMatch(/\brgba?\s*\(/i);
    }
  });
});
