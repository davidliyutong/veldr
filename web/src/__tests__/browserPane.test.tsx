// @vitest-environment jsdom
// @vitest-environment-options {"url": "http://127.0.0.1:5173/"}
//
// The browser pane with the UI on 127.0.0.1 (browser client iframe fallback):
// forwards are made before pages load (on localhost, the other loopback name),
// failures say what happened and retry, blank tabs focus the address bar
// without probing ports, Ports lazily probes `?probe=1`, groups http(s) ports
// first, collapses other ports, and opens the Port Forwards right panel.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { t } from '../i18n';
import { useFrames } from '../plugins/browser/frames';
import type { MachineState } from '../lib/machine';
import { browserApi, BrowserError, browserMessage, forwardGranted } from '../plugins/browser/api';
import { useStore } from '../state/store';
import { click, fakeBrowserApi, flush, json, mountPane, typeAddress, type Harness } from './browserHarness';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {} } }));

let h: Harness | undefined;
afterEach(() => {
  h?.unmount();
  h = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const iframe = () => document.querySelector<HTMLIFrameElement>('.browser-layer iframe');
const text = () => h!.host.querySelector('.browser-slot')?.textContent ?? '';
const button = (label: string) => [...h!.host.querySelectorAll('button')].find((b) => b.textContent === label);
const requests = (calls: { method: string; url: string }[]) => calls.map((c) => `${c.method} ${c.url}`);
const forwardOf = (port: number, local = port) => ({ m: 'a', port, local, created: '', connections: 0 });

describe('a forwarded page', () => {
  it('makes the forward, then loads the page from the other loopback name on its local port', async () => {
    let answer!: (r: Response) => void;
    const calls = fakeBrowserApi({ forward: () => new Promise<Response>((r) => (answer = r)) });
    h = await mountPane({ url: 'http://localhost:3000/docs', m: 'a', port: 3000 }, { asked: true });
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(['POST /api/m/a/p/browser/forwards']);
    expect(calls[0].body).toEqual({ port: 3000 });
    expect(iframe()).toBeNull();
    expect(text()).toBe(t('browser.starting', { machine: 'Box', port: 3000 }));
    await act(async () => answer(json({ m: 'a', port: 3000, local: 41000, created: '', connections: 0 })));
    await flush();
    expect(iframe()?.getAttribute('src')).toBe('http://localhost:41000/docs');
    expect(iframe()?.getAttribute('sandbox')).toBe('allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads');
    expect(iframe()?.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(iframe()?.getAttribute('allow')).toBe('clipboard-write');
    expect(h.host.querySelector('.browser-chip')?.textContent).toBe(t('browser.chipLocal', { machine: 'Box', port: 3000, local: 41000 }));
    expect(h.host.querySelector('.browser-note')?.textContent).toBe(t('browser.portNotice', { local: 41000, port: 3000 }));
    expect(h.host.querySelector<HTMLInputElement>('.browser-address')!.value).toBe('http://localhost:3000/docs');
  });

  it('shows the machine and port alone when the local port is the same', async () => {
    fakeBrowserApi();
    h = await mountPane({ url: 'http://localhost:3000/', m: 'a', port: 3000 }, { asked: true });
    await flush();
    expect(iframe()?.getAttribute('src')).toBe('http://localhost:3000/');
    expect(h.host.querySelector('.browser-chip')?.textContent).toBe(t('browser.chip', { machine: 'Box', port: 3000 }));
    expect(h.host.querySelector('.browser-note')).toBeNull();
  });

  const failures: Array<[string, () => Response | Promise<Response>, string]> = [
    ['forward_local_only', () => json({ error: 'forward_local_only', message: 'x' }, 403), t('browser.error.forward_local_only')],
    ['offline', () => json({ error: 'offline', message: 'x' }, 409), t('browser.error.offline', { machine: 'Box' })],
    ['too_many', () => json({ error: 'too_many', message: 'x' }, 400), t('browser.error.too_many')],
    ['a network error', () => Promise.reject(new TypeError('Failed to fetch')), t('browser.error.network', { error: 'Failed to fetch' })],
  ];
  for (const [name, answer, message] of failures) {
    it(`says what happened on ${name}, and Retry tries again`, async () => {
      let fail = true;
      const calls = fakeBrowserApi({
        forward: (b) => (fail ? answer() : json({ m: 'a', port: b.port, local: b.port, created: '', connections: 0 })),
      });
      h = await mountPane({ url: 'http://localhost:3000/', m: 'a', port: 3000 }, { asked: true });
      await flush();
      expect(text()).toContain(message);
      expect(iframe()).toBeNull();
      fail = false;
      const retry = [...h.host.querySelectorAll('button')].find((b) => b.textContent === t('browser.retry'));
      await click(retry);
      await flush();
      expect(calls.filter((c) => c.method === 'POST').length).toBe(2);
      expect(iframe()?.getAttribute('src')).toBe('http://localhost:3000/');
    });
  }

  it('is reloaded by the command, which makes a new element', async () => {
    fakeBrowserApi();
    h = await mountPane({ url: 'http://localhost:3000/', m: 'a', port: 3000 }, { asked: true });
    await flush();
    const first = iframe();
    const { reloadPage, frameKey } = await import('../plugins/browser/frames');
    await act(async () => reloadPage(frameKey('a', 'p1')));
    expect(iframe()).not.toBe(first);
    expect(iframe()?.getAttribute('src')).toBe('http://localhost:3000/');
  });
});

describe('a view found in the layout', () => {
  it('makes no forward: the pane asks, and makes it when the user says so', async () => {
    const calls = fakeBrowserApi();
    h = await mountPane({ url: 'http://localhost:3000/docs', m: 'a', port: 3000 });
    await flush();
    expect(requests(calls)).toEqual(['GET /api/p/browser/forwards']);
    expect(iframe()).toBeNull();
    expect(h.host.querySelector('[data-testid="browser-ask"]')).not.toBeNull();
    expect(text()).toBe(t('browser.ask', { machine: 'Box', port: 3000 }) + t('browser.askForward'));
    expect(forwardGranted('a', 3000)).toBe(false);
    const { reloadPage, frameKey } = await import('../plugins/browser/frames');
    await act(async () => reloadPage(frameKey('a', 'p1')));
    await flush();
    expect(calls.filter((c) => c.method === 'POST')).toEqual([]);
    expect(iframe()).toBeNull();
    await click(button(t('browser.askForward')));
    await flush();
    expect(forwardGranted('a', 3000)).toBe(true);
    expect(calls.filter((c) => c.method === 'POST').map((c) => [c.url, c.body])).toEqual([['/api/m/a/p/browser/forwards', { port: 3000 }]]);
    expect(iframe()?.getAttribute('src')).toBe('http://localhost:3000/docs');
    expect(h.host.querySelector('[data-testid="browser-ask"]')).toBeNull();
  });

  it('uses the forward that exists, without asking', async () => {
    const calls = fakeBrowserApi({
      forwards: () => json({ forwards: [forwardOf(4000), forwardOf(3000, 41000)], available: true }),
      forward: (b) => json(forwardOf(b.port, 41000)),
    });
    h = await mountPane({ url: 'http://localhost:3000/docs', m: 'a', port: 3000 });
    await flush();
    expect(requests(calls)).toEqual(['GET /api/p/browser/forwards', 'POST /api/m/a/p/browser/forwards']);
    expect(iframe()?.getAttribute('src')).toBe('http://localhost:41000/docs');
    expect(h.host.querySelector('[data-testid="browser-ask"]')).toBeNull();
    expect(forwardGranted('a', 3000)).toBe(false);
  });

  it('asks when the list has the port of another machine only, or another port', async () => {
    const calls = fakeBrowserApi({
      forwards: () => json({ forwards: [{ ...forwardOf(3000), m: 'b' }, forwardOf(3001)], available: true }),
    });
    h = await mountPane({ url: 'http://localhost:3000/', m: 'a', port: 3000 });
    await flush();
    expect(calls.filter((c) => c.method === 'POST')).toEqual([]);
    expect(h.host.querySelector('[data-testid="browser-ask"]')).not.toBeNull();
  });

  it('makes no request for a port of another machine than its layout’s', async () => {
    const calls = fakeBrowserApi({ forwards: () => json({ forwards: [{ ...forwardOf(3000), m: 'b' }], available: true }) });
    h = await mountPane({ url: 'http://localhost:3000/', m: 'b', port: 3000 }, { asked: true });
    await flush();
    expect(calls).toEqual([]);
    expect(iframe()).toBeNull();
    expect(text()).toBe(t('browser.error.other_machine'));
    expect(button(t('browser.retry'))).toBeUndefined();
    expect(button(t('browser.askForward'))).toBeUndefined();
    const { reloadPage, frameKey } = await import('../plugins/browser/frames');
    await act(async () => reloadPage(frameKey('a', 'p1')));
    await flush();
    expect(calls).toEqual([]);
  });

  it('says what happened when the list cannot be read, and Retry reads it again', async () => {
    let fail = true;
    const calls = fakeBrowserApi({
      forwards: () => {
        if (fail) throw new TypeError('Failed to fetch');
        return json({ forwards: [forwardOf(3000)], available: true });
      },
    });
    h = await mountPane({ url: 'http://localhost:3000/', m: 'a', port: 3000 });
    await flush();
    expect(text()).toContain(t('browser.error.network', { error: 'Failed to fetch' }));
    expect(calls.filter((c) => c.method === 'POST')).toEqual([]);
    expect(iframe()).toBeNull();
    fail = false;
    await click(button(t('browser.retry')));
    await flush();
    expect(iframe()?.getAttribute('src')).toBe('http://localhost:3000/');
  });

  it('does not offer a forward to a client that can use none', async () => {
    const calls = fakeBrowserApi({ forwards: () => json({ forwards: [forwardOf(3000)], available: false }) });
    h = await mountPane({ url: 'http://localhost:3000/', m: 'a', port: 3000 });
    await flush();
    expect(text()).toContain(t('browser.error.forward_local_only'));
    expect(button(t('browser.askForward'))).toBeUndefined();
    expect(calls.filter((c) => c.method === 'POST')).toEqual([]);
  });

  it('is kept in use while its forward exists, and asks once the forward ended', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      let exists = true;
      const calls = fakeBrowserApi({ forwards: () => json({ forwards: exists ? [forwardOf(3000)] : [], available: true }) });
      h = await mountPane({ url: 'http://localhost:3000/', m: 'a', port: 3000 });
      await flush();
      expect(iframe()?.getAttribute('src')).toBe('http://localhost:3000/');
      const posts = () => calls.filter((c) => c.method === 'POST').length;
      expect(posts()).toBe(1);
      await act(async () => void vi.advanceTimersByTime(5 * 60_000 + 1));
      await flush();
      expect(posts()).toBe(2);
      expect(iframe()).not.toBeNull();
      exists = false;
      await act(async () => void vi.advanceTimersByTime(5 * 60_000 + 1));
      await flush();
      await flush();
      expect(posts()).toBe(2);
      expect(iframe()).toBeNull();
      expect(useFrames.getState().pages).toEqual({});
      expect(h.host.querySelector('[data-testid="browser-ask"]')).not.toBeNull();
      await act(async () => void vi.advanceTimersByTime(15 * 60_000));
      await flush();
      expect(posts()).toBe(2);
      await click(button(t('browser.askForward')));
      await flush();
      expect(posts()).toBe(3);
      expect(iframe()?.getAttribute('src')).toBe('http://localhost:3000/');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the address field', () => {
  it('focuses the address bar on blank tab without scanning ports, and navigates back/forward', async () => {
    const calls = fakeBrowserApi();
    h = await mountPane({ url: '' });
    const addr = h.host.querySelector<HTMLInputElement>('.browser-address')!;
    expect(addr.hasAttribute('data-autofocus')).toBe(true);
    expect(document.activeElement).toBe(addr);
    // Blank tab no longer calls /listening or lists ports.
    expect(calls.some((c) => c.url.includes('/listening'))).toBe(false);
    expect(h.host.querySelector('[data-testid="browser-blank"]')?.textContent).toBe(t('browser.blankHint'));
    expect(forwardGranted('a', 3000)).toBe(false);
    await typeAddress(h.host, '3000');
    expect(h.view()).toMatchObject({ url: 'http://localhost:3000/', m: 'a', port: 3000 });
    expect(forwardGranted('a', 3000)).toBe(true);
    expect(iframe()?.getAttribute('src')).toBe('http://localhost:3000/');
    await typeAddress(h.host, 'localhost:4000/x');
    expect(h.view()).toMatchObject({ url: 'http://localhost:4000/x', m: 'a', port: 4000 });
    expect(iframe()?.getAttribute('src')).toBe('http://localhost:4000/x');
    const [back, forward] = h.host.querySelectorAll<HTMLButtonElement>('.browser-bar > button');
    expect(back.disabled).toBe(false);
    expect(forward.disabled).toBe(true);
    await click(back);
    await flush();
    expect(h.view()).toMatchObject({ url: 'http://localhost:3000/', port: 3000 });
    expect(iframe()?.getAttribute('src')).toBe('http://localhost:3000/');
    expect(h.host.querySelector<HTMLInputElement>('.browser-address')!.value).toBe('http://localhost:3000/');
    expect(forward.disabled).toBe(false);
    await click(forward);
    await flush();
    expect(iframe()?.getAttribute('src')).toBe('http://localhost:4000/x');
  });

  it('refuses other schemes and says so', async () => {
    fakeBrowserApi();
    h = await mountPane({ url: '' });
    await typeAddress(h.host, 'javascript:alert(1)');
    expect(h.host.querySelector('.browser-error')?.textContent).toBe(t('browser.refused'));
    expect(h.view().url).toBe('');
    expect(iframe()).toBeNull();
  });

  it('refuses the hub’s own address on this computer', async () => {
    const calls = fakeBrowserApi();
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    h = await mountPane({ url: '' });
    await act(async () => {
      useStore
        .getState()
        .setMachines([{ id: 'a', label: 'Mac', kind: 'local', status: 'ready', info: { home: '/home/u' } } as unknown as MachineState]);
    });
    for (const typed of ['localhost:5173', '5173', 'http://127.0.0.1:5173/api/m/a/hc/stop', 'http://[::1]:5173/']) {
      await typeAddress(h.host, typed);
      expect(h.host.querySelector('.browser-error')?.textContent, typed).toBe(t('browser.refusedOwn'));
      expect(h.view().url, typed).toBe('');
    }
    expect(iframe()).toBeNull();
    expect(open).not.toHaveBeenCalled();
    expect(calls.filter((c) => c.method === 'POST')).toEqual([]);
    h.unmount();
    h = await mountPane({ url: 'http://localhost:5173/' });
    await flush();
    expect(text()).toBe(t('browser.refusedOwn'));
    expect(iframe()).toBeNull();
  });

  it('takes the hub’s port number as a remote machine’s own port', async () => {
    const calls = fakeBrowserApi();
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    h = await mountPane({ url: '' });
    await typeAddress(h.host, '5173');
    await flush();
    expect(h.host.querySelector('.browser-error')).toBeNull();
    expect(h.view()).toMatchObject({ url: 'http://localhost:5173/', m: 'a', port: 5173 });
    expect(calls.filter((c) => c.method === 'POST').map((c) => [c.url, c.body])).toEqual([['/api/m/a/p/browser/forwards', { port: 5173 }]]);
    expect(open).not.toHaveBeenCalled();
  });

  it('opens an address that cannot be framed outside, and the pane says so', async () => {
    fakeBrowserApi();
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    h = await mountPane({ url: '' });
    await typeAddress(h.host, 'example.com/docs');
    expect(open).toHaveBeenCalledWith('https://example.com/docs', '_blank', 'noopener,noreferrer');
    expect(h.view()).toMatchObject({ url: 'https://example.com/docs' });
    expect(iframe()).toBeNull();
    expect(text()).toContain(t('browser.outside'));
    await click([...h.host.querySelectorAll('button')].find((b) => b.textContent === t('browser.outsideOpen')));
    expect(open).toHaveBeenCalledTimes(2);
  });

  it('normalizes scheme-less outside layout URLs before opening externally', async () => {
    fakeBrowserApi();
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    h = await mountPane({ url: 'example.com/path' });
    await flush();
    expect(h.host.querySelector('.browser-url')?.textContent).toBe('https://example.com/path');
    await click([...h.host.querySelectorAll('button')].find((b) => b.textContent === t('browser.outsideOpen')));
    expect(open).toHaveBeenCalledWith('https://example.com/path', '_blank', 'noopener,noreferrer');
    await click(h.host.querySelector(`[aria-label="${t('browser.openOutside')}"]`));
    expect(open).toHaveBeenLastCalledWith('https://example.com/path', '_blank', 'noopener,noreferrer');
  });

  it('opens the real address outside, from the toolbar', async () => {
    fakeBrowserApi({ forward: (b) => json({ m: 'a', port: b.port, local: 41000, created: '', connections: 0 }) });
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    h = await mountPane({ url: 'http://localhost:3000/a', m: 'a', port: 3000 }, { asked: true });
    await flush();
    await click(h.host.querySelector(`[aria-label="${t('browser.openOutside')}"]`));
    expect(open).toHaveBeenCalledWith('http://localhost:41000/a', '_blank', 'noopener,noreferrer');
  });
});

describe('Ports', () => {
  const route = {
    listening: () =>
      json({
        ports: [
          { port: 5432, process: 'postgres', protocol: 'other' },
          { port: 5174, process: 'node', protocol: 'http' },
          { port: 8443, process: 'caddy', protocol: 'https' },
          { port: 8080, protocol: 'unknown' },
        ],
      }),
    forwards: () => json({ forwards: [{ m: 'a', port: 3000, local: 41000, created: '', connections: 0 }], available: true }),
  };

  it('lazily probes ?probe=1 when opened, lists http(s) ports first, collapses others, and opens the forwards panel from its footer', async () => {
    const calls = fakeBrowserApi(route);
    h = await mountPane({ url: 'http://localhost:3000/', m: 'a', port: 3000 });
    await flush();
    // Not probed until the Ports menu is opened.
    expect(calls.some((c) => c.url.includes('/listening'))).toBe(false);

    await click(h.host.querySelector(`[aria-label="${t('browser.ports')}"]`));
    await flush();
    expect(calls.some((c) => c.method === 'GET' && c.url === '/api/m/a/p/browser/listening?probe=1')).toBe(true);

    const popover = h.host.querySelector('.browser-popover')!;
    expect(popover.hasAttribute('data-float')).toBe(true);
    // HTTP/HTTPS ports are shown immediately; other/unknown ports are collapsed.
    const visibleButtons = [...popover.querySelectorAll<HTMLButtonElement>('button.browser-port')];
    expect(visibleButtons.map((b) => [...b.children].map((c) => c.textContent))).toEqual([
      ['5174', 'node', 'HTTP'],
      ['8443', 'caddy', 'HTTPS'],
    ]);
    // Expanding "Other ports (2)" reveals the remaining ports.
    const toggle = popover.querySelector<HTMLButtonElement>('[data-testid="browser-ports-other-toggle"]')!;
    expect(toggle.textContent).toBe(t('browser.portsOther', { n: 2 }));
    await click(toggle);
    const allButtons = [...popover.querySelectorAll<HTMLButtonElement>('button.browser-port')];
    expect(allButtons.map((b) => b.querySelector('.browser-port-n')?.textContent)).toEqual(['5174', '8443', '5432', '8080']);

    // Footer shows only "Manage forwards…" which opens the Port Forwards right panel.
    const manage = popover.querySelector<HTMLButtonElement>('[data-testid="browser-manage-forwards"]')!;
    expect(manage.textContent).toBe(t('browser.manageForwards'));
    await click(manage);
    expect(useStore.getState().panel).toBe('browser.forwards');
    expect(h.host.querySelector('.browser-popover')).toBeNull();

    // Reopen and pick port 5174 -> grants forward and opens page.
    await click(h.host.querySelector(`[aria-label="${t('browser.ports')}"]`));
    await flush();
    expect(forwardGranted('a', 5174)).toBe(false);
    await click(h.host.querySelector('.browser-popover button.browser-port'));
    await flush();
    expect(h.view()).toMatchObject({ url: 'http://localhost:5174/', m: 'a', port: 5174 });
    expect(forwardGranted('a', 5174)).toBe(true);
    expect(calls.filter((c) => c.method === 'POST').at(-1)?.body).toEqual({ port: 5174 });
    expect(iframe()?.getAttribute('src')).toBe('http://localhost:5174/');
  });

  it('shows empty and error notes when listening ports cannot be read', async () => {
    const open = async () => {
      await click(h!.host.querySelector(`[aria-label="${t('browser.ports')}"]`));
      await flush();
      const popover = h!.host.querySelector('.browser-popover')!;
      return [...popover.querySelectorAll('.browser-ports-note')].map((n) => n.textContent);
    };
    fakeBrowserApi({ listening: () => json({ ports: [] }), forwards: () => json({ forwards: [], available: true }) });
    h = await mountPane({ url: 'http://localhost:3000/', m: 'a', port: 3000 });
    await flush();
    expect(await open()).toEqual([t('browser.portsNone')]);
    h.unmount();
    fakeBrowserApi({
      listening: () => json({ error: 'offline', message: 'x' }, 409),
      forwards: () => json({ forwards: [], available: false }),
    });
    h = await mountPane({ url: 'http://localhost:3000/', m: 'a', port: 3000 });
    await flush();
    expect(await open()).toEqual([t('browser.portsFailed')]);
  });

  it('revokes grant and shows Re-forward on stopped broadcast without keepalive auto-rebuild', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      let stopped = false;
      const fw = { m: 'a', port: 3000, local: 3000, created: '', connections: 0 };
      const calls = fakeBrowserApi({
        forwards: () => json({ forwards: stopped ? [] : [fw], available: true }),
      });
      h = await mountPane({ url: 'http://localhost:3000/', m: 'a', port: 3000 }, { asked: true });
      await flush();
      expect(Object.keys(useFrames.getState().pages)).toEqual(['a|p1']);
      const posts = calls.filter((c) => c.method === 'POST').length;

      stopped = true;
      await act(async () => {
        browserMessage('', { t: 'forwards', rev: 2, stopped: [{ m: 'a', port: 3000 }] });
      });
      await flush();
      expect(forwardGranted('a', 3000)).toBe(false);
      expect(useFrames.getState().pages).toEqual({});
      expect(h.host.querySelector('[data-testid="browser-reforward"]')?.textContent).toBe(t('browser.reforward'));

      // Keepalive must NOT rebuild a stopped forward.
      await act(async () => void vi.advanceTimersByTime(15 * 60_000));
      await flush();
      expect(calls.filter((c) => c.method === 'POST').length).toBe(posts);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the forward in use while the pane is mounted', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const calls = fakeBrowserApi();
      h = await mountPane({ url: 'http://localhost:3000/', m: 'a', port: 3000 }, { asked: true });
      await act(async () => void (await Promise.resolve()));
      const before = calls.filter((c) => c.method === 'POST').length;
      await act(async () => void vi.advanceTimersByTime(5 * 60_000 + 1));
      expect(calls.filter((c) => c.method === 'POST').length).toBe(before + 1);
      expect(calls.filter((c) => c.method === 'GET')).toEqual([]);
      expect(Object.keys(useFrames.getState().pages)).toEqual(['a|p1']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves AbortError in browserApi.listening and aborts PortsPopover probe on close', async () => {
    const ac = new AbortController();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_res, rej) => {
            init?.signal?.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')), { once: true });
          }),
      ),
    );
    const pending = browserApi.listening('a', ac.signal, true);
    ac.abort();
    let caught: unknown;
    try {
      await pending;
    } catch (e) {
      caught = e;
    }
    expect(caught).not.toBeInstanceOf(BrowserError);
    expect((caught as { name?: string })?.name).toBe('AbortError');

    let captured: AbortSignal | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        if (String(url).includes('/listening')) {
          captured = init?.signal ?? undefined;
          return new Promise<Response>((_res, rej) => {
            init?.signal?.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')), { once: true });
          });
        }
        return Promise.resolve(json({ forwards: [], available: true }));
      }),
    );
    h = await mountPane({ url: '' });
    // Opening the Ports popover starts the lazy probe.
    await click(h.host.querySelector(`[aria-label="${t('browser.ports')}"]`));
    expect(captured).toBeDefined();
    expect(captured?.aborted).toBe(false);
    h.unmount();
    h = undefined;
    expect(captured?.aborted).toBe(true);
  });
});
