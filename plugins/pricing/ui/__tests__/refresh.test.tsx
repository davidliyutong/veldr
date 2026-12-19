// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { withTestRoot } from '@test/teardown';
import { RefreshPrices } from '../RefreshPrices';

const ui = withTestRoot();
afterEach(() => {
  vi.unstubAllGlobals();
});
it('shows only a manual refresh failure and clears it after retry', async () => {
  let fails = true;
  vi.stubGlobal('fetch', async (url: string) =>
    url.endsWith('/check') && fails
      ? Response.json({ error: 'pricing_invalid' }, { status: 502 })
      : Response.json({ version: 'a'.repeat(64) }),
  );
  await ui.renderAsync(<RefreshPrices />);
  const buttons = ui.host.querySelectorAll('button');
  expect(buttons).toHaveLength(1);
  const refresh = () =>
    act(async () => {
      buttons[0]!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  await refresh();
  expect(ui.host.querySelector('[role=alert]')).not.toBeNull();
  fails = false;
  await refresh();
  expect(ui.host.querySelector('[role=alert]')).toBeNull();
});
