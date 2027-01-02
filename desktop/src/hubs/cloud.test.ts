import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { generateX25519KeyPair } from '../../../backend/shared/proto/hublink/index';
import { RemoteHubManager } from './connections';
import { CloudStore, cloudRouteId } from './cloudStore';
import type { RemoteHubManagerOptions } from './types';

const account = {
  url: 'https://cloud.example.test/prefix',
  user: { id: 'alice', username: 'Alice', email: null, displayName: null },
  token: 'client-secret',
  savedAt: 1,
};

async function fixture(overrides: Partial<RemoteHubManagerOptions>, run: (manager: RemoteHubManager, dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'desktop-cloud-'));
  const values = new Map<string, string>();
  const opts: RemoteHubManagerOptions = {
    userDataDir: dir,
    appVersion: 'test',
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (value) => {
        const ref = String(values.size + 1);
        values.set(ref, value);
        return Buffer.from(ref);
      },
      decryptString: (ref) => values.get(ref.toString())!,
    },
    ...overrides,
  };
  const manager = new RemoteHubManager(opts);
  try {
    new CloudStore(opts).save('account', account);
    await manager.start();
    await run(manager, dir);
  } finally {
    manager.dispose();
    await rm(dir, { recursive: true, force: true });
  }
}

test('a directory cannot recycle a dismissed approval, change a key or return a different receipt', async () => {
  const hubId = 'lab';
  const id = cloudRouteId(account, hubId);
  const hubPubkey = Buffer.from(generateX25519KeyPair().publicKey).toString('base64url');
  const hub = { hubId, hubPubkey, name: 'Lab', online: true, published: true, endpoints: [] };
  const session = {
    id: 'reused',
    directoryWindow: 'win',
    accountId: account.user.id,
    hubId,
    hubPubkey,
    challenge: 'challenge',
    expiresAt: Date.now() + 300000,
  };
  let deviceKey = '';
  const calls: string[] = [];
  const network: RemoteHubManagerOptions['cloudNetwork'] = {
    fetch: async (url, init) => {
      assert.ok(url.startsWith(account.url + '/v1/'));
      assert.equal(init?.redirect, 'error');
      assert.equal(new Headers(init.headers).get('authorization'), 'Bearer ' + account.token);
      const path = url.slice(account.url.length);
      calls.push(init.method + ' ' + path);
      if (path === '/v1/directory/hubs') return Response.json({ hubs: [hub] });
      if (path === '/v1/pairing/sessions')
        return Response.json({
          qrPayload: { ...session, v: 1, sessionId: session.id, credential: 'one-time' },
          session: { ...session, status: 'open' },
        });
      if (path.endsWith('/claim')) {
        deviceKey = JSON.parse(String(init.body)).devicePubkey;
        return Response.json({ session: { ...session, status: 'claimed' } });
      }
      if (init.method === 'DELETE') return Response.json({ ok: true });
      return Response.json({
        session: {
          ...session,
          challenge: 'swapped',
          status: 'confirmed',
          confirmedDeviceId: 'dev',
          claimedDevicePubkey: deviceKey,
          claimedDeviceClass: 'desktop',
          claimedPushPubkey: null,
          claimedPopVerified: true,
        },
      });
    },
  };
  await fixture({ cloudNetwork: network }, async (manager, dir) => {
    const request = { action: 'pair', id, hubId, hubPubkey } as const;
    assert.deepEqual(await manager.cloudCommand({ ...request, id: 'wrong' }), { phase: 'error', error: 'cloud_account_mismatch' });
    assert.deepEqual(await manager.cloudCommand({ ...request, hubPubkey: 'A'.repeat(43) }), { phase: 'error', error: 'key_mismatch' });
    const first = await manager.cloudCommand(request);
    assert.equal(first.phase, 'verify');
    await manager.cloudCommand({ action: 'cancel', attemptId: first.attemptId });
    const next = await manager.cloudCommand(request);
    assert.equal(next.phase, 'verify');
    assert.notEqual(first.fingerprint, next.fingerprint);
    assert.deepEqual(await manager.cloudCommand({ action: 'confirm', attemptId: first.attemptId }), {
      phase: 'error',
      error: 'pairing_expired',
    });
    assert.equal(calls.includes('GET /v1/pairing/sessions/reused'), false);
    assert.deepEqual(await manager.cloudCommand({ action: 'confirm', attemptId: next.attemptId }), {
      phase: 'error',
      error: 'pairing_changed',
    });
    assert.deepEqual(
      (await readdir(dir)).filter((file) => file.startsWith('cloud-')),
      ['cloud-account.bin'],
    );
    assert.equal(manager.store.list().length, 0);
  });
});

test('the built-in publisher cannot enroll with a different signed-in account or service', async () => {
  for (const mismatch of [
    { user: { id: 'another' }, url: account.url },
    { user: account.user, url: 'https://cloud.example.test/other' },
  ]) {
    let requests = 0;
    await fixture(
      {
        localHub: async () => Response.json({ cloud: { signedIn: true, ...mismatch } }),
        cloudNetwork: {
          fetch: async () => {
            requests++;
            return Response.json({});
          },
        },
      },
      async (manager) => {
        assert.deepEqual(await manager.cloudCommand({ action: 'bind' }), { phase: 'error', error: 'cloud_account_mismatch' });
        assert.equal(requests, 0);
      },
    );
  }
});

test('a rejected enrollment expires the interactive session without signing the Hub out', async () => {
  const calls: string[] = [];
  await fixture(
    {
      localHub: async (path) => {
        calls.push(path);
        return Response.json({
          headless: false,
          hubId: 'local',
          name: 'Hub',
          pubkey: '11'.repeat(32),
          cloud: { signedIn: false, url: account.url },
        });
      },
      cloudNetwork: { fetch: async () => Response.json({ error: 'expired' }, { status: 401 }) },
    },
    async (manager) => {
      assert.deepEqual(await manager.cloudCommand({ action: 'bind' }), { phase: 'error', error: 'cloud_auth_expired' });
      assert.deepEqual(await manager.cloudCommand({ action: 'status' }), { phase: 'signedOut', url: account.url });
      assert.deepEqual(calls, ['/api/remote']);
    },
  );
});

test('a refused enrollment says why and keeps the sign-in', async () => {
  for (const [status, code, error] of [
    [404, 'not_found', 'cloud_outdated'],
    [409, 'hub_changed', 'cloud_publish_failed'],
    [500, 'internal', 'cloud_publish_failed'],
    [0, '', 'cloud_unreachable'],
  ] as const) {
    await fixture(
      {
        localHub: async () =>
          Response.json({
            headless: false,
            hubId: 'local',
            name: 'Hub',
            pubkey: '11'.repeat(32),
            cloud: { signedIn: false, url: account.url },
          }),
        cloudNetwork: {
          fetch: async () => {
            if (!status) throw new TypeError('fetch failed');
            return Response.json({ error: code }, { status });
          },
        },
      },
      async (manager) => {
        assert.deepEqual(await manager.cloudCommand({ action: 'bind' }), { phase: 'error', error });
        assert.equal((await manager.cloudCommand({ action: 'status' })).phase, 'signedIn');
      },
    );
  }
});

test('an expired Cloud account session can be renewed and never reopens a different account route', async () => {
  await fixture({ cloudNetwork: { fetch: async () => Response.json({ error: 'expired' }, { status: 401 }) } }, async (manager, dir) => {
    assert.deepEqual(await manager.cloudCommand({ action: 'directory' }), { phase: 'error', error: 'cloud_auth_expired' });
    assert.deepEqual(await manager.cloudCommand({ action: 'status' }), { phase: 'signedOut', url: account.url });
    assert.deepEqual(
      (await readdir(dir)).filter((file) => file.startsWith('cloud-')),
      [],
    );
    assert.notEqual(cloudRouteId(account, 'lab'), cloudRouteId({ ...account, user: { ...account.user, id: 'other' } }, 'lab'));
    assert.notEqual(cloudRouteId(account, 'lab'), cloudRouteId({ ...account, url: account.url + '/other' }, 'lab'));
  });
});
