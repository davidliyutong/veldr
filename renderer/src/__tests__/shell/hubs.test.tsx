// @vitest-environment jsdom
//
// Tests for Desktop Remote Mode UI components & remote settings split:
// - <HubSwitcher /> lists local + paired hubs, flags unknown future address
//   kinds as "Update desktop app", switches hubs, toggles notifications,
//   removes hubs, and handles SSH pairing + P6 pending approval + stderr.
// - <RemoteHubNotice /> (one line under the tab bar) shows Retry, Switch to Local, and SSH stderr
//   on disconnect, and clear states for revoked / upgrade_required / key_mismatch.
// - renderer/src/settings.ts splits load/save between /api/ui/settings (local) and
//   /api/backend/settings (remote) when hostCaps().mode === 'remote'.

import { fillInput } from '@workspace/ui/testing/input';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { installHubShell } from '@test/desktop';
import { setHostForTest } from '../../host';
import {
  decodeEndpointParams,
  decodeEndpointResult,
  type HubListSnapshot,
  type PairOfferArgs,
  type PairOfferResult,
} from '@workspace/desktop-contract';
import { HubSwitcher } from '../../components/hubs/HubSwitcher';
import { RemoteHubNotice } from '../../components/hubs/RemoteHubNotice';
import { t } from '../../i18n';
import { countdownText, looksLikePairingCode, removePairedHub } from '../../components/hubs/HubSwitcher';
import { applySettings, loadSettings, setSetting, useSettings } from '../../core/settings';
import { isItem, useMenu } from '@workspace/ui/contextMenu';
import { useDialog } from '@workspace/ui/dialogState';
import { useStore } from '../../state/store';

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

  it('shows an unreadable catalog instead of offering to pair over an empty list', async () => {
    const snapshot = { activeHubId: 'local', devicePubkey: '', catalogError: true, hubs: [] } as const;
    const result = decodeEndpointResult('hubs.list', snapshot);
    if (!result.ok) throw new Error('rejected catalog error');
    installHubShell(result.value);
    await act(async () => root.render(createElement(HubSwitcher)));
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="hub-switcher-trigger"]')!.click());
    const popover = document.querySelector('[data-testid="hub-switcher-popover"]')!;
    expect(popover.textContent).toContain(t('hubs.catalogError'));
    expect(popover.textContent).not.toContain(t('hubs.empty'));
    expect(popover.querySelector('[data-testid="hub-pair-toggle"]')).toBeNull();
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
    installHubShell(snap, {
      switchWindowHub: async (id) => {
        switched.push(id);
        return true;
      },
      pairSsh: async (args) => {
        pairCalls.push(args);
        return { ok: false, error: 'ssh_failed', stderr: 'Permission denied (publickey).' };
      },
    });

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
    await fillInput(targetInput, 'alice@gpu');
    const form = document.querySelector('[data-testid="hub-pair-form"]') as HTMLFormElement;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(pairCalls).toEqual([{ target: 'alice@gpu' }]);
    expect(document.querySelector('.hub-pair-stderr')?.textContent).toContain('Permission denied');
  });

  it('presents both directory fingerprints before confirming, and cancels a claim on tab change', async () => {
    const id = 'rtc-lab',
      attemptId = 'pair-1';
    const entry = { hubId: 'lab', hubPubkey: 'A'.repeat(43), online: true, name: 'Lab', id };
    const calls: string[] = [];
    installHubShell(
      { activeHubId: 'local', devicePubkey: '', hubs: [] },
      {
        cloud: async (cmd) => {
          calls.push(cmd.action);
          switch (cmd.action) {
            case 'directory':
              return { phase: 'directory', hubs: [entry] };
            case 'pair':
              return { phase: 'verify', attemptId, expiresAt: Date.now() + 50000, hubFingerprint: 'HUB ABCD', fingerprint: 'DEVICE EFGH' };
            case 'confirm':
              return { phase: 'paired', id };
            default:
              return { phase: 'signedIn', username: 'ann', url: 'https://example.org/cloud' };
          }
        },
      },
    );
    await act(async () => root.render(createElement(HubSwitcher)));
    const click = (selector: string) => act(async () => document.querySelector<HTMLButtonElement>(selector)!.click());
    await click('[data-testid="hub-switcher-trigger"]');
    await click('[data-testid="hub-pair-toggle"]');
    const tab = '[role="tab"][data-value="cloud"]';
    await click(tab);
    const control = (label: string) =>
      Array.from(document.querySelectorAll<HTMLButtonElement>('[data-testid="desktop-cloud"] button')).find(
        (el) => el.textContent === label,
      )!;
    await act(async () => control(t('hubs.cloud.request')).click());
    expect(Array.from(document.querySelectorAll('.hub-pair-fingerprint'), (n) => n.textContent)).toEqual(['HUB ABCD', 'DEVICE EFGH']);
    expect(calls).not.toContain('confirm');
    await click('[role="tab"][data-value="ssh"]');
    expect(calls.at(-1)).toBe('cancel');
    await click(tab);
    await act(async () => control(t('hubs.cloud.request')).click());
    await act(async () => control(t('hubs.cloud.confirm')).click());
    expect(calls.at(-1)).toBe('confirm');
    expect(document.querySelector('[data-testid="desktop-cloud"]')).toBeNull();
    expect(
      decodeEndpointResult('hubs.cloud', { phase: 'signedIn', username: 'ann', url: 'https://example.org/cloud', token: 'private' }).ok,
    ).toBe(false);
  });

  it('offers retry or explicit local removal after a Cloud revocation could not be confirmed', async () => {
    const calls: string[] = [];
    installHubShell(
      { activeHubId: 'local', devicePubkey: '', hubs: [] },
      {
        cloud: async ({ action }) => {
          calls.push(action);
          return action === 'forget' ? { phase: 'removed' } : { phase: 'error', error: 'cloud_revoke_failed' };
        },
      },
    );
    const removal = removePairedHub({ id: 'rtc-lab', name: 'Lab', address: { kind: 'rtc', hubId: 'lab' } }, { refresh: async () => {} });
    const answer = async (alt = false) => {
      const ask = useDialog.getState().current;
      if (ask?.kind !== 'confirm') throw new Error('No dialog');
      useDialog.setState({ current: undefined });
      await act(async () => ask.resolve(!alt, undefined, alt));
    };
    await answer();
    expect(calls).toEqual(['remove']);
    expect(useDialog.getState().current).toMatchObject({
      confirm: t('ui.retry'),
      alt: t('hubs.cloud.forget'),
      message: t('hubs.cloud.revokeFailed'),
    });
    await answer();
    await answer(true);
    expect(await removal).toBe(true);
    expect(calls).toEqual(['remove', 'remove', 'forget']);
  });

  it('HubSwitcher pairs by code: the link alone, a bare code with its SSH target and key, the wait with the fingerprint, cancel and the outcome', async () => {
    const snap: HubListSnapshot = { activeHubId: 'local', devicePubkey: 'aa'.repeat(32), hubs: [] };
    const offers: PairOfferArgs[] = [];
    let finish: ((r: PairOfferResult) => void) | undefined;
    let cancels = 0;
    const { emitPairProgress } = installHubShell(snap, {
      pairOffer: (args) => {
        offers.push(args);
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
      cancelPair: async () => {
        cancels++;
        finish?.({ ok: false, error: 'cancelled' });
        return true;
      },
    });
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
    await fillInput(offer, '  hub-pair:eyJ2IjoyfQ  ');
    expect(document.querySelector('#hub-pair-hubkey')).toBeNull();
    await fillInput(document.querySelector('#hub-pair-device') as HTMLInputElement, 'Studio Mac');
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
    await fillInput(document.querySelector('#hub-pair-offer') as HTMLTextAreaElement, 'abcde fghjk');
    expect(document.querySelector('#hub-pair-hubkey')).not.toBeNull();
    const submit = () => form().querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(submit().disabled).toBe(true);
    await fillInput(document.querySelector('#hub-pair-target') as HTMLInputElement, 'guest@lab');
    await fillInput(document.querySelector('#hub-pair-hubkey') as HTMLInputElement, 'zz');
    expect(document.querySelector('.hub-pair-invalid')).not.toBeNull();
    expect(submit().disabled).toBe(true);
    await fillInput(document.querySelector('#hub-pair-hubkey') as HTMLInputElement, 'AB'.repeat(32));
    await fillInput(document.querySelector('#hub-pair-binary') as HTMLInputElement, '/opt/hub/bin/hub');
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
    await fillInput(document.querySelector('#hub-pair-offer') as HTMLTextAreaElement, 'hub-pair:eyJ2IjoyfQ');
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
    installHubShell(snap, {
      setNotifications: async ({ hubId: id, enabled: on }) => {
        calls.push(`notify ${id} ${on}`);
        return true;
      },
      reconnect: async (id) => {
        calls.push(`reconnect ${id}`);
        return true;
      },
      remove: async (id) => {
        calls.push(`remove ${id}`);
        return true;
      },
    });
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
    // The same menu from its "⋯"; Remove asks first (cancelling keeps the hub).
    items = await menuOf(() => row().querySelector<HTMLButtonElement>('[data-hub-menu]')!.click());
    expect(items.at(-1)?.label).toBe(t('hubs.remove'));
    await act(async () => items.at(-1)!.run!());
    let ask = useDialog.getState().current;
    expect(ask).toMatchObject({ kind: 'confirm', danger: true, title: t('hubs.removeTitle', { hub: 'Lab Box' }) });
    await act(async () => {
      if (ask?.kind === 'confirm') {
        useDialog.setState({ current: undefined });
        ask.resolve(false);
      }
    });
    expect(calls).toEqual(['notify lab false']);
    await act(async () => items.at(-1)!.run!());
    ask = useDialog.getState().current;
    expect(ask?.kind).toBe('confirm');
    await act(async () => {
      if (ask?.kind === 'confirm') {
        useDialog.setState({ current: undefined });
        ask.resolve(true);
      }
    });
    expect(calls).toEqual(['notify lab false', 'remove lab']);
    expect(useStore.getState().toasts.some((toast) => toast.msg === t('hubs.failed.remove', { hub: 'Lab Box' }))).toBe(false);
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

  it('shares the initial read and rechecks a status burst before publishing the hub list', async () => {
    const snapshot: HubListSnapshot = {
      activeHubId: 'lab',
      devicePubkey: '',
      hubs: [
        {
          id: 'lab',
          name: 'Lab',
          address: { kind: 'ssh', target: 'dev@lab' },
          pubkey: '11'.repeat(32),
          notifications: true,
          supportedAddress: true,
          state: 'revoked',
        },
      ],
    };
    let release!: (value: HubListSnapshot) => void;
    const first = new Promise<HubListSnapshot>((resolve) => {
      release = resolve;
    });
    const list = vi.fn(async () => snapshot).mockReturnValueOnce(first);
    const { hubs, emitStatus } = installHubShell(snapshot, { list });
    const subscribe = vi.spyOn(hubs, 'onStatus');
    await act(async () =>
      root.render(
        <>
          <HubSwitcher />
          <RemoteHubNotice />
        </>,
      ),
    );
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledTimes(1);
    await act(async () => {
      emitStatus({ hubId: 'lab', state: 'connecting' });
      emitStatus({ hubId: 'lab', state: 'revoked' });
      release({ ...snapshot, hubs: snapshot.hubs.map((hub) => ({ ...hub, state: 'connected' })) });
    });
    expect(list).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-testid="hub-switcher-trigger"]')?.textContent).toContain('Lab');
    expect(container.querySelector('[data-hub-state="revoked"]')).not.toBeNull();
    await act(async () => root.render(<HubSwitcher />));
    await act(async () => emitStatus({ hubId: 'lab', state: 'connected', build: '2.0' }));
    expect(container.textContent).toContain('2.0');
    expect(list).toHaveBeenCalledTimes(2);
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

    const { emitStatus } = installHubShell(snap, {
      reconnect: async (id) => {
        reconnected.push(id);
        return true;
      },
      switchWindowHub: async (id) => {
        switched.push(id);
        return true;
      },
    });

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
    installHubShell({ activeHubId: 'lab', devicePubkey: '', hubs: [] });

    const calls: Array<{ method: string; url: string; body?: string }> = [];
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? init.body : undefined;
      calls.push({ method, url, body });
      if (url === '/api/ui/settings' && method === 'GET') {
        return Response.json({
          defsRev: 0,
          sections: [{ id: 'appearance', order: 1 }],
          definitions: [
            { key: 'appearance.theme', section: 'appearance', order: 1, owner: 'ui', scope: 'app', type: 'string', default: 'dark' },
          ],
          values: { 'appearance.theme': { value: 'light', source: 'global' } },
          problems: [],
          file: '/local/settings.json',
          client: 'desktop',
        });
      }
      if (url === '/api/backend/settings' && method === 'GET') {
        return Response.json({
          defsRev: 0,
          sections: [{ id: 'machines', order: 2 }],
          definitions: [
            { key: 'machines.autoConnect', section: 'machines', order: 1, owner: 'backend', scope: 'app', type: 'bool', default: true },
          ],
          values: { 'machines.autoConnect': { value: false, source: 'global' } },
          problems: [],
          file: '/remote/settings.json',
          client: 'desktop',
        });
      }
      if (url === '/api/ui/settings' && method === 'PUT') {
        return Response.json({ defsRev: 0, values: { 'appearance.theme': { value: 'dark', source: 'global' } }, problems: [] });
      }
      if (url === '/api/backend/settings' && method === 'PUT') {
        return Response.json({ defsRev: 0, values: { 'machines.autoConnect': { value: true, source: 'global' } }, problems: [] });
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
    applySettings({ defsRev: 0, values: { 'appearance.theme': { value: 'system', source: 'global' } }, problems: [] }, 'ui');
    expect(useSettings.getState().values['appearance.theme']?.value).toBe('system');
    expect(useSettings.getState().values['machines.autoConnect']?.value).toBe(true);
  });

  it('remote loadSettings returns false when /api/backend/settings fails transiently, and /ws backend pushes never overwrite ui keys before defs load', async () => {
    installHubShell({ activeHubId: 'lab', devicePubkey: '', hubs: [] });

    // Reset settings store to fresh boot state (empty defs).
    useSettings.setState({
      ...useSettings.getInitialState(),
      loaded: false,
      sections: [],
      defs: [],
      values: { 'appearance.theme': { value: 'light', source: 'global' } },
      problems: [],
      file: '',
      client: 'remote',
    });

    // 1. Even with defs === [], a /ws backend push containing BOTH ui and backend
    //    keys must NOT overwrite ui-owned `appearance.theme` (falls back to registry.settingOwners).
    applySettings(
      {
        defsRev: 0,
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
          defsRev: 0,
          sections: [{ id: 'appearance', order: 1 }],
          definitions: [
            { key: 'appearance.theme', section: 'appearance', order: 1, owner: 'ui', scope: 'app', type: 'string', default: 'dark' },
          ],
          values: { 'appearance.theme': { value: 'light', source: 'global' } },
          problems: [],
          file: '/local/settings.json',
          client: 'desktop',
        });
      }
      if (url === '/api/backend/settings' && (!init?.method || init.method === 'GET')) {
        if (!backendOnline) return Response.json({ error: 'hub_disconnected' }, { status: 503 });
        return Response.json({
          defsRev: 0,
          sections: [{ id: 'machines', order: 2 }],
          definitions: [
            { key: 'machines.download', section: 'machines', order: 1, owner: 'backend', scope: 'app', type: 'bool', default: true },
          ],
          values: { 'machines.download': { value: true, source: 'global' } },
          problems: [],
          file: '/remote/settings.json',
          client: 'desktop',
        });
      }
      if (url === '/api/ui/settings' && init?.method === 'PUT') {
        return Response.json({ defsRev: 0, values: { 'appearance.theme': { value: 'dark', source: 'global' } }, problems: [] });
      }
      return Response.json({ error: 'unexpected' }, { status: 404 });
    });

    const firstOk = await loadSettings();
    // Must return false so retryFailedBootstrap() retries once /ws connects!
    expect(firstOk).toBe(false);
    // UI settings applied immediately for theme/locale rendering...
    expect(useSettings.getState().values['appearance.theme']?.value).toBe('light');

    // Once backend comes online, retry succeeds and populates backend defs.
    backendOnline = true;
    const secondOk = await loadSettings();
    expect(secondOk).toBe(true);
    expect(useSettings.getState().defs.some((d) => d.key === 'machines.download')).toBe(true);

    // A removed definition cannot be resurrected from the build registry.
    applySettings({ defsRev: 1, definitions: [], sections: [], values: {} }, 'ui');
    applySettings({ defsRev: 0, values: { 'appearance.theme': { value: 'system', source: 'global' } } }, 'ui');
    expect(await setSetting('appearance.theme', 'dark')).toBeTruthy();
    expect(useSettings.getState().values['appearance.theme']).toBeUndefined();
    expect(useSettings.getState().values['machines.download']?.value).toBe(true);
  });
});
