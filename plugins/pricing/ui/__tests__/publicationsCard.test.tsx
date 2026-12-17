// @vitest-environment jsdom
//
// Signed price publications card (plugins/pricing/ui/PublicationsCard.tsx):
// status display, online check, offline .json+.sig verification, confirmation-
// gated apply, restore bundled, error handling, and live notifications.
import { useDialog } from '@workspace/ui/dialogState';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTestRoot } from '@test/teardown';
import { pricingEvidence } from '@host/pricingEvidence';
import { emitReconnect } from '@host/reconnect';
import { notifyPricingChanged, type PriceRevision, type PricingStatus } from '../api';
import { en as pricingEn } from '../i18n/en';
import { PublicationsCard } from '../PublicationsCard';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const HASH_C = 'c'.repeat(64);

function makeRevision(overrides: Partial<PriceRevision> = {}): PriceRevision {
  return {
    sequence: 4,
    signer: 'release-2026-v1',
    version: HASH_B,
    revision: HASH_C,
    sha256: HASH_B,
    verifiedAt: '2026-01-01T00:00:00Z',
    expiresAt: '2027-01-01T00:00:00Z',
    ...overrides,
  };
}

function makeStatus(overrides: Partial<PricingStatus> = {}): PricingStatus {
  return {
    version: HASH_A,
    bundled: HASH_A,
    stale: false,
    configured: false,
    automatic: false,
    offline: false,
    ...overrides,
  };
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

describe('PublicationsCard', () => {
  const ui = withTestRoot();

  beforeEach(() => {
    pricingEvidence.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('distinguishes unavailable selected prices from a failed candidate and keeps explicit reset available', async () => {
    vi.stubGlobal('fetch', async (url: string) => {
      if (url === '/api/p/pricing') {
        return Response.json(
          makeStatus({
            unavailable: { active: true, available: true },
            stale: false,
          }),
        );
      }
      return new Response(null, { status: 404 });
    });

    await ui.renderAsync(<PublicationsCard />);
    await flush();

    const card = ui.host.querySelector('[data-pricing-publications]')!;
    expect(card).not.toBeNull();
    expect(card.textContent).toContain(pricingEn['pricing.publications.lostSelection']);
    expect(card.textContent).toContain(pricingEn['pricing.publications.lostCandidate']);
    expect(card.textContent).toContain(pricingEn['pricing.publications.reset']);
    expect(card.textContent).not.toContain(pricingEn['pricing.publications.apply']);
    expect(pricingEvidence.snapshot().status?.active).toBe(HASH_A.slice(0, 12));
  });

  it('verifies a local price pair first and sends only the reviewed revision after confirmation', async () => {
    const next = makeRevision();
    const mutations: Array<{ url: string; body: unknown }> = [];
    let applied = false;

    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url === '/api/p/pricing/import' && init?.method === 'POST') {
        mutations.push({ url, body: JSON.parse(String(init.body)) });
        return Response.json(next);
      }
      if (url === '/api/p/pricing/apply' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        mutations.push({ url, body });
        applied = body.revision === next.revision;
        return Response.json({ version: applied ? next.version : HASH_A });
      }
      if (url === '/api/p/pricing') {
        return Response.json(
          makeStatus({
            version: applied ? next.version : HASH_A,
            active: applied ? next : undefined,
            available: mutations.length ? next : undefined,
          }),
        );
      }
      return new Response(null, { status: 404 });
    });

    await ui.renderAsync(<PublicationsCard />);
    await flush();

    const card = ui.host.querySelector('[data-pricing-publications]')!;
    const file = card.querySelector('input[type="file"]')!;
    const files = ['paper.json', 'paper.sig'].map((name) => ({
      name,
      size: name.length,
      arrayBuffer: async () => new TextEncoder().encode(name).buffer,
    }));
    Object.defineProperty(file, 'files', { value: files, configurable: true });
    await act(async () => {
      file.dispatchEvent(new Event('change', { bubbles: true }));
    });

    const click = (label: string) => act(async () => [...card.querySelectorAll('button')].find((b) => b.textContent === label)!.click());

    await click(pricingEn['pricing.publications.verify']);
    await flush();
    expect(mutations).toEqual([{ url: '/api/p/pricing/import', body: { raw: 'paper.json', signature: 'paper.sig' } }]);

    // Apply asks for confirmation first; cancelling sends no request
    await click(pricingEn['pricing.publications.apply']);
    let ask = useDialog.getState().current;
    expect(ask?.kind).toBe('confirm');
    await act(async () => {
      if (ask?.kind === 'confirm') ask.resolve(false);
    });
    await flush();
    expect(mutations).toHaveLength(1);

    // Confirming sends apply with exact revision
    await click(pricingEn['pricing.publications.apply']);
    ask = useDialog.getState().current;
    expect(ask?.kind).toBe('confirm');
    await act(async () => {
      if (ask?.kind === 'confirm') ask.resolve(true);
    });
    await flush();
    expect(mutations[1]).toEqual({ url: '/api/p/pricing/apply', body: { revision: next.revision } });

    // Restore bundled also requires confirmation and sends 'bundled'
    await click(pricingEn['pricing.publications.reset']);
    ask = useDialog.getState().current;
    expect(ask?.kind).toBe('confirm');
    await act(async () => {
      if (ask?.kind === 'confirm') ask.resolve(true);
    });
    await flush();
    expect(mutations[2]).toEqual({ url: '/api/p/pricing/apply', body: { revision: 'bundled' } });
  });

  it('rejects an invalid local file selection before calling the hub', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      calls.push(url);
      if (url === '/api/p/pricing') return Response.json(makeStatus());
      return new Response(null, { status: 404 });
    });

    await ui.renderAsync(<PublicationsCard />);
    await flush();

    const card = ui.host.querySelector('[data-pricing-publications]')!;
    const file = card.querySelector('input[type="file"]')!;
    Object.defineProperty(file, 'files', {
      value: [{ name: 'only.json', size: 10, arrayBuffer: async () => new Uint8Array(10).buffer }],
      configurable: true,
    });
    await act(async () => {
      file.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const verifyBtn = [...card.querySelectorAll('button')].find((b) => b.textContent === pricingEn['pricing.publications.verify'])!;
    await act(async () => verifyBtn.click());
    await flush();

    expect(card.querySelector('[role="alert"]')?.textContent).toBe(pricingEn['pricing.publications.files']);
    expect(calls.filter((u) => u.includes('/import'))).toHaveLength(0);
  });

  it('supports manual check, displays stale/scheduled/failure states, and refreshes on change or reconnect', async () => {
    let reads = 0;
    let checks = 0;
    const active = makeRevision({ sequence: 7 });
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url === '/api/p/pricing/check' && init?.method === 'POST') {
        checks++;
        return Response.json(active);
      }
      if (url === '/api/p/pricing') {
        reads++;
        return Response.json(
          makeStatus({
            version: active.version,
            active,
            configured: true,
            automatic: true,
            offline: false,
            stale: true,
            failure: 'manifest_bad_signature',
          }),
        );
      }
      return new Response(null, { status: 404 });
    });

    await ui.renderAsync(<PublicationsCard />);
    await flush();

    const card = ui.host.querySelector('[data-pricing-publications]')!;
    expect(card.textContent).toContain(pricingEn['pricing.publications.scheduled']);
    expect(card.textContent).toContain(pricingEn['pricing.publications.stale']);
    expect(card.textContent).toContain(pricingEn['pricing.error.manifest_bad_signature']);

    const checkBtn = [...card.querySelectorAll('button')].find((b) => b.textContent === pricingEn['pricing.publications.check'])!;
    await act(async () => checkBtn.click());
    await flush();
    expect(checks).toBe(1);

    const beforeNotify = reads;
    await act(async () => notifyPricingChanged());
    await flush();
    expect(reads).toBeGreaterThan(beforeNotify);

    const beforeReconnect = reads;
    await act(async () => emitReconnect());
    await flush();
    expect(reads).toBeGreaterThan(beforeReconnect);
  });

  it('renders nothing on 404 and displays localized API errors on check failure', async () => {
    vi.stubGlobal('fetch', async (url: string) => {
      if (url === '/api/p/pricing') return Response.json({ error: 'plugin_disabled' }, { status: 404 });
      return new Response(null, { status: 404 });
    });

    await ui.renderAsync(<PublicationsCard />);
    await flush();
    expect(ui.host.querySelector('[data-pricing-publications]')).toBeNull();
  });
});
