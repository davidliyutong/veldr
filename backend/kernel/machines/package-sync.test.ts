import { test, expect } from 'bun:test';
import { digest, type Distribution } from '#shared/plugins/archive.ts';
import { encodeCatalog } from '#shared/plugins/machine.ts';
import { writeLine, type Reply } from '#shared/proto/agentproto/index.ts';
import { closeStream } from './transport/session.ts';
import { fakeAgent } from '../testing.ts';
import { SessionPackages } from './package-sync.ts';

function release(version: string) {
  const machine = Buffer.from('export const actions={read(){}}');
  const hub = Buffer.from('export function activate(){}');
  const entry: Distribution = {
    manifest: {
      format: 1,
      id: 'sample',
      version,
      engines: { host: '^1' },
      entrypoints: { hub: 'dist/hub.mjs', machine: 'dist/machine.mjs' },
      contributes: { actions: ['read'] },
      integrity: { hub: digest(hub), machine: digest(machine) },
    },
    digest: digest(Buffer.from(version)),
    modules: { machine, hub },
  };
  return { body: encodeCatalog('c'.repeat(64), [entry]), code: new Map([[entry.manifest.id, entry]]) };
}

test('a Node keeps its acknowledged release during a retry and a request can finish the sync before backoff expires', async () => {
  const node = { id: 'local', label: 'Desktop', pid: 12 };
  let reject = false;
  const { session } = fakeAgent({
    async serve(header, { reader, stream }) {
      try {
        await reader.exactly(header.params_length!);
        await writeLine(stream, (reject ? { ok: false, error: 'offline' } : { ok: true, plugin: [] }) satisfies Reply);
      } finally {
        reader.release();
        closeStream(stream);
      }
    },
  });
  const packages = new SessionPackages(session);
  try {
    const first = release('1.0.0'),
      next = release('2.0.0');
    packages.select(first, () => {});
    expect(packages.status(node)).toMatchObject({ status: 'syncing', installed: [] });
    await packages.ready('sample', first.code.get('sample')!.digest);
    reject = true;
    await new Promise<void>((resolve) => packages.select(next, () => resolve()));
    expect(packages.status(node)).toMatchObject({ status: 'retrying', installed: [{ version: '1.0.0' }] });
    reject = false;
    await packages.ready('sample', next.code.get('sample')!.digest);
    expect(packages.status(node)).toMatchObject({ status: 'synced', installed: [{ version: '2.0.0' }] });
  } finally {
    session.close();
  }
  expect(packages.status(node)).toEqual({ id: 'local', label: 'Desktop', status: 'offline' });
});
