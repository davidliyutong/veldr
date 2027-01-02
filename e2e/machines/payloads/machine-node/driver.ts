// Drives the packaged machine side on a machine of the matrix as a hub
// does over ssh: `node dial` of the machine executable (MACHINE_EXE: the
// platform's compiled executable), a yamux session over its standard
// input and output, the agent protocol on it. It checks that the node
// starts its own core even for a hub with a legacy preference, that a
// terminal runs and a file is written and read back, and that links are
// refused where they must be: by
// the system calls the machine side makes (openat2's RESOLVE_NO_SYMLINKS,
// falling back on old kernels; O_NOFOLLOW; renameat2 without replacing)
// and by the files feature (a path through a link into the data directory
// refused, a link removed rather than followed). run.sh gives the driver an isolated runtime and native addon.
import { execFileSync } from 'node:child_process';
import { constants, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ChunkWriter, Op, readLine, type Reply } from '../../../../backend/shared/proto/agentproto/index.ts';
import { closeStream } from '../../../../backend/shared/proto/yamux.ts';
import { call } from '../../../../backend/kernel/agent.ts';
import { digest, readPackage } from '../../../../backend/shared/plugins/archive.ts';
import { encodeCatalog } from '../../../../backend/shared/plugins/machine.ts';
import { filesProtocol } from '../../../../plugins/files/protocol.ts';
import { machineOf } from '../../../../backend/machine/testing.ts';
import { linkGuard, openNoLinks, renameNoReplace } from '../../../../backend/machine/sys/fs.ts';
import { peerCred, socketFd } from '../../../../backend/machine/sys/proc.ts';
import { withoutForeignRuntimeVars } from '../../../../backend/shared/lib/bunenv.ts';
import { dataDir } from '../../../../backend/shared/lib/brand.ts';
import { dial, freshInstance, installLegacy, openCore, transition, waitForText } from './transition.ts';

if (process.argv[2] === '--transition') {
  if (process.argv.length !== 4) throw new Error('Expected --transition MACHINE_EXECUTABLE');
  await transition(process.argv[3]!);
  process.exit(0);
}

const home = process.env.HOME!;
const instance = freshInstance();
let failed = 0;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${what}`);
  if (!ok) failed++;
};
const step = async (what: string, f: () => Promise<void> | void) => {
  try {
    await f();
  } catch (e) {
    check(false, `${what}: ${(e as Error).stack ?? e}`);
  }
};

const exe = process.env.MACHINE_EXE;
if (!exe) throw new Error('MACHINE_EXE names the machine build (run.sh)');
const machine = (args: string[]) => [exe, ...args];
// What the deployment's command line leaves out (ssh.ts): nothing that
// makes the executable run other code, BUN_BE_BUN this driver runs with
// among it.
const env = withoutForeignRuntimeVars({ ...process.env, HOME: home });

const session = dial(exe, instance, env, 'matrix-driver');
const m = machineOf(session);

await step('hello', async () => {
  const rep = await session.request({ op: Op.Hello }, { timeoutMs: 60_000 });
  check(rep.ok && rep.info?.home === home && rep.info?.os === 'linux', `node answers: ${JSON.stringify(rep.info)}`);
  console.log(`INFO the machine build: ${exe}`);
});

await step('select the packaged file service', async () => {
  const zip = join(home, 'files.zip');
  execFileSync(exe, ['plugin', 'export', filesProtocol.id, '--out', zip], { env, cwd: home });
  const files = await readPackage(readFileSync(zip));
  const body = encodeCatalog(digest(Buffer.from(instance)), [files]);
  session.packages.select({ body, code: new Map([[filesProtocol.id, files]]) }, console.error);
  await session.packages.ready(filesProtocol.id, files.digest);
});

await step('a terminal of its terminal core', async () => {
  const { digest, holder } = await installLegacy(session);
  const started = await session.request({ op: Op.HC, action: 'start', core: 'herdr-core', digest }, { timeoutMs: 60_000 });
  check(
    started.hc?.running && started.hc.kind === 'internal' && started.hc.pty_holder?.digest === holder,
    'a legacy preference starts the verified internal holder on a fresh node',
  );
  const hc = await openCore(session);
  const t = await hc.call<{ address: string }>('terminal.run', {
    argv: ['/bin/sh', '-c', 'echo "matrix-$((6*7))"; sleep 30'],
    cwd: home,
    size: { cols: 80, rows: 24 },
  });
  await waitForText(hc, t.address, 'matrix-42');
  console.log('PASS a terminal runs a command');
  hc.close();
});

await step('a file written and read back', async () => {
  const body = Buffer.from('written on the machine\n'.repeat(1000));
  const { conn } = await session.open({ op: Op.FsWrite, path: '~/mx/a.txt', mkdirs: true });
  const cw = new ChunkWriter(conn.stream);
  await cw.write(body);
  await cw.finish();
  const rep = await readLine<Reply>(conn.reader);
  closeStream(conn.stream);
  check(rep.ok && rep.stat?.size === body.length, `fs.write (${rep.error ?? 'ok'})`);
  const read = await session.open({ op: Op.FsRead, path: '~/mx/a.txt' });
  const parts: Buffer[] = [];
  for (let b = await read.conn.reader.chunk(); b; b = await read.conn.reader.chunk()) parts.push(b);
  check(Buffer.concat(parts).equals(body), 'fs.read gives the bytes back');
  const st = await call(m, filesProtocol, 'stat', { paths: ['~/mx/a.txt', '~/mx/missing'] });
  check(st[0].exists && st[0].size === body.length && !st[1].exists, 'files.stat');
});

await step('links refused', async () => {
  const real = join(home, 'real');
  mkdirSync(real);
  writeFileSync(join(real, 'f'), 'target');
  symlinkSync(real, join(home, 'link'));
  symlinkSync(join(real, 'f'), join(home, 'flink'));
  // The system calls, on this kernel.
  let code = '';
  try {
    openNoLinks(join(home, 'link', 'f'), constants.O_RDONLY);
  } catch (e) {
    code = (e as NodeJS.ErrnoException).code ?? '';
  }
  if (linkGuard.refusedEverywhere) check(code === 'ELOOP', `openat2 RESOLVE_NO_SYMLINKS refuses a link on the path (${code || 'opened'})`);
  else
    console.log(
      `INFO openat2 is not there (kernel ${readFileSync('/proc/sys/kernel/osrelease', 'utf8').trim()}): only the last name is refused`,
    );
  code = '';
  try {
    openNoLinks(join(home, 'flink'), constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (e) {
    code = (e as NodeJS.ErrnoException).code ?? '';
  }
  check(code === 'ELOOP', `a link as the last name is refused (${code || 'opened'})`);
  writeFileSync(join(home, 'x'), 'x');
  writeFileSync(join(home, 'y'), 'y');
  code = '';
  try {
    renameNoReplace(join(home, 'x'), join(home, 'y'));
  } catch (e) {
    code = (e as NodeJS.ErrnoException).code ?? '';
  }
  check(code === 'EEXIST' && readFileSync(join(home, 'y'), 'utf8') === 'y', `a rename does not replace (${code || 'replaced'})`);
  // The files feature: into the data directory through a link, refused;
  // a link removed, its target kept.
  symlinkSync(join(home, dataDir(instance)), join(home, 'dlink'));
  const refused = await call(m, filesProtocol, 'mkdir', { path: '~/dlink/planted' }).then(
    () => 'made',
    (e: { code?: string }) => e.code ?? 'failed',
  );
  check(refused === 'refused', `a path through a link into the data directory is refused (${refused})`);
  await call(m, filesProtocol, 'remove', { paths: ['~/link'] });
  check(!existsSync(join(home, 'link')) && readFileSync(join(real, 'f'), 'utf8') === 'target', 'a link is removed, not followed');
});

await step('peer credentials', async () => {
  const { createServer, connect } = await import('node:net');
  const p = join(home, 'p.sock');
  const got = await new Promise<{ pid: number; uid: number }>((res, rej) => {
    const srv = createServer((s) => {
      try {
        res(peerCred(socketFd(s)));
      } catch (e) {
        rej(e);
      }
      s.destroy();
      srv.close();
    });
    srv.listen(p, () => connect(p).on('error', () => {}));
  });
  check(got.uid === process.getuid!() && got.pid === process.pid, `SO_PEERCRED uid ${got.uid} pid ${got.pid}`);
});

// The node and its terminal core end through the instance's own command.
session.close();
const stop = Bun.spawnSync(machine(['node', 'stop', '--instance', instance, '--terminal-core']), { env });
if (stop.exitCode !== 0) process.stderr.write(stop.stderr);
check(stop.exitCode === 0, `node stop --terminal-core: ${stop.stdout.toString().trim().replaceAll('\n', '; ')}`);

console.log(failed ? `${failed} FAILED` : 'ALL PASS');
process.exit(failed ? 1 : 0);
