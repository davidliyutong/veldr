// @vitest-environment jsdom
// Settings › Remote Access (components/remote, docs/features/46): what
// non-admins and admins see, the SSH command and authorized_keys line as
// the hub gives them, the WSS switch writing remote.wss.listen with the
// address chosen while it was off and its locked state, pairing a device
// with a one-time code (issued with the offer's text in its QR code and copy
// button, claimed as /ws says, approved; withdrawn when the dialog closes
// first; not asked for while no endpoint fits the device's class), the
// texts of the codes' failures, revoking a device, and admin-only setting
// rows.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { encode } from 'uqr';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const connMock = vi.hoisted(() => ({ setTheme: () => {}, api: () => Promise.resolve({}), retry: vi.fn(), stop: vi.fn() }));
vi.mock('../lib/conn', () => ({ conn: connMock }));

import { notifyAccessChanged, resetAccessForTests, useAccess, type CallerCapabilities } from '../access';
import type { AccessAdminSnapshot } from '../accessApi';
import { APP_SLUG } from '../brand';
import { useDialog } from '../dialog';
import { t } from '../i18n';
import type { PairedDevicesSnapshot } from '../components/hubs/devicesApi';
import { RemotePage } from '../components/remote/RemotePage';
import { authorizedKeyLine, KeyError, validCloudUrl, validListen } from '../components/remote/PublishingTab';
import { defaultAdminGrant, isCloudPublished, userLevel } from '../components/remote/PairDeviceDialog';
import { QrCode, qrPath } from '../components/remote/QrCode';
import { formatPairingCode, type CloudPairStatus, type PairCodeView, type RemoteStatus } from '../components/remote/remoteApi';
import { SettingsPage } from '../components/SettingsPage';
import { builtinDefaults, useSettings, type SettingState } from '../settings';
import { useStore } from '../state/store';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLElement;
let root: Root;

const defaultSettingValues = (): Record<string, SettingState> => {
  const out: Record<string, SettingState> = {};
  for (const [k, v] of Object.entries(builtinDefaults)) out[k] = { value: v, source: 'default' };
  return out;
};

const caps = (admin: boolean): CallerCapabilities => ({
  rev: 1,
  user: admin ? 'boss' : 'alice',
  client: 'desktop',
  deviceClass: 'desktop',
  level: admin ? 'admin' : 'view',
  canAdmin: admin,
  operations: { access: admin },
  machines: {},
  workspaces: {},
  plugins: {},
});

/** An SSH public key's blob: its type and 32 bytes, as SSH strings. */
function sshBlob(type: string): string {
  const name = new TextEncoder().encode(type);
  const buf = new Uint8Array(4 + name.length + 4 + 32);
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, name.length);
  buf.set(name, 4);
  dv.setUint32(4 + name.length, 32);
  buf.fill(7, 8 + name.length);
  return btoa(String.fromCharCode(...buf));
}

const binary = `/opt/My Tools/${APP_SLUG}`;
const dialCommand = `'${binary}' dial --instance lab`;
const prefix = `command="'${binary}' dial --instance lab",restrict`;

function remoteStatus(): RemoteStatus {
  return {
    hubId: 'a1'.repeat(16),
    pubkey: 'ab'.repeat(32),
    fingerprint: '7K3M 9QX2 4HJD 8WPA',
    host: 'lab',
    user: 'alice',
    platform: 'linux',
    headless: true,
    ssh: {
      setting: 'auto',
      supported: true,
      enabled: true,
      listening: true,
      socket: '/run/user/1000/lab/client.sock',
      binary,
      binaryStable: false,
      instance: 'lab',
      dialCommand,
      authorizedKeysPrefix: prefix,
      pairExample: `${APP_SLUG} pair --instance lab`,
    },
    wss: { listen: '', locked: false, listening: false, urls: [] },
    pairing: { code: true, requests: true, codeTtlMs: 300_000, maxCodes: 4, liveCodes: 0, pendingRequests: 0 },
    cloud: {
      url: '',
      locked: false,
      publish: false,
      signedIn: false,
      published: false,
      connected: false,
      activeSessions: 0,
      rtcAvailable: true,
    },
  };
}

/** The hub as the page sees it: its state, and every request made. */
interface Hub {
  status: RemoteStatus;
  codes: PairCodeView[];
  cloudPairs: Record<string, CloudPairStatus>;
  access: AccessAdminSnapshot;
  devices: PairedDevicesSnapshot;
  issue?: { status: number; body: unknown };
  calls: Array<{ method: string; url: string; body?: unknown }>;
}

function fakeHub(admin = true): Hub {
  const hub: Hub = {
    status: remoteStatus(),
    codes: [],
    cloudPairs: {},
    access: {
      rev: 1,
      readOnly: false,
      users: [{ id: 'alice', name: 'Alice', defaultLevel: 'operate', disabled: false, createdAt: 1, updatedAt: 1 }],
      grants: [{ subject: '*', tag: '*', level: 'admin' }],
      resourceTags: [],
      pendingPairRequests: [],
      limits: { maxPendingPairRequests: 16, pairRequestTtlMs: 86_400_000 },
    },
    devices: {
      hubId: 'a1'.repeat(16),
      pubkey: 'ab'.repeat(32),
      rev: 1,
      readOnly: false,
      maxDevices: 32,
      devices: [
        { id: 'dev-mac', pubkey: 'cd'.repeat(32), name: 'MacBook', user: 'alice', deviceClass: 'desktop', createdAt: 1, lastSeen: 2 },
        { id: 'dev-phone', pubkey: 'ef'.repeat(32), name: 'Phone', user: 'alice', deviceClass: 'mobile', createdAt: 1, lastSeen: 2 },
      ],
      online: ['dev-mac'],
    },
    calls: [],
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      hub.calls.push({ method, url, body });
      const code = (id: string) => hub.codes.find((c) => c.id === id);
      if (url === '/api/access/capabilities') return Response.json(caps(admin));
      if (url === '/api/remote') return Response.json(hub.status);
      if (url === '/api/access') return Response.json(hub.access);
      if (url === '/api/devices') return Response.json(hub.devices);
      if (url === '/api/remote/cloud/login' && method === 'POST') {
        const pending = {
          userCode: 'ABCD-1234',
          verificationUrl: 'https://cloud.example.com/device',
          verificationUrlComplete: 'https://cloud.example.com/device?code=ABCD-1234',
          expiresAt: Date.now() + 600_000,
        };
        hub.status.cloud = { ...hub.status.cloud, pendingLogin: pending, error: undefined };
        return Response.json(pending);
      }
      if (url === '/api/remote/cloud/login' && method === 'DELETE') {
        const { pendingLogin: _drop, ...rest } = hub.status.cloud;
        hub.status.cloud = rest;
        return Response.json({ ok: true });
      }
      if (url === '/api/remote/cloud/logout' && method === 'POST') {
        hub.status.cloud = {
          ...hub.status.cloud,
          signedIn: false,
          user: undefined,
          pendingLogin: undefined,
          published: false,
          connected: false,
          activeSessions: 0,
        };
        return Response.json({ ok: true });
      }
      if (url === '/api/remote/cloud/pair' && method === 'POST') {
        const sid = 'ps-cloud-1';
        const expiresAt = Date.now() + 300_000;
        const qrPayload = {
          v: 1 as const,
          sessionId: sid,
          hubId: hub.status.hubId,
          hubPubkey: 'hubpub-b64url',
          credential: 'cred-1',
          challenge: 'chal-1',
          expiresAt,
        };
        const qrText = JSON.stringify(qrPayload);
        hub.cloudPairs[sid] = { sessionId: sid, status: 'open', expiresAt };
        return Response.json({ sessionId: sid, qrPayload, qrText, expiresAt }, { status: 201 });
      }
      const cm = /^\/api\/remote\/cloud\/pair\/([^/]+)(\/confirm)?$/.exec(url);
      if (cm && hub.cloudPairs[cm[1]]) {
        const sid = cm[1];
        const st = hub.cloudPairs[sid]!;
        if (cm[2] && method === 'POST') {
          st.status = 'confirmed';
          const dev = {
            id: 'dev-cloud-phone',
            pubkey: body?.expectedDevicePubkey ?? st.devicePubkey ?? '99'.repeat(32),
            name: st.deviceName ?? 'iPhone',
            user: body?.user ?? 'alice',
            deviceClass: 'mobile' as const,
            createdAt: Date.now(),
            lastSeen: Date.now(),
          };
          hub.devices.devices.push(dev);
          return Response.json({
            device: dev,
            session: {
              id: sid,
              hubId: hub.status.hubId,
              status: 'confirmed',
              claimedDeviceId: 'cloud-dev-1',
              claimedDevicePubkey: dev.pubkey,
              claimedDeviceClass: 'mobile',
              claimedDeviceName: dev.name,
              claimedPopVerified: true,
              confirmedDeviceId: 'cloud-dev-1',
              expiresAt: st.expiresAt,
            },
          });
        }
        return Response.json(st);
      }
      if (url === '/api/access/pair-codes' && method === 'GET')
        return Response.json({ rev: 1, codes: hub.codes, limits: { max: 4, ttlMs: 300_000 } });
      if (url === '/api/access/pair-codes' && method === 'POST') {
        if (hub.issue) return Response.json(hub.issue.body, { status: hub.issue.status });
        const now = Date.now();
        const c: PairCodeView = {
          id: 'c1',
          user: body.user,
          deviceClass: body.deviceClass,
          issuedBy: 'boss',
          createdAt: now,
          expiresAt: now + 300_000,
          state: 'waiting',
        };
        hub.codes.push(c);
        return Response.json(
          { rev: 2, code: c, secret: 'abcdefghjk', offer: `${APP_SLUG}-pair:eyJ2IjoyfQ`, level: 'admin', defaultGrant: true },
          { status: 201 },
        );
      }
      const m = /^\/api\/access\/pair-codes\/([^/]+)(\/approve)?$/.exec(url);
      if (m && code(m[1])) {
        const c = code(m[1])!;
        if (m[2] && method === 'POST') {
          c.state = 'approved';
          c.deviceId = 'dev-new';
          return Response.json({ rev: 3, approved: { deviceId: 'dev-new' } });
        }
        if (method === 'DELETE') {
          c.state = c.state === 'claimed' ? 'rejected' : 'cancelled';
          return Response.json({ rev: 3 });
        }
        return Response.json({ rev: 2, code: c });
      }
      if (url === '/api/settings' && method === 'PUT') {
        if (body.key === 'remote.cloud.url') {
          hub.status.cloud = { ...hub.status.cloud, url: String(body.value) };
        } else if (body.key === 'remote.cloud.publish') {
          hub.status.cloud = { ...hub.status.cloud, publish: Boolean(body.value) };
        }
        return Response.json({ values: { [body.key]: { value: body.value, source: 'global' } }, problems: [] });
      }
      if (url === '/api/devices/dev-mac' && method === 'DELETE') return Response.json({ rev: 2, revoked: 'dev-mac', disconnected: 1 });
      return Response.json({ error: 'not_found' }, { status: 404 });
    }),
  );
  return hub;
}

beforeEach(() => {
  // The tab shown last is remembered (settings/memory.ts): each test starts afresh.
  localStorage.clear();
  resetAccessForTests();
  useStore.setState({ viewOnly: false, machines: {}, order: [], settingsTab: undefined });
  useSettings.setState({
    loaded: true,
    defs: [],
    sections: [],
    values: defaultSettingValues(),
    problems: [],
    viewOnly: false,
    level: 'admin',
  });
  useDialog.setState({ current: undefined });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  vi.useRealTimers();
  await act(async () => root.unmount());
  host.remove();
  resetAccessForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const q = <T extends Element = HTMLElement>(sel: string) => host.querySelector<T>(sel);
/** Lets every request answered and every update rendered. */
const settle = () =>
  act(async () => {
    for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0));
  });
// Remote Access's tabs, and Users & Access's own (the kit's Tabs).
const tab = (id: string) => q<HTMLButtonElement>(`[role="tab"][data-tab="${id}"], [role="tab"][data-value="${id}"]`)!;
// The pair dialog is the kit's: a portal to the body.
const dialog = (sel = '') => document.body.querySelector<HTMLElement>(`[data-testid="pair-dialog"] ${sel}`.trim());
/** A control that cannot act now: disabled, or aria-disabled with its reason. */
const off = (el: HTMLButtonElement) => el.disabled || el.getAttribute('aria-disabled') === 'true';
const click = async (el: HTMLElement | null) => {
  expect(el).not.toBeNull();
  await act(async () => el!.click());
  await settle();
};
/** Chooses the user a code is for in the pair dialog's list (the kit's Select). */
const pickUser = async (id: string) => {
  await act(async () => dialog('.picker-button')!.click());
  const row = [...document.body.querySelectorAll<HTMLElement>('.picker-row')].find((r) => r.textContent?.includes(id));
  await act(async () => row!.click());
};
const type = async (el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) => {
  const proto =
    el instanceof HTMLSelectElement
      ? HTMLSelectElement.prototype
      : el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  });
};

async function renderPage(admin = true) {
  useAccess.setState({ loaded: true, rev: 1, capabilities: caps(admin) });
  await act(async () => root.render(createElement(RemotePage, { viewOnly: !admin, visit: 0, section: () => null })));
  await settle();
}

describe('helpers', () => {
  it('formats pairing codes, authorized_keys lines, listen addresses and levels', () => {
    expect(formatPairingCode('abcdefghjk')).toBe('ABCDE-FGHJK');
    expect(formatPairingCode('0o1il-23456')).toBe('00111-23456');
    expect(formatPairingCode('ABCDE')).toBe('');
    expect(formatPairingCode('ABCDE-FGHJU')).toBe('');

    const blob = sshBlob('ssh-ed25519');
    expect(authorizedKeyLine(prefix, `  ssh-ed25519 ${blob}   alice@laptop \n`)).toEqual({
      line: `${prefix} ssh-ed25519 ${blob} alice@laptop`,
    });
    expect(authorizedKeyLine(prefix, `ssh-ed25519 ${blob}`)).toEqual({ line: `${prefix} ssh-ed25519 ${blob}` });
    expect(authorizedKeyLine(prefix, `restrict ssh-ed25519 ${blob} a`)).toEqual({ error: KeyError.Options });
    expect(authorizedKeyLine(prefix, `ssh-ed25519 ${blob} a\nssh-ed25519 ${blob} b`)).toEqual({ error: KeyError.Multiple });
    expect(authorizedKeyLine(prefix, `ssh-rsa ${blob} a`)).toEqual({ error: KeyError.Format });
    expect(authorizedKeyLine(prefix, 'hello world')).toEqual({ error: KeyError.Format });
    expect(authorizedKeyLine(prefix, `ssh-dss ${sshBlob('ssh-dss')}`)).toEqual({ error: KeyError.Type, type: 'ssh-dss' });

    expect(['0.0.0.0:8443', '[::]:8443', 'hub.lan:443'].map(validListen)).toEqual([true, true, true]);
    expect(['8443', '0.0.0.0:', '0.0.0.0:99999', 'a b:1'].map(validListen)).toEqual([false, false, false, false]);

    expect(['', 'https://cloud.example.com', 'http://127.0.0.1:8787', 'http://localhost:8787'].map(validCloudUrl)).toEqual([
      true,
      true,
      true,
      true,
    ]);
    expect(
      [
        'http://cloud.example.com',
        'https://user:pass@cloud.example.com',
        'https://cloud.example.com?a=1',
        'https://cloud.example.com#frag',
        'ftp://cloud.example.com',
        'not a url',
      ].map(validCloudUrl),
    ).toEqual([false, false, false, false, false, false]);

    expect(isCloudPublished(remoteStatus())).toBe(false);
    const pub = remoteStatus();
    pub.cloud = { ...pub.cloud, signedIn: true, publish: true, published: true };
    expect(isCloudPublished(pub)).toBe(true);

    const users = [{ id: 'bob', name: 'Bob', defaultLevel: 'view' as const, disabled: false, createdAt: 1, updatedAt: 1 }];
    expect(userLevel('bob', users, [{ subject: 'bob', tag: 'gpu', level: 'admin' }])).toEqual({ level: 'view', tagged: true });
    expect(userLevel('owner', users, [{ subject: '*', tag: '*', level: 'operate' }])).toEqual({ level: 'operate', tagged: false });
    expect(defaultAdminGrant([{ subject: '*', tag: '*', level: 'admin' }])).toBe(true);
    expect(defaultAdminGrant([{ subject: 'bob', tag: '*', level: 'admin' }])).toBe(false);

    expect(
      qrPath([
        [true, false],
        [false, true],
      ]),
    ).toBe('M4 4h1v1h-1zM5 5h1v1h-1z');
  });
});

describe('Settings › Remote Access', () => {
  it('shows a non-admin only their own access', async () => {
    const hub = fakeHub(false);
    await renderPage(false);
    expect(q('.access-summary')?.textContent).toContain('alice');
    expect(host.textContent).toContain('Only an administrator of the Hub');
    expect(q('[role="tablist"]')).toBeNull();
    expect(hub.calls.some((c) => c.url === '/api/remote')).toBe(false);
  });

  it('gives an admin the tabs, the SSH command as the hub says it, and the authorized_keys line of a pasted key', async () => {
    fakeHub();
    await renderPage();
    expect([...host.querySelectorAll('[data-remote-tabs] [role="tab"]')].map((b) => b.getAttribute('data-value'))).toEqual([
      'publishing',
      'pairing',
      'devices',
      'access',
    ]);
    expect(q('[data-testid="remote-identity"]')?.textContent).toContain('7K3M 9QX2 4HJD 8WPA');
    const ssh = q('[data-testid="remote-ssh"]')!;
    expect(q('[data-testid="remote-dial"]')?.textContent).toBe(dialCommand);
    expect(ssh.textContent).toContain('Auto turns it on: this is a headless Hub.');
    expect(ssh.textContent).toContain(`The command runs ${binary}`);

    const key = q<HTMLTextAreaElement>('[data-testid="remote-authorized-key"] textarea')!;
    await type(key, `restrict ssh-ed25519 ${sshBlob('ssh-ed25519')}`);
    expect(q('[data-testid="remote-authorized-key"] [role="alert"]')?.textContent).toContain('without options');
    const blob = sshBlob('ssh-ed25519');
    await type(key, `ssh-ed25519 ${blob} carol@laptop`);
    expect(q('[data-testid="remote-authorized-line"]')?.textContent).toBe(`${prefix} ssh-ed25519 ${blob} carol@laptop`);
  });

  it('says SSH is unavailable where the hub cannot listen on its socket', async () => {
    const hub = fakeHub();
    hub.status.ssh = { ...hub.status.ssh, supported: false, listening: false, enabled: false, error: 'ssh_unsupported_platform' };
    await renderPage();
    const ssh = q('[data-testid="remote-ssh"]')!;
    expect(ssh.textContent).toContain('SSH access needs Linux or macOS');
    expect(ssh.textContent).toContain('SSH access needs a Hub on Linux or macOS.');
    expect(q('[data-testid="remote-dial"]')).toBeNull();
  });

  it('turns the WSS endpoint on and off through remote.wss.listen, and locks it when the command line set it', async () => {
    const hub = fakeHub();
    await renderPage();
    const sw = () => q<HTMLButtonElement>('[data-testid="remote-wss"] [role="switch"]')!;
    const address = () => q<HTMLInputElement>('#remote-wss-listen')!;
    const puts = () => hub.calls.filter((c) => c.method === 'PUT');
    expect(sw().getAttribute('aria-checked')).toBe('false');
    // Off: the address can be chosen before anything listens, the default suggested.
    expect(address().disabled).toBe(false);
    expect(address().value).toBe('0.0.0.0:8443');
    expect(q('[data-testid="remote-wss"]')?.textContent).toContain('0.0.0.0 means every network interface');
    await click(sw());
    expect(puts()).toEqual([{ method: 'PUT', url: '/api/settings', body: { key: 'remote.wss.listen', value: '0.0.0.0:8443' } }]);
    expect(sw().getAttribute('aria-checked')).toBe('true');
    expect(hub.calls.filter((c) => c.url === '/api/remote').length).toBeGreaterThan(1);
    await click(sw());
    expect(puts().at(-1)?.body).toEqual({ key: 'remote.wss.listen', value: '' });

    // A loopback address typed while off: nothing saved until the switch turns WSS on with it.
    await type(address(), 'nonsense');
    expect(q('[data-testid="remote-wss"]')?.textContent).toContain('Write the address as host:port');
    expect(off(sw())).toBe(true);
    await type(address(), '127.0.0.1:9443');
    expect(off(sw())).toBe(false);
    expect(puts()).toHaveLength(2);
    await click(sw());
    expect(puts().at(-1)?.body).toEqual({ key: 'remote.wss.listen', value: '127.0.0.1:9443' });
    expect(sw().getAttribute('aria-checked')).toBe('true');
    // Off again, it keeps the address it listened on.
    await click(sw());
    expect(address().value).toBe('127.0.0.1:9443');

    // Set on the command line: shown, and nothing can change it.
    hub.status.wss = {
      listen: '[::]:9443',
      locked: true,
      listening: true,
      urls: ['wss://lab.tail.ts.net:9443/hublink'],
      spkiPin: 'sha256/AAAA',
      selfSigned: true,
      cert: { subject: 'CN=lab', dnsNames: ['lab'], notAfter: Date.UTC(2027, 0, 1) },
    };
    await act(async () => notifyAccessChanged({ rev: 5, kind: 'remote' }));
    await settle();
    // The hub reports a setting a flag fixes with the flag's value, locked.
    await act(async () =>
      useSettings.setState({
        values: { ...defaultSettingValues(), 'remote.wss.listen': { value: '[::]:9443', source: 'flag', locked: true } },
      }),
    );
    await settle();
    expect(q('[data-testid="remote-wss-locked"]')).not.toBeNull();
    expect(off(sw())).toBe(true);
    expect(q<HTMLInputElement>('#remote-wss-listen')!.disabled).toBe(true);
    expect(q<HTMLInputElement>('#remote-wss-listen')!.value).toBe('[::]:9443');
    expect(q('[data-testid="remote-wss-status"]')?.textContent).toContain('wss://lab.tail.ts.net:9443/hublink');
    expect(q('[data-testid="remote-wss-status"]')?.textContent).toContain('sha256/AAAA');
  });

  it('pairs a device with a code: issued, claimed as /ws says, approved', async () => {
    const hub = fakeHub();
    await renderPage();
    await click(tab('pairing'));
    await click(q('[data-action="pair"]'));
    expect(dialog()).not.toBeNull();
    // The default grant makes everyone an administrator.
    expect(dialog()!.textContent).toContain('Every user is an administrator');
    await pickUser('alice');
    expect(dialog('[data-testid="pair-level"]')?.textContent).toContain('Admin');
    // A phone needs Cloud or WSS, both of which are off.
    await click(dialog('[role="radio"][data-value="mobile"]'));
    expect(dialog()!.textContent).toContain('Phones reach the Hub over Cloud or WSS');
    expect(dialog('[data-action="issue"]')?.getAttribute('aria-disabled')).toBe('true');
    await click(dialog('[role="radio"][data-value="desktop"]'));
    expect(dialog('[data-action="issue"]')?.hasAttribute('aria-disabled')).toBe(false);

    await click(dialog('[data-action="issue"]'));
    expect(hub.calls.find((c) => c.method === 'POST')).toEqual({
      method: 'POST',
      url: '/api/access/pair-codes',
      body: { user: 'alice', deviceClass: 'desktop' },
    });
    expect(dialog('[data-testid="pair-code"]')?.textContent).toBe('ABCDE-FGHJK');
    // The QR code and the copy button carry the offer's text, which devices parse.
    const offer = `${APP_SLUG}-pair:eyJ2IjoyfQ`;
    expect(dialog('svg.qr-code path')?.getAttribute('d')).toBe(qrPath(encode(offer, { ecc: 'M', border: 0 }).data));
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const copyOffer =
      [...dialog()!.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === 'Copy Pairing Text') ?? null;
    // Its icon and label apart, as in the app's other buttons with both.
    expect(copyOffer?.classList.contains('ui-copy-text')).toBe(true);
    await click(copyOffer);
    expect(writeText).toHaveBeenCalledWith(offer);
    expect(dialog('[data-testid="pair-countdown"]')?.textContent).toMatch(/Expires in [45]:\d\d/);

    // A device enters the code: the hub says so on /ws.
    const c = hub.codes[0];
    c.state = 'claimed';
    c.claim = {
      pubkey: '12'.repeat(32),
      fingerprint: 'QX2A 7K3M 9PDW 4HJR',
      deviceName: 'Pixel',
      transport: 'wss',
      remote: '100.64.0.7',
      claimedAt: Date.now(),
      decideBy: Date.now() + 300_000,
    };
    await act(async () => notifyAccessChanged({ rev: 2, kind: 'pair_code' }));
    await settle();
    expect(dialog('[data-testid="pair-fingerprint"]')?.textContent).toBe('QX2A 7K3M 9PDW 4HJR');
    expect(dialog('[data-testid="pair-claim"]')?.textContent).toContain('100.64.0.7');
    expect(dialog('[data-testid="pair-claim"]')?.textContent).toContain('Compare this fingerprint');
    // The keyboard is on the claim to compare, not on Approve.
    expect(document.activeElement).toBe(dialog('[data-testid="pair-claim"]'));

    await click(dialog('[data-action="approve"]'));
    expect(hub.calls.some((x) => x.method === 'POST' && x.url === '/api/access/pair-codes/c1/approve')).toBe(true);
    expect(dialog('[data-testid="pair-result"]')?.getAttribute('data-state')).toBe('approved');
    expect(dialog('[data-testid="pair-result"]')?.textContent).toContain('Pixel is paired as alice.');

    await click(dialog('.dialog-actions button.primary'));
    expect(dialog()).toBeNull();
    expect(hub.calls.some((x) => x.method === 'DELETE')).toBe(false);
  });

  it('withdraws a code when the dialog closes before a decision', async () => {
    const hub = fakeHub();
    await renderPage();
    await click(tab('pairing'));
    await click(q('[data-action="pair"]'));
    await click(dialog('[data-action="issue"]'));
    expect(dialog('[data-testid="pair-code"]')).not.toBeNull();
    await click(dialog('.modal-head button'));
    expect(dialog()).toBeNull();
    expect(hub.calls.filter((c) => c.method === 'DELETE').map((c) => c.url)).toEqual(['/api/access/pair-codes/c1']);
  });

  it('asks for no code while nothing is published, and leads to Publishing', async () => {
    const hub = fakeHub();
    hub.status.ssh = { ...hub.status.ssh, listening: false, enabled: false };
    await renderPage();
    await click(tab('pairing'));
    await click(q('[data-action="pair"]'));
    // Known before asking: the warning once, and the button off.
    expect(dialog()!.textContent?.match(/The Hub is not open to other devices\./g)).toHaveLength(1);
    expect(dialog('[data-action="issue"]')?.getAttribute('aria-disabled')).toBe('true');
    await click(dialog('[data-action="issue"]'));
    expect(hub.calls.some((c) => c.method === 'POST')).toBe(false);
    expect(dialog('[data-error]')).toBeNull();
    const open = [...dialog()!.querySelectorAll<HTMLButtonElement>('button.link')].find((b) => b.textContent === 'Open Publishing');
    await click(open!);
    expect(dialog()).toBeNull();
    expect(tab('publishing').getAttribute('aria-selected')).toBe('true');
  });

  it('says why a code was not issued', async () => {
    const hub = fakeHub();
    hub.issue = { status: 409, body: { error: 'pairing_codes_full', message: 'too many' } };
    await renderPage();
    await click(tab('pairing'));
    await click(q('[data-action="pair"]'));
    await click(dialog('[data-action="issue"]'));
    expect(dialog('[data-error="pairing_codes_full"]')?.textContent).toBe('Too many pairing codes are open; cancel one first.');

    // The hub stopped publishing since the page asked: its error leads to Publishing.
    hub.issue = { status: 409, body: { error: 'remote_not_published' } };
    await click(dialog('[data-action="issue"]'));
    expect(dialog('[data-error="remote_not_published"]')?.textContent).toBe('The Hub is not open to other devices.');
    const open = [...dialog()!.querySelectorAll<HTMLButtonElement>('button.link')].find((b) => b.textContent === 'Open Publishing');
    await click(open!);
    expect(dialog()).toBeNull();
    expect(tab('publishing').getAttribute('aria-selected')).toBe('true');
  });

  it('lists paired devices with their state and revokes one once confirmed', async () => {
    const hub = fakeHub();
    await renderPage();
    await click(tab('devices'));
    const device = (id: string) => q(`[data-table="devices"] [role="row"][data-sel-id="${id}"]`);
    expect(device('dev-mac')?.querySelector('.remote-dot')?.getAttribute('data-online')).toBe('true');
    expect(device('dev-phone')?.querySelector('.remote-dot')?.getAttribute('data-online')).toBe('false');
    expect(host.textContent).toContain('7K3M 9QX2 4HJD 8WPA');

    // Revoked from its row's menu (its "⋯").
    const { isItem, useMenu } = await import('../contextMenu');
    await click(device('dev-mac')!.querySelector('[data-row-menu]'));
    const revoke = useMenu
      .getState()
      .menu!.entries.filter(isItem)
      .find((e) => e.label === 'Revoke…')!;
    await act(async () => revoke.run!());
    const req = useDialog.getState().current;
    expect(req?.kind).toBe('confirm');
    expect(hub.calls.some((c) => c.method === 'DELETE')).toBe(false);
    await act(async () => {
      if (req?.kind === 'confirm') req.resolve(true);
    });
    await settle();
    expect(hub.calls.filter((c) => c.method === 'DELETE').map((c) => c.url)).toEqual(['/api/devices/dev-mac']);
  });

  it('opens at the tab a link asks for', async () => {
    fakeHub();
    useStore.getState().openSettings({ page: 'remote', row: 'access/grants' });
    await renderPage();
    expect(tab('access').getAttribute('aria-selected')).toBe('true');
    expect(tab('grants').getAttribute('aria-selected')).toBe('true');
  });

  it('configures Cloud URL, runs device-code login/cancel, publishes, signs out, and shows errors', async () => {
    const hub = fakeHub();
    await renderPage();

    const cloudCard = () => q('[data-testid="remote-cloud"]')!;
    const urlInput = () => q<HTMLInputElement>('#remote-cloud-url')!;
    const saveBtn = () => q<HTMLButtonElement>('[data-action="cloud-url-save"]')!;
    const clearBtn = () => q<HTMLButtonElement>('[data-action="cloud-url-clear"]')!;

    expect(cloudCard()).not.toBeNull();
    expect(urlInput().value).toBe('');
    expect(urlInput().placeholder).toBe('https://cloud.example.com');
    expect(saveBtn().disabled).toBe(true);
    expect(q('[data-action="cloud-login"]')).toBeNull();

    // Invalid non-HTTPS non-loopback URL is rejected before saving.
    await type(urlInput(), 'http://cloud.example.com');
    expect(cloudCard().textContent).toContain('Use an https:// URL');
    expect(saveBtn().disabled).toBe(true);

    // Save a valid Cloud URL.
    await type(urlInput(), 'https://cloud.example.com');
    expect(saveBtn().disabled).toBe(false);
    await click(saveBtn());
    expect(hub.calls.filter((c) => c.method === 'PUT').at(-1)).toEqual({
      method: 'PUT',
      url: '/api/settings',
      body: { key: 'remote.cloud.url', value: 'https://cloud.example.com' },
    });

    // Device-code login start -> renders user code, verification URL, countdown, open link button.
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    await click(q('[data-action="cloud-login"]'));
    expect(hub.calls.some((c) => c.method === 'POST' && c.url === '/api/remote/cloud/login')).toBe(true);
    expect(q('[data-testid="remote-cloud-user-code"]')?.textContent).toBe('ABCD-1234');
    expect(q('[data-testid="remote-cloud-verify-url"]')?.textContent).toBe('https://cloud.example.com/device?code=ABCD-1234');
    expect(q('[data-testid="remote-cloud-login-countdown"]')?.textContent).toMatch(/Expires in (9|10):\d\d/);

    await click(q('[data-action="cloud-open-verify"]'));
    expect(openSpy).toHaveBeenCalledWith('https://cloud.example.com/device?code=ABCD-1234', '_blank', 'noopener,noreferrer');

    // Cancel pending login.
    await click(q('[data-action="cloud-login-cancel"]'));
    expect(hub.calls.some((c) => c.method === 'DELETE' && c.url === '/api/remote/cloud/login')).toBe(true);
    expect(q('[data-testid="remote-cloud-login-pending"]')).toBeNull();

    // Signed-in state with publish toggle, status badges, WebRTC warning, active session count, and error callout.
    hub.status.cloud = {
      url: 'https://cloud.example.com',
      locked: false,
      publish: false,
      signedIn: true,
      user: { id: 'u1', username: 'alice', email: 'alice@example.com', displayName: 'Alice' },
      published: true,
      connected: true,
      activeSessions: 2,
      rtcAvailable: false,
      error: 'cloud_rtc_unavailable',
    };
    await act(async () => notifyAccessChanged({ rev: 10, kind: 'remote' }));
    await settle();

    expect(q('[data-testid="remote-cloud-account"]')?.textContent).toContain('Alice');
    expect(q('[data-testid="remote-cloud-account"]')?.textContent).toContain('@alice');
    expect(q('[data-testid="remote-cloud-account"]')?.textContent).toContain('alice@example.com');
    expect(q('[data-testid="remote-cloud-published"]')?.textContent).toBe('Published');
    expect(q('[data-testid="remote-cloud-connection"]')?.textContent).toBe('Connected');
    expect(q('[data-testid="remote-cloud-rtc"]')?.textContent).toBe('WebRTC Unavailable');
    expect(q('[data-testid="remote-cloud-sessions"]')?.textContent).toContain('2');
    expect(q('[data-testid="remote-cloud-rtc-warning"]')?.textContent).toContain('WebRTC helper binary is not available');
    expect(q('[data-testid="remote-cloud-error"]')?.getAttribute('data-error')).toBe('cloud_rtc_unavailable');
    expect(q('[data-testid="remote-cloud-error"]')?.textContent).toContain('WebRTC transport helper is unavailable');

    // Toggle publish switch on.
    const pubSwitch = q<HTMLButtonElement>('[data-testid="remote-cloud-publish-switch"]')!;
    expect(pubSwitch.getAttribute('aria-checked')).toBe('false');
    await click(pubSwitch);
    expect(hub.calls.filter((c) => c.method === 'PUT').at(-1)).toEqual({
      method: 'PUT',
      url: '/api/settings',
      body: { key: 'remote.cloud.publish', value: true },
    });
    expect(pubSwitch.getAttribute('aria-checked')).toBe('true');

    // Sign out: published with 2 sessions running, it asks first, naming them.
    await click(q('[data-action="cloud-logout"]'));
    const ask = useDialog.getState().current;
    expect(ask).toMatchObject({ kind: 'confirm', title: t('remote.cloud.signOutTitle'), danger: true });
    expect(ask?.kind === 'confirm' && ask.message).toContain('2');
    await act(async () => {
      if (ask?.kind === 'confirm') ask.resolve(false);
    });
    await settle();
    expect(hub.calls.some((c) => c.method === 'POST' && c.url === '/api/remote/cloud/logout')).toBe(false);
    await click(q('[data-action="cloud-logout"]'));
    await act(async () => {
      const req = useDialog.getState().current;
      if (req?.kind === 'confirm') req.resolve(true);
    });
    await settle();
    expect(hub.calls.some((c) => c.method === 'POST' && c.url === '/api/remote/cloud/logout')).toBe(true);
    expect(q('[data-testid="remote-cloud-account"]')).toBeNull();

    // Clear URL.
    await click(clearBtn());
    expect(hub.calls.filter((c) => c.method === 'PUT').at(-1)).toEqual({
      method: 'PUT',
      url: '/api/settings',
      body: { key: 'remote.cloud.url', value: '' },
    });
    expect(urlInput().value).toBe('');

    // Locked URL set by command-line flag.
    hub.status.cloud = {
      ...hub.status.cloud,
      url: 'https://locked.example.com',
      locked: true,
      error: 'cloud_unreachable',
    };
    await act(async () => {
      useSettings.setState({
        values: {
          ...defaultSettingValues(),
          'remote.cloud.url': { value: 'https://locked.example.com', source: 'flag', locked: true },
        },
      });
      notifyAccessChanged({ rev: 11, kind: 'remote' });
    });
    await settle();
    expect(q('[data-testid="remote-cloud-locked"]')).not.toBeNull();
    expect(urlInput().disabled).toBe(true);
    expect(saveBtn().disabled).toBe(true);
    expect(clearBtn().disabled).toBe(true);
    expect(q('[data-testid="remote-cloud-error"]')?.textContent).toContain('Could not reach the Cloud server');
  });

  it('pairs a mobile device via Cloud QR: choice with trusted WSS, issue, poll claimed, fingerprint, confirm and stop polling', async () => {
    vi.useFakeTimers();
    const hub = fakeHub();
    hub.status.cloud = {
      url: 'https://cloud.example.com',
      locked: false,
      publish: true,
      signedIn: true,
      user: { id: 'u1', username: 'alice', email: 'alice@example.com', displayName: null },
      published: true,
      connected: true,
      activeSessions: 0,
      rtcAvailable: true,
    };
    // Both Cloud and trusted WSS are available -> segmented choice appears with Cloud selected by default.
    hub.status.wss = {
      listen: '0.0.0.0:8443',
      locked: false,
      listening: true,
      urls: ['wss://hub.example.com:8443/hublink'],
      selfSigned: false,
    };
    hub.status.pairing.code = false;

    const flush = async () => {
      for (let i = 0; i < 4; i++) await act(async () => Promise.resolve());
    };

    useAccess.setState({ loaded: true, rev: 1, capabilities: caps(true) });
    await act(async () => root.render(createElement(RemotePage, { viewOnly: false, visit: 0, section: () => null })));
    await flush();

    await act(async () => tab('pairing').click());
    await flush();
    await act(async () => q<HTMLButtonElement>('[data-action="pair"]')!.click());
    await flush();
    await pickUser('alice');
    await act(async () => dialog('[role="radio"][data-value="mobile"]')!.click());
    await flush();

    // Segmented choice offered with Cloud (WebRTC) as default; Direct WSS is also selectable.
    const methodGroup = dialog('[data-testid="pair-mobile-method"]')!;
    expect(methodGroup).not.toBeNull();
    expect(methodGroup.querySelector('[data-value="cloud"]')?.getAttribute('aria-checked')).toBe('true');
    expect(methodGroup.querySelector('[data-value="wss"]')?.getAttribute('aria-checked')).toBe('false');
    expect(dialog('[data-action="issue"]')?.hasAttribute('aria-disabled')).toBe(false);
    // Cloud QR does not require pairing codes to be turned on; switching to Direct WSS shows the codesOff warning.
    expect(dialog()!.textContent).not.toContain('Pairing codes are off');
    await act(async () => methodGroup.querySelector<HTMLButtonElement>('[data-value="wss"]')!.click());
    expect(dialog()!.textContent).toContain('Pairing codes are off');
    await act(async () => methodGroup.querySelector<HTMLButtonElement>('[data-value="cloud"]')!.click());
    expect(dialog()!.textContent).not.toContain('Pairing codes are off');

    // Issue Cloud QR pairing session.
    await act(async () => dialog('[data-action="issue"]')!.click());
    await flush();
    expect(hub.calls.some((c) => c.method === 'POST' && c.url === '/api/remote/cloud/pair')).toBe(true);
    expect(hub.calls.find((c) => c.url === '/api/remote/cloud/pair')?.body).toEqual({ user: 'alice', deviceClass: 'mobile' });
    expect(dialog('[data-testid="cloud-pair-qr"] svg.qr-code')).not.toBeNull();
    expect(dialog('[data-testid="cloud-pair-countdown"]')?.textContent).toMatch(/Expires in [45]:\d\d/);

    // Copy pairing payload copies the exact qrText JSON.
    const writeText = vi.fn((_text: string) => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const copyPayload =
      [...dialog()!.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === 'Copy Pairing Payload') ?? null;
    expect(copyPayload).not.toBeNull();
    await act(async () => copyPayload!.click());
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(JSON.parse(writeText.mock.calls[0]![0])).toMatchObject({ v: 1, sessionId: 'ps-cloud-1' });

    // Poll every 1500ms: first poll still open.
    const pairPolls = () => hub.calls.filter((c) => c.method === 'GET' && c.url === '/api/remote/cloud/pair/ps-cloud-1').length;
    expect(pairPolls()).toBe(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(pairPolls()).toBe(1);
    expect(dialog('[data-testid="cloud-pair-qr"]')).not.toBeNull();

    // Phone claims the session -> next poll renders claimed device name & fingerprint.
    const devicePubkey = '99'.repeat(32);
    hub.cloudPairs['ps-cloud-1'] = {
      sessionId: 'ps-cloud-1',
      status: 'claimed',
      deviceName: 'iPhone 16',
      fingerprint: 'ABCD 1234 EFGH 5678',
      devicePubkey,
      deviceClass: 'mobile',
      expiresAt: Date.now() + 250_000,
    };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(pairPolls()).toBe(2);
    expect(dialog('[data-testid="cloud-pair-claim"]')?.textContent).toContain('iPhone 16');
    expect(dialog('[data-testid="cloud-pair-fingerprint"]')?.textContent).toBe('ABCD 1234 EFGH 5678');
    expect(dialog('[data-testid="cloud-pair-device-class"]')?.textContent).toBe('Mobile');
    expect(dialog('[data-testid="cloud-pair-class-mismatch"]')).toBeNull();

    const deviceFetchesBefore = hub.calls.filter((c) => c.method === 'GET' && c.url === '/api/devices').length;

    // Approve -> calls confirmCloudPair with user + deviceClass + expectedDevicePubkey, shows success, refreshes devices, stops polling.
    await act(async () => dialog('[data-action="approve"]')!.click());
    await flush();
    const confirmCall = hub.calls.find((c) => c.method === 'POST' && c.url === '/api/remote/cloud/pair/ps-cloud-1/confirm');
    expect(confirmCall?.body).toEqual({ user: 'alice', deviceClass: 'mobile', expectedDevicePubkey: devicePubkey });
    expect(dialog('[data-testid="cloud-pair-result"]')?.getAttribute('data-state')).toBe('confirmed');
    expect(dialog('[data-testid="cloud-pair-result"]')?.textContent).toContain('iPhone 16 is paired as alice.');
    expect(hub.calls.filter((c) => c.method === 'GET' && c.url === '/api/devices').length).toBeGreaterThan(deviceFetchesBefore);

    // Polling stopped cleanly after confirmation.
    const pollsAfterConfirm = pairPolls();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(pairPolls()).toBe(pollsAfterConfirm);
  });

  it('uses Cloud QR directly when only Cloud is published and stops polling on close', async () => {
    vi.useFakeTimers();
    const hub = fakeHub();
    hub.status.ssh = { ...hub.status.ssh, enabled: false, listening: false };
    hub.status.wss = { listen: '', locked: false, listening: false, urls: [] };
    hub.status.cloud = {
      url: 'https://cloud.example.com',
      locked: false,
      publish: true,
      signedIn: true,
      user: { id: 'u1', username: 'alice', email: null, displayName: null },
      published: true,
      connected: true,
      activeSessions: 0,
      rtcAvailable: true,
    };

    const flush = async () => {
      for (let i = 0; i < 4; i++) await act(async () => Promise.resolve());
    };

    useAccess.setState({ loaded: true, rev: 1, capabilities: caps(true) });
    await act(async () => root.render(createElement(RemotePage, { viewOnly: false, visit: 0, section: () => null })));
    await flush();

    await act(async () => tab('pairing').click());
    await flush();
    await act(async () => q<HTMLButtonElement>('[data-action="pair"]')!.click());
    await flush();
    await act(async () => dialog('[role="radio"][data-value="mobile"]')!.click());
    await flush();

    // Only Cloud is available -> no segmented choice, not blocked, directly issues Cloud QR.
    expect(dialog('[data-testid="pair-mobile-method"]')).toBeNull();
    expect(dialog('[data-action="issue"]')?.hasAttribute('aria-disabled')).toBe(false);

    await act(async () => dialog('[data-action="issue"]')!.click());
    await flush();
    expect(dialog('[data-testid="cloud-pair-qr"] svg.qr-code')).not.toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    const pollsBeforeClose = hub.calls.filter((c) => c.method === 'GET' && c.url === '/api/remote/cloud/pair/ps-cloud-1').length;
    expect(pollsBeforeClose).toBe(1);

    // Closing dialog stops polling cleanly.
    await act(async () => dialog('.modal-head button')!.click());
    expect(dialog()).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(hub.calls.filter((c) => c.method === 'GET' && c.url === '/api/remote/cloud/pair/ps-cloud-1').length).toBe(pollsBeforeClose);
  });

  it('warns and disables approval when a Cloud QR claim mismatches the expected device class', async () => {
    vi.useFakeTimers();
    const hub = fakeHub();
    hub.status.cloud = {
      url: 'https://cloud.example.com',
      locked: false,
      publish: true,
      signedIn: true,
      user: { id: 'u1', username: 'alice', email: null, displayName: null },
      published: true,
      connected: true,
      activeSessions: 0,
      rtcAvailable: true,
    };

    const flush = async () => {
      for (let i = 0; i < 4; i++) await act(async () => Promise.resolve());
    };

    useAccess.setState({ loaded: true, rev: 1, capabilities: caps(true) });
    await act(async () => root.render(createElement(RemotePage, { viewOnly: false, visit: 0, section: () => null })));
    await flush();

    await act(async () => tab('pairing').click());
    await flush();
    await act(async () => q<HTMLButtonElement>('[data-action="pair"]')!.click());
    await flush();
    await act(async () => dialog('[role="radio"][data-value="mobile"]')!.click());
    await flush();
    await act(async () => dialog('[data-action="issue"]')!.click());
    await flush();

    // Malicious client claims the mobile Cloud QR session as a desktop device.
    hub.cloudPairs['ps-cloud-1'] = {
      sessionId: 'ps-cloud-1',
      status: 'claimed',
      deviceName: 'Spoofed Laptop',
      fingerprint: 'DEAD BEEF 1234 5678',
      devicePubkey: '88'.repeat(32),
      deviceClass: 'desktop',
      expiresAt: Date.now() + 250_000,
    };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });

    expect(dialog('[data-testid="cloud-pair-device-class"]')?.textContent).toBe('Desktop');
    expect(dialog('[data-testid="cloud-pair-class-mismatch"]')?.textContent).toContain('Desktop');
    expect(dialog('[data-testid="cloud-pair-class-mismatch"]')?.textContent).toContain('Mobile');
    const approveBtn = dialog('[data-action="approve"]') as HTMLButtonElement;
    expect(approveBtn.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(dialog('[data-testid="cloud-pair-claim"]'));
    await act(async () => approveBtn.click());
    await flush();
    expect(hub.calls.some((c) => c.url.endsWith('/confirm'))).toBe(false);
  });
});

describe('admin-only setting rows', () => {
  it('are disabled for callers who are not administrators', async () => {
    fakeHub(false);
    useSettings.setState({
      defs: [
        {
          key: 'remote.pairing.code',
          type: 'bool',
          default: false,
          scope: 'app',
          section: 'remote',
          order: 1,
          owner: 'backend',
          admin: true,
        },
      ],
      sections: [{ id: 'remote', order: 80 }],
    });
    useAccess.setState({ loaded: true, rev: 1, capabilities: caps(false) });
    await act(async () => {
      useStore.getState().openSettings({ page: 'remote' });
      root.render(createElement(SettingsPage));
    });
    const box = () => q<HTMLButtonElement>('[data-key="remote.pairing.code"] [role="switch"]')!;
    expect(off(box())).toBe(true);
    expect(q('[data-key="remote.pairing.code"] [data-admin-only]')?.textContent).toContain('Only an administrator of the Hub');

    await act(async () => useAccess.setState({ capabilities: caps(true) }));
    expect(off(box())).toBe(false);
    expect(q('[data-key="remote.pairing.code"] [data-admin-only]')).toBeNull();
  });
});

describe('the QR code', () => {
  it('shows a note in place of a text longer than a QR code holds', async () => {
    await act(async () => root.render(createElement(QrCode, { text: 'x'.repeat(4000), label: 'QR' })));
    expect(host.querySelector('svg')).toBeNull();
    expect(host.querySelector('[data-qr-too-long]')?.textContent).toBe('The pairing text is too long for a QR code: copy it instead.');
    await act(async () => root.render(createElement(QrCode, { text: 'a short pairing text', label: 'QR' })));
    expect(host.querySelector('svg.qr-code')).not.toBeNull();
  });
});
