import { afterEach, describe, expect, it } from 'vitest';
import {
  ADMIN_USER,
  BASE_INFO,
  click,
  installFetchMock,
  mountPortal,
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
            created_at: Date.now() - 10_000,
            expires_at: Date.now() + 300_000,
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

    const approveBtn = Array.from(mounted.container.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Approve')!;
    await click(approveBtn);

    await until(() => mounted!.container.textContent?.includes('Device authorized') === true);
    expect(authedMock.calls.some((c) => c.method === 'POST' && c.url === '/api/device-code/ABCD-EFGH/approve')).toBe(true);
  });

  it('supports TOTP QR setup via uqr, session revoke, device revoke, and hub publish toggle', async () => {
    let totpEnabled = false;
    let sessions = [
      {
        id: 'sess_cur',
        kind: 'web',
        name: 'Chrome macOS',
        created_at: Date.now() - 3600_000,
        last_used_at: Date.now() - 1000,
        expires_at: Date.now() + 86_400_000,
        current: true,
      },
      {
        id: 'sess_cli',
        kind: 'cli',
        name: 'Workstation Hub',
        created_at: Date.now() - 7200_000,
        last_used_at: Date.now() - 60_000,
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
        lastSeenAt: Date.now() - 5000,
        createdAt: Date.now() - 86_400_000,
      },
    ];
    let hubs = [
      {
        hubId: 'hub_alpha',
        name: 'Home Server',
        hubPubkey: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
        published: false,
        online: true,
        version: '1.2.3',
        lastSeenAt: Date.now() - 2000,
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
        devices = devices.map((d) => (d.id === 'dev_1' ? { ...d, revokedAt: Date.now() } : d));
        return { json: { ok: true } };
      }
      if (method === 'GET' && path === '/v1/hubs') return { json: { hubs } };
      if (method === 'POST' && path === '/v1/hubs/hub_alpha/publish') {
        const nextPub = Boolean((body as { published: boolean }).published);
        hubs = hubs.map((h) => (h.hubId === 'hub_alpha' ? { ...h, published: nextPub } : h));
        return { json: { hub: hubs[0] } };
      }
      return { status: 404, json: { error: 'not_found', message: 'not found' } };
    });
    restoreFetch = mock.restore;

    mounted = await mountPortal('/settings');
    await until(() => mounted!.container.textContent?.includes('Admin User') === true);

    // 1. Change password
    await setInputValue(mounted.container.querySelector<HTMLInputElement>('#pw-current')!, 'oldpass123');
    await setInputValue(mounted.container.querySelector<HTMLInputElement>('#pw-new')!, 'newpass456');
    await setInputValue(mounted.container.querySelector<HTMLInputElement>('#pw-confirm')!, 'newpass456');
    await submitForm(mounted.container.querySelector<HTMLFormElement>('form')!);
    await until(() => mock.calls.some((c) => c.method === 'POST' && c.url === '/api/auth/password'));

    // 2. Two-Factor Auth tab -> QR SVG rendered via uqr -> enable
    const tabs = () => Array.from(mounted!.container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    await click(tabs()[1]);
    await until(() => mounted!.container.textContent?.includes('Enable 2FA') === true);
    const enableBtn = Array.from(mounted.container.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Enable 2FA')!;
    await click(enableBtn);
    await until(() => mounted!.container.querySelector('svg[data-qr-size]') !== null);
    expect(mounted.container.textContent).toContain('JBSWY3DPEHPK3PXP');

    await setInputValue(mounted.container.querySelector<HTMLInputElement>('#totp-enable-code')!, '654321');
    await submitForm(mounted.container.querySelector<HTMLFormElement>('[role="dialog"] form')!);
    await until(() => mounted!.container.textContent?.includes('Disable 2FA') === true);

    // 3. Sessions tab -> revoke CLI session
    await click(tabs()[2]);
    await until(() => mounted!.container.textContent?.includes('Workstation Hub') === true);
    const revokeSessBtn = Array.from(mounted.container.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Revoke')!;
    await click(revokeSessBtn);
    await until(() => !mounted!.container.textContent?.includes('Workstation Hub'));

    // 4. Devices tab -> revoke iPhone
    await click(tabs()[3]);
    await until(() => mounted!.container.textContent?.includes('iPhone 16 Pro') === true);
    const revokeDevBtn = Array.from(mounted.container.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Revoke')!;
    await click(revokeDevBtn);
    await until(() => mounted!.container.querySelector('[role="dialog"]') !== null);
    const confirmDevBtn = Array.from(mounted.container.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find(
      (b) => b.textContent?.trim() === 'Revoke',
    )!;
    await click(confirmDevBtn);
    await until(() => mounted!.container.textContent?.includes('Revoked') === true);

    // 5. Hubs tab -> Publish hub
    await click(tabs()[4]);
    await until(() => mounted!.container.textContent?.includes('Home Server') === true);
    const publishBtn = Array.from(mounted.container.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Publish')!;
    await click(publishBtn);
    await until(() => mounted!.container.textContent?.includes('Unpublish') === true);
    const pubCall = mock.calls.find((c) => c.url === '/v1/hubs/hub_alpha/publish');
    expect(pubCall?.body).toEqual({ published: true });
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
            created_at: Date.now() - 5000,
            expires_at: Date.now() + 300_000,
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
                created_at: Date.now() - 1000,
                last_used_at: Date.now(),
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
    const denyBtn = Array.from(mounted.container.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Deny')!;
    await click(denyBtn);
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

    const tabs = () => Array.from(mounted!.container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    await click(tabs()[1]);
    await until(() => mounted!.container.textContent?.includes('Disable 2FA') === true);
    const disableBtn = Array.from(mounted.container.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Disable 2FA')!;
    await click(disableBtn);
    await until(() => mounted!.container.querySelector('#totp-disable-code') !== null);
    expect(mounted.container.querySelector('#totp-disable-password')).not.toBeNull();
    await setInputValue(mounted.container.querySelector<HTMLInputElement>('#totp-disable-password')!, 'freshpassword99');
    await setInputValue(mounted.container.querySelector<HTMLInputElement>('#totp-disable-code')!, '998877');
    await submitForm(mounted.container.querySelector<HTMLFormElement>('[role="dialog"] form')!);
    await until(() => mounted!.container.textContent?.includes('Enable 2FA') === true);

    await click(tabs()[2]);
    await until(() => mounted!.container.textContent?.includes('Revoke all sessions') === true);
    const revokeAllBtn = Array.from(mounted.container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Revoke all sessions',
    )!;
    await click(revokeAllBtn);
    await until(() => mounted!.container.querySelector('[role="dialog"]') !== null);
    const confirmAllBtn = Array.from(mounted.container.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find(
      (b) => b.textContent?.trim() === 'Revoke all sessions',
    )!;
    await click(confirmAllBtn);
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
    const disableBtn = Array.from(mounted.container.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Disable 2FA')!;
    await click(disableBtn);
    await until(() => mounted!.container.querySelector('#totp-disable-code') !== null);
    expect(mounted.container.querySelector('#totp-disable-password')).toBeNull();
    await setInputValue(mounted.container.querySelector<HTMLInputElement>('#totp-disable-code')!, '112233');
    await submitForm(mounted.container.querySelector<HTMLFormElement>('[role="dialog"] form')!);
    await until(() => mounted!.container.textContent?.includes('Enable 2FA') === true);
  });
});
