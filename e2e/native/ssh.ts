// Only run by ssh.sh inside its disposable two-user network namespace.
// System OpenSSH connects both the desktop to its Hub and the Hub to the
// machine. The second Hub shares that Node and upgrades its own connection.
import assert from 'node:assert/strict';
import { appendFileSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { workspaceReport } from '../../backend/kernel/hublink/socket-client.ts';
import { sshTransport } from '../../backend/shared/proto/hublink/ssh.ts';
import { FORWARD_CAPABILITY, HUBLINK_API_VERSION, HUBLINK_PROTO_VERSION } from '../../backend/shared/proto/hublink/hello.ts';
import { openClientSession } from '../../backend/shared/proto/hublink/session.ts';
import { openHublinkChannel, sendHublinkRequest } from '../../backend/shared/proto/hublink/bridge.ts';
import { Instance } from '../harness/instance.ts';
import { generateX25519KeyPair } from '../harness/hublink.ts';
import { paths } from '../harness/paths.ts';
import { waitFor } from '../harness/wait.ts';
import { checkForward } from './forward.ts';
import { impaired, interrupt, reconnected } from './reconnect.ts';
import { sample, results } from './flows.ts';

assert.equal(process.platform, 'linux');
assert.equal(process.env.E2E_DIR, '/tmp/ssh-drill');
assert.equal(readFileSync('/tmp/ssh-fixture', 'utf8').trim(), 'isolated');
const key = readFileSync('/tmp/host.pub', 'utf8').trim();
const hub = await Instance.start({
  args: ['--offline'],
  settings: { 'gui.enabled': false },
  prepare(h) {
    const ssh = join(h.home, '.ssh');
    mkdirSync(ssh, { recursive: true, mode: 0o700 });
    copyFileSync('/tmp/config', join(ssh, 'config'));
    writeFileSync(join(ssh, 'known_hosts'), 'machine ' + key + '\n', { mode: 0o600 });
    appendFileSync(join(h.home, '.' + paths.slug + '-' + h.name, 'known_hosts'), 'machine ' + key + '\n', { mode: 0o600 });
    writeFileSync(join(h.bin, 'ssh'), '#!/bin/sh\nexec /usr/bin/ssh -F "$HOME/.ssh/config" "$@"\n', { mode: 0o700 });
  },
});
type Remote = { id: string; status: string; info?: { pid?: number }; transport?: string };
const ready = (owner: Instance, transport: string) =>
  waitFor(
    async () => {
      const list = await owner.api<Remote[]>('GET', '/api/machines');
      return list.find((m) => m.id !== 'local' && m.status === 'ready' && m.transport === transport);
    },
    { what: transport + ' ready', timeout: 60_000 },
  );
const lo = () => Number(readFileSync('/sys/class/net/lo/statistics/tx_bytes', 'utf8'));
const signal = AbortSignal.timeout(150000);
async function measure(owner: Instance, link: string, machine: string) {
  const relay = join(owner.bin, 'relay');
  writeFileSync(relay, '#!/bin/sh\nexport HOME=' + owner.home + '\nexec ' + paths.hub + ' "$@"\n', { mode: 0o700 });
  const keys = generateX25519KeyPair();
  const pair = await owner.pairDevice(Buffer.from(keys.publicKey).toString('hex'), 'native-drill');
  const start = performance.now();
  const open = async () => {
    const transport = sshTransport({ target: 'workspace', instance: owner.name, bin: relay, extraArgs: ['-F', '/tmp/config'] });
    return openClientSession(transport, {
      staticKeyPair: keys,
      serverStaticPubKey: Buffer.from(owner.pubkey, 'hex'),
      hello: {
        proto: { min: HUBLINK_PROTO_VERSION, max: HUBLINK_PROTO_VERSION },
        api: { min: HUBLINK_API_VERSION, max: HUBLINK_API_VERSION },
        build: 'probe',
        caps: [FORWARD_CAPABILITY],
      },
    }).catch((e) => {
      throw Error(String(e) + ' ' + transport.stderrTail().slice(-250));
    });
  };
  let session = await open();
  try {
    results[link + 'HandshakeMs'] = performance.now() - start;
    assert.equal(session.mode, 'normal');
    assert.equal(session.transportKind, 'ssh');
    if (impaired) {
      const resume = await interrupt(link, session, owner.hubId, '/home/machine', machine, signal);
      session.close('connection_lost');
      session = await open();
      await resume(session);
    }
    const host = owner.hubId + '.hub.localhost',
      origin = 'https://' + host;
    const headers: [string, string][] = [
      ['host', host],
      ['origin', origin],
    ];
    const report = (details = false) => workspaceReport(owner.socketPath, details);
    await sample(link, machine)(
      '/home/machine',
      (method, path, body, extra = []) =>
        sendHublinkRequest(session, { method, url: origin + path, headers: [...headers, ...extra], body, signal }),
      signal,
      (path, handlers) =>
        openHublinkChannel(
          session,
          { url: origin + path, headers: [...headers, ['upgrade', 'websocket'], ['connection', 'Upgrade']] },
          handlers,
        ),
      {
        pid: 0,
        report,
        nextReady: async () => {
          throw Error('not a restart test');
        },
      },
    );
    results[link + 'Forward'] = await checkForward(session, owner.hubId, pair.device.id, machine);
    if (process.argv.includes('--candidate')) {
      const { traffic, nodes } = await report(true);
      assert.equal(traffic.forward, 786504);
      assert.ok(nodes?.some((n) => n.traffic?.forward === traffic.forward));
      results[link + 'ForwardNodes'] = nodes;
    }
    await owner.revokeDevice(pair.device.id);
    await waitFor(async () => session.mux.closed, { what: 'SSH client revoked' });
  } finally {
    session.close('done');
  }
}
let second: Instance | undefined;
try {
  const before = lo();
  const start = performance.now();
  await hub.api('POST', '/api/machines', { target: '127.0.0.1', label: 'machine' });
  const first = await ready(hub, 'yamux');
  results.deployment = { loopbackBytes: lo() - before, ms: performance.now() - start };
  await measure(hub, 'ssh', first.id);
  const begin = performance.now();
  second = await hub.peer(paths.hub, { 'machines.transport': 'auto' });
  results.peerMs = performance.now() - begin;
  const fast = await ready(second, 'quic');
  assert.equal(fast.id, first.id);
  assert.ok(first.info?.pid);
  assert.equal(fast.info?.pid, first.info.pid);
  results.peerWithUpgradeMs = performance.now() - begin;
  // The baseline drains its previous SSH connection for two seconds and
  // may still have a subscribed terminal there. Measure QUIC after that
  // same interval on both builds, separately from the handoff latency.
  if (!process.argv.includes('--immediate')) await delay(2500, undefined, { signal });
  await measure(second, 'quic', fast.id);
  await second.stop();
  second = undefined;
  assert.equal((await ready(hub, 'yamux')).info?.pid, first.info.pid);
  const listing = await hub.api('GET', '/api/m/' + first.id + '/list?path=%2Fhome%2Fmachine');
  assert.ok(JSON.stringify(listing).includes('quic.bin'));
  results.nodePreserved = true;
  console.log(JSON.stringify({ ...results, reconnected }));
} catch (err) {
  console.error(hub.logs().split('\n').slice(-5).join('\n'));
  if (second) console.error(second.logs().split('\n').slice(-5).join('\n'));
  throw err;
} finally {
  await second?.stop();
  await hub.stop();
}
