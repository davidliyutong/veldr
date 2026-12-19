import { afterEach, describe, expect, it } from 'vitest';
import {
  ADMIN_USER,
  BASE_INFO,
  TEST_NOW,
  button,
  click,
  commands,
  confirmDialog,
  dialog,
  installFetchMock,
  mountPortal,
  openRowCommands,
  pageText,
  row,
  runCommand,
  setInputValue,
  submitForm,
  until,
  type MountedPortal,
} from './testUtils.tsx';

/** Goes to a place of the wide layout's navigation. */
async function go(container: HTMLElement, path: string) {
  await click(container.querySelector<HTMLAnchorElement>(`nav a[href="${path}"]`)!);
}

let mounted: MountedPortal | null = null;
let restoreFetch: (() => void) | null = null;

afterEach(() => {
  mounted?.unmount();
  mounted = null;
  restoreFetch?.();
  restoreFetch = null;
  localStorage.clear();
});

describe('Device-code authorization and personal Settings flows', () => {
  it('redirects unauthenticated /device visits to /login preserving code, then approves when signed in', async () => {
    const mock = installFetchMock(({ method, path }) => {
      if (method === 'GET' && path === '/api/info') return { json: BASE_INFO };
      if (method === 'GET' && path === '/api/auth/me') {
        return { status: 401, json: { error: 'unauthorized', message: 'unauth' } };
      }
      return { status: 404, json: { error: 'not_found', message: 'not found' } };
    });
    restoreFetch = mock.restore;

    mounted = await mountPortal('/device?code=ABCD-EFGH');
    await until(() => mounted!.container.querySelector('#login-username') !== null);
    mounted.unmount();
    mock.restore();

    const authedMock = installFetchMock(({ method, path }) => {
      if (method === 'GET' && path === '/api/info') return { json: BASE_INFO };
      if (method === 'GET' && path === '/api/auth/me') return { json: { user: ADMIN_USER, mfa_pending: false } };
      if (method === 'GET' && path === '/api/device-code/ABCD-EFGH') {
        return {
          json: {
            user_code: 'ABCD-EFGH',
            client_name: 'mac-studio-hub',
            device_class: 'desktop',
            status: 'pending',
            created_at: TEST_NOW - 10_000,
            expires_at: TEST_NOW + 300_000,
          },
        };
      }
      if (method === 'POST' && path === '/api/device-code/ABCD-EFGH/approve') {
        return { status: 204 };
      }
      return { status: 404, json: { error: 'not_found', message: 'not found' } };
    });
    restoreFetch = authedMock.restore;

    mounted = await mountPortal('/device?code=ABCD-EFGH');
    await until(() => mounted!.container.textContent?.includes('mac-studio-hub') === true);
    expect(mounted.container.textContent).toContain('ABCD-EFGH');

    await click(button('Approve', mounted.container)!);

    await until(() => mounted!.container.textContent?.includes('Device authorized') === true);
    expect(authedMock.calls.some((c) => c.method === 'POST' && c.url === '/api/device-code/ABCD-EFGH/approve')).toBe(true);
  });

  it('supports TOTP QR setup, revoking sessions and devices, publishing a hub and revoking its registration', async () => {
    let totpEnabled = false;
    let sessions = [
      {
        id: 'sess_cur',
        kind: 'web',
        name: 'Chrome macOS',
        created_at: TEST_NOW - 3600_000,
        last_used_at: TEST_NOW - 1000,
        expires_at: TEST_NOW + 86_400_000,
        current: true,
      },
      {
        id: 'sess_cli',
        kind: 'cli',
        name: 'Workstation Hub',
        created_at: TEST_NOW - 7200_000,
        last_used_at: TEST_NOW - 60_000,
        expires_at: null,
        current: false,
      },
    ];
    let devices = [
      {
        id: 'dev_1',
        name: 'iPhone 16 Pro',
        deviceClass: 'mobile',
        pubkey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        revokedAt: null as number | null,
        lastSeenAt: TEST_NOW - 5000,
        createdAt: TEST_NOW - 86_400_000,
      },
    ];
    let hubs = [
      {
        hubId: 'hub_alpha',
        registrationId: 'reg_1' as string | undefined,
        name: 'Home Server',
        hubPubkey: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
        published: false,
        online: true,
        version: '1.2.3',
        lastSeenAt: TEST_NOW - 2000,
      },
    ];

    const mock = installFetchMock(({ method, path, body }) => {
      if (method === 'GET' && path === '/api/info') return { json: BASE_INFO };
      if (method === 'GET' && path === '/api/auth/me') {
        return { json: { user: { ...ADMIN_USER, totp_enabled: totpEnabled }, mfa_pending: false } };
      }
      if (method === 'POST' && path === '/api/auth/password') return { status: 204 };
      if (method === 'POST' && path === '/api/auth/totp/setup') {
        return {
          json: {
            secret: 'JBSWY3DPEHPK3PXP',
            otpauth_url: 'otpauth://totp/Test%20Cloud:admin?secret=JBSWY3DPEHPK3PXP&issuer=Test%20Cloud',
          },
        };
      }
      if (method === 'POST' && path === '/api/auth/totp/enable') {
        totpEnabled = true;
        return { status: 204 };
      }
      if (method === 'GET' && path === '/api/auth/sessions') return { json: { sessions } };
      if (method === 'DELETE' && path === '/api/auth/sessions/sess_cli') {
        sessions = sessions.filter((s) => s.id !== 'sess_cli');
        return { status: 204 };
      }
      if (method === 'GET' && path === '/v1/devices') return { json: { devices } };
      if (method === 'POST' && path === '/v1/devices/dev_1/revoke') {
        devices = devices.map((d) => (d.id === 'dev_1' ? { ...d, revokedAt: TEST_NOW } : d));
        return { json: { ok: true } };
      }
      if (method === 'GET' && path === '/v1/hubs') return { json: { hubs } };
      if (method === 'POST' && path === '/v1/hubs/hub_alpha/publish') {
        const nextPub = Boolean((body as { published: boolean }).published);
        hubs = hubs.map((h) => (h.hubId === 'hub_alpha' ? { ...h, published: nextPub } : h));
        // Only the account's list carries the current registration.
        return { json: { hub: { ...hubs[0], registrationId: undefined } } };
      }
      if (method === 'DELETE' && path === '/v1/hubs/hub_alpha/registration/reg_1') {
        hubs = hubs.map((h) => ({ ...h, registrationId: undefined, published: false }));
        return { json: { ok: true } };
      }
      return { status: 404, json: { error: 'not_found', message: 'not found' } };
    });
    restoreFetch = mock.restore;

    mounted = await mountPortal('/settings');
    await until(() => mounted!.container.querySelector('#pw-current') !== null);
    expect(mounted.container.textContent).toContain('Admin User');

    // 1. Change password
    await setInputValue(mounted.container.querySelector<HTMLInputElement>('#pw-current')!, 'oldpass123');
    await setInputValue(mounted.container.querySelector<HTMLInputElement>('#pw-new')!, 'newpass456');
    await setInputValue(mounted.container.querySelector<HTMLInputElement>('#pw-confirm')!, 'newpass456');
    await submitForm(mounted.container.querySelector<HTMLFormElement>('form')!);
    await until(() => mock.calls.some((c) => c.method === 'POST' && c.url === '/api/auth/password'));

    // 2. Security -> QR SVG rendered via uqr -> enable
    await go(mounted.container, '/settings/security');
    await until(() => mounted!.container.textContent?.includes('Enable 2FA') === true);
    await click(button('Enable 2FA', mounted.container)!);
    await until(() => document.querySelector('svg[data-qr-size]') !== null);
    expect(dialog()!.textContent).toContain('JBSWY3DPEHPK3PXP');

    await setInputValue(document.querySelector<HTMLInputElement>('#totp-enable-code')!, '654321');
    await submitForm(document.querySelector<HTMLFormElement>('form[role="dialog"]')!);
    await until(() => mounted!.container.textContent?.includes('Disable 2FA') === true);

    // 3. Sessions -> the row's own Revoke asks, then revokes the CLI session
    await go(mounted.container, '/settings/sessions');
    await until(() => mounted!.container.textContent?.includes('Workstation Hub') === true);
    expect(row('Chrome macOS')!.querySelector('[data-primary]')).toBeNull();
    await click(row('Workstation Hub')!.querySelector<HTMLElement>('[data-primary="revoke"]')!);
    await until(() => dialog() !== null);
    expect(mock.calls.some((c) => c.method === 'DELETE')).toBe(false);
    await confirmDialog();
    await until(() => !mounted!.container.textContent?.includes('Workstation Hub'));

    // 4. Devices -> the row's menu -> Revoke…, asked first
    await go(mounted.container, '/settings/devices');
    await until(() => mounted!.container.textContent?.includes('iPhone 16 Pro') === true);
    await openRowCommands('iPhone 16 Pro');
    await runCommand('Revoke…');
    await until(() => dialog() !== null);
    await confirmDialog();
    await until(() => row('iPhone 16 Pro')?.textContent?.includes('Revoked') === true);

    // 5. Hubs -> the row's own Publish runs at once
    await go(mounted.container, '/settings/hubs');
    await until(() => mounted!.container.textContent?.includes('Home Server') === true);
    await click(row('Home Server')!.querySelector<HTMLElement>('[data-primary="publish"]')!);
    await until(() => row('Home Server')?.querySelector('[data-primary="unpublish"]') != null);
    const pubCall = mock.calls.find((c) => c.url === '/v1/hubs/hub_alpha/publish');
    expect(pubCall?.body).toEqual({ published: true });
    await openRowCommands('Home Server');
    await runCommand('Revoke registration');
    await until(() => dialog() !== null);
    const removed = () => mock.calls.some((c) => c.method === 'DELETE' && c.url === '/v1/hubs/hub_alpha/registration/reg_1');
    expect(removed()).toBe(false);
    await confirmDialog();
    await until(() => row('Home Server')?.querySelector('[data-primary="publish"]') != null);
    expect(removed()).toBe(true);
  });

  it('supports manual device code lookup + deny, TOTP disable, set password without current, and revoke-all sessions', async () => {
    let signedIn = true;
    let totpEnabled = true;
    let hasPassword = false;

    const mock = installFetchMock(({ method, path, body }) => {
      if (method === 'GET' && path === '/api/info') return { json: BASE_INFO };
      if (method === 'GET' && path === '/api/auth/me') {
        return signedIn
          ? { json: { user: { ...ADMIN_USER, totp_enabled: totpEnabled, has_password: hasPassword }, mfa_pending: false } }
          : { status: 401, json: { error: 'unauthorized', message: 'unauth' } };
      }
      if (method === 'GET' && path === '/api/device-code/WXYZ-1234') {
        return {
          json: {
            user_code: 'WXYZ-1234',
            client_name: 'remote-cli',
            device_class: 'cli',
            status: 'pending',
            created_at: TEST_NOW - 5000,
            expires_at: TEST_NOW + 300_000,
          },
        };
      }
      if (method === 'POST' && path === '/api/device-code/WXYZ-1234/deny') return { status: 204 };
      if (method === 'POST' && path === '/api/auth/password') {
        expect(body).toEqual({ new_password: 'freshpassword99' });
        hasPassword = true;
        return { status: 204 };
      }
      if (method === 'POST' && path === '/api/auth/totp/disable') {
        expect(body).toEqual({ code: '998877', current_password: 'freshpassword99' });
        totpEnabled = false;
        return { status: 204 };
      }
      if (method === 'GET' && path === '/api/auth/sessions') {
        return {
          json: {
            sessions: [
              {
                id: 'sess_1',
                kind: 'web',
                name: 'Safari',
                created_at: TEST_NOW - 1000,
                last_used_at: TEST_NOW,
                expires_at: null,
                current: true,
              },
            ],
          },
        };
      }
      if (method === 'POST' && path === '/api/auth/sessions/revoke-all') {
        signedIn = false;
        return { json: { ok: true, revoked: 1 } };
      }
      return { status: 404, json: { error: 'not_found', message: 'not found' } };
    });
    restoreFetch = mock.restore;

    // Manual device code lookup + deny
    mounted = await mountPortal('/device');
    await until(() => mounted!.container.querySelector('#device-code-input') !== null);
    await setInputValue(mounted.container.querySelector<HTMLInputElement>('#device-code-input')!, 'wxyz-1234');
    await submitForm(mounted.container.querySelector<HTMLFormElement>('form')!);
    await until(() => mounted!.container.textContent?.includes('remote-cli') === true);
    await click(button('Deny', mounted.container)!);
    await until(() => mounted!.container.textContent?.includes('Request denied') === true);

    mounted.unmount();

    // Set password without current_password, disable 2FA, revoke all sessions
    mounted = await mountPortal('/settings');
    await until(() => mounted!.container.textContent?.includes('Set local password') === true);
    expect(mounted.container.querySelector('#pw-current')).toBeNull();
    await setInputValue(mounted.container.querySelector<HTMLInputElement>('#pw-new')!, 'freshpassword99');
    await setInputValue(mounted.container.querySelector<HTMLInputElement>('#pw-confirm')!, 'freshpassword99');
    await submitForm(mounted.container.querySelector<HTMLFormElement>('form')!);
    await until(() => mounted!.container.textContent?.includes('Change password') === true);

    await go(mounted.container, '/settings/security');
    await until(() => mounted!.container.textContent?.includes('Disable 2FA') === true);
    await click(button('Disable 2FA', mounted.container)!);
    await until(() => document.querySelector('#totp-disable-code') !== null);
    expect(document.querySelector('#totp-disable-password')).not.toBeNull();
    await setInputValue(document.querySelector<HTMLInputElement>('#totp-disable-password')!, 'freshpassword99');
    await setInputValue(document.querySelector<HTMLInputElement>('#totp-disable-code')!, '998877');
    await submitForm(document.querySelector<HTMLFormElement>('form[role="dialog"]')!);
    await until(() => mounted!.container.textContent?.includes('Enable 2FA') === true);

    await go(mounted.container, '/settings/sessions');
    await until(() => button('Revoke all sessions', mounted!.container) !== undefined && pageText().includes('Safari'));
    // The session in use is not revoked from its row: it says why.
    await openRowCommands('Safari');
    expect(commands().map((c) => [c.label, c.disabled])).toEqual([['Revoke…', true]]);
    expect(document.querySelector('.context-menu')?.textContent).not.toContain('sign out instead');
    expect(row('Safari')!.querySelector('[data-primary]')).toBeNull();
    await click(button('Revoke all sessions', mounted.container)!);
    await until(() => dialog() !== null);
    expect(dialog()!.textContent).toContain('Revoke all active sessions?');
    await confirmDialog();
    await until(() => mounted!.container.querySelector('#login-username') !== null);
  });

  it('allows SSO-only user (has_password=false) to disable TOTP without password input', async () => {
    let totpEnabled = true;
    const mock = installFetchMock(({ method, path, body }) => {
      if (method === 'GET' && path === '/api/info') return { json: BASE_INFO };
      if (method === 'GET' && path === '/api/auth/me') {
        return {
          json: {
            user: { ...ADMIN_USER, totp_enabled: totpEnabled, has_password: false, oidc_linked: true },
            mfa_pending: false,
          },
        };
      }
      if (method === 'POST' && path === '/api/auth/totp/disable') {
        expect(body).toEqual({ code: '112233' });
        totpEnabled = false;
        return { status: 204 };
      }
      return { status: 404, json: { error: 'not_found', message: 'not found' } };
    });
    restoreFetch = mock.restore;

    mounted = await mountPortal('/settings?tab=security');
    await until(() => mounted!.container.textContent?.includes('Disable 2FA') === true);
    await click(button('Disable 2FA', mounted.container)!);
    await until(() => document.querySelector('#totp-disable-code') !== null);
    expect(document.querySelector('#totp-disable-password')).toBeNull();
    await setInputValue(document.querySelector<HTMLInputElement>('#totp-disable-code')!, '112233');
    await submitForm(document.querySelector<HTMLFormElement>('form[role="dialog"]')!);
    await until(() => mounted!.container.textContent?.includes('Enable 2FA') === true);
  });
});
