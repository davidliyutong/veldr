// Pairing a phone by a one-time code against the hub as released
// (docs/features/46-remote-mode.md): the hub built by scripts/e2e.sh,
// started with its WSS direct endpoint (`--wss-listen 127.0.0.1:0`), then
// given an operator certificate through its settings, since a browser
// cannot pin the self-signed one. Its administrator (the harness's owner
// session on client.sock) issues a code for a phone; the PWA's own pairing
// code (mobile/src/auth/directPairing.ts: its WebCrypto device keys, WSS
// transport, Noise IK and pairing contract), run in Node, reads the offer's
// text the QR code holds, connects over WSS, presents the code and waits;
// the administrator sees the claim with the fingerprint of the phone's key
// and approves; the phone's next session is a normal one whose mobile
// operations work. A wrong code is refused and pairs nothing.

import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { expect, test } from '../harness/fixtures';
import { paths, repoRoot } from '../harness/paths';
import { waitFor } from '../harness/wait';
import { generateSelfSignedCert } from '../../backend/shared/proto/hublink-transports/cert.ts';
import { keyFingerprint, PairingErrorCode } from '../../backend/shared/proto/hublink/pairing.ts';
import { PAIRING_OFFER_SCHEME, type PairingOffer } from '../../backend/shared/proto/pairing/offer.ts';
import {
  DirectPairingStage,
  PairingInputKind,
  pairWithOffer,
  readPairingInput,
  type DirectPairingProgress,
} from '../../mobile/src/auth/index.ts';
import { HubOpsLink, MobileOpsClient } from '../../mobile/src/ops/index.ts';
import { LOCAL_ACCOUNT_ID, MemoryIndexedDbDriver, MobileNamespaceStore } from '../../mobile/src/storage/index.ts';
import { openMobileHublinkSession } from '../../mobile/src/transport/hublink.ts';
import { connectBrowserWssTransport, type BrowserWebSocketLike } from '../../mobile/src/transport/wss.ts';

test.use({ instanceOptions: { args: ['--wss-listen', '127.0.0.1:0'] } });

/** The `ws` package of the hub's dependencies: a WebSocket of the browser's
 * API that takes the CA to trust (the operator's certificate here, which a
 * phone would trust as its system's). */
const WebSocketWithCA = createRequire(join(repoRoot, 'backend', 'package.json'))('ws') as new (
  url: string,
  opts: { ca: string },
) => BrowserWebSocketLike;

/** A pairing code as the administrators' pages see it (PairCodeView). */
interface PairCode {
  id: string;
  user: string;
  deviceClass: string;
  state: string;
  claim?: { fingerprint: string; deviceName: string; transport: string; remote?: string };
  deviceId?: string;
}

/** What POST /api/access/pair-codes answers. */
interface Issued {
  code: PairCode;
  secret: string;
  offer: string;
  level: string | null;
  defaultGrant: boolean;
}

/** What of GET /api/remote the test reads. */
interface RemoteStatus {
  wss: { listen: string; locked: boolean; listening: boolean; bound?: string; urls: string[]; selfSigned?: boolean; error?: string };
}

test('a phone pairs by a one-time code over the WSS endpoint once its administrator approves; a wrong code is refused', async ({
  instance,
}) => {
  test.setTimeout(120_000);
  expect(instance.wss?.url).toMatch(/^wss:\/\/127\.0\.0\.1:\d+\/hublink$/);

  // The operator's certificate for 127.0.0.1, set through the settings: the
  // endpoint the flag started (self-signed) starts again with it.
  const cert = generateSelfSignedCert({ commonName: 'localhost', dnsNames: ['localhost'], ipAddresses: ['127.0.0.1'] });
  const certFile = join(instance.home, 'wss-cert.pem');
  const keyFile = join(instance.home, 'wss-key.pem');
  writeFileSync(certFile, cert.certPem);
  writeFileSync(keyFile, cert.keyPem, { mode: 0o600 });
  await instance.api('PUT', '/api/settings', { key: 'remote.wss.cert', value: certFile });
  await instance.api('PUT', '/api/settings', { key: 'remote.wss.key', value: keyFile });
  const { wss } = await waitFor(
    async () => {
      const s = await instance.api<RemoteStatus>('GET', '/api/remote');
      return s.wss.listening && s.wss.selfSigned === false ? s : undefined;
    },
    { what: 'the WSS endpoint to serve the operator certificate' },
  );
  expect(wss).toMatchObject({ listen: '127.0.0.1:0', locked: true });
  expect(wss.bound).toMatch(/^wss:\/\/127\.0\.0\.1:\d+\/hublink$/);
  expect(wss.urls).toEqual([wss.bound]);

  // The administrator issues a code for a phone: the offer's text is what
  // the QR code holds, and the phone's scanner reads it.
  const issued = await instance.api<Issued>('POST', '/api/access/pair-codes', { deviceClass: 'mobile' });
  expect(issued.code).toMatchObject({ state: 'waiting', user: 'owner', deviceClass: 'mobile' });
  expect(issued.offer.startsWith(PAIRING_OFFER_SCHEME)).toBe(true);
  expect(issued).not.toHaveProperty('link');
  const input = readPairingInput(issued.offer, Date.now());
  if (input.kind !== PairingInputKind.Offer) throw new Error(`the offer read as ${input.kind}`);
  const offer: PairingOffer = input.offer;
  expect(offer).toMatchObject({ hub: instance.hubId, cls: 'mobile', wss: [{ url: wss.bound }] });
  // An operator's certificate is verified by the system's trust: no pin; a phone gets no SSH target.
  expect(offer.wss![0]!.pin).toBeUndefined();
  expect(offer.ssh).toBeUndefined();

  // The phone presents the code over WSS and waits.
  const connect = (url: string) =>
    connectBrowserWssTransport({ url, createWebSocket: (u) => new WebSocketWithCA(u, { ca: cert.certPem }) });
  const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
  const progress: DirectPairingProgress[] = [];
  const pairing = pairWithOffer({ offer, store, deviceName: 'E2E Phone', connect, onProgress: (p) => progress.push(p) });
  pairing.catch(() => {});
  await waitFor(() => progress.some((p) => p.stage === DirectPairingStage.Waiting), { what: 'the hub to take the code' });

  // The administrator sees the claim with the fingerprint the phone shows, and approves.
  const claimed = await waitFor(
    async () => {
      const { code } = await instance.api<{ code: PairCode }>('GET', `/api/access/pair-codes/${issued.code.id}`);
      return code.state === 'claimed' ? code : undefined;
    },
    { what: 'the code to be claimed' },
  );
  const keys = (await store.getDeviceKeys(LOCAL_ACCOUNT_ID))!;
  const fingerprint = keyFingerprint(keys.noisePublicKeyRaw);
  expect(claimed.claim).toMatchObject({ deviceName: 'E2E Phone', transport: 'wss', fingerprint });
  expect(claimed.claim!.remote).toMatch(/^127\.0\.0\.1\b/);
  expect(progress.find((p) => p.stage === DirectPairingStage.Waiting)).toMatchObject({ fingerprint });
  const { approved } = await instance.api<{ approved: { deviceId: string; userId: string; deviceClass: string } }>(
    'POST',
    `/api/access/pair-codes/${issued.code.id}/approve`,
  );
  expect(approved).toMatchObject({ userId: 'owner', deviceClass: 'mobile' });

  const record = await pairing;
  expect(record).toMatchObject({ hubId: instance.hubId, deviceId: approved.deviceId, directEndpoints: [{ kind: 'wss', url: wss.bound }] });
  expect(progress.map((p) => p.stage)).toEqual([DirectPairingStage.Connecting, DirectPairingStage.Waiting, DirectPairingStage.Approved]);
  const { code: decided } = await instance.api<{ code: PairCode }>('GET', `/api/access/pair-codes/${issued.code.id}`);
  expect(decided).toMatchObject({ state: 'approved', deviceId: approved.deviceId });
  expect((await instance.listDevices()).devices.find((d) => d.id === approved.deviceId)).toMatchObject({
    name: 'E2E Phone',
    deviceClass: 'mobile',
  });

  // The phone's next session is a normal one: its mobile operations work.
  const session = await openMobileHublinkSession(await connect(wss.bound!), {
    staticKeyPair: { privateKey: keys.noisePrivateKey, publicKey: keys.noisePublicKeyRaw },
    pinnedHubPubkey: Buffer.from(instance.pubkey, 'hex'),
  });
  expect(session.noise.mode).toBe('normal');
  const ops = new MobileOpsClient();
  ops.attachLink(new HubOpsLink(session, { hubId: instance.hubId, slug: paths.slug }));
  try {
    expect((await ops.call('inbox.list').promise).ok).toBe(true);
  } finally {
    ops.detachLink('test done');
  }

  // Another phone with a wrong code: refused by the hub, nothing paired,
  // and the code the administrator issued stays open until withdrawn.
  const second = await instance.api<Issued>('POST', '/api/access/pair-codes', { deviceClass: 'mobile' });
  const other = readPairingInput(second.offer, Date.now());
  if (other.kind !== PairingInputKind.Offer) throw new Error(`the offer read as ${other.kind}`);
  const wrongCode = other.offer.code === 'ZZZZZ99999' ? 'YYYYY88888' : 'ZZZZZ99999';
  const otherStore = new MobileNamespaceStore(new MemoryIndexedDbDriver());
  await expect(
    pairWithOffer({ offer: { ...other.offer, code: wrongCode }, store: otherStore, deviceName: 'Stranger', connect }),
  ).rejects.toMatchObject({
    code: PairingErrorCode.CodeInvalid,
  });
  expect(await otherStore.listPairingsForAccount(LOCAL_ACCOUNT_ID)).toEqual([]);
  expect((await instance.api<{ code: PairCode }>('GET', `/api/access/pair-codes/${second.code.id}`)).code.state).toBe('waiting');
  expect((await instance.listDevices()).devices.some((d) => d.name === 'Stranger')).toBe(false);
  const withdrawn = await instance.api<{ code: PairCode }>('DELETE', `/api/access/pair-codes/${second.code.id}`);
  expect(withdrawn.code.state).toBe('cancelled');
});
