// The mobile PWA against the hub as released (PLAN.md §8.4): the hub built
// by scripts/e2e.sh, started with its WSS direct endpoint (`--wss-listen`),
// a phone paired on `client.sock` as a device of class `mobile`, and the
// PWA's own client code (mobile/src: its WebCrypto device keys, WSS
// transport, Noise IK, hublink multiplexer and operations), run in Node: it
// lists the local machine's terminals, attaches one, types a command and
// reads its output from a real terminal core; the Hub refuses it a route
// outside the mobile operation set.

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { expect, test } from '../harness/fixtures';
import { paths, repoRoot } from '../harness/paths';
import { waitFor } from '../harness/wait';
import { HubOpsLink, MobileOpsClient, type MobileWireEvent } from '../../mobile/src/ops/index.ts';
import { generateMobileDeviceKeyBundle } from '../../mobile/src/storage/keys.ts';
import { hubHost, hublinkRequest } from '../../mobile/src/transport/bridge.ts';
import { openMobileHublinkSession } from '../../mobile/src/transport/hublink.ts';
import { connectBrowserWssTransport, type BrowserWebSocketLike } from '../../mobile/src/transport/wss.ts';

test.use({ instanceOptions: { args: ['--wss-listen', '127.0.0.1:0'] } });

/** The `ws` package of the hub's dependencies: a WebSocket of the browser's
 * API that takes the CA to trust (the hub's self-signed certificate here,
 * which a phone would trust as its system's). */
const WebSocketWithCA = createRequire(join(repoRoot, 'backend', 'package.json'))('ws') as new (
  url: string,
  opts: { ca: string },
) => BrowserWebSocketLike;

test('a phone paired as mobile works a terminal of the hub through its WSS endpoint', async ({ instance, term }) => {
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
      void ops.call('terminal.ack', { machineId: 'local', terminal: shell.address, s: ev.data.s as number, n: data.byteLength }).promise;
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
    ).toMatchObject({
      ok: true,
    });
    expect(
      await ops.call('terminal.input', { machineId: 'local', terminal: shell.address, data: 'echo mobile-$((6*7))\r' }).promise,
    ).toMatchObject({
      ok: true,
    });
    await waitFor(() => output.join('').includes('mobile-42'), { what: 'the command output on the phone', timeout: 15_000 });
    // The desktop sees what the phone typed.
    await term.waitScreen(shell.address, /mobile-42/);

    // A route outside the mobile operation set: refused by the hub.
    const files = await hublinkRequest(session.mux, hubHost(instance.hubId, paths.slug), {
      method: 'GET',
      path: '/api/m/local/list?path=/',
    });
    expect(files.status).toBe(403);
    expect((files.json() as { error?: string }).error).toBe('device_class_denied');

    expect(ops.getUncertainActions()).toEqual([]);
    expect(session.closed).toBe(false);
  } finally {
    ops.detachLink('test done');
  }
});
