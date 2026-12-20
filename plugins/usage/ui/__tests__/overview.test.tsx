// @vitest-environment jsdom

import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { withTestRoot } from '@test/teardown';
import { withPlugins, stubHubPlugin } from '@test/plugins';
import { fakeHubPlugins } from '@test/settings';
import { OverviewView } from '../views/OverviewView';

const ui = withTestRoot();
withPlugins([stubHubPlugin('ai')]);
afterEach(() => {
  vi.unstubAllGlobals();
});

it('replaces the AI summary read even when two activations span one render', async () => {
  const reads: Array<{ signal: AbortSignal; reply: (n: number) => void }> = [];
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    if (!url.startsWith('/api/p/ai/usage')) return Promise.resolve(Response.json({}));
    return new Promise<Response>((resolve) => {
      reads.push({ signal: init.signal!, reply: (requests) => resolve(Response.json({ totals: { requests } })) });
    });
  });
  const ai = (value: boolean) => fakeHubPlugins({ 'plugins.ai.enabled': { value, source: 'global' } });
  ai(true);
  await ui.renderAsync(<OverviewView now={0} accounts={[]} />);
  const card = () => ui.host.querySelector('[data-ai-usage-summary]');
  expect(reads).toHaveLength(1);
  await act(async () => {
    ai(false);
    ai(true);
  });
  expect(reads).toHaveLength(2);
  expect(reads[0]!.signal.aborted).toBe(true);
  await act(async () => {
    reads[1]!.reply(234);
    reads[0]!.reply(123);
  });
  expect(card()?.textContent).toContain('234');
  expect(card()?.textContent).not.toContain('123');
  await act(async () => ai(false));
  expect(card()).toBeNull();
});
