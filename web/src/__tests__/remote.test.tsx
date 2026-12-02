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
vi.mock('../components/TerminalView', () => ({ TerminalView: () => null }));
vi.mock('../components/PaneHeader', () => ({ PaneHeader: () => null }));

import { notifyAccessChanged, resetAccessForTests, useAccess, type CallerCapabilities } from '../access';
import type { AccessAdminSnapshot } from '../accessApi';
import { APP_SLUG } from '../brand';
import { useDialog } from '../dialog';
import type { PairedDevicesSnapshot } from '../components/hubs/devicesApi';
import { RemotePage } from '../components/remote/RemotePage';
import { authorizedKeyLine, KeyError, validListen } from '../components/remote/PublishingTab';
import { defaultAdminGrant, userLevel } from '../components/remote/PairDeviceDialog';
import { QrCode, qrPath } from '../components/remote/QrCode';
import { formatPairingCode, type PairCodeView, type RemoteStatus } from '../components/remote/remoteApi';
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
  };
}

/** The hub as the page sees it: its state, and every request made. */
interface Hub {
  status: RemoteStatus;
  codes: PairCodeView[];
  access: AccessAdminSnapshot;
  devices: PairedDevicesSnapshot;
  issue?: { status: number; body: unknown };
  calls: Array<{ method: string; url: string; body?: unknown }>;
}

function fakeHub(admin = true): Hub {
  const hub: Hub = {
    status: remoteStatus(),
    codes: [],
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
      if (url === '/api/settings' && method === 'PUT')
        return Response.json({ values: { [body.key]: { value: body.value, source: 'global' } }, problems: [] });
      if (url === '/api/devices/dev-mac' && method === 'DELETE') return Response.json({ rev: 2, revoked: 'dev-mac', disconnected: 1 });
      return Response.json({ error: 'not_found' }, { status: 404 });
    }),
  );
  return hub;
}

beforeEach(() => {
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
const tab = (id: string) => q<HTMLButtonElement>(`[role="tab"][data-tab="${id}"]`)!;
const dialog = (sel = '') => q<HTMLElement>(`[data-testid="pair-dialog"] ${sel}`.trim());
const click = async (el: HTMLElement | null) => {
  expect(el).not.toBeNull();
  await act(async () => el!.click());
  await settle();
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
    expect([...host.querySelectorAll('[role="tablist"].remote-tabs [role="tab"]')].map((b) => b.getAttribute('data-tab'))).toEqual([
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
    expect(sw().disabled).toBe(true);
    await type(address(), '127.0.0.1:9443');
    expect(sw().disabled).toBe(false);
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
    useSettings.setState({
      values: { ...defaultSettingValues(), 'remote.wss.listen': { value: '[::]:9443', source: 'flag', locked: true } },
    });
    await settle();
    expect(q('[data-testid="remote-wss-locked"]')).not.toBeNull();
    expect(sw().disabled).toBe(true);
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
    await type(dialog('select')! as HTMLSelectElement, 'alice');
    expect(dialog('[data-testid="pair-level"]')?.textContent).toContain('Admin');
    // A phone needs WSS, which is off.
    await click(dialog('[role="radio"][data-value="mobile"]'));
    expect(dialog()!.textContent).toContain('Phones reach the Hub over WSS only');
    expect((dialog('[data-action="issue"]') as HTMLButtonElement).disabled).toBe(true);
    await click(dialog('[role="radio"][data-value="desktop"]'));
    expect((dialog('[data-action="issue"]') as HTMLButtonElement).disabled).toBe(false);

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
    expect(copyOffer?.classList.contains('remote-copy-text')).toBe(true);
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
    expect((dialog('[data-action="issue"]') as HTMLButtonElement).disabled).toBe(true);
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
    expect(q('[data-device-id="dev-mac"] .remote-dot')?.getAttribute('data-online')).toBe('true');
    expect(q('[data-device-id="dev-phone"] .remote-dot')?.getAttribute('data-online')).toBe('false');
    expect(host.textContent).toContain('7K3M 9QX2 4HJD 8WPA');

    await click(q('[data-testid="revoke-device-dev-mac"]'));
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
    const box = () => q<HTMLInputElement>('[data-key="remote.pairing.code"] input[type="checkbox"]')!;
    expect(box().disabled).toBe(true);
    expect(q('[data-key="remote.pairing.code"] [data-admin-only]')?.textContent).toContain('Only an administrator of the Hub');

    await act(async () => useAccess.setState({ capabilities: caps(true) }));
    expect(box().disabled).toBe(false);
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
