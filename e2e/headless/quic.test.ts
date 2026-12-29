// An SSH machine's session moved to QUIC (machines.transport): with `auto`
// the hub upgrades the ready yamux session over UDP to the container using
// in-process Rust QUIC (`native.node`) on both sides (zero separate `-quic`
// helper subprocesses); with the default, `yamux`, nothing is tried. The
// upgrade needs the container's own address to be reachable over UDP, which
// Docker gives on Linux only (Docker Desktop's containers are behind a VM):
// skipped elsewhere.
//
// Migrated from e2e/tests/quic.spec.ts into `make e2e-headless`.

import { describe, expect, test } from 'bun:test';
import type { Instance } from '../harness/instance.ts';
import { ALIAS, type SSHMachine } from '../harness/sshd.ts';
import { waitFor } from '../harness/wait.ts';
import { dockerSkipReason, withInstance, withSshd } from './harness.ts';

/** The SSH machine of the hub once it is ready, with its transport. */
async function ready(inst: Instance, timeout = 60_000) {
  return waitFor(
    async () => {
      const m = (await inst.machines()).find((x) => x.id !== 'local');
      return m?.status === 'ready' ? (m as typeof m & { transport?: string }) : null;
    },
    { what: 'the SSH machine ready', timeout },
  );
}

const helpers = async (sshd: SSHMachine) => (await sshd.processes()).filter((p) => /-quic( |$)/.test(p));
const noDocker = Boolean(dockerSkipReason());

describe('headless SSH QUIC transport', () => {
  test.skipIf(noDocker || process.platform !== 'linux')(
    'a ready SSH machine moves to QUIC and keeps serving',
    async () => {
      await withInstance({ settings: { 'machines.transport': 'auto' } }, async (instance) => {
        await withSshd(instance, {}, async (sshd) => {
          await instance.api('POST', '/api/machines', { target: ALIAS, label: '' });
          const m = await waitFor(
            async () => {
              const x = await ready(instance);
              return x.transport === 'quic' ? x : null;
            },
            { what: 'the machine on QUIC', timeout: 30_000 },
          );
          // QUIC runs in-process inside the node (`native.node`); no separate `-quic` helper runs.
          expect(await helpers(sshd)).toEqual([]);
          // Requests go over QUIC: the machine's files.
          const list = await instance.api('GET', `/api/m/${m.id}/list?path=${encodeURIComponent('/etc')}`);
          expect(JSON.stringify(list)).toContain('"hostname"');
        });
      });
    },
    120_000,
  );

  test.skipIf(noDocker)(
    'by default the session stays on yamux and no QUIC helper runs on the machine',
    async () => {
      await withInstance({}, async (instance) => {
        await withSshd(instance, {}, async (sshd) => {
          await instance.api('POST', '/api/machines', { target: ALIAS, label: '' });
          const m = await ready(instance);
          expect(m.transport).toBe('yamux');
          // Long enough for an upgrade the hub would start once the machine is ready.
          await new Promise((r) => setTimeout(r, 3_000));
          expect((await ready(instance)).transport).toBe('yamux');
          expect(await helpers(sshd)).toEqual([]);
        });
      });
    },
    120_000,
  );
});
