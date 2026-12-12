// @vitest-environment jsdom
//
// Tests for Desktop Remote Mode UI components & remote settings split:
// - <HubSwitcher /> lists local + paired hubs, flags unknown future address
//   kinds as "Update desktop app", switches hubs, toggles notifications,
//   removes hubs, and handles SSH pairing + P6 pending approval + stderr.
// - <RemoteHubNotice /> (one line under the tab bar) shows Retry, Switch to Local, and SSH stderr
//   on disconnect, and clear states for revoked / upgrade_required / key_mismatch.
// - web/src/settings.ts splits load/save between /api/ui/settings (local) and
//   /api/backend/settings (remote) when hostCaps().mode === 'remote'.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createDesktopHost, setHostForTest } from '../host';
import {
  decodeEndpointParams,
  decodeEndpointResult,
  type DesktopShell,
  type HubListSnapshot,
  type HubPairProgress,
  type HubStatusEvent,
  type PairOfferArgs,
  type PairOfferResult,
  type PairSshResult,
} from '../host/contract';
import { HubSwitcher, RemoteHubNotice } from '../components/hubs';
import { t } from '../i18n';
import { countdownText, looksLikePairingCode } from '../components/hubs/HubSwitcher';
import { applySettings, loadSettings, setSetting, useSettings } from '../settings';
import { isItem, useMenu } from '../contextMenu';
import { useDialog } from '../dialog';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeDesktopShellWithHubs(opts: {
  mode?: 'local' | 'remote';
  snapshot: HubListSnapshot;
  onSwitch?: (hubId: string) => Promise<boolean>;
  onReconnect?: (hubId: string) => Promise<boolean>;
  onRemove?: (hubId: string) => Promise<boolean>;
  onNotifications?: (hubId: string, enabled: boolean) => Promise<boolean>;
  onPairSsh?: (args: { target: string; instance?: string; name?: string; serverPubkey?: string }) => Promise<PairSshResult>;
  onPairOffer?: (args: PairOfferArgs) => Promise<PairOfferResult>;
  onCancelPair?: () => Promise<boolean>;
}): { shell: DesktopShell; emitStatus: (ev: HubStatusEvent) => void; emitPairProgress: (p: HubPairProgress) => void } {
  let statusCb: ((ev: HubStatusEvent) => void) | undefined;
  let progressCb: ((p: HubPairProgress) => void) | undefined;
  const shell: DesktopShell = {
    mode: opts.mode ?? 'local',
    onCommand: () => () => {},
    pathForFile: () => '',
    setDisabledCommands: () => {},
    setUnsaved: () => {},
    onCloseRequest: () => () => {},
    answerClose: () => {},
    materials: [],
    notifications: {
      supported: async () => true,
      show: async () => true,
      close: () => {},
      setBadgeCount: () => {},
      onClick: () => () => {},
    },
    windows: {
      openTab: async () => true,
      focusMain: () => {},
      isOverMain: async () => false,
    },
    browser: {
      onKeyUp: () => () => {},
      create: async () => ({ ok: true }),
      place: () => {},
    },
    profiles: {
      deletePartition: async () => true,
      sync: async () => ({ ok: true, profiles: [] }),
    },
    vscode: {
      open: async () => true,
      place: () => {},
      destroy: () => {},
      focus: () => {},
      reparent: async () => true,
      onFocus: () => () => {},
    },
    hubs: {
      list: async () => opts.snapshot,
      pairSsh: async (args) => (opts.onPairSsh ? opts.onPairSsh(args) : { ok: false, error: 'ssh_failed' }),
      remove: async (id) => (opts.onRemove ? opts.onRemove(id) : true),
      switchWindowHub: async (id) => (opts.onSwitch ? opts.onSwitch(id) : true),
      reconnect: async (id) => (opts.onReconnect ? opts.onReconnect(id) : true),
      setNotifications: async ({ hubId, enabled }) => (opts.onNotifications ? opts.onNotifications(hubId, enabled) : true),
      onStatus: (fn) => {
        statusCb = fn;
        return () => {
          if (statusCb === fn) statusCb = undefined;
        };
      },
      pairOffer: async (args) => (opts.onPairOffer ? opts.onPairOffer(args) : { ok: false, error: 'unavailable' }),
      cancelPair: async () => (opts.onCancelPair ? opts.onCancelPair() : false),
      onPairProgress: (fn) => {
        progressCb = fn;
        return () => {
          if (progressCb === fn) progressCb = undefined;
        };
      },
    },
  };
  return { shell, emitStatus: (ev) => statusCb?.(ev), emitPairProgress: (p) => progressCb?.(p) };
}

/** Sets a controlled input's or textarea's value as typing does. */
function typeInto(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('hubs UI components & remote settings split', () => {
  let container: HTMLElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    setHostForTest(undefined);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('HubSwitcher lists paired hubs, flags unknown future kinds as Update desktop app, switches hubs, and handles SSH pairing', async () => {
    const switched: string[] = [];
    const snap: HubListSnapshot = {
      activeHubId: 'local',
      devicePubkey: 'aa'.repeat(32),
      hubs: [
        {
          id: 'lab',
          name: 'Lab Box',
          address: { kind: 'ssh', target: 'dev@lab' },
          pubkey: '11'.repeat(32),
          notifications: true,
          build: '2.0.0',
          apiVersion: 1,
          supportedAddress: true,
          state: 'connected',
        },
        {
          id: 'future',
          name: 'Future Relay',
          address: { kind: 'quic-v9', endpoint: 'quic://x' },
          pubkey: '22'.repeat(32),
          notifications: false,
          supportedAddress: false,
          state: 'unsupported_address',
        },
      ],
    };

    const pairCalls: unknown[] = [];
    const { shell } = makeDesktopShellWithHubs({
      mode: 'local',
      snapshot: snap,
      onSwitch: async (id) => {
        switched.push(id);
        return true;
      },
      onPairSsh: async (args) => {
        pairCalls.push(args);
        return { ok: false, error: 'ssh_failed', stderr: 'Permission denied (publickey).' };
      },
    });
    setHostForTest(createDesktopHost(shell));

    await act(async () => {
      root.render(createElement(HubSwitcher));
    });

    const trigger = container.querySelector('[data-testid="hub-switcher-trigger"]') as HTMLButtonElement;
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger.click();
    });

    const popover = document.querySelector('[data-testid="hub-switcher-popover"]');
    expect(popover).not.toBeNull();
    expect(popover!.textContent).toContain('Lab Box');
    expect(popover!.textContent).toContain('Future Relay');
    expect(popover!.textContent).toContain('Update desktop app');

    // Unsupported future hub switch button is disabled.
    const futureBtn = document.querySelector('[data-hub-id="future"] .hub-switcher-select') as HTMLButtonElement;
    expect(futureBtn.disabled).toBe(true);

    // Clicking supported hub triggers switchWindowHub.
    const labBtn = document.querySelector('[data-hub-id="lab"] .hub-switcher-select') as HTMLButtonElement;
    await act(async () => {
      labBtn.click();
    });
    expect(switched).toEqual(['lab']);

    // Reopen and test SSH pair error stderr display.
    await act(async () => {
      trigger.click();
    });
    const pairToggle = document.querySelector('[data-testid="hub-pair-toggle"]') as HTMLButtonElement;
    await act(async () => {
      pairToggle.click();
    });
    const targetInput = document.querySelector('#hub-pair-target') as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(targetInput, 'alice@gpu');
      targetInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const form = document.querySelector('[data-testid="hub-pair-form"]') as HTMLFormElement;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(pairCalls).toEqual([{ target: 'alice@gpu' }]);
    expect(document.querySelector('.hub-pair-stderr')?.textContent).toContain('Permission denied');
  });

  it('HubSwitcher pairs by code: the link alone, a bare code with its SSH target and key, the wait with the fingerprint, cancel and the outcome', async () => {
    const snap: HubListSnapshot = { activeHubId: 'local', devicePubkey: 'aa'.repeat(32), hubs: [] };
    const offers: PairOfferArgs[] = [];
    let finish: ((r: PairOfferResult) => void) | undefined;
    let cancels = 0;
    const { shell, emitPairProgress } = makeDesktopShellWithHubs({
      snapshot: snap,
      onPairOffer: (args) => {
        offers.push(args);
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
      onCancelPair: async () => {
        cancels++;
        finish?.({ ok: false, error: 'cancelled' });
        return true;
      },
    });
    setHostForTest(createDesktopHost(shell));
    await act(async () => {
      root.render(createElement(HubSwitcher));
    });
    await act(async () => {
      (container.querySelector('[data-testid="hub-switcher-trigger"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (document.querySelector('[data-testid="hub-pair-toggle"]') as HTMLButtonElement).click();
    });
    // SSH first, with the remote command path.
    expect(document.querySelector('.hub-pair-tabs [role="tab"][data-value="ssh"]')?.getAttribute('aria-selected')).toBe('true');
    expect(document.querySelector('#hub-pair-binary')).not.toBeNull();
    await act(async () => {
      (document.querySelector('.hub-pair-tabs [role="tab"][data-value="code"]') as HTMLButtonElement).click();
    });
    const form = () => document.querySelector('[data-testid="hub-pair-code-form"]') as HTMLFormElement;
    expect(form()).not.toBeNull();
    // A link needs nothing more; a bare code asks for the SSH target and the hub key.
    const offer = document.querySelector('#hub-pair-offer') as HTMLTextAreaElement;
    await act(async () => typeInto(offer, '  hub-pair:eyJ2IjoyfQ  '));
    expect(document.querySelector('#hub-pair-hubkey')).toBeNull();
    await act(async () => typeInto(document.querySelector('#hub-pair-device') as HTMLInputElement, 'Studio Mac'));
    await act(async () => {
      form().dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(offers).toEqual([{ offer: 'hub-pair:eyJ2IjoyfQ', deviceName: 'Studio Mac' }]);

    // Waiting: the fingerprint large, a countdown, and Cancel.
    await act(async () => {
      emitPairProgress({ stage: 'connecting' });
      emitPairProgress({
        stage: 'waiting',
        hubId: 'a1'.repeat(16),
        decideBy: Date.now() + 125_000,
        fingerprint: '7K3M 9QX2 ABCD EFGH',
        requestId: 'pr-1',
      });
    });
    expect(document.querySelector('[data-testid="hub-pair-fingerprint"]')?.textContent).toBe('7K3M 9QX2 ABCD EFGH');
    expect(document.querySelector('[data-testid="hub-pair-countdown"]')?.textContent).toMatch(/2:0[45]/);
    expect(form()).toBeNull();
    await act(async () => {
      (document.querySelector('[data-testid="hub-pair-cancel"]') as HTMLButtonElement).click();
    });
    expect(cancels).toBe(1);
    // Cancelled: back to the form, without a failure.
    expect(document.querySelector('[data-testid="hub-pair-waiting"]')).toBeNull();
    expect(form()).not.toBeNull();
    expect(document.querySelector('[data-testid="hub-pair-feedback"]')).toBeNull();

    // A bare code with its SSH target, key and remote command path; the administrator declines.
    await act(async () => typeInto(document.querySelector('#hub-pair-offer') as HTMLTextAreaElement, 'abcde fghjk'));
    expect(document.querySelector('#hub-pair-hubkey')).not.toBeNull();
    const submit = () => form().querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(submit().disabled).toBe(true);
    await act(async () => typeInto(document.querySelector('#hub-pair-target') as HTMLInputElement, 'guest@lab'));
    await act(async () => typeInto(document.querySelector('#hub-pair-hubkey') as HTMLInputElement, 'zz'));
    expect(document.querySelector('.hub-pair-invalid')).not.toBeNull();
    expect(submit().disabled).toBe(true);
    await act(async () => typeInto(document.querySelector('#hub-pair-hubkey') as HTMLInputElement, 'AB'.repeat(32)));
    await act(async () => typeInto(document.querySelector('#hub-pair-binary') as HTMLInputElement, '/opt/hub/bin/hub'));
    expect(submit().disabled).toBe(false);
    await act(async () => {
      form().dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(offers[1]).toEqual({
      offer: 'abcde fghjk',
      deviceName: 'Studio Mac',
      sshTarget: 'guest@lab',
      binary: '/opt/hub/bin/hub',
      hubKey: 'AB'.repeat(32),
    });
    await act(async () => {
      finish?.({ ok: false, error: 'pairing_rejected' });
    });
    expect(document.querySelector('[data-testid="hub-pair-feedback"]')?.textContent).toContain('declined');

    // Approved: the hub's name.
    await act(async () => typeInto(document.querySelector('#hub-pair-offer') as HTMLTextAreaElement, 'hub-pair:eyJ2IjoyfQ'));
    await act(async () => {
      form().dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await act(async () => {
      finish?.({
        ok: true,
        status: 'paired',
        hub: {
          id: 'a1'.repeat(16),
          name: 'Lab Hub',
          address: { kind: 'wss', url: 'wss://lab:8443/hublink' },
          pubkey: '11'.repeat(32),
          notifications: true,
          supportedAddress: true,
          state: 'connected',
        },
      });
    });
    expect(document.querySelector('[data-testid="hub-pair-feedback"]')?.textContent).toContain('Lab Hub');
    expect((document.querySelector('#hub-pair-offer') as HTMLTextAreaElement).value).toBe('');
  });

  it('HubSwitcher: a popover the stack closes, a menu on each paired row (right click and its "⋯"), no wrapping, icons of the kit', async () => {
    const calls: string[] = [];
    const snap: HubListSnapshot = {
      activeHubId: 'local',
      devicePubkey: 'aa'.repeat(32),
      hubs: [
        {
          id: 'lab',
          name: 'Lab Box',
          address: { kind: 'ssh', target: 'dev@lab' },
          pubkey: '11'.repeat(32),
          notifications: true,
          supportedAddress: true,
          state: 'disconnected',
        },
      ],
    };
    const { shell } = makeDesktopShellWithHubs({
      snapshot: snap,
      onNotifications: async (id, on) => {
        calls.push(`notify ${id} ${on}`);
        return true;
      },
      onReconnect: async (id) => {
        calls.push(`reconnect ${id}`);
        return true;
      },
      onRemove: async (id) => {
        calls.push(`remove ${id}`);
        return true;
      },
    });
    setHostForTest(createDesktopHost(shell));
    await act(async () => root.render(createElement(HubSwitcher)));
    const trigger = container.querySelector<HTMLButtonElement>('[data-testid="hub-switcher-trigger"]')!;
    expect(trigger.hasAttribute('title')).toBe(false);
    await act(async () => trigger.focus());
    await act(async () => trigger.click());
    const popover = () => document.querySelector<HTMLElement>('[data-testid="hub-switcher-popover"]');
    expect(popover()?.getAttribute('role')).toBe('dialog');
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    // "+" and Close are the kit's icon buttons; a row's retry and "⋯" too.
    expect(popover()!.querySelector('[data-testid="hub-pair-toggle"]')?.classList.contains('ui-icon-button')).toBe(true);
    const row = () => popover()!.querySelector<HTMLElement>('[data-hub-id="lab"]')!;
    expect(row().querySelector('[data-hub-retry]')?.classList.contains('ui-icon-button')).toBe(true);
    const menuOf = async (open: () => void) => {
      await act(async () => open());
      const items = (useMenu.getState().menu?.entries ?? []).filter(isItem);
      return items;
    };
    // Its right click: switch, reconnect, notifications, copy the address, remove.
    let items = await menuOf(
      () => void row().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })),
    );
    expect(items.map((i) => i.label)).toEqual([
      t('hubs.page.switch'),
      t('hubs.retry'),
      t('hubs.page.notificationsOff'),
      t('hubs.page.copyAddress'),
      t('hubs.remove'),
    ]);
    await act(async () => items[2].run!());
    expect(calls).toEqual(['notify lab false']);
    await act(async () => useMenu.setState({ menu: undefined }));
    // The same menu from its "⋯"; Remove asks first.
    items = await menuOf(() => row().querySelector<HTMLButtonElement>('[data-hub-menu]')!.click());
    expect(items.at(-1)?.label).toBe(t('hubs.remove'));
    await act(async () => items.at(-1)!.run!());
    const ask = useDialog.getState().current;
    expect(ask?.kind).toBe('confirm');
    await act(async () => {
      if (ask?.kind === 'confirm') {
        useDialog.setState({ current: undefined });
        ask.resolve(true);
      }
    });
    expect(calls).toEqual(['notify lab false', 'remove lab']);
    await act(async () => useMenu.setState({ menu: undefined }));
    // Escape closes it, the keyboard back on its trigger.
    if (!popover()) await act(async () => trigger.click());
    await act(async () => void popover()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    expect(popover()).toBeNull();
    expect(document.activeElement === trigger).toBe(true);
  });

  it('pairing code helpers and the contract of pairing by code', () => {
    expect(looksLikePairingCode('abcde-fghjk')).toBe(true);
    expect(looksLikePairingCode(' ABCDE FGHJK ')).toBe(true);
    expect(looksLikePairingCode('abcde-fghj')).toBe(false);
    expect(looksLikePairingCode('hub-pair:eyJ2IjoyfQ')).toBe(false);
    expect(countdownText(65_400, 0)).toBe('1:06');
    expect(countdownText(0, 5_000)).toBe('0:00');

    const pin = `sha256/${btoa(String.fromCharCode(...new Uint8Array(32).fill(3)))}`;
    expect(decodeEndpointParams('hubs.pairOffer', { offer: ' x\n', deviceName: ' Mac ', sshTarget: 'me@lab', binary: '/opt/hub' })).toEqual(
      {
        ok: true,
        value: { offer: 'x', deviceName: 'Mac', sshTarget: 'me@lab', binary: '/opt/hub' },
      },
    );
    for (const bad of [
      { offer: '' },
      { offer: 'x'.repeat(8193) },
      { offer: 'x\u0000' },
      { offer: 'x', binary: 'relative/hub' },
      { offer: 'x', binary: `/${'a'.repeat(512)}` },
      { offer: 'x', sshTarget: '-oProxyCommand=evil' },
      { offer: 'x', hubKey: 'zz' },
      { offer: 'x', instance: 'Bad Instance' },
      { offer: 'x', extra: 1 },
    ]) {
      expect(decodeEndpointParams('hubs.pairOffer', bad).ok, JSON.stringify(bad).slice(0, 40)).toBe(false);
    }
    expect(decodeEndpointParams('hubs.pairOffer', { offer: 'x', hubKey: 'ab'.repeat(32) }).ok).toBe(true);
    expect(decodeEndpointParams('hubs.pairOffer', { offer: 'x', hubKey: 'A'.repeat(43) }).ok).toBe(true);
    expect(decodeEndpointParams('hubs.pairSsh', { target: 'me@lab', binary: '/opt/hub' }).ok).toBe(true);
    expect(decodeEndpointParams('hubs.pairSsh', { target: 'me@lab', binary: 'hub' }).ok).toBe(false);

    const progress = {
      stage: 'waiting',
      hubId: 'a1'.repeat(16),
      decideBy: 1_700_000_000_000,
      fingerprint: '7K3M 9QX2 ABCD EFGH',
      requestId: 'pr-1',
    };
    expect(decodeEndpointParams('hubs.pairProgress', progress)).toEqual({ ok: true, value: progress });
    expect(decodeEndpointParams('hubs.pairProgress', { stage: 'error', error: 'tls_pin_mismatch' }).ok).toBe(true);
    expect(decodeEndpointParams('hubs.pairProgress', { stage: 'bogus' }).ok).toBe(false);
    expect(decodeEndpointParams('hubs.pairProgress', { ...progress, fingerprint: '7k3m 9qx2' }).ok).toBe(false);
    expect(decodeEndpointResult('hubs.cancelPair', true)).toEqual({ ok: true, value: true });
    expect(decodeEndpointResult('hubs.pairOffer', { ok: false, error: 'offer_expired' })).toEqual({
      ok: true,
      value: { ok: false, error: 'offer_expired' },
    });

    // Hub addresses: wss:// only without credentials, a pin of one form, an absolute binary.
    const summary = (address: unknown) => ({
      activeHubId: 'local',
      devicePubkey: '',
      hubs: [
        { id: 'lab', name: 'Lab', address, pubkey: '11'.repeat(32), notifications: false, supportedAddress: true, state: 'disconnected' },
      ],
    });
    expect(decodeEndpointResult('hubs.list', summary({ kind: 'wss', url: 'wss://lab:8443/hublink', spkiPin: pin })).ok).toBe(true);
    expect(decodeEndpointResult('hubs.list', summary({ kind: 'ssh', target: 'me@lab', binary: '/opt/hub' })).ok).toBe(true);
    for (const address of [
      { kind: 'wss', url: 'ws://lab:8443/hublink' },
      { kind: 'wss', url: 'wss://u:p@lab/hublink' },
      { kind: 'wss', url: `wss://lab/${'a'.repeat(600)}` },
      { kind: 'wss', url: 'wss://lab/hublink', spkiPin: 'sha256/abc' },
      { kind: 'ssh', target: 'me@lab', binary: 'hub' },
    ]) {
      expect(decodeEndpointResult('hubs.list', summary(address)).ok, JSON.stringify(address)).toBe(false);
    }
  });

  it('RemoteHubNotice is one line with retry, switch-to-local, and the ssh output on disconnect and hides when connected', async () => {
    const reconnected: string[] = [];
    const switched: string[] = [];
    const snap: HubListSnapshot = {
      activeHubId: 'lab',
      devicePubkey: 'aa'.repeat(32),
      hubs: [
        {
          id: 'lab',
          name: 'Lab Box',
          address: { kind: 'ssh', target: 'dev@lab' },
          pubkey: '11'.repeat(32),
          notifications: true,
          supportedAddress: true,
          state: 'disconnected',
          stderr: 'ssh: connect to host lab port 22: Connection refused',
        },
      ],
    };

    const { shell, emitStatus } = makeDesktopShellWithHubs({
      mode: 'remote',
      snapshot: snap,
      onReconnect: async (id) => {
        reconnected.push(id);
        return true;
      },
      onSwitch: async (id) => {
        switched.push(id);
        return true;
      },
    });
    setHostForTest(createDesktopHost(shell));

    await act(async () => {
      root.render(createElement(RemoteHubNotice));
    });

    // A notice bar in the page's flow (no float over the window's top).
    const banner = container.querySelector<HTMLElement>('[data-testid="remote-disconnect-banner"]');
    expect(banner).not.toBeNull();
    expect(banner!.classList.contains('ui-notice')).toBe(true);
    expect(banner!.closest('[data-float]')).toBeNull();
    expect(banner!.getAttribute('data-hub-state')).toBe('disconnected');
    expect(banner!.textContent).toContain(t('hubs.banner.disconnectedTitle', { name: 'Lab Box' }));
    // Its buttons are one toolbar, folding into a "⋯" when narrow.
    expect(banner!.querySelector('[role="toolbar"]')).not.toBeNull();

    // The SSH output is one press away, in a popover.
    expect(document.querySelector('[data-testid="remote-banner-stderr"]')).toBeNull();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="remote-banner-output"]')!.click();
    });
    expect(document.querySelector('[data-testid="remote-banner-stderr"]')?.textContent).toContain('Connection refused');

    const retryBtn = container.querySelector('[data-testid="remote-banner-retry"]') as HTMLButtonElement;
    await act(async () => {
      retryBtn.click();
    });
    expect(reconnected).toEqual(['lab']);

    const localBtn = container.querySelector('[data-testid="remote-banner-switch-local"]') as HTMLButtonElement;
    await act(async () => {
      localBtn.click();
    });
    expect(switched).toEqual(['local']);

    // Waiting for approval, revoked, an update needed, a key that changed:
    // the same line, each saying so; what retrying cannot fix points to
    // Paired Hubs instead of Retry.
    for (const [state, title, retry] of [
      ['pairing', t('hubs.banner.pairingTitle', { name: 'Lab Box' }), true],
      ['revoked', t('hubs.banner.revokedTitle', { name: 'Lab Box' }), false],
      ['upgrade_required', t('hubs.banner.upgradeTitle', { name: 'Lab Box' }), false],
      ['key_mismatch', t('hubs.banner.keyMismatchTitle', { name: 'Lab Box' }), false],
    ] as const) {
      await act(async () => {
        emitStatus({ hubId: 'lab', state });
      });
      const notice = container.querySelector<HTMLElement>('[data-testid="remote-disconnect-banner"]')!;
      expect(notice.getAttribute('data-hub-state')).toBe(state);
      expect(notice.textContent).toContain(title);
      expect(!!notice.querySelector('[data-testid="remote-banner-retry"]')).toBe(retry);
      expect(!!notice.querySelector('[data-testid="remote-banner-hubs"]')).toBe(!retry);
    }

    // When status becomes connected, banner hides cleanly.
    await act(async () => {
      emitStatus({ hubId: 'lab', state: 'connected' });
    });
    expect(container.querySelector('[data-testid="remote-disconnect-banner"]')).toBeNull();
  });

  it('settings.ts splits load and save between /api/ui/settings and /api/backend/settings in remote mode', async () => {
    const { shell } = makeDesktopShellWithHubs({
      mode: 'remote',
      snapshot: { activeHubId: 'lab', devicePubkey: 'aa'.repeat(32), hubs: [] },
    });
    setHostForTest(createDesktopHost(shell));

    const calls: Array<{ method: string; url: string; body?: string }> = [];
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? init.body : undefined;
      calls.push({ method, url, body });
      if (url === '/api/ui/settings' && method === 'GET') {
        return Response.json({
          sections: [{ id: 'appearance', order: 1 }],
          definitions: [
            { key: 'appearance.theme', section: 'appearance', order: 1, owner: 'ui', scope: 'app', type: 'string', default: 'dark' },
          ],
          values: { 'appearance.theme': { value: 'light', source: 'global' } },
          problems: [],
          level: 'admin',
          file: '/local/settings.json',
          client: 'desktop',
        });
      }
      if (url === '/api/backend/settings' && method === 'GET') {
        return Response.json({
          sections: [{ id: 'machines', order: 2 }],
          definitions: [
            { key: 'machines.autoConnect', section: 'machines', order: 1, owner: 'backend', scope: 'app', type: 'bool', default: true },
          ],
          values: { 'machines.autoConnect': { value: false, source: 'global' } },
          problems: [],
          level: 'operate',
          file: '/remote/settings.json',
          client: 'desktop',
        });
      }
      if (url === '/api/ui/settings' && method === 'PUT') {
        return Response.json({ values: { 'appearance.theme': { value: 'dark', source: 'global' } }, problems: [] });
      }
      if (url === '/api/backend/settings' && method === 'PUT') {
        return Response.json({ values: { 'machines.autoConnect': { value: true, source: 'global' } }, problems: [] });
      }
      return Response.json({ error: 'unexpected' }, { status: 404 });
    });

    await loadSettings();
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(['GET /api/ui/settings', 'GET /api/backend/settings']);
    expect(useSettings.getState().values['appearance.theme']?.value).toBe('light');
    expect(useSettings.getState().values['machines.autoConnect']?.value).toBe(false);

    // Updating a ui-owned setting hits /api/ui/settings and preserves backend keys.
    await setSetting('appearance.theme', 'dark');
    expect(calls.at(-1)?.url).toBe('/api/ui/settings');
    expect(useSettings.getState().values['appearance.theme']?.value).toBe('dark');
    expect(useSettings.getState().values['machines.autoConnect']?.value).toBe(false);

    // Updating a backend-owned setting hits /api/backend/settings and preserves ui keys.
    await setSetting('machines.autoConnect', true);
    expect(calls.at(-1)?.url).toBe('/api/backend/settings');
    expect(useSettings.getState().values['machines.autoConnect']?.value).toBe(true);
    expect(useSettings.getState().values['appearance.theme']?.value).toBe('dark');

    // Partial WS updates with owner filter never clobber the other half.
    applySettings({ values: { 'appearance.theme': { value: 'system', source: 'global' } }, problems: [] }, 'ui');
    expect(useSettings.getState().values['appearance.theme']?.value).toBe('system');
    expect(useSettings.getState().values['machines.autoConnect']?.value).toBe(true);
  });

  it('remote loadSettings returns false & stays view-only when /api/backend/settings fails transiently, and /ws backend pushes never overwrite ui keys before defs load', async () => {
    const { shell } = makeDesktopShellWithHubs({
      mode: 'remote',
      snapshot: { activeHubId: 'lab', devicePubkey: 'aa'.repeat(32), hubs: [] },
    });
    setHostForTest(createDesktopHost(shell));

    // Reset settings store to fresh boot state (empty defs).
    useSettings.setState({
      loaded: false,
      sections: [],
      defs: [],
      values: { 'appearance.theme': { value: 'light', source: 'global' } },
      problems: [],
      viewOnly: false,
      level: 'operate',
      file: '',
      client: 'remote',
    });

    // 1. Even with defs === [], a /ws backend push containing BOTH ui and backend
    //    keys must NOT overwrite ui-owned `appearance.theme` (falls back to registry.settingOwners).
    applySettings(
      {
        values: {
          'appearance.theme': { value: 'dark', source: 'global' },
          'machines.download': { value: false, source: 'global' },
        },
        problems: [],
      },
      'backend',
    );
    expect(useSettings.getState().values['appearance.theme']?.value).toBe('light');
    expect(useSettings.getState().values['machines.download']?.value).toBe(false);

    // 2. Partial remote load: /api/ui/settings returns 200 (local desktop `admin`),
    //    while /api/backend/settings returns 503 while SSH is still connecting.
    let backendOnline = false;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url === '/api/ui/settings' && (!init?.method || init.method === 'GET')) {
        return Response.json({
          sections: [{ id: 'appearance', order: 1 }],
          definitions: [
            { key: 'appearance.theme', section: 'appearance', order: 1, owner: 'ui', scope: 'app', type: 'string', default: 'dark' },
          ],
          values: { 'appearance.theme': { value: 'light', source: 'global' } },
          problems: [],
          level: 'admin',
          file: '/local/settings.json',
          client: 'desktop',
        });
      }
      if (url === '/api/backend/settings' && (!init?.method || init.method === 'GET')) {
        if (!backendOnline) return Response.json({ error: 'hub_disconnected' }, { status: 503 });
        return Response.json({
          sections: [{ id: 'machines', order: 2 }],
          definitions: [
            { key: 'machines.download', section: 'machines', order: 1, owner: 'backend', scope: 'app', type: 'bool', default: true },
          ],
          values: { 'machines.download': { value: true, source: 'global' } },
          problems: [],
          level: 'operate',
          file: '/remote/settings.json',
          client: 'desktop',
        });
      }
      if (url === '/api/ui/settings' && init?.method === 'PUT') {
        return Response.json({ values: { 'appearance.theme': { value: 'dark', source: 'global' } }, problems: [] });
      }
      return Response.json({ error: 'unexpected' }, { status: 404 });
    });

    const firstOk = await loadSettings();
    // Must return false so retryFailedBootstrap() retries once /ws connects!
    expect(firstOk).toBe(false);
    // UI settings applied immediately for theme/locale rendering...
    expect(useSettings.getState().values['appearance.theme']?.value).toBe('light');
    // ...but local `ui.level === 'admin'` MUST NOT be promoted to remote backend authorization!
    expect(useSettings.getState().level).toBe('view');
    expect(useSettings.getState().viewOnly).toBe(true);

    // Once backend comes online, retry succeeds and populates backend defs & actual remote level.
    backendOnline = true;
    const secondOk = await loadSettings();
    expect(secondOk).toBe(true);
    expect(useSettings.getState().defs.some((d) => d.key === 'machines.download')).toBe(true);
    expect(useSettings.getState().level).toBe('operate');
    expect(useSettings.getState().viewOnly).toBe(false);

    // Even with defs cleared again, setSetting('appearance.theme', ...) routes to /api/ui/settings via registry fallback.
    useSettings.setState({ defs: [] });
    const err = await setSetting('appearance.theme', 'dark');
    expect(err).toBeUndefined();
    expect(useSettings.getState().values['appearance.theme']?.value).toBe('dark');
  });
});
