// Supply a real desktop pairing and the isolated cloud session through a
// private pipe. No test secrets in arguments, process logs or on disk.
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { shQuote, type SshTransportOptions } from '../../backend/shared/proto/hublink/ssh.ts';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { buildPairingPopMessage } from '../../backend/shared/cloud/pairing.ts';
import { parseQrPairingPayload } from '../../backend/shared/cloud/clientPair.ts';
import { generateX25519KeyPair } from '../../backend/shared/proto/hublink/crypto.ts';
import { runRemote } from './remote.ts';
import { smokeEnvironment } from '../../backend/scripts/desktop-smoke.ts';
import { env as brandEnv } from '../../backend/shared/lib/brand.ts';
import { waitForLocal } from './workspace.ts';

const [engine, root] = process.argv.slice(2);
assert.ok(engine && root?.startsWith('/tmp/hie-electron-') && process.env.PROBE_CORE);
const executable = resolve(process.env.PROBE_CORE);
const home = mkdtempSync('/tmp/hie-app-');
try {
  let ssh: SshTransportOptions | undefined;
  if (process.argv.includes('--ssh')) {
    assert.equal(process.platform, 'linux');
    assert.equal(readFileSync('/tmp/ssh-fixture', 'utf8').trim(), 'isolated');
    const bin = join(home, 'relay');
    writeFileSync(bin, '#!/bin/sh\nexport HOME=' + shQuote(home) + '\nexec ' + shQuote(executable) + ' "$@"\n', { mode: 0o700 });
    ssh = { target: 'workspace', instance: 'dev', bin, extraArgs: ['-F', '/tmp/config'] };
  }
  await runRemote(
    executable,
    home,
    () => async (_, http, signal) => {
      await waitForLocal(http, signal);
    },
    async ({ json, ...fixture }) => {
      const created = (await json('/api/remote/cloud/pair', { deviceClass: 'desktop' })) as { qrText: string };
      const qr = parseQrPairingPayload(created.qrText);
      const keys = generateX25519KeyPair();
      const devicePubkey = Buffer.from(keys.publicKey).toString('base64url');
      const proof = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const pop = buildPairingPopMessage({ ...qr, devicePubkey });
      const response = await fetch(fixture.url + '/v1/pairing/sessions/' + encodeURIComponent(qr.sessionId) + '/claim', {
        method: 'POST',
        headers: { cookie: fixture.cookie, 'content-type': 'application/json' },
        redirect: 'error',
        body: JSON.stringify({
          credential: qr.credential,
          deviceName: 'Probe',
          deviceClass: 'desktop',
          devicePubkey,
          signingPubkey: proof.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
          signingAlg: 'ES256',
          popSignature: sign('sha256', Buffer.from(pop), { key: proof.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url'),
        }),
      });
      assert.ok(response.ok, 'desktop claim: ' + response.status);
      await response.json();
      const path = '/api/remote/cloud/pair/' + encodeURIComponent(qr.sessionId);
      assert.equal(((await json(path)) as { status: string }).status, 'claimed');
      const receipt = (await json(path + '/confirm', { deviceClass: 'desktop', expectedDevicePubkey: devicePubkey })) as {
        session: { confirmedDeviceId: string };
      };
      const data = JSON.stringify({
        ...fixture,
        ssh,
        deviceId: receipt.session.confirmedDeviceId,
        publicKey: devicePubkey,
        privateKey: Buffer.from(keys.privateKey).toString('base64url'),
      });
      const args = [engine, '--user-data-dir=' + root + '/profile', '--disable-background-networking', root + '/main.cjs', '--replace'];
      if (process.platform === 'linux' && process.env.E2E_ELECTRON_NO_SANDBOX === '1') args.splice(1, 0, '--no-sandbox');
      const env = { ...process.env };
      if (env.PROBE_DESKTOP_ADDON) {
        await smokeEnvironment(executable, join(root, 'machine'));
        env[brandEnv('NATIVE_ADDON')] = env.PROBE_DESKTOP_ADDON;
      }
      const proc = Bun.spawn(args, { env, stdin: new Blob([data]), stdout: 'pipe', stderr: 'inherit', timeout: 105_000 });
      const [code, output] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
      process.stdout.write(output);
      assert.equal(code, 0, 'electron probe failed');
      const rows = output
        .trim()
        .split('\n')
        .filter((line) => line.startsWith('{'))
        .map((line) => JSON.parse(line));
      assert.equal(rows.at(-1)?.complete, true, 'electron quit before finishing the probes');
      assert.deepEqual(
        rows.filter((row) => row.renderer).map((row) => row.link),
        ['stdio', 'wss', ...(ssh ? ['ssh'] : []), 'rtc'],
      );
    },
  );
} finally {
  rmSync(home, { recursive: true, force: true });
}
