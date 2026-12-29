// Hubs of one namespace on two hosts share a machine's node, as tmux
// clients share a server (docs/features/39-nodes.md): the second hub is a
// peer with a home of its own (harness/instance.ts) that reaches the same
// SSH machine (harness/sshd.ts; skipped without Docker), and a newer
// build's hub takes that node over without the other noticing (the upgrade
// path). One hub of a namespace runs on a host: a second in the same home
// does not start while the first runs.
//
// Migrated from plugins/machines/tests/nodes.spec.ts into the zero-Electron
// Bun headless-SSH suite (`make e2e-headless`), preserving 100% of assertions
// including two-version `hubNewer` / `newerVersion` takeover & upgrade checks.

import { describe, expect, test } from 'bun:test';
import type { Instance } from '../harness/instance.ts';
import { paths } from '../harness/paths.ts';
import { ALIAS, type SSHMachine } from '../harness/sshd.ts';
import { TermClient } from '../harness/term.ts';
import { waitFor } from '../harness/wait.ts';
import { dockerSkipReason, withInstance, withSshd } from './harness.ts';

/** The SSH machine of the hub, once ready. */
async function remote(inst: Instance): Promise<string> {
  const m = await waitFor(
    async () => {
      const x = (await inst.machines()).find((x) => x.id !== 'local');
      return x?.status === 'ready' ? x : null;
    },
    { what: 'the SSH machine to connect', timeout: 60_000 },
  );
  return m.id;
}

/** Machine m of the hub, as GET /api/machines lists it. */
const machineOf = async (inst: Instance, m: string) => (await inst.machines()).find((x) => x.id === m);

/** The namespace's node processes on the machine (not the `node dial`
 * pipes of the hubs' ssh sessions). */
async function nodes(sshd: SSHMachine, name: string): Promise<string[]> {
  return (await sshd.processes()).filter((l) => l.includes(`node --instance ${name}`) && !l.includes(' node dial '));
}

const noDocker = Boolean(dockerSkipReason());

describe('headless node sharing and two-version upgrade', () => {
  test.skipIf(noDocker)(
    'two hubs of a namespace on two hosts share a machine’s node: each sees the terminals of the other, and one leaving keeps the other',
    async () => {
      await withInstance({}, async (instance) => {
        await withSshd(instance, {}, async (sshd) => {
          await instance.api('POST', '/api/machines', { target: ALIAS, label: '' });
          const m = await remote(instance);
          const peer = await instance.peer();
          const term = new TermClient(instance, m);
          const other = new TermClient(peer, m);
          try {
            expect(await remote(peer)).toBe(m);
            expect(await nodes(sshd, instance.name)).toHaveLength(1);

            // A terminal started through the first hub runs for the peer.
            const rec = await term.call<{ address: string }>('terminal.run', {
              argv: ['/bin/sh', '-c', 'echo "shared-$((6*7))"; sleep 600'],
            });
            await other.waitScreen(rec.address, /shared-42/, 20_000);

            // The first hub gone, the peer keeps its session to the node.
            await instance.stopHub(false);
            await new Promise((r) => setTimeout(r, 2_000));
            expect((await machineOf(peer, m))?.status).toBe('ready');
            expect((await other.live()).map((t) => t.address)).toContain(rec.address);
            expect(await nodes(sshd, instance.name)).toHaveLength(1);
          } finally {
            term.close();
            other.close();
            await peer.stop();
          }
          // No hub left: the node ends after its idle time.
          await waitFor(async () => (await nodes(sshd, instance.name)).length === 0, { what: 'the node to end', timeout: 30_000 });
        });
      });
    },
    120_000,
  );

  test.skipIf(noDocker)(
    'a newer build takes the node over: the other hub moves to it and stays ready, its terminals with it',
    async () => {
      await withInstance({}, async (instance) => {
        await withSshd(instance, {}, async (sshd) => {
          await instance.api('POST', '/api/machines', { target: ALIAS, label: '' });
          const m = await remote(instance);
          const term = new TermClient(instance, m);
          // A program that keeps printing, read through the first hub before and
          // after the move.
          const rec = await term.call<{ address: string }>('terminal.run', {
            argv: ['/bin/sh', '-c', 'i=0; while :; do i=$((i+1)); echo "tick-$i"; sleep 0.2; done'],
          });
          await term.waitScreen(rec.address, /tick-\d+/, 20_000);
          expect(await nodes(sshd, instance.name)).toHaveLength(1);

          // The first hub's machine is watched while the newer hub starts.
          const seen = new Set<string>();
          let watching = true;
          const watch = (async () => {
            while (watching) {
              seen.add((await machineOf(instance, m))?.status ?? 'gone');
              await new Promise((r) => setTimeout(r, 50));
            }
          })();
          let newer: Instance | undefined;
          let other: TermClient | undefined;
          try {
            newer = await instance.peer(paths.hubNewer);
            other = new TermClient(newer, m);
            // The newer build's node serves the namespace, both hubs through it;
            // the old one ends once the first hub moved.
            const onNewer = async (i: Instance) => (await machineOf(i, m))?.info?.version === paths.newerVersion;
            const both = newer;
            await waitFor(
              async () => (await nodes(sshd, instance.name)).length === 1 && (await onNewer(instance)) && (await onNewer(both)),
              {
                what: 'the newer node alone to serve the namespace',
                timeout: 60_000,
              },
            );
            watching = false;
            await watch;
            expect([...seen]).toEqual(['ready']);

            // The program went on through the move. The hub's connection to the
            // terminal core moves with the node, so a call made just as the
            // machine moved may find it unavailable for a moment.
            const tick = async () => Math.max(0, ...[...(await term.screen(rec.address)).matchAll(/tick-(\d+)/g)].map((x) => Number(x[1])));
            const at = await waitFor(() => tick(), { what: 'the screen after the move', timeout: 20_000 });
            await waitFor(async () => (await tick()) > at, { what: 'the program to go on after the move', timeout: 20_000 });

            // Both hubs work through the new node.
            const next = await waitFor(
              () => term.call<{ address: string }>('terminal.run', { argv: ['/bin/sh', '-c', 'echo "after-$((6*7))"; sleep 600'] }),
              { what: 'a terminal started after the move', timeout: 20_000 },
            );
            await other.waitScreen(next.address, /after-42/, 20_000);
          } finally {
            watching = false;
            await watch;
            other?.close();
            term.close();
            await newer?.stop();
          }
        });
      });
    },
    120_000,
  );

  test.skipIf(noDocker)(
    'node upgrade leaves an explicitly stopped terminal core stopped',
    async () => {
      await withInstance({}, async (instance) => {
        await withSshd(instance, {}, async (sshd) => {
          await instance.api('POST', '/api/machines', {
            target: sshd.alias,
            label: '',
          });
          const id = await remote(instance);
          const route = `/api/m/${id}/hc`;
          const running = async (hub: Instance) => (await hub.api<{ running: boolean }>('GET', route)).running;
          await instance.api('POST', route + '/start');
          expect(await running(instance)).toBe(true);
          await instance.api('POST', route + '/stop');
          expect(await running(instance)).toBe(false);
          const newer = await instance.peer(paths.hubNewer);
          try {
            for (const hub of [newer, instance]) {
              await waitFor(async () => (await machineOf(hub, id))?.info?.version === paths.newerVersion, {
                what: 'the upgraded node without a terminal viewer',
                timeout: 60_000,
              });
              expect(await running(hub)).toBe(false);
            }
          } finally {
            await newer.stop();
          }
        });
      });
    },
    120_000,
  );

  test('one hub of a namespace runs on a host: a second in its home does not start until the first stopped', async () => {
    await withInstance({}, async (instance) => {
      await expect(instance.again()).rejects.toThrow(/the hub exited \(1\)[\s\S]*another hub of this namespace runs on this host/);
      await instance.stopHub();
      const again = await instance.again();
      try {
        expect((await again.machine()).status).toBe('ready');
      } finally {
        await again.stop();
      }
    });
  }, 90_000);
});
