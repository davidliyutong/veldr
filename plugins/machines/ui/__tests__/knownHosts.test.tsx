// @vitest-environment jsdom
// Settings › Machines › Known Hosts (components/settings/KnownHosts.tsx):
// the keys the hub's ssh trusts, a hashed name shown as such, one removed
// after a question; nothing to remove on a read-only page.
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KnownHosts } from '../KnownHosts';
import { useSshList } from '../useSshList';
import { useDialog } from '@workspace/ui/dialogState';
import { useStore } from '../../../../renderer/src/state/store';
import { setLocale, t } from '../../../../renderer/src/i18n';

const FP = `SHA256:${'A'.repeat(43)}`;
const ui = withTestRoot();
let hosts: Array<Record<string, unknown>>;
const calls: Array<[string, string]> = [];
const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

beforeEach(() => {
  setLocale('en');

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
  await ui.unmount();
  vi.unstubAllGlobals();
});

describe('known hosts in the settings', () => {
  it('lists the keys and removes one after a question', async () => {
    await ui.renderAsync(createElement(KnownHosts));
    await flush();
    const rows = () => [...ui.host.querySelectorAll<HTMLElement>('[data-known-host]')];
    expect(rows().map((r) => r.querySelector('.ui-row-title')?.textContent)).toEqual([
      'gpu, 10.0.0.5',
      t('settings.machines.knownHosts.hashed'),
    ]);
    expect(rows()[0]!.textContent).toContain(`ssh-ed25519 ${FP}`);
    expect(ui.host.textContent).toContain('/home/u/.app/known_hosts');
    await act(async () => rows()[1]!.querySelector<HTMLButtonElement>('button')!.click());
    const asked = useDialog.getState().current!;
    expect(asked).toMatchObject({
      kind: 'confirm',
      danger: true,
      title: t('settings.machines.knownHosts.removeTitle', { names: t('settings.machines.knownHosts.hashed') }),
    });
    await act(async () => {
      useDialog.setState({ current: undefined });
      (asked as { resolve(ok: boolean): void }).resolve(true);
    });
    await flush();
    expect(calls).toContainEqual(['DELETE', `/api/machines/known-hosts/${'b'.repeat(16)}`]);
    expect(rows()).toHaveLength(1);
  });

  it('retires a pending removal when the panel is closed', async () => {
    await ui.renderAsync(createElement(KnownHosts));
    await act(async () => ui.host.querySelector<HTMLButtonElement>('[data-known-host] button')!.click());
    const prompt = useDialog.getState().current;
    expect(prompt?.kind).toBe('confirm');
    await ui.renderAsync(null);
    expect(useDialog.getState().current).toBeUndefined();
    if (prompt?.kind === 'confirm') prompt.resolve(true);
    expect(calls.some(([method]) => method === 'DELETE')).toBe(false);
  });

  it('still toasts DELETE errors and write notices after Settings unmounts, while suppressing aborted follow-up reads', async () => {
    useStore.setState({ toasts: [] });
    let finishDelete!: (res: Response) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === 'DELETE') {
          return new Promise<Response>((resolve) => {
            finishDelete = resolve;
          });
        }
        if (init?.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        return new Response(JSON.stringify({ file: '/home/u/.app/known_hosts', hosts }), { status: 200 });
      }),
    );

    // 1. Confirmed DELETE fails after KnownHosts unmounts -> global error toast fires.
    await ui.renderAsync(createElement(KnownHosts));
    await flush();
    await act(async () => ui.host.querySelector<HTMLButtonElement>('[data-known-host] button')!.click());
    const ask1 = useDialog.getState().current!;
    await act(async () => {
      useDialog.setState({ current: undefined });
      (ask1 as { resolve(ok: boolean): void }).resolve(true);
    });
    await ui.renderAsync(null);
    await act(async () => finishDelete(new Response(JSON.stringify({ error: 'failed' }), { status: 500 })));
    await flush();
    expect(useStore.getState().toasts.at(-1)).toMatchObject({ kind: 'error' });

    // 2. Confirmed DELETE succeeds after unmount; aborted readHosts(signal) must NOT emit an error toast.
    useStore.setState({ toasts: [] });
    await ui.renderAsync(createElement(KnownHosts));
    await flush();
    await act(async () => ui.host.querySelector<HTMLButtonElement>('[data-known-host] button')!.click());
    const ask2 = useDialog.getState().current!;
    await act(async () => {
      useDialog.setState({ current: undefined });
      (ask2 as { resolve(ok: boolean): void }).resolve(true);
    });
    await ui.renderAsync(null);
    await act(async () => finishDelete(new Response(JSON.stringify({ removed: true }), { status: 200 })));
    await flush();
    expect(useStore.getState().toasts).toEqual([]);

    // 3. useSshList write notice still fires after unmount when update resolves.
    let resolveSecret!: () => void;
    let triggerRemove!: () => Promise<void>;
    const read = async () => ['secret-1'];
    function SecretProbe() {
      const { remove } = useSshList(read);
      triggerRemove = () =>
        remove(
          { title: 'Forget?', message: 'Proceed?', confirm: 'Forget' },
          async () => {
            await new Promise<void>((resolve) => {
              resolveSecret = resolve;
            });
            return [];
          },
          'Forgotten SSH secret.',
        );
      return null;
    }
    await ui.renderAsync(createElement(SecretProbe));
    await flush();
    const pending = triggerRemove();
    const ask3 = useDialog.getState().current!;
    await act(async () => {
      useDialog.setState({ current: undefined });
      (ask3 as { resolve(ok: boolean): void }).resolve(true);
    });
    await ui.renderAsync(null);
    await act(async () => {
      resolveSecret();
      await pending;
    });
    expect(useStore.getState().toasts).toContainEqual(expect.objectContaining({ msg: 'Forgotten SSH secret.' }));
  });
});
