// @vitest-environment jsdom
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';
import { encode } from 'uqr';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const connMock = vi.hoisted(() => ({
  onEvent: vi.fn((_name: string, _receive: () => void) => () => {}),
  setTheme: () => {},
  api: () => Promise.resolve({}),
  retry: vi.fn(),
  stop: vi.fn(),
}));
vi.mock('../../../../renderer/src/lib/conn', () => ({ conn: connMock }));

import { notifyAccessChanged, useAccess } from '../../../../renderer/src/platform/access';
import type { PairingSnapshot } from '../accessApi';
import { APP_SLUG } from '@workspace/client-core/brand';
import { fillInput as type } from '@workspace/ui/testing/input';
import { closeDialog, useDialog } from '@workspace/ui/dialogState';
import { t } from '@host/i18n';
import type { PairedDevicesSnapshot } from '../devicesApi';
import { RemotePage } from '../RemotePage';
import { authorizedKeyLine, KeyError, validListen } from '../PublishingTab';
import { isCloudPublished } from '../PairDeviceDialog';
import { QrCode, qrPath } from '../QrCode';
import { formatPairingCode, type CloudPairStatusResult, type PairCodeView, type RemoteStatus } from '../remoteApi';
import { builtinDefaults, useSettings, type SettingState } from '@host/settings';
import { useStore } from '../../../../renderer/src/state/store';

const ui = withTestRoot();

const defaultSettingValues = (): Record<string, SettingState> => {
  const out: Record<string, SettingState> = {};
  for (const [k, v] of Object.entries(builtinDefaults)) out[k] = { value: v, source: 'default' };
  return out;
};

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
    name: 'lab',
    defaultName: 'lab',
    host: 'lab',
    user: 'alice',
    platform: 'linux',
    headless: true,
    ssh: {
      activeSessions: 0,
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
    wss: { listen: '', locked: false, listening: false, activeSessions: 0, urls: [] },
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
  cloudPairs: Record<string, CloudPairStatusResult>;
  badReceipt?: 'wrong key' | 'empty device id';
  access: PairingSnapshot;
  devices: PairedDevicesSnapshot;
  issue?: { status: number; body: unknown };
  delayIssue?: Promise<void>;
  calls: Array<{ method: string; url: string; body?: unknown }>;
}

function fakeHub(): Hub {
  const hub: Hub = {
    status: remoteStatus(),
    codes: [],
    cloudPairs: {},
    access: {
      rev: 1,
      readOnly: false,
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

      if (url === '/api/remote') return Response.json(hub.status);
      if (url === '/api/access') return Response.json(hub.access);
      if (url === '/api/devices') return Response.json(hub.devices);
      if (url === '/api/remote/cloud/window' || url === '/api/remote/cloud/window/w1') {
        if (method === 'DELETE' || (url.endsWith('w1') && method === 'POST')) return Response.json({ ok: true });
        return Response.json({
          windowId: 'w1',
          hubId: hub.status.hubId,
          fingerprint: hub.status.fingerprint,
          expiresAt: Date.now() + 300000,
          claim: hub.cloudPairs['ps-cloud-1'],
        });
      }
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
          if (st.status !== 'claimed') throw new Error('Expected a claimed device');
          hub.cloudPairs[sid] = { sessionId: sid, expiresAt: st.expiresAt, status: 'confirmed' };
          const dev = {
            id: 'dev-cloud-phone',
            pubkey: body?.expectedDevicePubkey ?? st.devicePubkey,
            name: st.deviceName ?? 'iPhone',
            user: 'alice',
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
              claimedDevicePubkey: hub.badReceipt === 'wrong key' ? '11'.repeat(32) : dev.pubkey,
              claimedDeviceClass: 'mobile',
              claimedDeviceName: dev.name,
              claimedPushPubkey: null,
              claimedPopVerified: true,
              confirmedDeviceId: hub.badReceipt === 'empty device id' ? '' : 'cloud-dev-1',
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
          user: 'owner',
          deviceClass: body.deviceClass,
          issuedBy: 'boss',
          createdAt: now,
          expiresAt: now + 300_000,
          state: 'waiting',
        };
        hub.codes.push(c);
        if (hub.delayIssue) await hub.delayIssue;
        return Response.json({ rev: 2, code: c, secret: 'abcdefghjk', offer: `${APP_SLUG}-pair:eyJ2IjoyfQ` }, { status: 201 });
      }
      const m = /^\/api\/access\/pair-codes\/([^/]+)(\/approve)?$/.exec(url);
      if (m) {
        const i = hub.codes.findIndex((c) => c.id === m[1]);
        const c = hub.codes[i];
        if (!c) return Response.json({ error: 'not_found' }, { status: 404 });
        if (m[2] && method === 'POST' && c.state === 'claimed') {
          const deviceId = 'dev-new';
          hub.codes[i] = { ...c, state: 'approved', deviceId };
          return Response.json({ rev: 4, approved: { deviceId }, code: hub.codes[i] });
        }
        if (method === 'DELETE') {
          if (c.state === 'claimed') hub.codes[i] = { ...c, state: 'rejected' };
          else if (c.state === 'waiting') hub.codes[i] = { ...c, state: 'cancelled' };
          return Response.json({ rev: 4, code: hub.codes[i] });
        }
        return Response.json({ rev: 3, code: c });
      }
      if (url === '/api/backend/settings' && method === 'PUT') {
        if (body.key === 'remote.wss.listen') {
          hub.status.wss = { ...hub.status.wss, listen: body.value, listening: !!body.value };
        } else if (body.key === 'remote.cloud.url') {
          hub.status.cloud = { ...hub.status.cloud, url: String(body.value) };
        } else if (body.key === 'remote.cloud.publish') {
          hub.status.cloud = { ...hub.status.cloud, publish: Boolean(body.value) };
        }
        return Response.json({ defsRev: 0, values: { [body.key]: { value: body.value, source: 'global' } }, problems: [] });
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
  useAccess.setState({ user: 'alice' });
  useStore.setState({ machines: {}, order: [], settingsTab: undefined });
  useSettings.setState({
    loaded: true,
    defs: [],
    sections: [],
    values: defaultSettingValues(),
    problems: [],
  });
  useDialog.setState({ current: undefined });
});

afterEach(async () => {
  vi.useRealTimers();
  await ui.unmount();
  useAccess.setState(useAccess.getInitialState());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const q = <T extends Element = HTMLElement>(sel: string) => ui.host.querySelector<T>(sel);
/** Lets every request answered and every update rendered. */
const settle = () =>
  act(async () => {
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
    else for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0));
  });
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
async function refreshRemote(rev: number) {
  await act(async () => notifyAccessChanged({ rev, kind: 'remote' }));
  await settle();
}

async function openPair() {
  await renderPage();
  await click(tab('pairing'));
  await click(q('[data-action="pair"]'));
}

async function answer(accepted: boolean, request = useDialog.getState().current) {
  if (request?.kind !== 'confirm') throw new Error('Expected confirmation');
  await act(async () => {
    closeDialog(request);
    request.resolve(accepted);
  });
  await settle();
}

async function copyPairText(label: string) {
  const previous = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  const writeText = vi.fn((_text: string) => Promise.resolve());
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  try {
    const button = [...dialog()!.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === label);
    expect(button?.classList.contains('ui-copy-text')).toBe(true);
    await click(button!);
    expect(writeText).toHaveBeenCalledTimes(1);
    return writeText.mock.calls[0]![0];
  } finally {
    if (previous) Object.defineProperty(navigator, 'clipboard', previous);
    else Reflect.deleteProperty(navigator, 'clipboard');
  }
}

async function renderPage() {
  await ui.renderAsync(createElement(RemotePage, { visit: 0, section: () => null }));
  await settle();
}

describe('helpers', () => {
  it('formats pairing codes, authorized_keys lines, and listen addresses', () => {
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
    for (const invalid of ['8443', '0.0.0.0:', '0.0.0.0:99999', 'a b:1', '[::::]:443', 'host/:443', 'host?:443'])
      expect(validListen(invalid), invalid).toBe(false);

    expect(isCloudPublished(remoteStatus())).toBe(false);
    const pub = remoteStatus();
    pub.cloud = { ...pub.cloud, signedIn: true, publish: true, published: true };
    expect(isCloudPublished(pub)).toBe(true);

    expect(
      qrPath([
        [true, false],
        [false, true],
      ]),
    ).toBe('M4 4h1v1h-1zM5 5h1v1h-1z');
  });
});

function holdFirstRead(url: string) {
  const original = globalThis.fetch;
  let resolve!: (response: Response) => void;
  const pending = new Promise<Response>((done) => {
    resolve = done;
  });
  let reads = 0;
  let signal: AbortSignal | undefined;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    if ((init?.method ?? 'GET') === 'GET' && String(input) === url && ++reads === 1) {
      signal = init?.signal ?? undefined;
      return pending;
    }
    return original(input, init);
  });
  return {
    get signal() {
      return signal;
    },
    get reads() {
      return reads;
    },
    resolve,
  };
}

describe('Settings › Remote Access', () => {
  it('coalesces pairing changes during a read and starts a new set of reads for a different identity', async () => {
    const hub = fakeHub();
    await renderPage();
    const held = holdFirstRead('/api/access');
    await act(async () => {
      for (const rev of [2, 3, 4]) notifyAccessChanged({ rev, kind: 'pair_request' });
    });
    expect(held.reads).toBe(1);
    await act(async () => held.resolve(Response.json(hub.access)));
    await settle();
    expect(held.reads).toBe(2);
    hub.calls.length = 0;
    await act(async () => useAccess.setState({ user: 'another' }));
    await settle();
    expect(hub.calls.map((c) => c.url).sort()).toEqual(['/api/access', '/api/access/pair-codes', '/api/devices', '/api/remote']);
  });

  it('shows the tabs, the SSH command as the hub says it, and the authorized_keys line of a pasted key', async () => {
    fakeHub();
    await renderPage();
    expect([...ui.host.querySelectorAll('[data-remote-tabs] [role="tab"]')].map((b) => b.getAttribute('data-value'))).toEqual([
      'publishing',
      'pairing',
      'devices',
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
    expect(puts()).toEqual([{ method: 'PUT', url: '/api/backend/settings', body: { key: 'remote.wss.listen', value: '0.0.0.0:8443' } }]);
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
    // Clearing the input and using the switch both interrupt active sessions.
    hub.status.wss.activeSessions = 1;
    await refreshRemote(4);
    const enter = async (input: HTMLInputElement, value: string) => {
      await type(input, value);
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      });
      return useDialog.getState().current;
    };
    for (const [part, value] of [
      ['listen', '127.0.0.1:8444'],
      ['cert', '/cert.pem'],
      ['key', '/key.pem'],
    ] as const) {
      const proposal = await enter(q<HTMLInputElement>('#remote-wss-' + part)!, value);
      expect(proposal).toMatchObject({ kind: 'confirm', title: t('remote.wss.restartTitle'), message: expect.stringContaining(value) });
      await answer(false);
    }
    expect(await enter(address(), '')).toMatchObject({ kind: 'confirm', title: t('remote.wss.disableTitle') });
    await answer(false);
    expect(puts()).toHaveLength(3);
    expect(address().value).toBe('127.0.0.1:9443');
    // Off again, it keeps the address it listened on.
    await click(sw());
    await answer(true);
    expect(puts().at(-1)?.body).toEqual({ key: 'remote.wss.listen', value: '' });
    expect(address().value).toBe('127.0.0.1:9443');

    // Set on the command line: shown, and nothing can change it.
    hub.status.wss = {
      activeSessions: 0,
      listen: '[::]:9443',
      locked: true,
      listening: true,
      urls: ['wss://lab.tail.ts.net:9443/hublink'],
      spkiPin: 'sha256/AAAA',
      selfSigned: true,
      cert: { subject: 'CN=lab', dnsNames: ['lab'], notAfter: Date.UTC(2027, 0, 1) },
    };
    await refreshRemote(5);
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
    await openPair();
    expect(dialog()).not.toBeNull();
    expect(dialog()!.textContent).toContain('Only pair devices you trust');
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
      body: { deviceClass: 'desktop' },
    });
    expect(dialog('[data-testid="pair-code"]')?.textContent).toBe('ABCDE-FGHJK');
    // The QR code and the copy button carry the offer's text, which devices parse.
    const offer = `${APP_SLUG}-pair:eyJ2IjoyfQ`;
    expect(dialog('svg.ui-qr path')?.getAttribute('d')).toBe(qrPath(encode(offer, { ecc: 'M', border: 0 }).data));
    expect(await copyPairText('Copy Pairing Text')).toBe(offer);
    expect(dialog('[data-testid="pair-countdown"]')?.textContent).toMatch(/Expires in [45]:\d\d/);

    // A device enters the code: the hub says so on /ws.
    const c = hub.codes[0];
    if (c.state !== 'waiting') throw new Error('expected an issued code');
    hub.codes[0] = {
      ...c,
      state: 'claimed',
      claim: {
        pubkey: '12'.repeat(32),
        fingerprint: 'QX2A 7K3M 9PDW 4HJR',
        deviceName: 'Pixel',
        transport: 'wss',
        remote: '100.64.0.7',
        claimedAt: Date.now(),
        decideBy: Date.now() + 300_000,
      },
    };
    await act(async () => notifyAccessChanged({ rev: 3, kind: 'pair_code' }));
    await settle();
    expect(dialog('[data-testid="pair-fingerprint"]')?.textContent).toBe('QX2A 7K3M 9PDW 4HJR');
    expect(dialog('[data-testid="pair-claim"]')?.textContent).toContain('100.64.0.7');
    expect(dialog('[data-testid="pair-claim"]')?.textContent).toContain('Compare this fingerprint');
    // The keyboard is on the claim to compare, not on Approve.
    expect(document.activeElement).toBe(dialog('[data-testid="pair-claim"]'));

    const held = holdFirstRead('/api/access/pair-codes/c1');
    const stale = Response.json({ rev: 3, code: hub.codes[0] });
    await act(async () => notifyAccessChanged({ rev: 4, kind: 'pair_code' }));
    expect(held.reads).toBe(1);
    const approve = dialog('[data-action="approve"]')!;
    await act(async () => {
      approve.click();
      approve.click();
    });
    await settle();
    expect(hub.calls.filter((x) => x.method === 'POST' && x.url === '/api/access/pair-codes/c1/approve')).toHaveLength(1);
    expect(dialog('[data-testid="pair-result"]')?.getAttribute('data-state')).toBe('approved');
    expect(held.signal?.aborted).toBe(true);
    await act(async () => held.resolve(stale));
    await settle();
    expect(dialog('[data-testid="pair-result"]')?.textContent).toContain('Pixel is paired.');

    await click(dialog('.dialog-actions button.primary'));
    expect(dialog()).toBeNull();
    expect(hub.calls.some((x) => x.method === 'DELETE')).toBe(false);
  });

  it('withdraws a code when the dialog closes before a decision', async () => {
    const hub = fakeHub();
    await openPair();
    await click(dialog('[data-action="issue"]'));
    expect(dialog('[data-testid="pair-code"]')).not.toBeNull();
    await click(dialog('.modal-head button'));
    expect(hub.calls.filter((c) => c.method === 'DELETE').map((c) => c.url)).toEqual(['/api/access/pair-codes/c1']);

    // Closing before the response arrives still withdraws the issued code.
    hub.codes.length = hub.calls.length = 0;
    await click(q('[data-action="pair"]'));
    let release!: () => void;
    hub.delayIssue = new Promise<void>((resolve) => {
      release = resolve;
    });
    const issue = dialog('[data-action="issue"]')!;
    await act(async () => {
      issue.click();
      issue.click();
    });
    expect(hub.codes).toHaveLength(1);
    await click(dialog('[role="radio"][data-value="mobile"]'));
    expect(dialog('[role="radio"][data-value="desktop"]')?.getAttribute('aria-checked')).toBe('true');
    await click(dialog('.modal-head button'));
    await act(async () => release());
    await settle();
    expect(dialog()).toBeNull();
    expect(hub.calls.filter((c) => c.method === 'DELETE').map((c) => c.url)).toEqual(['/api/access/pair-codes/c1']);
  });

  it('asks for no code while nothing is published, and leads to Publishing', async () => {
    const hub = fakeHub();
    hub.status.ssh = { ...hub.status.ssh, listening: false, enabled: false };
    await openPair();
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
    await openPair();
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
    expect(ui.host.textContent).toContain('7K3M 9QX2 4HJD 8WPA');

    const access = useAccess.getState();
    hub.devices.online = ['dev-mac', 'dev-phone'];
    const [event, refresh] = connMock.onEvent.mock.calls.at(-1)!;
    expect(event).toBe('device.sessions');
    await act(async () => refresh());
    await settle();
    expect(device('dev-phone')?.querySelector('.remote-dot')?.getAttribute('data-online')).toBe('true');
    expect(useAccess.getState()).toBe(access);

    // Revoked from its row's menu (its "⋯").
    const { isItem, useMenu } = await import('@workspace/ui/contextMenu');
    await click(device('dev-mac')!.querySelector('[data-row-menu]'));
    const revoke = useMenu
      .getState()
      .menu!.entries.filter(isItem)
      .find((e) => e.label === 'Revoke…')!;
    await act(async () => revoke.run!());
    expect(hub.calls.some((c) => c.method === 'DELETE')).toBe(false);
    await answer(true);
    expect(hub.calls.filter((c) => c.method === 'DELETE').map((c) => c.url)).toEqual(['/api/devices/dev-mac']);
  });

  it('opens at the tab a link asks for', async () => {
    fakeHub();
    useStore.getState().openSettings({ page: 'remote', row: 'devices' });
    await renderPage();
    expect(tab('devices').getAttribute('aria-selected')).toBe('true');
  });

  const urlInput = () => q<HTMLInputElement>('#remote-cloud-url')!;
  const saveBtn = () => q<HTMLButtonElement>('[data-action="cloud-url-save"]')!;
  it('guards a Cloud server change only while it would interrupt a login or sign the Hub out', async () => {
    const hub = fakeHub();
    const server = 'https://cloud.example.com';
    hub.status.cloud.url = 'https://CLOUD.example.com:443/';
    await renderPage();
    await click(q('[data-action="cloud-login"]'));
    const change = async (value: string) => {
      await type(urlInput(), value);
      await click(saveBtn());
      return useDialog.getState().current;
    };
    // A spelling change keeps the login. A different path would cancel it.
    expect(await change(server)).toBeUndefined();
    expect(hub.status.cloud.url).toBe(server);
    const next = server + '/other';
    const previous = await change(next);
    expect(previous).toMatchObject({ kind: 'confirm', title: t('remote.cloud.changeUrlTitle'), message: expect.stringContaining(next) });
    expect(previous?.kind === 'confirm' && previous.message).toContain(t('remote.cloud.endAttempt'));
    hub.status.cloud.pendingLogin = { ...hub.status.cloud.pendingLogin!, expiresAt: 0 };
    await refreshRemote(2);
    expect(useDialog.getState().current).toBeUndefined();
    await answer(true, previous);
    expect(hub.status.cloud.url).toBe(server);
    await click(saveBtn());
    expect(hub.status.cloud.url).toBe(next);
    // Even an unpublished Hub would lose the signed-in account.
    hub.status.cloud = { ...hub.status.cloud, signedIn: true, pendingLogin: undefined };
    await refreshRemote(3);
    const question = await change(server);
    expect(question?.kind === 'confirm' && question.message).toContain(t('remote.cloud.endLogin'));
    await answer(true);
    expect(hub.status.cloud.url).toBe(server);
  });

  it('configures Cloud URL, runs device-code login/cancel, publishes, signs out, and shows errors', async () => {
    const hub = fakeHub();
    await renderPage();

    const cloudCard = () => q('[data-testid="remote-cloud"]')!;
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
      url: '/api/backend/settings',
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
    await refreshRemote(10);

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
      url: '/api/backend/settings',
      body: { key: 'remote.cloud.publish', value: true },
    });
    expect(pubSwitch.getAttribute('aria-checked')).toBe('true');

    // Saving an empty URL also asks. A different account retires the question.
    await type(urlInput(), '');
    await click(saveBtn());
    const previous = useDialog.getState().current;
    expect(previous).toMatchObject({
      kind: 'confirm',
      title: t('remote.cloud.clearUrlTitle'),
      message: expect.stringContaining(t('remote.cloud.endSessions', { n: 2 })),
    });
    hub.status.cloud.user = { ...hub.status.cloud.user!, id: 'u2' };
    await refreshRemote(11);
    expect(useDialog.getState().current).toBeUndefined();
    await answer(true, previous);
    expect(hub.calls.filter((c) => c.method === 'PUT')).toHaveLength(2);

    // Sign out: published with 2 sessions running, it asks first, naming them.
    await click(q('[data-action="cloud-logout"]'));
    const ask = useDialog.getState().current;
    expect(ask).toMatchObject({ kind: 'confirm', title: t('remote.cloud.signOutTitle'), danger: true });
    expect(ask?.kind === 'confirm' && ask.message).toContain('2');
    await answer(false);
    expect(hub.calls.some((c) => c.method === 'POST' && c.url === '/api/remote/cloud/logout')).toBe(false);
    await click(q('[data-action="cloud-logout"]'));
    await answer(true);
    expect(hub.calls.some((c) => c.method === 'POST' && c.url === '/api/remote/cloud/logout')).toBe(true);
    expect(q('[data-testid="remote-cloud-account"]')).toBeNull();

    // Clear URL.
    await click(clearBtn());
    expect(hub.calls.filter((c) => c.method === 'PUT').at(-1)).toEqual({
      method: 'PUT',
      url: '/api/backend/settings',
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
      notifyAccessChanged({ rev: 12, kind: 'remote' });
    });
    await settle();
    expect(q('[data-testid="remote-cloud-locked"]')).not.toBeNull();
    expect(urlInput().disabled).toBe(true);
    expect(saveBtn().disabled).toBe(true);
    expect(clearBtn().disabled).toBe(true);
    expect(q('[data-testid="remote-cloud-error"]')?.textContent).toContain('Could not reach the Cloud server');
  });

  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  const pairPolls = (hub: Hub) => hub.calls.filter((c) => c.method === 'GET' && c.url === '/api/remote/cloud/pair/ps-cloud-1').length;
  const claimCloud = (hub: Hub, fields: Partial<Extract<CloudPairStatusResult, { status: 'claimed' }>> = {}) => {
    hub.cloudPairs['ps-cloud-1'] = {
      sessionId: 'ps-cloud-1',
      status: 'claimed',
      devicePubkey: '99'.repeat(32),
      fingerprint: 'ABCD 1234 EFGH 5678',
      deviceClass: 'mobile',
      expiresAt: Date.now() + 250_000,
      ...fields,
    };
  };

  async function openCloudPair(withWss = false) {
    vi.useFakeTimers();
    const hub = fakeHub();
    hub.status.cloud = {
      ...hub.status.cloud,
      url: 'https://cloud.example.com',
      publish: true,
      signedIn: true,
      user: { id: 'u1', username: 'alice', email: null, displayName: null },
      published: true,
      connected: true,
    };
    if (withWss) {
      hub.status.wss = {
        activeSessions: 0,
        listen: '0.0.0.0:8443',
        locked: false,
        listening: true,
        urls: ['wss://hub.example.com:8443/hublink'],
        selfSigned: false,
      };
      hub.status.pairing.code = false;
    } else hub.status.ssh = { ...hub.status.ssh, enabled: false, listening: false };
    await openPair();
    if (withWss) await click(dialog('[role="radio"][data-value="mobile"]'));
    else {
      expect(dialog('[role="radio"][data-value="desktop"]')).toBeNull();
      expect(dialog()!.textContent).not.toContain(t('error.remote_not_published'));
    }
    return hub;
  }
  it('approves exactly the displayed Cloud directory claim, with no Enter-to-approve default', async () => {
    const hub = await openCloudPair();
    await click(dialog('[data-action="directory"]'));
    expect(dialog()!.textContent).toContain(hub.status.fingerprint);
    claimCloud(hub, { deviceName: 'Studio', deviceClass: 'desktop' });
    await advance(1600);
    expect(document.activeElement).toBe(dialog('[data-testid="cloud-pair-claim"]'));
    expect(dialog()!.textContent).toContain('ABCD 1234 EFGH 5678');
    claimCloud(hub, { devicePubkey: 'a1'.repeat(32) });
    await advance(1800);
    await click(dialog('[data-action="approve"]'));
    expect(hub.calls.find((c) => c.method === 'POST' && c.url.endsWith('/window/w1'))?.body).toEqual({
      sessionId: 'ps-cloud-1',
      devicePubkey: '99'.repeat(32),
      approve: true,
    });
    expect(dialog()!.textContent).toContain('Studio is paired');
  });

  it('pairs a mobile device via Cloud QR: choice with trusted WSS, issue, poll claimed, fingerprint, confirm and stop polling', async () => {
    const hub = await openCloudPair(true);
    // Segmented choice offered with Cloud (WebRTC) as default; Direct WSS is also selectable.
    const methodGroup = dialog('[data-testid="pair-mobile-method"]')!;
    expect(methodGroup).not.toBeNull();
    expect(methodGroup.querySelector('[data-value="cloud"]')?.getAttribute('aria-checked')).toBe('true');
    expect(methodGroup.querySelector('[data-value="wss"]')?.getAttribute('aria-checked')).toBe('false');
    expect(dialog('[data-action="issue"]')?.hasAttribute('aria-disabled')).toBe(false);
    // Cloud QR does not require pairing codes to be turned on; switching to Direct WSS shows the codesOff warning.
    expect(dialog()!.textContent).not.toContain('Pairing codes are off');
    await click(methodGroup.querySelector<HTMLButtonElement>('[data-value="wss"]'));
    expect(dialog()!.textContent).toContain('Pairing codes are off');
    await click(methodGroup.querySelector<HTMLButtonElement>('[data-value="cloud"]'));
    expect(dialog()!.textContent).not.toContain('Pairing codes are off');

    // Issue Cloud QR pairing session.
    await click(dialog('[data-action="issue"]'));
    expect(hub.calls.some((c) => c.method === 'POST' && c.url === '/api/remote/cloud/pair')).toBe(true);
    expect(hub.calls.find((c) => c.url === '/api/remote/cloud/pair')?.body).toEqual({ deviceClass: 'mobile' });
    expect(dialog('[data-testid="cloud-pair-qr"] svg.ui-qr')).not.toBeNull();
    expect(dialog('[data-testid="cloud-pair-countdown"]')?.textContent).toMatch(/Expires in [45]:\d\d/);

    // Copy pairing payload copies the exact qrText JSON.
    expect(JSON.parse(await copyPairText('Copy Pairing Payload'))).toMatchObject({ v: 1, sessionId: 'ps-cloud-1' });

    // Poll every 1500ms: first poll still open.
    expect(pairPolls(hub)).toBe(0);
    await advance(1500);
    expect(pairPolls(hub)).toBe(1);
    expect(dialog('[data-testid="cloud-pair-qr"]')).not.toBeNull();

    // Phone claims the session -> next poll renders claimed device name & fingerprint.
    const devicePubkey = '99'.repeat(32);
    claimCloud(hub, { deviceName: 'iPhone 16', devicePubkey });
    await advance(1500);
    expect(pairPolls(hub)).toBe(2);
    expect(dialog('[data-testid="cloud-pair-claim"]')?.textContent).toContain('iPhone 16');
    expect(dialog('[data-testid="cloud-pair-fingerprint"]')?.textContent).toBe('ABCD 1234 EFGH 5678');
    expect(dialog('[data-testid="cloud-pair-device-class"]')?.textContent).toBe('Mobile');
    expect(dialog('[data-testid="cloud-pair-class-mismatch"]')).toBeNull();

    const deviceFetchesBefore = hub.calls.filter((c) => c.method === 'GET' && c.url === '/api/devices').length;

    const held = holdFirstRead('/api/remote/cloud/pair/ps-cloud-1');
    const stale = Response.json(hub.cloudPairs['ps-cloud-1']);
    await advance(1500);
    expect(held.reads).toBe(1);
    // Approve -> calls confirmCloudPair with deviceClass + expectedDevicePubkey, shows success, refreshes devices, stops polling.
    await click(dialog('[data-action="approve"]'));
    const confirmCall = hub.calls.find((c) => c.method === 'POST' && c.url === '/api/remote/cloud/pair/ps-cloud-1/confirm');
    expect(confirmCall?.body).toEqual({ deviceClass: 'mobile', expectedDevicePubkey: devicePubkey });
    expect(dialog('[data-testid="cloud-pair-result"]')?.getAttribute('data-state')).toBe('confirmed');
    expect(dialog('[data-testid="cloud-pair-result"]')?.textContent).toContain('iPhone 16 is paired.');
    expect(hub.calls.filter((c) => c.method === 'GET' && c.url === '/api/devices').length).toBeGreaterThan(deviceFetchesBefore);

    // Even a response already in flight cannot undo the receipt.
    expect(held.signal?.aborted).toBe(true);
    await act(async () => held.resolve(stale));
    await settle();
    expect(dialog('[data-testid="cloud-pair-claim"]')).toBeNull();
    // Polling stopped cleanly after confirmation.
    const pollsAfterConfirm = pairPolls(hub);
    await advance(6000);
    expect(pairPolls(hub)).toBe(pollsAfterConfirm);
  });

  it.each(['close', 'cloud only', 'wrong key', 'empty device id'] as const)(
    'uses Cloud QR when only Cloud is published, stops polling on %s',
    async (outcome) => {
      const hub = await openCloudPair();
      // Only Cloud is available -> no segmented choice, not blocked, directly issues Cloud QR.
      expect(dialog('[data-testid="pair-mobile-method"]')).toBeNull();
      expect(dialog('[data-action="issue"]')?.hasAttribute('aria-disabled')).toBe(false);

      await click(dialog('[data-action="issue"]'));
      expect(dialog('[data-testid="cloud-pair-qr"] svg.ui-qr')).not.toBeNull();

      const session = hub.cloudPairs['ps-cloud-1']!;
      if (outcome === 'cloud only') hub.cloudPairs['ps-cloud-1'] = { ...session, status: 'confirmed' };
      if (outcome === 'wrong key' || outcome === 'empty device id') {
        hub.badReceipt = outcome;
        claimCloud(hub);
      }
      await advance(1500);
      if (hub.badReceipt) await click(dialog('[data-action="approve"]'));
      if (outcome !== 'close') {
        expect(dialog('[data-testid="cloud-pair-unconfirmed"]')).not.toBeNull();
        expect(dialog('[data-testid="cloud-pair-result"]')).toBeNull();
        expect(dialog('[data-action="approve"]')).toBeNull();
        await advance(6000);
      }
      const pollsBeforeClose = pairPolls(hub);
      expect(pollsBeforeClose).toBe(1);

      // Closing dialog stops polling cleanly.
      await click(dialog('.modal-head button'));
      expect(dialog()).toBeNull();
      await advance(6000);
      expect(pairPolls(hub)).toBe(pollsBeforeClose);
    },
  );

  it('warns and disables approval when a Cloud QR claim mismatches the expected device class', async () => {
    const hub = await openCloudPair();
    await click(dialog('[data-action="issue"]'));

    // Malicious client claims the mobile Cloud QR session as a desktop device.
    claimCloud(hub, {
      deviceName: 'Spoofed Laptop',
      fingerprint: 'DEAD BEEF 1234 5678',
      devicePubkey: '88'.repeat(32),
      deviceClass: 'desktop',
    });
    await advance(1500);

    expect(dialog('[data-testid="cloud-pair-device-class"]')?.textContent).toBe('Desktop');
    expect(dialog('[data-testid="cloud-pair-class-mismatch"]')?.textContent).toContain('Desktop');
    expect(dialog('[data-testid="cloud-pair-class-mismatch"]')?.textContent).toContain('Mobile');
    const approveBtn = dialog('[data-action="approve"]') as HTMLButtonElement;
    expect(approveBtn.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(dialog('[data-testid="cloud-pair-claim"]'));
    await click(approveBtn);
    claimCloud(hub, { devicePubkey: '88'.repeat(32), fingerprint: '' });
    await advance(1500);
    expect(dialog()?.textContent).toContain(t('remote.pair.cloud.noFingerprint'));
    expect(approveBtn.getAttribute('aria-disabled')).toBe('true');
    await click(approveBtn);
    expect(hub.calls.some((c) => c.url.endsWith('/confirm'))).toBe(false);
  });

  it('toasts CloudCard errors and preserves onChanged refresh when switching sub-tabs or unmounting mid-flight', async () => {
    const hub = fakeHub();
    hub.status.cloud = { ...hub.status.cloud, url: 'https://cloud.example.com' };
    useSettings.setState({
      values: {
        ...defaultSettingValues(),
        'remote.cloud.url': { value: 'https://cloud.example.com', source: 'global' },
      },
    });
    let finishLogin!: (res: Response) => void;
    const baseFetch = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        if (String(input) === '/api/remote/cloud/login' && init?.method === 'POST') {
          return new Promise<Response>((resolve) => {
            finishLogin = resolve;
          });
        }
        return baseFetch(input, init);
      }),
    );

    useStore.setState({ toasts: [] });
    await renderPage();
    await click(q('[data-action="cloud-login"]'));
    // Switch from Publishing tab to Devices tab while startCloudLogin() is in flight.
    await click(q('[role="tab"][id$="-devices"]'));
    await act(async () => finishLogin(Response.json({ error: 'cloud_unreachable' }, { status: 502 })));
    await settle();
    expect(useStore.getState().toasts.at(-1)).toMatchObject({ kind: 'error', msg: expect.stringContaining('Cloud') });

    // Start again, switch tabs, and succeed -> onChanged() still triggers a fresh GET /api/remote.
    await click(q('[role="tab"][id$="-publishing"]'));
    await click(q('[data-action="cloud-login"]'));
    const statusReadsBefore = hub.calls.filter((c) => c.url === '/api/remote').length;
    await click(q('[role="tab"][id$="-devices"]'));
    await act(async () =>
      finishLogin(
        Response.json({
          userCode: 'WXYZ-9876',
          verificationUrl: 'https://cloud.example.com/device',
          verificationUrlComplete: 'https://cloud.example.com/device?code=WXYZ-9876',
          expiresAt: Date.now() + 600_000,
        }),
      ),
    );
    await settle();
    expect(hub.calls.filter((c) => c.url === '/api/remote').length).toBeGreaterThan(statusReadsBefore);
  });
});

describe('the QR code', () => {
  it('shows a note in place of a text longer than a QR code holds', async () => {
    await ui.renderAsync(createElement(QrCode, { text: 'x'.repeat(4000), label: 'QR' }));
    expect(ui.host.querySelector('svg')).toBeNull();
    expect(ui.host.querySelector('[data-qr-too-long]')?.textContent).toBe('The pairing text is too long for a QR code: copy it instead.');
    await ui.renderAsync(createElement(QrCode, { text: 'a short pairing text', label: 'QR' }));
    expect(ui.host.querySelector('svg.ui-qr')).not.toBeNull();
  });
});
