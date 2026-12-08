// @vitest-environment jsdom
// Settings › Machines › Known Hosts (components/settings/KnownHosts.tsx):
// the keys the hub's ssh trusts, a hashed name shown as such, one removed
// after a question; nothing to remove on a read-only page.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KnownHosts } from '../components/settings/KnownHosts';
import { useDialog } from '../dialog';
import { setLocale, t } from '../i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const FP = `SHA256:${'A'.repeat(43)}`;
let host: HTMLElement;
let root: Root;
let hosts: Array<Record<string, unknown>>;
const calls: Array<[string, string]> = [];
const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

beforeEach(() => {
  setLocale('en');
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  calls.length = 0;
  hosts = [
    { id: 'a'.repeat(16), hosts: ['gpu', '10.0.0.5'], hashed: false, keyType: 'ssh-ed25519', fingerprint: FP },
    { id: 'b'.repeat(16), hosts: [], hashed: true, keyType: 'ssh-rsa', fingerprint: FP },
  ];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push([init?.method ?? 'GET', String(url)]);
      if (init?.method === 'DELETE') {
        hosts = hosts.filter((h) => !String(url).endsWith(h.id as string));
        return new Response(JSON.stringify({ removed: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ file: '/home/u/.app/known_hosts', hosts }), { status: 200 });
    }),
  );
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe('known hosts in the settings', () => {
  it('lists the keys and removes one after a question', async () => {
    await act(async () => root.render(createElement(KnownHosts, { viewOnly: false })));
    await flush();
    const rows = () => [...host.querySelectorAll<HTMLElement>('[data-known-host]')];
    expect(rows().map((r) => r.querySelector('.ui-row-title')?.textContent)).toEqual(['gpu, 10.0.0.5', t('settings.knownHosts.hashed')]);
    expect(rows()[0]!.textContent).toContain(`ssh-ed25519 ${FP}`);
    expect(host.textContent).toContain('/home/u/.app/known_hosts');
    await act(async () => rows()[1]!.querySelector<HTMLButtonElement>('button')!.click());
    const asked = useDialog.getState().current!;
    expect(asked).toMatchObject({
      kind: 'confirm',
      danger: true,
      title: t('settings.knownHosts.removeTitle', { names: t('settings.knownHosts.hashed') }),
    });
    await act(async () => {
      useDialog.setState({ current: undefined });
      (asked as { resolve(ok: boolean): void }).resolve(true);
    });
    await flush();
    expect(calls).toContainEqual(['DELETE', `/api/machines/known-hosts/${'b'.repeat(16)}`]);
    expect(rows()).toHaveLength(1);
  });

  it('offers no removal on a read-only page', async () => {
    await act(async () => root.render(createElement(KnownHosts, { viewOnly: true })));
    await flush();
    expect(host.querySelectorAll('[data-known-host]')).toHaveLength(2);
    expect(host.querySelector('[data-known-host] button')).toBeNull();
  });
});
