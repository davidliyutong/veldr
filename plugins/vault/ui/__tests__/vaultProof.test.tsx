// @vitest-environment jsdom
//
// The vault's biometric/WebAuthn unlock entries in the page (plugins/vault/proof.ts,
// the gate, the biometrics section of the vault's settings page): unlocking a
// locked vault by an unlock entry (the desktop app's relay, a credential's PRF),
// enrolling and removing authenticators in settings, and lazy canUnlock discipline.

import { dispatchInput } from '@workspace/ui/testing/input';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { useStore } from '../../../../renderer/src/state/store';
import { useDialog } from '@workspace/ui/dialogState';
import { t } from '@host/i18n';
import { inPanel } from '@test/panel';
import { closeMenu, isItem, useMenu } from '@workspace/ui/contextMenu';
import { VaultPanel } from '../VaultPanel';
import { VaultSettingsExtra } from '../SettingsExtra';
import { VaultDialogs } from '../Transfer';
import { isVaultUnlocked, loadVault, useVault, type Authenticator, type VaultGuard, type VaultVariable } from '../api';
import { b64urlDecode, b64urlEncode, unlockWays, webauthnState } from '../proof';

const PASS = 'right passphrase';
const NONCE = b64urlEncode(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
const CRED = b64urlEncode(new Uint8Array([9, 9, 9]));
const SALT = b64urlEncode(new Uint8Array(32).fill(5));
const PRF_SALT = b64urlEncode(new Uint8Array(32).fill(6));
/** What the authenticator's PRF answers. */
const PRF_OUT = new Uint8Array(32).fill(7);

interface Call {
  method: string;
  url: string;
  body?: any;
}

const flush = () => act(async () => new Promise((r) => setTimeout(r, 0)));
const type = (el: HTMLInputElement, v: string) => {
  dispatchInput(el, v);
};

const auth = (over: Partial<Authenticator> = {}): Authenticator => ({
  id: 'a1',
  kind: 'webauthn' as const,
  label: 'Laptop',
  origin: location.origin,
  rpId: 'localhost',
  created: '2026-03-01T00:00:00Z',
  lastUsed: '2026-03-05T00:00:00Z',
  ...over,
});
const guardOf = (over: Partial<VaultGuard> = {}): VaultGuard => ({
  authenticators: [],
  desktop: false,
  webauthn: true,
  ...over,
});

/** What the authenticator makes of a request for an assertion: with a
 * PRF evaluation asked, its output when it has PRF (prf). */
const assertion = (o?: CredentialRequestOptions, prf = true) => ({
  rawId: new Uint8Array([9, 9, 9]).buffer,
  response: {
    clientDataJSON: new Uint8Array([1]).buffer,
    authenticatorData: new Uint8Array([2]).buffer,
    signature: new Uint8Array([3]).buffer,
  },
  getClientExtensionResults: () =>
    o?.publicKey?.extensions?.prf && prf ? { prf: { results: { first: new Uint8Array(PRF_OUT).buffer } } } : {},
});

describe('vault authenticators', () => {
  let host: HTMLDivElement;
  let root: Root;
  let calls: Call[];
  /** What guards the vault, as the hub keeps it (null: the key not held). */
  let guard: VaultGuard | null;
  let creds: string[];
  let desktopUsable: boolean;
  let variables: VaultVariable[];
  // The vault is locked: the hub does not hold its key, and shows no guard.
  let locked: boolean;
  /** How the locked vault unlocks without the passphrase, as the list says. */
  let unlockOf: { ways: string[]; due: string } | undefined;
  /** The PRF salts of this origin's unlock entries, by credential. */
  let prfSalts: Record<string, string> | undefined;
  /** What POST unlock fails with. */
  let unlockError: { code: number; error: string } | undefined;
  /** The hub refuses a credential's registration as one without PRF. */
  let refusePrf: boolean;
  let get: ReturnType<typeof vi.fn>;
  let create: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    calls = [];
    guard = guardOf();
    creds = [];
    desktopUsable = false;
    variables = [];
    locked = false;
    unlockOf = undefined;
    prfSalts = undefined;
    unlockError = undefined;
    refusePrf = false;
    get = vi.fn(async (o?: CredentialRequestOptions) => assertion(o));
    create = vi.fn(async () => ({
      rawId: new Uint8Array([9, 9, 9]).buffer,
      response: {
        clientDataJSON: new Uint8Array([4]).buffer,
        getAuthenticatorData: () => new Uint8Array([5]).buffer,
        getPublicKey: () => new Uint8Array([6]).buffer,
        getPublicKeyAlgorithm: () => -7,
      },
      getClientExtensionResults: () => ({ prf: { enabled: true } }),
    }));
    vi.stubGlobal('PublicKeyCredential', class {});
    Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
    Object.defineProperty(navigator, 'credentials', { value: { get, create }, configurable: true });
    delete (globalThis as { desktopShell?: unknown }).desktopShell;
    useVault.setState({
      status: undefined,
      variables: [],
      log: [],
      error: undefined,
      guard: undefined,
      unlock: undefined,
    });
    useStore.setState({ connected: false, machines: { m1: { label: 'gpu' } } as never, order: ['m1'] });
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url, body });
      const json = (v: unknown, code = 200) => new Response(JSON.stringify(v), { status: code });
      if (url === '/api/p/vault' && method === 'GET')
        return json({
          status: { mode: 'passphrase', locked },
          variables,
          guard: locked || !guard ? null : guard,
          ...(unlockOf && { unlock: unlockOf }),
        });
      if (url === '/api/p/vault/log') return json({ log: [] });
      if (url === '/api/p/vault/lock') {
        locked = true;
        // The next unlock needs the passphrase: the list offers nothing else.
        if (body?.forget) unlockOf = undefined;
        return json({ mode: 'passphrase', locked: true });
      }
      if (url === '/api/p/vault/proof')
        return json({
          nonce: NONCE,
          rpId: 'localhost',
          credentials: locked && prfSalts ? Object.keys(prfSalts) : creds,
          desktop: desktopUsable,
          ttl: 120,
          ...(locked && prfSalts && body.for === 'session' && { prf: prfSalts }),
          ...(body.for === 'register' && { prfSalt: PRF_SALT }),
        });
      if (url === '/api/p/vault/unlock' && method === 'POST') {
        if (body.unlock) {
          if (unlockError) return json({ error: unlockError.error }, unlockError.code);
          locked = false;
          guard ??= guardOf();
          return json({ status: { mode: 'passphrase', locked: false } });
        }
        if (body.passphrase !== PASS) return json({ error: 'wrong_passphrase' }, 403);
        locked = false;
        guard ??= guardOf();
        return json({ status: { mode: 'passphrase', locked: false } });
      }
      if (locked) return json({ error: 'vault_locked' }, 409);
      if (url === '/api/p/vault/authenticators' && method === 'POST') {
        if (body.kind === 'webauthn' && (!body.prf || refusePrf)) return json({ error: 'prf_required' }, 400);
        if (body.kind === 'desktop' && !body.relay) return json({ error: 'bad_request' }, 400);
        if (body.kind === 'desktop') {
          const existing = guard!.authenticators.find((a) => a.kind === 'desktop');
          guard = {
            ...guard!,
            authenticators: existing
              ? guard!.authenticators.map((a) => (a.id === existing.id ? { ...a, label: body.label } : a))
              : [...guard!.authenticators, auth({ id: 'new', kind: 'desktop', origin: undefined, rpId: undefined, label: body.label })],
          };
          const way = desktopWayForMock;
          if (way) {
            const ways = unlockOf?.ways ?? [];
            unlockOf = { ways: ways.includes(way) ? ways : [...ways, way], due: unlockOf?.due ?? '' };
          }
        } else {
          guard = {
            ...guard!,
            authenticators: [...guard!.authenticators, auth({ id: 'new', kind: body.kind, label: body.label })],
          };
          const ways = unlockOf?.ways ?? [];
          unlockOf = { ways: ways.includes('prf') ? ways : [...ways, 'prf'], due: unlockOf?.due ?? '' };
        }
        return json({ guard, ...(unlockOf && { unlock: unlockOf }) });
      }
      if (url.startsWith('/api/p/vault/authenticators/') && method === 'DELETE') {
        const removedId = url.split('/').pop();
        const removed = guard!.authenticators.find((a) => a.id === removedId);
        guard = { ...guard!, authenticators: guard!.authenticators.filter((a) => a.id !== removedId) };
        if (removed?.kind === 'desktop' && unlockOf) {
          unlockOf = { ...unlockOf, ways: unlockOf.ways.filter((w) => w !== 'enclave' && w !== 'hello') };
        }
        return json({ guard, ...(unlockOf && { unlock: unlockOf }) });
      }
      return json({ error: 'not_found' }, 404);
    });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    delete (navigator as { credentials?: unknown }).credentials;
    delete (globalThis as { desktopShell?: unknown }).desktopShell;
  });

  /** The desktop app's unlock key helper. */
  let desk: { unlock: ReturnType<typeof vi.fn>; enroll: ReturnType<typeof vi.fn> };
  let desktopWayForMock: 'enclave' | 'hello' | null = null;
  const shell = (prompt: 'touchid' | 'hello' | null, mac: string | null, canUnlock = true) => {
    desktopWayForMock = prompt === 'touchid' ? 'enclave' : prompt === 'hello' ? 'hello' : null;
    const prove = vi.fn(async () => mac);
    desk = {
      unlock: vi.fn(async () => (mac ? { id: 'e1', relay: 'relay-unlock' } : null)),
      enroll: vi.fn(async () => (mac ? { mac, relay: 'relay-enroll' } : null)),
    };
    (globalThis as { desktopShell?: unknown }).desktopShell = {
      verifyUser: { available: async () => prompt, canUnlock: async () => canUnlock, prove, ...desk },
    };
    return prove;
  };
  const renderPanel = async () => {
    await act(async () => root.render(inPanel(VaultPanel)));
    await flush();
  };
  /** The panel's "⋯" menu's items, the menu closed again. */
  const panelMenu = async () => {
    await act(async () => host.querySelector<HTMLButtonElement>('.ui-panel-header [data-action-more]')!.click());
    const items = (useMenu.getState().menu?.entries ?? []).filter(isItem);
    act(() => closeMenu(false));
    return items;
  };
  const renderSettings = async () => {
    await act(async () => root.render(createElement(VaultSettingsExtra)));
    await flush();
  };
  const click = async (sel: string) => {
    await act(async () => host.querySelector<HTMLElement>(sel)!.click());
    await flush();
  };

  describe('helpers', () => {
    it('base64url without padding round-trips', () => {
      expect(b64urlEncode(new Uint8Array([251, 255, 254]))).toBe('-__-');
      expect(b64urlEncode(new Uint8Array([1, 2]))).toBe('AQI');
      expect([...b64urlDecode('-__-')]).toEqual([251, 255, 254]);
      expect([...b64urlDecode('AQI')]).toEqual([1, 2]);
      expect(b64urlEncode(b64urlDecode(NONCE).buffer)).toBe(NONCE);
    });

    it('knows an insecure page and an origin the hub does not vouch for', () => {
      expect(webauthnState(guardOf())).toBe('ready');
      // On a name the hub does not vouch for: a note, no adding.
      expect(webauthnState(guardOf({ webauthn: false }))).toBe('untrusted');
      expect(webauthnState(null)).toBe('untrusted');
      Object.defineProperty(window, 'isSecureContext', { value: false, configurable: true });
      expect(webauthnState(guardOf())).toBe('unavailable');
      Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
    });

    it('computes unlockWays from available entries, canUnlock and passphrase due window', () => {
      const future = new Date(Date.now() + 60_000).toISOString();
      const past = new Date(Date.now() - 1000).toISOString();
      expect(unlockWays(undefined, true)).toEqual({ desktop: null, prf: false });
      expect(unlockWays({ ways: ['enclave', 'prf'], due: past }, true)).toEqual({ desktop: null, prf: false });
      expect(unlockWays({ ways: ['enclave', 'prf'], due: future }, true)).toEqual({ desktop: null, prf: true });
      shell('touchid', 'aa');
      expect(unlockWays({ ways: ['enclave', 'prf'], due: future }, true)).toEqual({ desktop: 'enclave', prf: true });
      expect(unlockWays({ ways: ['enclave', 'prf'], due: future }, false)).toEqual({ desktop: null, prf: true });
    });
  });

  describe('the gate', () => {
    const due = new Date(Date.now() + 10 * 86_400_000).toISOString();
    const unlockCalls = () => calls.filter((c) => c.url === '/api/p/vault/unlock' && c.method === 'POST');
    const errText = () => host.querySelector('.vault-gate .callout.error')?.textContent;

    it('unlocks a locked vault with the desktop app’s key: the relay goes to the hub as the app answered', async () => {
      guard = guardOf({ authenticators: [auth({ id: 'd1', kind: 'desktop', origin: undefined })], desktop: true });
      locked = true;
      unlockOf = { ways: ['enclave'], due };
      desktopUsable = true;
      shell('touchid', 'aa');
      await renderPanel();
      const btn = host.querySelector<HTMLButtonElement>('[data-action="unlock-biometric"]')!;
      expect(btn.getAttribute('aria-label')).toBe(t('vault.gate.withProof', { way: t('vault.way.touchid') }));
      expect(host.querySelector('[data-note="due"]')?.textContent).toBe(
        t('vault.gate.until', { date: new Date(due).toLocaleDateString() }),
      );
      await click('[data-action="unlock-biometric"]');
      expect(calls.find((c) => c.url === '/api/p/vault/proof')?.body).toEqual({ for: 'session' });
      expect(desk.unlock).toHaveBeenCalledWith(NONCE);
      expect(unlockCalls().pop()?.body).toEqual({ unlock: { nonce: NONCE, id: 'e1', relay: 'relay-unlock' } });
      expect(isVaultUnlocked(useVault.getState().status)).toBe(true);
    });

    it('says to set biometrics up again when the app has no unlock key of this install', async () => {
      guard = guardOf({ authenticators: [auth({ id: 'd1', kind: 'desktop', origin: undefined })], desktop: true });
      locked = true;
      unlockOf = { ways: ['enclave'], due };
      desktopUsable = true;
      shell('touchid', 'aa');
      desk.unlock.mockResolvedValueOnce('none');
      await renderPanel();
      await click('[data-action="unlock-biometric"]');
      expect(desk.unlock).toHaveBeenCalledWith(NONCE);
      expect(unlockCalls()).toHaveLength(0);
      expect(errText()).toBe(t('vault.gate.stale'));
      expect(useVault.getState().status?.locked).toBe(true);
    });

    it('offers the desktop app’s key only where the app can keep one, and nothing once the passphrase is due', async () => {
      locked = true;
      unlockOf = { ways: ['hello'], due };
      shell('hello', 'aa', false);
      await renderPanel();
      expect(host.querySelector('[data-action="unlock-biometric"]')).toBeNull();
      expect((await panelMenu()).map((i) => i.label)).not.toContain(t('vault.gate.forget'));
      act(() => root.unmount());
      root = createRoot(host);
      shell('hello', 'aa');
      await renderPanel();
      expect(host.querySelector('[data-action="unlock-biometric"]')?.getAttribute('aria-label')).toContain(t('vault.way.hello'));
      // The hint says the passphrase is due: biometrics are not offered.
      act(() => useVault.setState({ unlock: { ways: ['hello'], due: new Date(Date.now() - 1000).toISOString() } }));
      expect(host.querySelector('[data-action="unlock-biometric"]')).toBeNull();
    });

    it('unlocks a locked vault with a credential’s PRF of the entry’s salt, and its assertion', async () => {
      locked = true;
      unlockOf = { ways: ['prf'], due };
      prfSalts = { [CRED]: SALT };
      await renderPanel();
      expect(host.querySelector('[data-action="unlock-biometric"]')?.getAttribute('aria-label')).toContain(t('vault.way.webauthn'));
      await click('[data-action="unlock-biometric"]');
      const o = get.mock.calls[0][0].publicKey;
      expect([...new Uint8Array(o.challenge)]).toEqual([...b64urlDecode(NONCE)]);
      expect(o).toMatchObject({ rpId: 'localhost', userVerification: 'required' });
      expect([...new Uint8Array(o.allowCredentials[0].id)]).toEqual([9, 9, 9]);
      expect(Object.keys(o.extensions.prf.evalByCredential)).toEqual([CRED]);
      expect([...new Uint8Array(o.extensions.prf.evalByCredential[CRED].first)]).toEqual([...b64urlDecode(SALT)]);
      expect(unlockCalls().pop()?.body).toEqual({
        unlock: {
          nonce: NONCE,
          prf: { credential: CRED, output: b64urlEncode(PRF_OUT) },
          assertion: { credential: CRED, clientDataJSON: 'AQ', authenticatorData: 'Ag', signature: 'Aw' },
        },
      });
      expect(useVault.getState().status?.locked).toBe(false);
    });

    it('sends nothing when the authenticator gives no PRF output, and nothing is said of a cancel', async () => {
      locked = true;
      unlockOf = { ways: ['prf'], due };
      prfSalts = { [CRED]: SALT };
      await renderPanel();
      get.mockImplementationOnce(async (o?: CredentialRequestOptions) => assertion(o, false));
      await click('[data-action="unlock-biometric"]');
      expect(unlockCalls()).toHaveLength(0);
      expect(errText()).toBe(t('vault.error.proof_failed'));
      get.mockRejectedValueOnce(new DOMException('no', 'NotAllowedError'));
      await click('[data-action="unlock-biometric"]');
      expect(unlockCalls()).toHaveLength(0);
      expect(errText()).toBeUndefined();
      expect(useVault.getState().status?.locked).toBe(true);
    });

    it('says why a biometric unlock was refused: the passphrase due, the entry stale, the check failed', async () => {
      locked = true;
      unlockOf = { ways: ['enclave'], due };
      shell('touchid', 'aa');
      await renderPanel();
      const field = host.querySelector<HTMLInputElement>(`.vault-gate input[aria-label="${t('vault.passphrase')}"]`)!;
      unlockError = { code: 403, error: 'passphrase_due' };
      await click('[data-action="unlock-biometric"]');
      expect(errText()).toBe(t('vault.gate.due', { days: 14 }));
      expect(document.activeElement).toBe(field);
      unlockError = { code: 409, error: 'unlock_stale' };
      await click('[data-action="unlock-biometric"]');
      expect(errText()).toBe(t('vault.gate.stale'));
      unlockError = { code: 401, error: 'vault_proof' };
      await click('[data-action="unlock-biometric"]');
      expect(errText()).toBe(t('vault.error.vault_proof'));
      expect(useVault.getState().status?.locked).toBe(true);
      // The app's prompt cancelled: nothing goes to the hub, nothing is said.
      desk.unlock.mockResolvedValueOnce(null);
      const before = unlockCalls().length;
      await click('[data-action="unlock-biometric"]');
      expect(unlockCalls()).toHaveLength(before);
      expect(errText()).toBeUndefined();
    });

    it('Require Passphrase has the next unlock need the passphrase, and is offered only beside biometrics', async () => {
      locked = true;
      unlockOf = { ways: ['enclave'], due };
      shell('touchid', 'aa');
      await renderPanel();
      // In the panel's "⋯", beside the biometrics the locked bar offers.
      const forget = (await panelMenu()).find((i) => i.label === t('vault.gate.forget'))!;
      expect(forget).toBeDefined();
      await act(async () => forget.run?.());
      await flush();
      expect(calls.filter((c) => c.url === '/api/p/vault/lock').pop()?.body).toEqual({ forget: true });
      // Now only the passphrase unlocks it.
      expect(host.querySelector('[data-action="unlock-biometric"]')).toBeNull();
      expect((await panelMenu()).map((i) => i.label)).not.toContain(t('vault.gate.forget'));
      expect(host.querySelector('[data-note="due"]')).toBeNull();
    });

    it('locks from the unlocked bar, clearing the guard', async () => {
      guard = guardOf({ authenticators: [auth()] });
      await renderPanel();
      expect(isVaultUnlocked(useVault.getState().status)).toBe(true);
      await click('[data-vault-gate="unlocked"] [data-action="lock"]');
      expect(calls.filter((c) => c.url === '/api/p/vault/lock').pop()?.body).toBeUndefined();
      expect(useVault.getState().guard).toBeNull();
      expect(useVault.getState().status?.locked).toBe(true);
    });
  });

  describe('the settings page', () => {
    const section = () => host.querySelector<HTMLElement>('[data-guard]');

    it('lists the authenticators and removes one after a confirmation', async () => {
      guard = guardOf({
        authenticators: [auth(), auth({ id: 'a2', kind: 'desktop', rpId: undefined, origin: undefined, label: 'This app' })],
      });
      await renderSettings();
      // In a browser the desktop app's authenticator is listed, to be removed.
      const rows = [...section()!.querySelectorAll<HTMLElement>('[data-auth]')];
      expect(rows.map((r) => r.dataset.auth)).toEqual(['a1', 'a2']);
      expect(rows[0].textContent).toContain('Laptop');
      expect(rows[0].textContent).toContain(location.origin);
      expect(section()!.textContent).toContain(t('vault.guard.title'));
      await click('[data-auth="a1"] [data-action="remove-auth"]');
      expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
      const dlg = useDialog.getState().current;
      expect(dlg?.kind).toBe('confirm');
      await act(async () => {
        if (dlg?.kind === 'confirm') dlg.resolve(true);
      });
      await flush();
      expect(calls.find((c) => c.method === 'DELETE')).toMatchObject({ url: '/api/p/vault/authenticators/a1' });
      expect([...section()!.querySelectorAll<HTMLElement>('[data-auth]')].map((r) => r.dataset.auth)).toEqual(['a2']);
    });

    it('adds a WebAuthn credential: it is created, then signs the same nonce', async () => {
      creds = [CRED];
      await renderSettings();
      await click('[data-action="add-webauthn"]');
      await act(async () => type(host.querySelector<HTMLInputElement>('[data-field="auth-label"]')!, 'Phone'));
      await act(async () => type(host.querySelector<HTMLInputElement>('[data-field="guard-passphrase"]')!, PASS));
      await act(async () => host.querySelector<HTMLButtonElement>('[data-form="webauthn"] button[type="submit"]')!.click());
      await flush();
      const o = create.mock.calls[0][0].publicKey;
      expect([...new Uint8Array(o.challenge)]).toEqual([...b64urlDecode(NONCE)]);
      expect(o).toMatchObject({
        rp: { id: 'localhost', name: 'veldr' },
        attestation: 'none',
        authenticatorSelection: { userVerification: 'required', residentKey: 'discouraged' },
      });
      expect(o.user.id).toHaveLength(16);
      expect(o.pubKeyCredParams.map((p: { alg: number }) => p.alg)).toEqual([-7, -8, -257]);
      expect(o.excludeCredentials).toHaveLength(1);
      expect(o.extensions).toEqual({ prf: {} });
      const g = get.mock.calls[0][0].publicKey;
      expect([...new Uint8Array(g.challenge)]).toEqual([...b64urlDecode(NONCE)]);
      expect(g.allowCredentials).toHaveLength(1);
      // The new credential's PRF of the hub's salt, under which the key is wrapped.
      expect([...new Uint8Array(g.extensions.prf.evalByCredential[CRED].first)]).toEqual([...b64urlDecode(PRF_SALT)]);
      expect(calls.find((c) => c.url.endsWith('/proof'))?.body).toEqual({ for: 'register' });
      expect(calls.find((c) => c.url.endsWith('/authenticators'))?.body).toEqual({
        kind: 'webauthn',
        label: 'Phone',
        passphrase: PASS,
        nonce: NONCE,
        clientDataJSON: 'BA',
        authenticatorData: 'BQ',
        publicKey: 'Bg',
        alg: -7,
        assertion: { nonce: NONCE, credential: CRED, clientDataJSON: 'AQ', authenticatorData: 'Ag', signature: 'Aw' },
        prf: b64urlEncode(PRF_OUT),
      });
      expect(section()!.querySelector('[data-auth="new"]')).not.toBeNull();
    });

    it('does not add a credential without PRF, which cannot unlock the vault', async () => {
      const add = async () => {
        if (!host.querySelector('[data-form="webauthn"]')) await click('[data-action="add-webauthn"]');
        await act(async () => type(host.querySelector<HTMLInputElement>('[data-field="auth-label"]')!, 'Key'));
        await act(async () => type(host.querySelector<HTMLInputElement>('[data-field="guard-passphrase"]')!, PASS));
        await act(async () => host.querySelector<HTMLButtonElement>('[data-form="webauthn"] button[type="submit"]')!.click());
        await flush();
      };
      const added = () => calls.filter((c) => c.url.endsWith('/authenticators'));
      await renderSettings();
      // The authenticator says at creation that it has no PRF: no second prompt.
      create.mockImplementationOnce(async () => ({
        rawId: new Uint8Array([9, 9, 9]).buffer,
        response: {
          clientDataJSON: new Uint8Array([4]).buffer,
          getAuthenticatorData: () => new Uint8Array([5]).buffer,
          getPublicKey: () => new Uint8Array([6]).buffer,
          getPublicKeyAlgorithm: () => -7,
        },
        getClientExtensionResults: () => ({ prf: { enabled: false } }),
      }));
      await add();
      expect(get).not.toHaveBeenCalled();
      expect(added()).toHaveLength(0);
      expect(section()!.querySelector('.callout.error')?.textContent).toBe(t('vault.error.prf_required'));
      // The assertion brings no PRF output: nothing is sent either.
      get.mockImplementationOnce(async (o?: CredentialRequestOptions) => assertion(o, false));
      await add();
      expect(get).toHaveBeenCalledTimes(1);
      expect(added()).toHaveLength(0);
      expect(section()!.querySelector('.callout.error')?.textContent).toBe(t('vault.error.prf_required'));
      // The hub's refusal says the same.
      refusePrf = true;
      await add();
      expect(added()).toHaveLength(1);
      expect(section()!.querySelector('.callout.error')?.textContent).toBe(t('vault.error.prf_required'));
      expect(section()!.querySelector('[data-auth="new"]')).toBeNull();
    });

    it('turns the desktop authenticator on with the app’s enrollment: its MAC, its relay and the passphrase', async () => {
      const prove = shell('touchid', 'cafe');
      guard = guardOf({ desktop: true });
      await renderSettings();
      const sw = section()!.querySelector<HTMLButtonElement>('[data-switch="desktop"] [role="switch"]')!;
      expect(section()!.textContent).toContain(t('vault.guard.desktop', { way: t('vault.way.touchid') }));
      await act(async () => sw.click());
      await act(async () => type(host.querySelector<HTMLInputElement>('[data-field="guard-passphrase"]')!, PASS));
      await click('[data-action="desktop-confirm"]');
      expect(calls.find((c) => c.url.endsWith('/authenticators'))?.body).toEqual({
        kind: 'desktop',
        label: t('vault.guard.desktopLabel', { way: t('vault.way.touchid') }),
        passphrase: PASS,
        nonce: NONCE,
        mac: 'cafe',
        relay: 'relay-enroll',
      });
      expect(desk.enroll).toHaveBeenCalledWith(NONCE);
      expect(prove).not.toHaveBeenCalled();
      expect(section()!.querySelector('[data-switch="desktop"] [role="switch"]')!.getAttribute('aria-checked') === 'true').toBe(true);
      // The switch stands for it: it is not listed again, and the app's page,
      // which has no WebAuthn, shows nothing of browsers without credentials.
      expect(section()!.querySelector('[data-auth]')).toBeNull();
      expect(section()!.querySelector('[data-webauthn]')).toBeNull();
    });

    it('shows no desktop switch in a browser, nor in an app that cannot keep an unlock key', async () => {
      await renderSettings();
      expect(section()!.querySelector('[data-switch="desktop"]')).toBeNull();
      act(() => root.unmount());
      root = createRoot(host);
      shell('touchid', 'cafe', false);
      guard = guardOf({
        desktop: true,
        authenticators: [auth({ id: 'd1', kind: 'desktop', origin: undefined, rpId: undefined, label: 'This app' })],
      });
      await renderSettings();
      expect(section()!.querySelector('[data-switch="desktop"]')).toBeNull();
      // Listed instead, to be removed.
      expect(section()!.querySelector('[data-auth="d1"]')).not.toBeNull();
    });

    it('shows desktop switch off when a desktop authenticator has no usable unlock entry on this machine, allowing re-enrollment or removal', async () => {
      shell('touchid', 'cafe');
      guard = guardOf({
        desktop: true,
        authenticators: [auth({ id: 'd1', kind: 'desktop', origin: undefined, rpId: undefined, label: 'Old Mac' })],
      });
      unlockOf = { ways: [], due: '' };
      await renderSettings();

      const sw = section()!.querySelector<HTMLButtonElement>('[data-switch="desktop"] [role="switch"]')!;
      expect(sw.getAttribute('aria-checked')).toBe('false');
      // Stale desktop authenticator remains listed so it can also be removed directly.
      expect(section()!.querySelector('[data-auth="d1"]')).not.toBeNull();

      // Toggling the switch on runs the desktop enrollment flow for this machine.
      await act(async () => sw.click());
      await act(async () => type(host.querySelector<HTMLInputElement>('[data-field="guard-passphrase"]')!, PASS));
      await click('[data-action="desktop-confirm"]');
      expect(desk.enroll).toHaveBeenCalledWith(NONCE);
      expect(calls.find((c) => c.url.endsWith('/authenticators') && c.method === 'POST')?.body).toMatchObject({
        kind: 'desktop',
        passphrase: PASS,
        nonce: NONCE,
        mac: 'cafe',
        relay: 'relay-enroll',
      });
      expect(section()!.querySelector('[data-switch="desktop"] [role="switch"]')!.getAttribute('aria-checked')).toBe('true');
      expect(section()!.querySelector('[data-auth="d1"]')).toBeNull();

      // Another platform's unlock entry (hello on a Touch ID Mac) is also not usable here -> switch off & removable.
      act(() => root.unmount());
      root = createRoot(host);
      calls = [];
      guard = guardOf({
        desktop: true,
        authenticators: [auth({ id: 'd2', kind: 'desktop', origin: undefined, rpId: undefined, label: 'Windows PC' })],
      });
      unlockOf = { ways: ['hello'], due: '' };
      await renderSettings();
      expect(section()!.querySelector('[data-switch="desktop"] [role="switch"]')!.getAttribute('aria-checked')).toBe('false');
      await click('[data-auth="d2"] [data-action="remove-auth"]');
      const dlg = useDialog.getState().current;
      expect(dlg?.kind).toBe('confirm');
      await act(async () => {
        if (dlg?.kind === 'confirm') dlg.resolve(true);
      });
      await flush();
      expect(calls.find((c) => c.method === 'DELETE')).toMatchObject({ url: '/api/p/vault/authenticators/d2' });
      expect(section()!.querySelector('[data-auth="d2"]')).toBeNull();
    });

    it('shows the origin of a credential and offers adding only where the hub vouches for the page', async () => {
      guard = guardOf({ authenticators: [auth(), auth({ id: 'a2', origin: 'http://localhost:1', label: 'Other port' })] });
      await renderSettings();
      const rows = [...section()!.querySelectorAll<HTMLElement>('[data-auth]')];
      expect(rows[0].textContent).toContain(location.origin);
      expect(rows[1].textContent).toContain('http://localhost:1');
      expect(section()!.querySelector('[data-action="add-webauthn"]')).not.toBeNull();
      expect(section()!.querySelector('[data-note="untrusted"]')).toBeNull();
      guard = { ...guard!, webauthn: false };
      await act(async () => void loadVault());
      await flush();
      expect(section()!.querySelector('[data-action="add-webauthn"]')).toBeNull();
      expect(section()!.querySelector('[data-note="untrusted"]')?.textContent).toBe(t('vault.guard.untrusted'));
    });

    it('asks for the passphrase to unlock when the hub does not hold the key', async () => {
      guard = null;
      locked = true;
      await renderSettings();
      expect(section()!.querySelector('[data-action="add-webauthn"]')).toBeNull();
      const unlock = host.querySelector<HTMLFormElement>('[data-form="unlock"]')!;
      await act(async () => type(unlock.querySelector<HTMLInputElement>('input[type="password"]')!, PASS));
      await act(async () => unlock.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
      await flush();
      expect(calls.find((c) => c.url === '/api/p/vault/unlock')?.body).toEqual({ passphrase: PASS });
      expect(section()!.querySelector('[data-action="add-webauthn"]')).not.toBeNull();
      expect(host.querySelector('[data-field="guard-passphrase"]')).toBeNull();
    });
  });

  describe('lazy canUnlock mount discipline', () => {
    it('does not invoke verifyUser.canUnlock when only VaultDialogs is mounted (startup overlay)', async () => {
      const canUnlock = vi.fn(async () => true);
      const available = vi.fn(async () => 'touchid' as const);
      (globalThis as { desktopShell?: unknown }).desktopShell = {
        verifyUser: {
          available,
          canUnlock,
          prove: vi.fn(async () => null),
          unlock: vi.fn(async () => null),
          enroll: vi.fn(async () => null),
        },
      };
      await act(async () => root.render(createElement(VaultDialogs)));
      await flush();
      expect(canUnlock).not.toHaveBeenCalled();
      expect(available).not.toHaveBeenCalled();

      // Mounting VaultPanel when locked calls canUnlock cleanly.
      locked = true;
      await renderPanel();
      expect(canUnlock).toHaveBeenCalledTimes(1);
    });
  });
});
