// A real Main and sandboxed renderer in a disposable profile. Only the
// aggregate endpoint statistics are sent back over IPC.
import { readFileSync } from 'node:fs';
import { sha256File } from '../../backend/shared/host/checksum.ts';
import { cloudNetwork } from '../../backend/shared/cloud/http.ts';
import { connectWssTransport } from '../../backend/shared/proto/hublink-transports/wss.ts';
import { openClientSession } from '../../backend/shared/proto/hublink/session.ts';
import { sshTransport } from '../../backend/shared/proto/hublink/ssh.ts';
import { HUBLINK_API_VERSION, HUBLINK_PROTO_VERSION } from '../../backend/shared/proto/hublink/hello.ts';
import { CLIENT_HUBLINK_CAPS } from '../../desktop/src/hubs/types.ts';
import { DesktopRtc } from '../../desktop/src/hubs/rtc.ts';
import { RemoteWindowRouter } from '../../desktop/src/remoteRouter.ts';
import { APP_ORIGIN } from '../../desktop/src/origin.ts';
import { serveApp, serveRemoteHub } from '../../desktop/src/protocol.ts';
import { app, BrowserWindow, MessageChannelMain, ipcMain } from 'electron';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { HublinkStreamPort } from '../../backend/shared/proto/hublink/streamport.ts';
import { AUX_BYTES, AUX_CHUNK } from '../../backend/shared/proto/hublink/bridgewire.ts';

import { localProbe, workspaceReport, checkForward } from './electron-service.mjs';
import { batchedElectronPort } from '../../backend/shared/proto/hublink/bridge.ts';

const main = { calls: 0, bytes: 0, control: 0, controlBytes: 0 };
function count(stream, aux, length) {
  if ((stream.streamKind === 'channel' && aux === AUX_BYTES) || (['upload', 'download'].includes(stream.streamKind) && aux === AUX_CHUNK)) {
    main.calls++;
    main.bytes += length;
  } else {
    main.control++;
    main.controlBytes += length;
  }
}
const { listenRaw, postRaw } = HublinkStreamPort.prototype;
HublinkStreamPort.prototype.listenRaw = function (receive, closed) {
  return listenRaw.call(
    this,
    (aux, data) => {
      count(this, aux, data.byteLength);
      receive(aux, data);
    },
    closed,
  );
};
HublinkStreamPort.prototype.postRaw = function (aux, data) {
  count(this, aux, data.byteLength);
  return postRaw.call(this, aux, data);
};

async function windowProbe(link, home, signal, report, endpoint, remote) {
  const renderer = new BrowserWindow({
    show: false,
    webPreferences: {
      preload: join(__dirname, 'renderer.cjs'),
      partition: 'probe-' + link,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  const origin = remote ? endpoint.expectedOrigin : APP_ORIGIN;
  const assets = {
    assets: () => new Response('<meta charset="utf-8"><title>Transport test</title>', { headers: { 'content-type': 'text/html' } }),
  };
  const ses = renderer.webContents.session;
  if (remote) serveRemoteHub(ses, endpoint, origin, assets);
  else serveApp(ses, endpoint, assets);
  const finished = Promise.withResolvers();
  const answer = (event, r) => {
    if (event.sender !== renderer.webContents || r.error) finished.reject(Error(r.error || 'unknown renderer'));
    else finished.resolve(r);
  };
  const timeout = () => finished.reject(Error(link + ' renderer timed out'));
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
  ipcMain.once('result', answer);
  deadline.addEventListener('abort', timeout, { once: true });
  const { port1, port2 } = new MessageChannelMain();
  try {
    await renderer.loadURL(origin + '/');
    const before = (await report?.(true))?.traffic;
    const old = { ...main };
    const path = join(home, 'renderer-' + link + '.bin');
    await endpoint.connectChannel({ url: origin + '/api/v1/term', headers: [] }, port1);
    renderer.webContents.postMessage('attach', { path }, [port2]);
    const stats = await finished.promise;
    const client = Object.fromEntries(Object.keys(main).map((k) => [k, main[k] - old[k]]));
    assert.ok(stats.rawBatchesIn > 0 && stats.dataBytesIn > 262144);
    assert.equal(stats.fileBytes, (4 << 20) + 43);
    assert.equal(stats.sha256, await sha256File(path));
    assert.ok(client.control > 0, 'missing ordinary HTTP control callbacks on ' + link);
    if (!report) {
      // The frozen desktop relays both file bodies through JS. This is a
      // positive control for the same observer used by the candidate.
      assert.ok(client.calls > 0 && client.bytes >= stats.fileBytes * 2, JSON.stringify(client));
      console.log(JSON.stringify({ electron: process.versions.electron, link, main: client, renderer: stats }));
      return;
    }
    const { traffic, bindings, nodes, sessions } = await report(true);
    assert.ok(traffic.viewerInput > before.viewerInput);
    assert.ok(traffic.viewerOutput - before.viewerOutput > 262144);
    assert.ok(bindings > 0);
    assert.equal(traffic.uploads - before.uploads, stats.fileBytes);
    assert.equal(traffic.downloads - before.downloads, stats.fileBytes);
    assert.equal(client.calls, 0);
    assert.equal(client.bytes, 0);
    for (const key of ['workspaceChunkBytes', 'workspaceBinaryBytes', 'workspaceChunks', 'workspaceBinary']) assert.equal(traffic[key], 0);
    assert.ok(nodes.some((n) => n.traffic?.uploads >= stats.fileBytes && n.traffic?.terminalBytes > 0));
    for (const { traffic: machine } of nodes) {
      assert.equal(machine.extensionChunks, 0);
      assert.equal(machine.extensionBytes, 0);
    }
    console.log(
      JSON.stringify({ electron: process.versions.electron, link, main: client, renderer: stats, traffic, bindings, nodes, sessions }),
    );
  } finally {
    ipcMain.removeListener('result', answer);
    deadline.removeEventListener('abort', timeout);
    port1.close();
    ses.protocol.unhandle('https');
    renderer.destroy();
  }
}

async function measuredForward(session, hub, device) {
  const stats = { calls: 0, bytes: 0, handoffs: 0 };
  const count = (bytes) => {
    stats.calls++;
    stats.bytes += bytes.length;
  };
  const result = await checkForward(
    {
      openStream(opts) {
        const stream = session.openStream(opts);
        const send = stream.send.bind(stream),
          listen = stream.onMessage.bind(stream);
        stream.send = (data, ...args) => {
          count(data);
          return send(data, ...args);
        };
        stream.onMessage = (fn) =>
          listen((bytes, ...args) => {
            count(bytes);
            return fn(bytes, ...args);
          });
        const handoff = stream.takeNativeSpliceHandle?.bind(stream);
        if (handoff)
          stream.takeNativeSpliceHandle = async () => {
            const handle = await handoff();
            if (handle) stats.handoffs++;
            return handle;
          };
        return stream;
      },
    },
    hub,
    device,
  );
  if (workspaceReport) assert.deepEqual(stats, { calls: 0, bytes: 0, handoffs: 1 });
  else assert.equal(stats.bytes, result.sent + result.received);
  return { ...result, main: stats };
}

async function run() {
  const core = process.env.PROBE_CORE;
  assert.ok(core && process.env.HOME?.includes('hie-electron-'));
  const data = JSON.parse(readFileSync(0, 'utf8'));
  const { home, ready, publicKey, privateKey, url, cookie, accountId, deviceId } = data;
  assert.ok(home.startsWith('/tmp/hie-app-') && new URL(url).hostname === '127.0.0.1');
  app.on('window-all-closed', () => {});
  app.dock?.hide();
  await app.whenReady();
  await localProbe(core, windowProbe);
  const opts = {
    staticKeyPair: { publicKey: Buffer.from(publicKey, 'base64url'), privateKey: Buffer.from(privateKey, 'base64url') },
    serverStaticPubKey: Buffer.from(ready.pubkey, 'hex'),
    hello: {
      proto: { min: HUBLINK_PROTO_VERSION, max: HUBLINK_PROTO_VERSION },
      api: { min: HUBLINK_API_VERSION, max: HUBLINK_API_VERSION },
      caps: CLIENT_HUBLINK_CAPS,
      build: 'probe',
    },
  };
  const signal = AbortSignal.timeout(60000);
  const report = workspaceReport && ((details) => workspaceReport(ready.socket, details));
  const dial = async (link, session) => {
    try {
      assert.equal(session.mode, 'normal');
      assert.equal(session.transportKind, link);
      const router = new RemoteWindowRouter({
        hubId: ready.hubId,
        remote: { snapshot: () => ({ state: 'connected', session }) },
        portOf: batchedElectronPort,
      });
      const before = (await report?.(true))?.traffic;
      await windowProbe(link, home, signal, report, router, true);
      const f = await measuredForward(session, ready.hubId, deviceId);
      if (report) {
        const { traffic, nodes } = await report(true);
        assert.equal(traffic.forward - before.forward, f.sent + f.received);
        assert.ok(nodes.some((node) => node.traffic?.forward === traffic.forward));
      }
      console.log(JSON.stringify({ link, forward: f }));
    } finally {
      session.close('done');
    }
  };
  await dial(
    'wss',
    await openClientSession(
      await connectWssTransport({
        url: ready.wss.url,
        tls: { mode: 'pinned', pinnedSpkiSha256: ready.wss.spkiPin },
      }),
      opts,
    ),
  );
  if (data.ssh) await dial('ssh', await openClientSession(sshTransport(data.ssh), opts));
  const rtc = new DesktopRtc();
  try {
    const { http, createWs } = cloudNetwork({
      fetch: (input, init) => {
        const headers = new Headers(init.headers);
        if (new URL(input).origin !== url) throw Error('unexpected cloud origin');
        if (!headers.has('authorization')) headers.set('cookie', cookie);
        return fetch(input, { ...init, headers, redirect: 'error' });
      },
    });
    await dial('rtc', await rtc.dialSession(http, createWs, { url, user: { id: accountId } }, ready.hubId, deviceId, opts, signal));
  } finally {
    await rtc.shutdown();
  }
}
run().then(
  () => process.stdout.write(JSON.stringify({ complete: true }) + '\n', () => app.exit(0)),
  (e) => {
    console.error(e);
    app.exit(1);
  },
);
