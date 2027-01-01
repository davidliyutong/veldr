// The paired Hubs' names: never the Hub's id or key as they are (a cloud
// pairing of an earlier release kept the Hub's 32 hex digits as its name),
// the Hub's own name as it tells it on every connection (`hub_name`, in
// any script), the Cloud directory's meanwhile, the user's own on this
// phone, and a short fingerprint beside each.
import { fillInput } from '@workspace/ui/testing/input';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { keyFingerprint } from '../../../backend/shared/proto/pairing/request.ts';
import { base64UrlDecode, base64UrlEncode } from '../../../backend/shared/push/hpke.ts';
import { App } from '../App.tsx';
import { adoptDirectoryNames } from '../app/hubNames.ts';
import { navigate } from '../app/navigation.ts';
import { finalizeConfirmedPairing, pairWithOffer, type CloudDirectoryHub, type QrPairingPayload } from '../auth/index.ts';
import { t } from '../i18n/index.ts';
import { customHubName, hostNameOfMachines, hubLabel, hubNameOfConfig, shortHubFingerprint } from '../model/hubName.ts';
import { MobileOpsClient } from '../ops/index.ts';
import { useMobileStore } from '../state/mobileStore.ts';
import {
  LOCAL_ACCOUNT_ID,
  MemoryIndexedDbDriver,
  MobileNamespaceStore,
  generateMobileDeviceKeyBundle,
  generateScopedPushKey,
  type HubPairingRecord,
} from '../storage/index.ts';
import { actionPlace } from '../ui/UncertainPage.tsx';
import { createFakeLink } from './fakeLink.ts';
import { hubRig, type Cleanups, type HubRig } from './hubRig.ts';
import { button, elapse, row, startAt, until, useFakeClock } from './screens.ts';
import { teardown } from './teardown.ts';

let root: Root | null = null;
let container: HTMLDivElement | null = null;
const cleanups: Cleanups = [];

afterEach(() =>
  teardown(
    () => {
      const r = root;
      root = null;
      if (r) act(() => r.unmount());
    },
    () => {
      container?.remove();
      container = null;
    },
    () => teardown(...cleanups.splice(0).reverse()),
  ),
);

const CHINESE = '张三的MacBook Pro';
const KEY = base64UrlEncode(new Uint8Array(32).fill(0x5a));
const HEX_ID = '0123456789abcdef0123456789abcdef';

const record = (o: Partial<HubPairingRecord> = {}): Omit<HubPairingRecord, 'nsKey'> => ({
  accountId: 'acc_1',
  hubId: HEX_ID,
  hubName: HEX_ID,
  hubPubkey: KEY,
  deviceId: 'dev_1',
  deviceName: 'Phone',
  directEndpoints: [],
  pushRoutingId: null,
  pushPubkey: null,
  pairedAt: 100,
  revoked: false,
  ...o,
});

/** A phone paired directly with rig, its pairing stored with hubName (an
 * earlier release's: the Hub's id), the app shown and connecting. */
async function phoneOf(rig: HubRig, hubName: string) {
  const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
  const keys = await generateMobileDeviceKeyBundle(LOCAL_ACCOUNT_ID);
  await store.saveDeviceKeys(keys);
  const dev = rig.devices.register({ pubkey: keys.noisePublicKeyRaw, name: 'Phone', user: 'owner', deviceClass: 'mobile' });
  await store.savePairing(
    record({
      accountId: LOCAL_ACCOUNT_ID,
      hubId: rig.identity.hubId,
      hubName,
      hubPubkey: rig.offer().key,
      deviceId: dev.id,
      directEndpoints: [{ kind: 'wss', url: 'wss://hub.example.test/hublink', priority: 0 }],
    }),
  );
  useMobileStore.getState().resetNamespaceData();
  startAt();
  useMobileStore.setState({
    locale: 'en',
    account: null,
    pairings: [],
    activeHubId: null,
    activePairingKey: null,
    connectionStatus: 'disconnected',
    uncertainActions: [],
    statusMessage: null,
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<App cloud={null} store={store} connectWss={rig.connectTransport} />);
  });
  return { store, container };
}

const stored = async (store: MobileNamespaceStore, rig: HubRig) => (await store.getPairing(LOCAL_ACCOUNT_ID, rig.identity.hubId))!;
const shownName = (root: ParentNode) => root.querySelector('.m-hub-button .ellipsis')?.textContent;

describe('how a paired Hub is named', () => {
  it('takes the host’s name from the Hub’s machines: its own machine’s host name, else its label', () => {
    const local = (o: Record<string, unknown>) => [
      { id: 'm1', kind: 'ssh', label: 'GPU' },
      { id: 'local', kind: 'local', ...o },
    ];
    expect(hostNameOfMachines(local({ label: 'Studio (local)', info: { hostname: 'studio.local' } }))).toBe('studio');
    expect(hostNameOfMachines(local({ label: 'Studio (local)' }))).toBe('Studio');
    expect(hostNameOfMachines([{ id: 'm1', kind: 'ssh', label: 'GPU' }])).toBeUndefined();
    expect(hostNameOfMachines('no list')).toBeUndefined();
    const p = { hubId: 'h', hubName: '', hubPubkey: KEY, hostName: 'Studio' };
    expect(hubLabel(p)).toBe('Studio');
    expect(hubLabel({ ...p, hubName: 'Lab Hub' })).toBe('Lab Hub');
    expect(hubLabel({ ...p, customName: 'Mine' })).toBe('Mine');
  });

  it('by the user’s name, else the Hub’s own, else “Hub” and its key’s short fingerprint, never its id', () => {
    const fp = keyFingerprint(base64UrlDecode(KEY));
    expect(shortHubFingerprint(KEY)).toBe(fp.split(' ').slice(0, 2).join(' '));
    expect(shortHubFingerprint(KEY)).toMatch(/^[0-9A-Z]{4} [0-9A-Z]{4}$/);
    const unnamed = t('hubs.unnamed', { fingerprint: shortHubFingerprint(KEY) });
    // A cloud pairing of an earlier release: its name is the Hub's id.
    expect(hubLabel(record())).toBe(unnamed);
    expect(hubLabel(record({ hubName: '' }))).toBe(unnamed);
    expect(hubLabel(record({ hubName: CHINESE }))).toBe(CHINESE);
    expect(hubLabel(record({ hubName: CHINESE, customName: '实验室' }))).toBe('实验室');
    expect(hubLabel(record({ hubName: CHINESE, customName: '  ' }))).toBe(CHINESE);
  });

  it('reads the Hub’s name from what it tells of itself, as its offers clean it', () => {
    expect(hubNameOfConfig({ version: '1', hub_name: CHINESE })).toBe(CHINESE);
    expect(hubNameOfConfig({ hub_name: ' lab\u0000box\n' })).toBe('labbox');
    // A Hub of an earlier release tells none.
    expect(hubNameOfConfig({ version: '1' })).toBeUndefined();
    expect(hubNameOfConfig({ hub_name: null })).toBeUndefined();
    expect(hubNameOfConfig({ hub_name: 42 })).toBeUndefined();
    expect(hubNameOfConfig(null)).toBeUndefined();
    expect(customHubName('  实验室 \u0007')).toBe('实验室');
    expect(customHubName('   ')).toBe('');
  });
});

describe('the Hub’s own name', () => {
  beforeEach(() => useFakeClock());

  it('replaces the Hub’s id an earlier release kept once the Hub tells its name, in any script, and follows it', async () => {
    const rig = hubRig(cleanups, { hubName: CHINESE });
    const { store, container: c } = await phoneOf(rig, rig.identity.hubId);
    await until(() => useMobileStore.getState().connectionStatus === 'connected');
    await until(() => shownName(c) === CHINESE);
    expect((await stored(store, rig)).hubName).toBe(CHINESE);
    expect(useMobileStore.getState().pairings[0]!.hubName).toBe(CHINESE);

    // The Hub switcher: the name, with the key's short fingerprint beside it; no id anywhere.
    act(() => navigate({ page: 'hubSwitcher' }));
    const switcherRow = row(c, `hub:${rig.identity.hubId}`)!;
    expect(switcherRow.textContent).toContain(CHINESE);
    expect(switcherRow.textContent).toContain(shortHubFingerprint(rig.offer().key));
    expect(c.textContent).not.toContain(rig.identity.hubId);

    // The Hub's host is renamed: the next connection tells it.
    rig.rename('李四的 Mac mini 🖥');
    act(() => useMobileStore.getState().setNav([{ page: 'home' }]));
    await act(async () => rig.drop());
    await until(() => useMobileStore.getState().connectionStatus === 'reconnecting');
    await elapse(1_000);
    await until(() => shownName(c) === '李四的 Mac mini 🖥');
    expect((await stored(store, rig)).hubName).toBe('李四的 Mac mini 🖥');
  });

  it('keeps a name it has when the Hub tells none, and shows “Hub” with the fingerprint when it has none', async () => {
    const rig = hubRig(cleanups, { hubName: null });
    const { store, container: c } = await phoneOf(rig, rig.identity.hubId);
    await until(() => useMobileStore.getState().connectionStatus === 'connected');
    const unnamed = t('hubs.unnamed', { fingerprint: shortHubFingerprint(rig.offer().key) });
    await until(() => shownName(c) === unnamed);
    expect(c.textContent).not.toContain(rig.identity.hubId);
    expect((await stored(store, rig)).hubName).toBe(rig.identity.hubId);
  });

  it('names a Hub of an earlier release that tells none by its host, until it tells its own', async () => {
    const rig = hubRig(cleanups, { hubName: null, localLabel: 'Studio (local)' });
    const { store, container: c } = await phoneOf(rig, rig.identity.hubId);
    await until(() => useMobileStore.getState().connectionStatus === 'connected');
    await until(() => shownName(c) === 'Studio');
    // Kept apart from the Hub's own name.
    expect((await stored(store, rig)).hostName).toBe('Studio');
    expect((await stored(store, rig)).hubName).toBe(rig.identity.hubId);
    rig.rename('Lab Hub');
    await act(async () => rig.drop());
    await until(() => useMobileStore.getState().connectionStatus === 'reconnecting');
    await elapse(1_000);
    await until(() => shownName(c) === 'Lab Hub');
  });

  it('pairing by an offer that names no Hub keeps no id as its name', async () => {
    const rig = hubRig(cleanups, { hubName: null });
    const pending = rig.issueCode();
    const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    const told: string[] = [];
    const paired = pairWithOffer({
      offer: rig.offer(),
      store,
      deviceName: 'Phone',
      connect: rig.connectTransport,
      onProgress: (p) => {
        if (p.stage === 'waiting') told.push(hubLabel(p));
      },
    });
    await until(() => pending.claims > 0);
    await pending.approve();
    const pairing = await paired;
    expect(rig.offer().name).toBeUndefined();
    expect(pairing.hubName).toBe('');
    expect(hubLabel(pairing)).toBe(t('hubs.unnamed', { fingerprint: shortHubFingerprint(rig.offer().key) }));
    expect(told).toEqual([hubLabel(pairing)]);
  });
  it('shows the fallback local machine label in the Hub Switcher when a legacy Hub omits hub_name in both offer and config', async () => {
    const rig = hubRig(cleanups, {
      hubName: null,
      localLabel: 'legacy-workstation (local)',
    });
    const { container } = await phoneOf(rig, '');
    await until(() => shownName(container) === 'legacy-workstation');
    expect(shownName(container)).toBe('legacy-workstation');
    expect(shownName(container)).not.toContain(rig.identity.hubId);
    // Open the Hub Switcher and confirm the legacy Hub row displays the fallback name.
    act(() => navigate({ page: 'hubSwitcher' }));
    const hubRow = row(container, `hub:${rig.identity.hubId}`);
    expect(hubRow?.textContent).toContain('legacy-workstation');
    expect(hubRow?.textContent).not.toContain(rig.identity.hubId);
  });
});

describe('the user’s name for a Hub', () => {
  beforeEach(() => useFakeClock());

  it('is set on the Hub’s page, shown everywhere instead of the Hub’s own, kept across the Hub’s renames, and cleared', async () => {
    const rig = hubRig(cleanups, { hubName: CHINESE });
    const { store, container: c } = await phoneOf(rig, CHINESE);
    await until(() => useMobileStore.getState().connectionStatus === 'connected');

    act(() => navigate({ page: 'menu', menu: 'hub', hubId: rig.identity.hubId }));
    expect(row(c, 'name')!.textContent).toContain(CHINESE);
    await act(async () => button(c, t('hubs.rename'))!.click());
    const dialog = document.querySelector('[data-dialog="rename-hub"]') as HTMLFormElement;
    const input = dialog.querySelector('input')!;
    expect(input.placeholder).toBe(CHINESE);
    await fillInput(input, '  实验室  ');
    await act(async () => {
      dialog.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await until(() => useMobileStore.getState().pairings[0]?.customName === '实验室');
    expect((await stored(store, rig)).customName).toBe('实验室');
    expect(document.querySelector('[data-dialog="rename-hub"]')).toBeNull();
    // The page's title and the name row: the user's name, the Hub's own beside it.
    expect(row(c, 'name')!.textContent).toContain('实验室');
    expect(row(c, 'name')!.textContent).toContain(t('hubs.ownName', { name: CHINESE }));

    // The Hub's host is renamed: its own name follows, the user's stays shown.
    rig.rename('Studio Mac');
    act(() => useMobileStore.getState().setNav([{ page: 'home' }]));
    await act(async () => rig.drop());
    await until(() => useMobileStore.getState().connectionStatus === 'reconnecting');
    await elapse(1_000);
    await until(() => useMobileStore.getState().pairings[0]?.hubName === 'Studio Mac');
    expect(shownName(c)).toBe('实验室');
    expect((await stored(store, rig)).customName).toBe('实验室');

    // Cleared: the Hub's own is shown again.
    act(() => navigate({ page: 'menu', menu: 'hub', hubId: rig.identity.hubId }));
    await act(async () => button(c, t('hubs.rename'))!.click());
    const again = document.querySelector('[data-dialog="rename-hub"]') as HTMLFormElement;
    await fillInput(again.querySelector('input')!, '');
    await act(async () => {
      again.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await until(() => useMobileStore.getState().pairings[0]?.customName === undefined);
    expect((await stored(store, rig)).customName).toBeUndefined();
    expect(row(c, 'name')!.textContent).toContain('Studio Mac');
  });
});

describe('cloud pairings', () => {
  const qr: QrPairingPayload = {
    v: 1,
    sessionId: 'pair_1',
    hubId: HEX_ID,
    hubPubkey: KEY,
    credential: 'cred',
    challenge: 'chal',
    expiresAt: Date.now() + 60_000,
  };
  const confirmed = {
    id: 'pair_1',
    hubId: HEX_ID,
    hubPubkey: KEY,
    status: 'confirmed' as const,
    confirmedDeviceId: 'dev_1',
    expiresAt: qr.expiresAt,
  };

  it('take the directory’s name, else none: never the Hub’s id; a name the user gave stays', async () => {
    const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    const keys = await generateMobileDeviceKeyBundle('acc_1');
    const push = await generateScopedPushKey('push', 'acc_1', HEX_ID);
    await store.saveDeviceKeys(keys);
    await store.savePushKey(push);
    const base = {
      store,
      accountId: 'acc_1',
      qr,
      confirmedSession: {
        ...confirmed,
        accountId: 'acc_1',
        challenge: qr.challenge,
        claimedDevicePubkey: keys.noisePublicKeyB64Url,
        claimedPushPubkey: push.publicKeyB64Url,
        claimedPopVerified: true,
        claimedDeviceId: null,
        confirmedBy: null,
        confirmedAt: Date.now(),
      },
      deviceName: 'Phone',
      pushPubkey: push.publicKeyB64Url,
      devicePublicKey: keys.noisePublicKeyB64Url,
    };
    const first = await finalizeConfirmedPairing({ ...base, previous: undefined });
    expect(first.hubName).toBe('');
    const second = await finalizeConfirmedPairing({ ...base, previous: first, hubName: ` ${CHINESE}\n` });
    expect(second.hubName).toBe(CHINESE);
    await store.renamePairing('acc_1', HEX_ID, { customName: '实验室' });
    // Paired again from a directory that does not list it: both names stay.
    await expect(finalizeConfirmedPairing({ ...base, previous: first })).rejects.toMatchObject({ code: 'pairing_changed' });
    const again = await finalizeConfirmedPairing({ ...base, previous: second });
    expect(again.hubName).toBe(CHINESE);
    expect(again.customName).toBe('实验室');
  });

  it('without a name of their Hub’s own take the directory’s entry of the same Hub and key', async () => {
    const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    const legacy = await store.savePairing(record());
    const named = await store.savePairing(record({ hubId: 'f'.repeat(32), hubName: 'Mine' }));
    const otherKey = await store.savePairing(record({ hubId: 'e'.repeat(32), hubName: 'e'.repeat(32) }));
    useMobileStore.setState({ pairings: [legacy, named, otherKey] });
    const entry = (hubId: string, name: string, hubPubkey = KEY): CloudDirectoryHub => ({
      hubId,
      name,
      hubPubkey,
      published: true,
      endpoints: [],
      version: null,
      online: true,
      lastSeenAt: 0,
    });
    await adoptDirectoryNames(store, 'acc_1', useMobileStore.getState().pairings, [
      entry(HEX_ID, CHINESE),
      entry('f'.repeat(32), 'Directory name'),
      entry('e'.repeat(32), 'Impostor', base64UrlEncode(new Uint8Array(32).fill(1))),
    ]);
    expect((await store.getPairing('acc_1', HEX_ID))!.hubName).toBe(CHINESE);
    expect(useMobileStore.getState().pairings.map((p) => p.hubName)).toEqual([CHINESE, 'Mine', 'e'.repeat(32)]);
    expect((await store.getPairing('acc_1', 'f'.repeat(32)))!.hubName).toBe('Mine');
  });
});

describe('actions of unknown outcome', () => {
  it('are told by words and the session’s title, never by a request’s, chat’s or terminal’s id', async () => {
    const client = new MobileOpsClient();
    const fake = createFakeLink();
    client.attachLink(fake.link);
    const approval = client.call('chat.approve', { machineId: 'm1', chatId: 'c_9f2a', approvalId: 'toolu_01ABCDEF' });
    const answer = client.call('chat.answer', { machineId: 'm1', chatId: 'c_9f2a', questionId: 'q_77', answers: {} });
    const choice = client.call('agents.choose', {
      generation: 'g',
      machineId: 'm1',
      terminal: 't4',
      session: '0b7c6f1e-2f5a-4c1d-9e8b-1a2b3c4d5e6f',
    });
    for (const p of [approval, answer, choice]) p.promise.catch(() => {});
    fake.disconnect();
    await Promise.resolve();
    const uncertain = client.getUncertainActions();
    expect(uncertain).toHaveLength(3);
    for (const u of uncertain) expect(u.summary).toBe('');

    const state = {
      machines: [
        { id: 'm1', label: 'GPU Box', kind: 'ssh', status: 'ready' },
        { id: 'm2', label: 'Laptop', kind: 'local', status: 'ready' },
      ],
      chatStates: { m1: { c_9f2a: { title: 'Fix the build' } } },
      terminalRecords: { m1: { t4: { address: 't4', name: 'claude' } } },
    } as never;
    const [a, q, s] = uncertain;
    expect(actionPlace(a!, state)).toBe('Fix the build · GPU Box');
    expect(actionPlace(q!, state)).toBe('Fix the build · GPU Box');
    expect(actionPlace(s!, state)).toBe('claude · GPU Box');
    expect(actionPlace(a!, { machines: [], chatStates: {}, terminalRecords: {} })).toBeUndefined();
  });
});
