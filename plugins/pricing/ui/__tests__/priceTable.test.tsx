// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { withTestRoot } from '@test/teardown';
import { t } from '@host/i18n';
import { useStore } from '../../../../renderer/src/state/store';
import { PriceTable } from '../PriceTable';
import { bindPricingWork, resetPricingWork } from '../work';

const ui = withTestRoot();
beforeEach(() => {
  resetPricingWork();
  useStore.setState({ connected: true, toasts: [] });
});
afterEach(async () => {
  await act(async () => ui.unmount());
  resetPricingWork();
  useStore.setState({ toasts: [] });
  vi.unstubAllGlobals();
});

const version = 'a'.repeat(64);
const hour = 3_600_000;

/** The hub: its status, and what POST /check answers (an error code or
 * whether the table changed). */
function hub(status: Record<string, unknown>, check: () => string | boolean) {
  vi.stubGlobal('fetch', async (url: string) => {
    if (!url.endsWith('/check'))
      return Response.json({
        offline: false,
        version,
        models: 2345,
        ...status,
      });
    const r = check();
    return typeof r === 'string' ? Response.json({ error: r }, { status: 502 }) : Response.json({ version, changed: r });
  });
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

it('says which table is in force, when it was fetched and when it is checked next', async () => {
  const now = Date.now();
  hub(
    {
      checkedAt: new Date(now - 3 * hour).toISOString(),
      nextAt: new Date(now + 21 * hour).toISOString(),
    },
    () => false,
  );
  await ui.renderAsync(<PriceTable />);
  await act(settle);
  const text = ui.host.textContent!;
  expect(text).toContain('LiteLLM price table, fetched 3 hours ago, 2345 models');
  expect(text).toContain('Next check in 21 hours.');
  expect(ui.host.querySelector('[role=alert]')).toBeNull();
});

it('shows why the last automatic check failed', async () => {
  const now = Date.now();
  hub(
    {
      checkedAt: new Date(now - 30 * hour).toISOString(),
      attemptedAt: new Date(now - 2 * hour).toISOString(),
      failure: 'manifest_url_refused',
    },
    () => false,
  );
  await ui.renderAsync(<PriceTable />);
  await act(settle);
  expect(ui.host.querySelector('[role=alert]')!.textContent).toBe(
    t('pricing.table.failedAt', {
      when: '2 hours ago',
      reason: t('pricing.error.address'),
    }),
  );
});

it('fetches on demand: a failure says why, a retry says whether the table changed', async () => {
  let answer: string | boolean = 'pricing_invalid';
  hub({ checkedAt: new Date().toISOString() }, () => answer);
  await ui.renderAsync(<PriceTable />);
  const buttons = ui.host.querySelectorAll('button');
  expect([...buttons].map((b) => b.textContent)).toEqual([t('pricing.refresh')]);
  const fetchNow = () =>
    act(async () => {
      buttons[0]!.click();
      await settle();
    });
  await fetchNow();
  expect(ui.host.querySelector('[role=alert]')!.textContent).toBe(t('error.pricing_invalid'));
  answer = false;
  await fetchNow();
  expect(ui.host.querySelector('[role=alert]')).toBeNull();
  expect(ui.host.querySelector('[role=status]')!.textContent).toBe(t('pricing.table.unchanged'));
  answer = true;
  await fetchNow();
  expect(ui.host.querySelector('[role=status]')!.textContent).toBe(t('pricing.table.updated'));
});

it('keeps checkPricing running across Settings unmount, retains busy/outcome on remount, and toasts failures when hidden', async () => {
  let finishCheck!: (res: Response) => void;
  let checkSignal: AbortSignal | undefined;

  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (!url.endsWith('/check'))
      return Response.json({
        offline: false,
        version,
        models: 2345,
        checkedAt: new Date().toISOString(),
      });
    checkSignal = init?.signal ?? undefined;
    return new Promise<Response>((resolve) => {
      finishCheck = resolve;
    });
  });

  await ui.renderAsync(<PriceTable />);
  await act(settle);
  await act(async () => ui.host.querySelector('button')!.click());
  expect(checkSignal?.aborted).toBe(false);

  // Navigate away in Settings -> unmounts PriceTable without aborting POST /check.
  await act(async () => ui.unmount());
  expect(checkSignal?.aborted).toBe(false);

  // Remount while still in flight -> shows busy Fetching… state immediately.
  await ui.renderAsync(<PriceTable />);
  await act(settle);
  const busyBtn = ui.host.querySelector('button')!;
  expect(busyBtn.textContent).toBe(t('pricing.table.checking'));
  expect(busyBtn.disabled).toBe(true);

  // Unmount again, then resolve -> remounting retains the settled outcome.
  await act(async () => ui.unmount());
  await act(async () => {
    finishCheck(Response.json({ version, changed: true }));
    await settle();
  });

  await ui.renderAsync(<PriceTable />);
  await act(settle);
  expect(ui.host.querySelector('[role=status]')!.textContent).toBe(t('pricing.table.updated'));

  // Failure while unmounted emits global error toast and shows alert on remount.
  await act(async () => ui.host.querySelector('button')!.click());
  await act(async () => ui.unmount());
  expect(checkSignal?.aborted).toBe(false);

  await act(async () => {
    finishCheck(Response.json({ error: 'offline' }, { status: 502 }));
    await settle();
  });
  expect(useStore.getState().toasts).toContainEqual(expect.objectContaining({ msg: t('pricing.error.offline'), kind: 'error' }));

  await ui.renderAsync(<PriceTable />);
  await act(settle);
  expect(ui.host.querySelector('[role=alert]')!.textContent).toBe(t('pricing.error.offline'));

  // Plugin deactivation aborts active check and clears retained state.
  const pluginAc = new AbortController();
  await act(async () => {
    bindPricingWork(pluginAc.signal);
  });
  await act(async () => ui.host.querySelector('button')!.click());
  expect(checkSignal?.aborted).toBe(false);
  await act(async () => {
    pluginAc.abort();
    await settle();
  });
  expect(checkSignal?.aborted).toBe(true);
});
