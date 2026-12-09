import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { vi } from 'vitest';
import type { ServerInfo, User } from '../api/index.ts';
import { PortalProviders, PortalRoutes } from '../App.tsx';
import type { Locale } from '../i18n/index.tsx';
import { TEST_NOW } from './setup.ts';

export { TEST_NOW };

export interface RecordedCall {
  method: string;
  url: string;
  body: unknown;
}

export type FetchHandler = (req: {
  method: string;
  path: string;
  search: string;
  body: unknown;
}) => { status?: number; json?: unknown } | Promise<{ status?: number; json?: unknown }>;

export const BASE_INFO: ServerInfo = {
  name: 'Test Cloud',
  version: '0.1.0',
  setup_required: false,
  oidc_enabled: false,
  oidc_button_label: 'SSO',
  public_url: 'https://cloud.example.test',
  vapid_public_key: null,
};

export const ADMIN_USER: User = {
  id: 'usr_admin',
  username: 'admin',
  email: 'admin@example.test',
  display_name: 'Admin User',
  role: 'admin',
  status: 'active',
  totp_enabled: false,
  has_password: true,
  oidc_linked: false,
  created_at: TEST_NOW - 86_400_000 * 10,
  last_login_at: TEST_NOW - 60_000,
};

export const NORMAL_USER: User = {
  id: 'usr_alice',
  username: 'alice',
  email: 'alice@example.test',
  display_name: 'Alice',
  role: 'user',
  status: 'active',
  totp_enabled: false,
  has_password: true,
  oidc_linked: true,
  created_at: TEST_NOW - 86_400_000 * 3,
  last_login_at: TEST_NOW - 120_000,
};

export function installFetchMock(handler: FetchHandler): { calls: RecordedCall[]; restore: () => void } {
  const calls: RecordedCall[] = [];
  const original = globalThis.fetch;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(rawUrl, 'https://cloud.example.test');
    const method = (init?.method ?? 'GET').toUpperCase();
    let body: unknown = undefined;
    if (typeof init?.body === 'string' && init.body.length > 0) {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    calls.push({ method, url: parsed.pathname + parsed.search, body });
    const res = await handler({ method, path: parsed.pathname, search: parsed.search, body });
    const status = res.status ?? (res.json === undefined ? 204 : 200);
    if (status === 204) {
      return new Response(null, { status: 204 });
    }
    return new Response(JSON.stringify(res.json ?? {}), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  return {
    calls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

export interface MountedPortal {
  container: HTMLDivElement;
  unmount: () => void;
}

export async function mountPortal(initialPath: string, locale: Locale = 'en'): Promise<MountedPortal> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root: Root = createRoot(container);

  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={[initialPath]}>
        <PortalProviders initialLocale={locale}>
          <PortalRoutes />
        </PortalProviders>
      </MemoryRouter>,
    );
    await Promise.resolve();
  });

  return {
    container,
    unmount: () => {
      act(() => {
        root.unmount();
      });
      container.remove();
    },
  };
}

export async function until(check: () => boolean, maxTurns = 50): Promise<void> {
  for (let i = 0; i < maxTurns; i++) {
    if (check()) return;
    await act(async () => {
      await Promise.resolve();
      if (vi.isFakeTimers()) {
        await vi.advanceTimersByTimeAsync(0);
      }
    });
  }
  if (!check()) {
    throw new Error('Timed out waiting for condition');
  }
}

export async function advanceTimers(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

export async function setInputValue(el: HTMLInputElement | HTMLSelectElement, value: string): Promise<void> {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  await act(async () => {
    setter?.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

export async function click(el: HTMLElement): Promise<void> {
  await act(async () => {
    el.click();
    await Promise.resolve();
  });
}

export async function submitForm(form: HTMLFormElement): Promise<void> {
  await act(async () => {
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
}
