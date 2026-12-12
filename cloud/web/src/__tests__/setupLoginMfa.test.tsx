import { afterEach, describe, expect, it } from 'vitest';
import {
  ADMIN_USER,
  BASE_INFO,
  byText,
  click,
  installFetchMock,
  runCommand,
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

describe('Setup, Login, OIDC, and MFA flows', () => {
  it('redirects automatically to /setup when setup_required is true and completes bootstrap', async () => {
    let setupDone = false;
    const mock = installFetchMock(({ method, path }) => {
      if (method === 'GET' && path === '/api/info') {
        return { json: { ...BASE_INFO, setup_required: !setupDone } };
      }
      if (method === 'GET' && path === '/api/auth/me') {
        if (!setupDone) return { status: 401, json: { error: 'unauthorized', message: 'not signed in' } };
        return { json: { user: ADMIN_USER, mfa_pending: false } };
      }
      if (method === 'POST' && path === '/api/setup') {
        setupDone = true;
        return { status: 201, json: { user: ADMIN_USER } };
      }
      return { status: 404, json: { error: 'not_found', message: 'not found' } };
    });
    restoreFetch = mock.restore;

    mounted = await mountPortal('/settings');
    await until(() => mounted!.container.textContent?.includes('Set up Test Cloud') === true);

    const secretInput = mounted.container.querySelector<HTMLInputElement>('#setup-secret')!;
    const usernameInput = mounted.container.querySelector<HTMLInputElement>('#setup-username')!;
    const emailInput = mounted.container.querySelector<HTMLInputElement>('#setup-email')!;
    const passwordInput = mounted.container.querySelector<HTMLInputElement>('#setup-password')!;
    const confirmInput = mounted.container.querySelector<HTMLInputElement>('#setup-confirm')!;
    const form = mounted.container.querySelector<HTMLFormElement>('form')!;

    await setInputValue(secretInput, 'boot-secret-123');
    await setInputValue(usernameInput, 'admin');
    await setInputValue(emailInput, 'admin@example.test');
    await setInputValue(passwordInput, 'short');
    await setInputValue(confirmInput, 'short');
    await submitForm(form);
    expect(mock.calls.some((c) => c.url === '/api/setup')).toBe(false);

    await setInputValue(passwordInput, 'strongpass123');
    await setInputValue(confirmInput, 'different123');
    await submitForm(form);
    expect(mounted.container.textContent).toContain('Passwords do not match');

    await setInputValue(confirmInput, 'strongpass123');
    await submitForm(form);

    await until(() => mounted!.container.textContent?.includes('Administrator account created') === true);
    const setupCall = mock.calls.find((c) => c.url === '/api/setup');
    expect(setupCall?.body).toEqual({
      secret: 'boot-secret-123',
      username: 'admin',
      password: 'strongpass123',
      email: 'admin@example.test',
    });
  });

  it('renders OIDC button preserving redirect and shows translated ?error= banner', async () => {
    const mock = installFetchMock(({ method, path }) => {
      if (method === 'GET' && path === '/api/info') {
        return { json: { ...BASE_INFO, oidc_enabled: true, oidc_button_label: 'Authentik' } };
      }
      if (method === 'GET' && path === '/api/auth/me') {
        return { status: 401, json: { error: 'unauthorized', message: 'not signed in' } };
      }
      return { status: 404, json: { error: 'not_found', message: 'not found' } };
    });
    restoreFetch = mock.restore;

    mounted = await mountPortal('/login?redirect=%2Fdevice%3Fcode%3DABCD-EFGH&error=oidc_email_unverified');
    await until(() => mounted!.container.textContent?.includes('Continue with Authentik') === true);

    const ssoLink = mounted.container.querySelector<HTMLAnchorElement>('a[href*="/api/auth/oidc/start"]')!;
    expect(ssoLink).toBeTruthy();
    expect(ssoLink.getAttribute('href')).toBe('/api/auth/oidc/start?redirect=%2Fdevice%3Fcode%3DABCD-EFGH');
    expect(mounted.container.textContent).toContain('Your identity provider email must be verified');

    // Switch the language to zh-CN (the kit's dropdown, the language named
    // in itself) and the theme (System, Light, Dark).
    expect(localStorage.length).toBe(0);
    await click(mounted.container.querySelector<HTMLButtonElement>('button[aria-label="Language"]')!);
    await until(() => byText('[role="option"]', '简体中文') !== undefined);
    expect(byText('[role="option"]', 'Auto (system:')).toBeDefined();
    await click(byText<HTMLElement>('[role="option"]', '简体中文')!);
    await until(() => mounted!.container.textContent?.includes('使用 Authentik 登录') === true);
    expect(mounted.container.textContent).toContain('身份提供商中的邮箱必须经过验证');
    expect(document.documentElement.lang).toBe('zh-CN');

    expect(document.documentElement.dataset.theme).toBe('dark');
    await click(mounted.container.querySelector<HTMLButtonElement>('[data-theme-menu]')!);
    await runCommand('浅色');
    await until(() => document.documentElement.dataset.theme === 'light');
  });

  it('handles password login followed by TOTP MFA step and redirects', async () => {
    let authed = false;
    const mock = installFetchMock(({ method, path, body }) => {
      if (method === 'GET' && path === '/api/info') return { json: BASE_INFO };
      if (method === 'GET' && path === '/api/auth/me') {
        return authed
          ? { json: { user: { ...ADMIN_USER, totp_enabled: true }, mfa_pending: false } }
          : { status: 401, json: { error: 'unauthorized', message: 'unauth' } };
      }
      if (method === 'POST' && path === '/api/auth/login') {
        return { json: { user: { ...ADMIN_USER, totp_enabled: true }, mfa_required: true } };
      }
      if (method === 'POST' && path === '/api/auth/mfa') {
        const b = body as { code: string };
        if (b.code !== '123456') {
          return { status: 400, json: { error: 'invalid_code', message: 'bad code' } };
        }
        authed = true;
        return { json: { user: { ...ADMIN_USER, totp_enabled: true } } };
      }
      return { status: 404, json: { error: 'not_found', message: 'not found' } };
    });
    restoreFetch = mock.restore;

    mounted = await mountPortal('/login?redirect=%2Fsettings');
    await until(() => mounted!.container.querySelector('#login-username') !== null);

    await setInputValue(mounted.container.querySelector<HTMLInputElement>('#login-username')!, 'admin');
    await setInputValue(mounted.container.querySelector<HTMLInputElement>('#login-password')!, 'secretpass');
    await submitForm(mounted.container.querySelector<HTMLFormElement>('form')!);

    await until(() => mounted!.container.querySelector('#login-mfa-code') !== null);
    expect(mounted.container.textContent).toContain('Two-factor authentication');

    await setInputValue(mounted.container.querySelector<HTMLInputElement>('#login-mfa-code')!, '123456');

    await until(() => mounted!.container.querySelector('h1')?.textContent === 'Profile');
    const mfaCall = mock.calls.find((c) => c.url === '/api/auth/mfa');
    expect(mfaCall?.body).toEqual({ code: '123456' });
  });
});
