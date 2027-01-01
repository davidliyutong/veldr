import { expect, test } from 'bun:test';
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { publicBytes } from './signing.ts';
import { assertFresh, authenticateRegistry, keyId, registryMessage, revoked, rootMessage, verifyRoots, type Root } from './trust.ts';

const makeKey = () => generateKeyPairSync('ed25519').privateKey;
const pub = (key: KeyObject) => publicBytes(key).toString('base64');
const envelope = (signed: Root, ...keys: KeyObject[]) => ({
  signed,
  signatures: keys.map((k) => ({ key: pub(k), signature: sign(null, rootMessage(signed), k).toString('base64') })),
});
const a = makeKey(),
  b = makeKey(),
  c = makeKey(),
  release = makeKey();
const first: Root = {
  type: 'plugin-root',
  version: 1,
  keys: [pub(a), pub(b)],
  threshold: 2,
  release: pub(release),
  expires: '2021-01-01T00:00:00Z',
  revokedKeys: [],
  revokedDigests: [],
};
const anchor = envelope(first, a, b);
const second: Root = { ...first, version: 2, expires: '2099-01-01T00:00:00Z', keys: [pub(b), pub(c)] };

test('successive roots require distinct old and new quorums, including through an expired intermediate', async () => {
  const trusted = await verifyRoots([anchor]);
  expect(() => assertFresh(trusted)).toThrow('expired');
  for (const next of [
    envelope(second, b, c),
    envelope(second, a, b),
    envelope(second, b, b, c),
    envelope(second, a, c, release),
    envelope({ ...second, version: 3 }, a, b, c),
    { ...envelope(second, a, b, c), signed: { ...second, release: pub(c) } },
  ])
    await expect(verifyRoots([anchor, next], trusted)).rejects.toThrow();
  const rotated = await verifyRoots([anchor, envelope(second, a, b, c)], trusted);
  assertFresh(rotated);
  await expect(verifyRoots([anchor], rotated)).rejects.toThrow('rollback');
  await expect(verifyRoots([anchor, envelope({ ...second, threshold: 1 }, a, b, c)], rotated)).rejects.toThrow('fork');
});
test('revocations cannot be erased by a later root and a revoked version cannot be repacked', async () => {
  const id = await keyId(first.release);
  const zip = 'a'.repeat(64);
  const replacement = { ...second, release: pub(makeKey()), revokedKeys: [id], revokedDigests: [zip], revokedVersions: ['sample@1.0.0'] };
  const chain = [anchor, envelope(replacement, a, b, c)];
  const trust = await verifyRoots(chain);
  expect(revoked(trust, { digest: zip })).toBe(true);
  expect(revoked(trust, { digest: 'b'.repeat(64), id: 'sample', version: '1.0.0' })).toBe(true);
  expect(revoked(trust, { digest: 'c'.repeat(64), signer: id })).toBe(true);
  for (const change of [{ revokedKeys: [] }, { revokedDigests: [] }, { revokedVersions: [] }, { release: first.release }]) {
    await expect(verifyRoots([...chain, envelope({ ...replacement, version: 3, ...change }, b, c)], trust)).rejects.toThrow();
  }
});
test('registry signatures are tied to a root epoch and only authorize the designated publisher', async () => {
  const trust = await verifyRoots([anchor, envelope(second, a, b, c)]);
  const issued = Math.floor(Date.now() / 1000);
  const index = { schemaVersion: 2, rootVersion: 2, version: 1, issued, expires: issued + 3600, plugins: [] };
  for (const fields of [
    { rootVersion: 1 },
    { issued: issued + 900 },
    { expires: issued + 365 * 86400 },
    {
      plugins: [
        {
          id: 'demo',
          version: '1.0.0',
          engines: { host: '^1' },
          entries: ['hub'],
          size: 5,
          url: 'https://github.com/test/demo/releases/download/v1/demo.zip',
          signer: 'f'.repeat(64),
          digest: 'a'.repeat(64),
        },
      ],
    },
  ]) {
    const bytes = Buffer.from(JSON.stringify({ ...index, ...fields }));
    await expect(authenticateRegistry(bytes, sign(null, registryMessage(bytes), release), trust)).rejects.toThrow();
  }
  const bytes = Buffer.from(JSON.stringify(index));
  await expect(authenticateRegistry(bytes, sign(null, registryMessage(bytes), a), trust)).rejects.toThrow();
  const fresh = await authenticateRegistry(bytes, sign(null, registryMessage(bytes), release), trust, {
    rootVersion: 1,
    version: Number.MAX_SAFE_INTEGER,
    digest: 'b'.repeat(64),
  });
  expect(fresh.checkpoint.version).toBe(1);
});
