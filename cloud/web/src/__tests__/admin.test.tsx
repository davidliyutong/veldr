import { afterEach, describe, expect, it } from 'vitest';
import type { AdminSettings, User } from '../api/index.ts';
import {
  ADMIN_USER,
  BASE_INFO,
  NORMAL_USER,
  TEST_NOW,
  advanceTimers,
  button,
  click,
  commands,
  confirmDialog,
  dialog,
  installFetchMock,
  mountPortal,
  openRowCommands,
  row,
  runCommand,
  setInputValue,
  submitForm,
  until,
  type MountedPortal,
} from './testUtils.tsx';

let mounted: MountedPortal | null = null;
let restoreFetch: (() => void) | null = null;

afterEach(() => {
  mounted?.unmount();
  mounted = null;
  restoreFetch?.();
  restoreFetch = null;
  localStorage.clear();
});

describe('Admin Users and System Settings', () => {
  it('blocks non-admin users from /admin/users and hides admin navigation', async () => {
    const mock = installFetchMock(({ method, path }) => {
      if (method === 'GET' && path === '/api/info') return { json: BASE_INFO };
      if (method === 'GET' && path === '/api/auth/me') return { json: { user: NORMAL_USER, mfa_pending: false } };
      return { status: 404, json: { error: 'not_found', message: 'not found' } };
    });
    restoreFetch = mock.restore;

    mounted = await mountPortal('/admin/users');
    await until(() => mounted!.container.querySelector('h1')?.textContent === 'Profile');
    expect(mounted.container.textContent).not.toContain('Administration');
    expect(mounted.container.querySelector('[aria-current="page"]')?.textContent).toBe('Profile');
  });

  it('returns to the first page after deleting the last user on page two', async () => {
    let total = 26;
    const offsets: number[] = [];
    const mock = installFetchMock(({ method, path, search }) => {
      if (path === '/api/info') return { json: BASE_INFO };
      if (path === '/api/auth/me') return { json: { user: ADMIN_USER, mfa_pending: false } };
      if (method === 'DELETE' && path === '/api/admin/users/usr_alice') {
        total = 25;
        return { status: 204 };
      }
      if (path === '/api/admin/users') {
        const offset = Number(new URLSearchParams(search).get('offset'));
        offsets.push(offset);
        return { json: { total, users: offset === 0 ? [ADMIN_USER] : total === 26 ? [NORMAL_USER] : [] } };
      }
      return { status: 404 };
    });
    restoreFetch = mock.restore;
    mounted = await mountPortal('/admin/users');
    await until(() => !!button('Next', mounted!.container));
    await advanceTimers(250);
    await click(button('Next', mounted.container)!);
    await until(() => !!row('alice@example.test'));
    await openRowCommands('alice@example.test');
    await runCommand('Delete…');
    await until(() => dialog() !== null);
    await confirmDialog();
    await until(() => !!row('admin@example.test'));
    expect(offsets.slice(-3)).toEqual([25, 25, 0]);
    expect(button('Next', mounted.container)).toBeFalsy();
  });

  it('manages users: create, toggle role, reset MFA, disable, and delete', async () => {
    let users: User[] = [ADMIN_USER, { ...NORMAL_USER, totp_enabled: true }];

    const mock = installFetchMock(({ method, path, body }) => {
      if (method === 'GET' && path === '/api/info') return { json: BASE_INFO };
      if (method === 'GET' && path === '/api/auth/me') return { json: { user: ADMIN_USER, mfa_pending: false } };
      if (method === 'GET' && path === '/api/admin/users') {
        return { json: { users, total: users.length } };
      }
      if (method === 'POST' && path === '/api/admin/users') {
        const b = body as { username: string; email?: string; display_name?: string; role?: 'admin' | 'user' };
        const created: User = {
          id: 'usr_bob',
          username: b.username,
          email: b.email ?? null,
          display_name: b.display_name ?? null,
          role: b.role ?? 'user',
          status: 'active',
          totp_enabled: false,
          has_password: true,
          oidc_linked: false,
          created_at: TEST_NOW,
          last_login_at: null,
        };
        users = [...users, created];
        return { status: 201, json: { user: created } };
      }
      if (method === 'PATCH' && path === '/api/admin/users/usr_alice') {
        const b = body as { role?: 'admin' | 'user'; status?: 'active' | 'disabled' };
        users = users.map((u) => (u.id === 'usr_alice' ? { ...u, ...b } : u));
        return { json: { user: users.find((u) => u.id === 'usr_alice') } };
      }
      if (method === 'POST' && path === '/api/admin/users/usr_alice/reset-mfa') {
        users = users.map((u) => (u.id === 'usr_alice' ? { ...u, totp_enabled: false } : u));
        return { status: 204 };
      }
      if (method === 'DELETE' && path === '/api/admin/users/usr_alice') {
        users = users.filter((u) => u.id !== 'usr_alice');
        return { status: 204 };
      }
      return { status: 404, json: { error: 'not_found', message: 'not found' } };
    });
    restoreFetch = mock.restore;

    mounted = await mountPortal('/admin/users');
    await until(() => mounted!.container.textContent?.includes('Alice') === true);
    expect(mounted.container.textContent).toContain('Secure your administrator account');

    // Create a user in the dialog (two fields to a row in the wide layout)
    await click(button('Create user', mounted.container)!);
    await until(() => document.querySelector('#create-username') !== null);
    expect(dialog()!.querySelector('.portal-form-grid')).not.toBeNull();
    await setInputValue(document.querySelector<HTMLInputElement>('#create-username')!, 'bob');
    await setInputValue(document.querySelector<HTMLInputElement>('#create-email')!, 'bob@example.test');
    await setInputValue(document.querySelector<HTMLInputElement>('#create-password')!, 'bobsecret123');
    await submitForm(document.querySelector<HTMLFormElement>('form[role="dialog"]')!);
    await until(() => mounted!.container.textContent?.includes('bob@example.test') === true);
    expect(dialog()).toBeNull();

    // The admin's own row says why it cannot be changed here.
    await openRowCommands('admin@example.test');
    expect(commands().map((c) => [c.label, c.disabled])).toEqual([
      ['Remove admin', true],
      ['Disable…', true],
      ['Reset 2FA…', true],
      ['Delete…', true],
    ]);

    // Promote Alice to admin: it runs at once.
    await openRowCommands('alice@example.test');
    await runCommand('Make admin');
    await until(() => row('alice@example.test')?.textContent?.includes('Admin') === true);
    expect(mock.calls.find((c) => c.method === 'PATCH')?.body).toEqual({ role: 'admin' });

    // Reset Alice's 2FA: it asks first.
    await openRowCommands('alice@example.test');
    await runCommand('Reset 2FA…');
    await until(() => dialog() !== null);
    expect(dialog()!.textContent).toContain('Reset 2FA for alice?');
    await confirmDialog();
    await until(() => mock.calls.some((c) => c.url === '/api/admin/users/usr_alice/reset-mfa'));
    await until(() => dialog() === null);
    await openRowCommands('alice@example.test');
    expect(commands().find((c) => c.label === 'Reset 2FA…')?.disabled).toBe(true);

    // Disable then enable Alice
    await runCommand('Disable…');
    await until(() => dialog() !== null);
    await confirmDialog();
    await until(() => row('alice@example.test')?.textContent?.includes('Disabled') === true);
    await openRowCommands('alice@example.test');
    await runCommand('Enable');
    await until(() => row('alice@example.test')?.textContent?.includes('Active') === true);

    // Search query sends q parameter after debounce
    const searchInput = mounted.container.querySelector<HTMLInputElement>('input[type="search"]')!;
    await setInputValue(searchInput, 'alice');
    await advanceTimers(250);
    await until(() => mock.calls.some((c) => c.url.includes('/api/admin/users?q=alice')));

    // Delete Alice
    await openRowCommands('alice@example.test');
    await runCommand('Delete…');
    await until(() => dialog() !== null);
    await confirmDialog();
    await until(() => !mounted!.container.textContent?.includes('alice@example.test'));
  });

  it('loads admin settings, tests OIDC discovery, clears secret, and saves', async () => {
    let settings: AdminSettings = {
      site: { name: 'Test Cloud' },
      oidc: {
        enabled: false,
        issuer: 'https://auth.example.test/o/cloud/',
        client_id: 'client-123',
        client_secret_set: true,
        scopes: 'openid profile email',
        button_label: 'Corp SSO',
        admin_group: 'cloud-admins',
        auto_register: true,
        allow_email_link: false,
        redirect_uri: 'https://cloud.example.test/api/auth/oidc/callback',
      },
    };

    const mock = installFetchMock(({ method, path, body }) => {
      if (method === 'GET' && path === '/api/info') return { json: { ...BASE_INFO, name: settings.site.name } };
      if (method === 'GET' && path === '/api/auth/me') return { json: { user: ADMIN_USER, mfa_pending: false } };
      if (method === 'GET' && path === '/api/admin/settings') return { json: settings };
      if (method === 'PUT' && path === '/api/admin/settings') {
        const patch = body as { site?: { name?: string }; oidc?: Record<string, unknown> };
        if (patch.site?.name) settings = { ...settings, site: { name: patch.site.name } };
        if (patch.oidc) {
          const nextSecretSet =
            patch.oidc.client_secret === null
              ? false
              : typeof patch.oidc.client_secret === 'string' && patch.oidc.client_secret.length > 0
                ? true
                : settings.oidc.client_secret_set;
          settings = {
            ...settings,
            oidc: {
              ...settings.oidc,
              enabled: (patch.oidc.enabled as boolean | undefined) ?? settings.oidc.enabled,
              issuer: (patch.oidc.issuer as string | undefined) ?? settings.oidc.issuer,
              client_id: (patch.oidc.client_id as string | undefined) ?? settings.oidc.client_id,
              scopes: (patch.oidc.scopes as string | undefined) ?? settings.oidc.scopes,
              button_label: (patch.oidc.button_label as string | undefined) ?? settings.oidc.button_label,
              admin_group: (patch.oidc.admin_group as string | undefined) ?? settings.oidc.admin_group,
              auto_register: (patch.oidc.auto_register as boolean | undefined) ?? settings.oidc.auto_register,
              allow_email_link: (patch.oidc.allow_email_link as boolean | undefined) ?? settings.oidc.allow_email_link,
              client_secret_set: nextSecretSet,
            },
          };
        }
        return { json: settings };
      }
      if (method === 'POST' && path === '/api/admin/oidc/test') {
        return {
          json: {
            ok: true,
            discovery: {
              authorization_endpoint: 'https://auth.example.test/authorize',
              id_token_signing_alg_values_supported: ['RS256', 'ES256'],
            },
          },
        };
      }
      return { status: 404, json: { error: 'not_found', message: 'not found' } };
    });
    restoreFetch = mock.restore;

    mounted = await mountPortal('/admin/settings');
    await until(() => mounted!.container.querySelector('#oidc-issuer') !== null);
    expect(mounted.container.textContent).toContain('https://cloud.example.test/api/auth/oidc/callback');

    // Test OIDC discovery
    await click(button('Test Discovery', mounted.container)!);
    await until(() => mounted!.container.textContent?.includes('OIDC discovery succeeded') === true);
    expect(mounted.container.textContent).toContain('RS256, ES256');

    // Enable OIDC, toggle allow_email_link, clear saved secret, and save
    await click(mounted.container.querySelector<HTMLButtonElement>('#oidc-enabled')!);
    await click(mounted.container.querySelector<HTMLButtonElement>('#oidc-allow-email-link')!);
    await click(button('Clear saved secret', mounted.container)!);
    expect(mounted.container.textContent).toContain('Saved secret will be cleared when you save.');

    await submitForm(mounted.container.querySelector<HTMLFormElement>('form[data-form="oidc"]')!);

    await until(() => mock.calls.some((c) => c.method === 'PUT' && c.url === '/api/admin/settings'));
    const putCall = mock.calls.find((c) => c.method === 'PUT' && c.url === '/api/admin/settings')!;
    expect(putCall.body).toEqual({
      oidc: {
        enabled: true,
        issuer: 'https://auth.example.test/o/cloud/',
        client_id: 'client-123',
        client_secret: null,
        scopes: 'openid profile email',
        button_label: 'Corp SSO',
        admin_group: 'cloud-admins',
        auto_register: true,
        allow_email_link: true,
      },
    });
  });
});
