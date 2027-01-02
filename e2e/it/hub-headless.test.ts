// Single-host, non-Docker headless Hub integration tests run in `make it`
// (reusing the compiled host binary built with `--native dist/native` via
// `IT_HUB_BIN`, zero Electron / Playwright / renderer / Docker overhead).
//
// Migrated verbatim from:
//   - e2e/tests/pairing-code.spec.ts (Noise IK one-time pairing code over WSS)
//   - e2e/tests/mobile.spec.ts (Mobile PWA hublink protocol over WSS + terminal core)
//   - plugins/usage/tests/usage.spec.ts:156 (OpenCode SQLite read-only scan)

import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import type { ApprovedPairDevice, IssuedPairCode as Issued, PairCodeView as PairCode } from '../../packages/hub-contract/src/pairing.ts';
import type { RemoteStatus } from '../../packages/hub-contract/src/remote.ts';
import { generateSelfSignedCert } from '../../backend/shared/proto/hublink-transports/cert.ts';
import { PAIRING_OFFER_SCHEME, type PairingOffer } from '../../backend/shared/proto/pairing/offer.ts';
import { keyFingerprint, PairingErrorCode } from '../../backend/shared/proto/pairing/request.ts';
import {
  DirectPairingStage,
  PairingInputKind,
  pairWithOffer,
  readPairingInput,
  type DirectPairingProgress,
} from '../../mobile/src/auth/index.ts';
import { HubOpsLink, MobileOpsClient, type MobileWireEvent } from '../../mobile/src/ops/index.ts';
import { LOCAL_ACCOUNT_ID, MemoryIndexedDbDriver, MobileNamespaceStore } from '../../mobile/src/storage/index.ts';
import { generateMobileDeviceKeyBundle } from '../../mobile/src/storage/keys.ts';
import { hubHost, hublinkRequest } from '../../mobile/src/transport/bridge.ts';
import { openMobileHublinkSession } from '../../mobile/src/transport/hublink.ts';
import { connectBrowserWssTransport, type BrowserWebSocketLike } from '../../mobile/src/transport/wss.ts';
import { Instance } from '../harness/instance.ts';
import { paths, repoRoot } from '../harness/paths.ts';
import { TermClient } from '../harness/term.ts';
import { waitFor } from '../harness/wait.ts';

const HUB_BIN = process.env.IT_HUB_BIN || '';
const RUN = Boolean(HUB_BIN && existsSync(HUB_BIN));

/** The `ws` package of the hub's dependencies: a WebSocket of the browser's
 * API that takes the CA to trust. */
const WebSocketWithCA = createRequire(join(repoRoot, 'backend', 'package.json'))('ws') as new (
  url: string,
  opts: { ca: string },
) => BrowserWebSocketLike;

interface Cost {
  priceVersion: string;
  machines: Record<string, { priceVersion?: string; prefixConflicts?: number }>;
  rows: { provider: string; model: string; cost: number; priced: boolean; machine: string }[];
}

describe.skipIf(!RUN)('headless Hub integration (pairing, mobile WSS, OpenCode usage)', () => {
  test('a phone pairs by a one-time code over the WSS endpoint once the desktop approves; a wrong code is refused', async () => {
    const instance = await Instance.start({
      executable: HUB_BIN,
      agentDir: '',
      preseed: false,
      args: ['--wss-listen', '127.0.0.1:0'],
    });
    try {
      expect(instance.wss?.url).toMatch(/^wss:\/\/127\.0\.0\.1:\d+\/hublink$/);

      // The operator's certificate for 127.0.0.1, set through the settings: the
      // endpoint the flag started (self-signed) starts again with it.
      const cert = generateSelfSignedCert({ commonName: 'localhost', dnsNames: ['localhost'], ipAddresses: ['127.0.0.1'] });
      const certFile = join(instance.home, 'wss-cert.pem');
      const keyFile = join(instance.home, 'wss-key.pem');
      writeFileSync(certFile, cert.certPem);
      writeFileSync(keyFile, cert.keyPem, { mode: 0o600 });
      await instance.api('PUT', '/api/backend/settings', { key: 'remote.wss.cert', value: certFile });
      await instance.api('PUT', '/api/backend/settings', { key: 'remote.wss.key', value: keyFile });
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

      // The desktop issues a code for a phone: the offer's text is what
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

      // The desktop sees the claim with the fingerprint the phone shows, and approves.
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
      expect(claimed.claim.remote).toMatch(/^127\.0\.0\.1\b/);
      expect(progress.find((p) => p.stage === DirectPairingStage.Waiting)).toMatchObject({ fingerprint });
      const { approved } = await instance.api<{ approved: ApprovedPairDevice }>('POST', `/api/access/pair-codes/${issued.code.id}/approve`);
      expect(approved).toMatchObject({ userId: 'owner', deviceClass: 'mobile' });

      const record = await pairing;
      expect(record).toMatchObject({
        hubId: instance.hubId,
        deviceId: approved.deviceId,
        directEndpoints: [{ kind: 'wss', url: wss.bound }],
      });
      expect(progress.map((p) => p.stage)).toEqual([DirectPairingStage.Connecting, DirectPairingStage.Waiting]);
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
      // and the code the desktop issued stays open until withdrawn.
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
    } finally {
      await instance.stop();
    }
  }, 120_000);

  test('a phone paired as mobile works a terminal of the hub through its WSS endpoint', async () => {
    const instance = await Instance.start({
      executable: HUB_BIN,
      agentDir: '',
      preseed: false,
      terminalCore: true,
      args: ['--wss-listen', '127.0.0.1:0'],
    });
    const term = new TermClient(instance);
    try {
      const wss = instance.wss;
      expect(wss?.url).toMatch(/^wss:\/\/127\.0\.0\.1:\d+\/hublink$/);
      const cert = (
        JSON.parse(readFileSync(join(instance.home, `.${paths.slug}-${instance.name}`, 'hub-wss.json'), 'utf8')) as { certPem: string }
      ).certPem;

      // A shell on the local machine, as the desktop starts one.
      const shell = await term.call<{ address: string }>('terminal.run', { argv: ['/bin/sh'] });

      // The phone: its device keys, paired by the hub's owner as a mobile device.
      const keys = await generateMobileDeviceKeyBundle('acc_e2e');
      const paired = await instance.pairDevice(Buffer.from(keys.noisePublicKeyRaw).toString('hex'), 'Phone', { deviceClass: 'mobile' });
      expect(paired.device).toMatchObject({ deviceClass: 'mobile' });

      const l0 = await connectBrowserWssTransport({ url: wss!.url, createWebSocket: (url) => new WebSocketWithCA(url, { ca: cert }) });
      const session = await openMobileHublinkSession(l0, {
        staticKeyPair: { privateKey: keys.noisePrivateKey, publicKey: keys.noisePublicKeyRaw },
        pinnedHubPubkey: Buffer.from(instance.pubkey, 'hex'),
      });
      expect(session.noise.mode).toBe('normal');
      const output: string[] = [];
      const decoder = new TextDecoder();
      // The output as a terminal view takes it: bytes, acknowledged once read.
      const ops: MobileOpsClient = new MobileOpsClient({
        onEvent: (ev: MobileWireEvent) => {
          if (ev.event !== 'terminal.output' || ev.data.terminal !== shell.address) return;
          const data = ev.data.data as Uint8Array;
          output.push(decoder.decode(data, { stream: true }));
          void ops.call('terminal.ack', { machineId: 'local', terminal: shell.address, s: ev.data.s as number, n: data.byteLength })
            .promise;
        },
      });
      ops.attachLink(new HubOpsLink(session, { hubId: instance.hubId, slug: paths.slug }));
      try {
        // The attention inbox: the chats' states.
        expect((await ops.call('inbox.list').promise).ok).toBe(true);

        // The terminal: listed, attached, typed into, its output read.
        const listed = await ops.call('terminal.list', { machineId: 'local' }).promise;
        expect(listed.ok).toBe(true);
        const records = (Array.isArray(listed.result) ? listed.result : (listed.result as { terminals: unknown[] }).terminals) as {
          address: string;
        }[];
        expect(records.map((r) => r.address)).toContain(shell.address);
        expect(
          await ops.call('terminal.subscribe', { machineId: 'local', terminal: shell.address, cols: 100, rows: 30 }).promise,
        ).toMatchObject({ ok: true });
        expect(
          await ops.call('terminal.input', { machineId: 'local', terminal: shell.address, data: 'echo mobile-$((6*7))\r' }).promise,
        ).toMatchObject({ ok: true });
        await waitFor(() => output.join('').includes('mobile-42'), { what: 'the command output on the phone', timeout: 15_000 });
        // The desktop sees what the phone typed.
        await term.waitScreen(shell.address, /mobile-42/);

        const files = await hublinkRequest(session.mux, hubHost(instance.hubId, paths.slug), {
          method: 'GET',
          path: '/api/m/local/list?path=/',
        });
        expect(files.status).toBe(200);

        expect(ops.getUncertainActions()).toEqual([]);
        expect(session.closed).toBe(false);
      } finally {
        ops.detachLink('test done');
      }
    } finally {
      term.close();
      await instance.stop();
    }
  }, 120_000);

  test('AI usage reads OpenCode’s database on the machine, its steps at the cost OpenCode recorded', async () => {
    const instance = await Instance.start({
      executable: HUB_BIN,
      agentDir: '',
      preseed: false,
      prepare(inst) {
        const settings = join(inst.home, '.' + paths.slug + '-' + inst.name, 'settings.json');
        execFileSync(
          'bun',
          [
            '-e',
            `
 import {PricingStore} from './plugins/pricing/hub/store.ts';
 import {hubDBBeside} from './backend/shared/store/index.ts';
 import {fixturePricing} from './backend/shared/testdata/pricing.ts';
 const store=new PricingStore(hubDBBeside(process.argv.at(-1),'settings'));
 try{store.replace(fixturePricing,new Date().toISOString())}finally{store.close()}
 `,
            settings,
          ],
          { cwd: repoRoot },
        );
      },
    });
    try {
      // A database of OpenCode's, its writer gone: the machine reads it
      // read-only (the TypeScript side in a worker thread of SQLite's).
      const dir = join(instance.home, '.local', 'share', 'opencode');
      mkdirSync(dir, { recursive: true });
      const db = new Database(join(dir, 'opencode.db'));
      db.exec(
        'CREATE TABLE message (id text PRIMARY KEY, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL)',
      );
      const now = Date.now();
      const step = {
        role: 'assistant',
        time: { created: now },
        modelID: 'deepseek-v4-flash',
        providerID: 'deepseek',
        cost: 0.25,
        path: { cwd: instance.work },
        tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
      };
      db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)').run('msg_e2e', 'ses_1', now, now, JSON.stringify(step));
      db.close();

      const cost = await instance.api<Cost>('GET', '/api/p/usage/cost?days=7&tz=0');
      expect(cost.rows).toEqual([
        expect.objectContaining({
          provider: 'opencode',
          model: 'deepseek-v4-flash',
          cost: 0.25,
          priced: true,
          priceBasis: ['recorded'],
          machine: 'local',
        }),
      ]);
    } finally {
      await instance.stop();
    }
  }, 120_000);
});
