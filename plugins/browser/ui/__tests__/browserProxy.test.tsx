// @vitest-environment jsdom
// @vitest-environment-options {"url": "https://veldr.localhost/"}
//
// Hosts through a node: the pane's menu, the mark beside the address and the
// failed page's way out, and the rules in the Port Forwards panel.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { fillInput } from '@workspace/ui/testing/input';
import { isItem } from '@workspace/ui/contextMenu';
import { t } from '@host/i18n';
import { inPanel } from '@test/panel';
import { machineState, readyMachine, seedMachines } from '@test/hub';
import { resetNativeViews } from '@host/nativeViews';
import { ForwardsPanel } from '../ForwardsPanel';
import { browserPaneMenu } from '../paneMenu';
import { loadProxyRules } from '../proxyRules';
import { click, createFakeDesktopHost, fakeBrowserApi, flush, mountPane, type FakeDesktopHost, type Harness } from './browserHarness';

let h: Harness | undefined;
let desktop: FakeDesktopHost;
let root: Root | undefined;

beforeEach(() => {
  desktop = createFakeDesktopHost();
  desktop.install();
  fakeBrowserApi();
});
afterEach(() => {
  h?.unmount();
  h = undefined;
  if (root) act(() => root!.unmount());
  root = undefined;
  document.body.replaceChildren();
  desktop.uninstall();
  resetNativeViews();
  vi.unstubAllGlobals();
});

const rule = (pattern: string, machine = 'a', hubId = 'local') => ({ pattern, machine, hubId, enabled: true });
const names = { machine: 'Box', host: 'git.corp.com' };
const item = (label: string) =>
  browserPaneMenu('a', h!.view())
    .filter(isItem)
    .find((e) => e.label === label);

it("turns the proxy on and off for the page's host", async () => {
  h = await mountPane({ url: 'https://git.corp.com/x' });
  await flush();
  expect(h.host.querySelector('.browser-via')).toBeNull();
  await act(async () => item(t('browser.proxy.use', names))!.run!());
  await flush();
  expect(desktop.proxyRules).toEqual([rule('git.corp.com')]);
  expect(h.host.querySelector('.browser-via')?.textContent).toBe(t('browser.proxy.via', names));
  await act(async () => item(t('browser.proxy.stop', names))!.run!());
  await flush();
  expect(desktop.proxyRules).toEqual([]);
});

it('leads to the rules when a wider one applies, and offers nothing for a forwarded port', async () => {
  desktop.proxyRules = [rule('*.corp.com')];
  h = await mountPane({ url: 'https://git.corp.com/' });
  await flush();
  expect(item(t('browser.proxy.manage', names))).toBeDefined();
  expect(item(t('browser.proxy.use', names))).toBeUndefined();
  h.unmount();
  h = await mountPane({ url: 'http://localhost:3000/', m: 'a', port: 3000 }, { asked: true });
  await flush();
  const labels = browserPaneMenu('a', h.view()).filter(isItem);
  expect(labels.some((e) => e.label.includes('localhost'))).toBe(false);
});

it('says which node failed, and turns the rule off', async () => {
  desktop.proxyRules = [rule('*.corp.com')];
  h = await mountPane({ url: 'https://git.corp.com/' });
  await flush();
  const url = 'https://git.corp.com/';
  await act(async () =>
    desktop.emitNavState({
      viewId: 'a|p1',
      url,
      title: '',
      favicon: '',
      loading: false,
      canGoBack: false,
      canGoForward: false,
      error: { code: -120, text: 'ERR_SOCKS_CONNECTION_FAILED', url },
    }),
  );
  const notice = h.host.querySelector('[data-notice="proxy-failed"]')!;
  expect(notice.textContent).toContain(t('browser.proxy.failed', names));
  await click(notice.querySelector('[data-action="proxy-off"]'));
  await flush();
  expect(desktop.proxyRules).toEqual([{ ...rule('*.corp.com'), enabled: false }]);
});

it('lists every rule in the panel, checks a new one as it is typed, and turns one off', async () => {
  desktop.proxyRules = [rule('*.corp.com', 'gone'), rule('10.0.0.0/8', 'b', 'other-hub')];
  seedMachines([readyMachine('a', { label: 'Box' }), machineState('gone', { label: 'Gone', status: 'error' })]);
  const el = document.createElement('div');
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(inPanel(ForwardsPanel)));
  await act(loadProxyRules);
  await flush();
  const row = (p: string) => el.querySelector(`[data-proxy-rule="${p}"]`)!;
  expect(row('*.corp.com').textContent).toContain(t('browser.proxy.offline'));
  expect(row('10.0.0.0/8').textContent).toContain(t('browser.proxy.viaOther', { machine: 'b' }));

  await click(el.querySelector('[data-action="add-proxy-rule"]'));
  const input = el.querySelector<HTMLInputElement>('.proxy-rules .ports-form input')!;
  const enter = () => act(async () => void input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  await fillInput(input, 'localhost');
  await enter();
  await flush();
  expect(el.textContent).toContain(t('browser.proxy.error.invalid_pattern'));
  expect(desktop.proxyRules).toHaveLength(2);
  await fillInput(input, 'wiki.corp.com');
  await enter();
  await flush();
  expect(desktop.proxyRules.at(-1)).toEqual(rule('wiki.corp.com'));
  expect(el.querySelector('.proxy-rules .ports-form')).toBeNull();

  await click(el.querySelector(`[aria-label="${t('browser.proxy.enable', { host: '10.0.0.0/8' })}"]`));
  await flush();
  expect(desktop.proxyRules.find((r) => r.pattern === '10.0.0.0/8')?.enabled).toBe(false);
});
