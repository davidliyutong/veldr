import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { join } from 'node:path';
import * as chat from '../../../../backend/shared/proto/chatproto/index.ts';
import { extendedDescribe } from '../../../../backend/shared/testdata/extended.ts';
import { tempDir } from '../../../../backend/shared/testdata/tempdir.ts';
import { pgidOf, startToken } from '../../../../backend/machine/sys/proc.ts';
import { discard } from '../../../../backend/shared/lib/log.ts';
import { chatMachine } from '../index.ts';
import { AgentProcesses } from '../agentproc.ts';
import { GROUPS_DIR, GroupLedger, groupMembers, parseRecord, sessionKey, sweepGroups, type GroupRecord } from '../groups.ts';
import { logs } from './adapterFixture.ts';
import { Client, eventually } from './host/testing.ts';

const SH = '/bin/sh';
const env = { PATH: process.env.PATH ?? '/usr/bin:/bin' };
/** A host that is gone: no process has this number. */
const GONE = { host: 2 ** 22 + 12345, hostStart: 'gone' };

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};
const groupThere = (pgid: number) => {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
};

/** The processes a test started, each with its start: killed after it,
 * while each is still that process. */
const started: Array<{ pid: number; start: string | null; group?: boolean }> = [];
const children: ChildProcess[] = [];

function own(pid: number, group = false): number {
  started.push({ pid, start: startToken(pid), group });
  return pid;
}

afterEach(() => {
  for (const c of children.splice(0)) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL');
  for (const p of started.splice(0)) {
    if (p.start === null || startToken(p.pid) !== p.start) continue;
    try {
      process.kill(p.group ? -p.pid : p.pid, 'SIGKILL');
    } catch {
      // gone
    }
  }
});

function record(over: Partial<GroupRecord>): GroupRecord {
  return { v: 1, pgid: 2 ** 22 + 54321, start: 'x', ...GONE, members: [], ...over };
}

function writeRecord(dir: string, r: GroupRecord | string, name = 'a'.repeat(16)): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${name}.json`);
  writeFileSync(file, typeof r === 'string' ? r : JSON.stringify(r), { mode: 0o600 });
  return file;
}

/** A program in a session (and group) of its own, as the host runs one,
 * with a pipe to its input. */
function detached(script: string, cwd: string): ChildProcess {
  const c = spawn(SH, ['-c', script], { cwd, env, detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
  children.push(c);
  own(c.pid!, true);
  return c;
}

/** Whether a record in dir lists pid as a member. */
function recorded(dir: string, pid: number): boolean {
  try {
    return readdirSync(dir).some((n) => {
      const r = parseRecord(readFileSync(join(dir, n), 'utf8'));
      return r !== null && r !== 'later' && r.members.some((m) => m.pid === pid && m.start === startToken(pid));
    });
  } catch {
    return false; // not yet there, or renamed meanwhile
  }
}

async function pidIn(file: string): Promise<number> {
  await eventually(`${file} written`, () => existsSync(file) && readFileSync(file, 'utf8').trim() !== '', 5000);
  return Number(readFileSync(file, 'utf8'));
}

async function housekeep(run: string) {
  const home = join(run, '..');
  const base = join(home, 'b');
  mkdirSync(base, { mode: 0o700 });
  const feature = chatMachine({ groupsTiming: { termMs: 100, pollMs: 10 } }).start({
    instance: '',
    home,
    base,
    host: join(base, 'host'),
    run,
    hcSocket: join(run, 'hc.sock'),
    logger: discard,
    expand: (p) => p,
    environ: () => ({}),
    coreKind: async () => null,
    runHidden: async () => {},
    killHidden: async () => false,
    sessions: () => [],
    signal: new AbortController().signal,
  });
  await feature.housekeep!(new Date());
}

describe('records', () => {
  test('a record is read with its members, one of a later format is told apart, anything else is no record', () => {
    const r = record({ pgid: 100, start: 's', members: [{ pid: 101, start: 't' }] });
    expect(parseRecord(JSON.stringify(r))).toEqual(r);
    expect(parseRecord(JSON.stringify({ ...r, v: 2, what: 'else' }))).toBe('later');
    const odd = parseRecord(JSON.stringify({ ...r, members: [{ pid: 1, start: 't' }, { pid: 'x' }, null, { pid: 102, start: 'u' }] }));
    expect(odd !== 'later' && odd?.members).toEqual([{ pid: 102, start: 'u' }]);
    for (const bad of [
      '',
      'null',
      '[]',
      '{"v":1}',
      JSON.stringify({ ...r, pgid: 1 }),
      JSON.stringify({ ...r, start: '' }),
      JSON.stringify({ ...r, v: 0 }),
    ])
      expect(parseRecord(bad)).toBeNull();
  });

  test('a program is put on record (0600 in a 0700 directory) and its record goes with it', async () => {
    const dir = join(tempDir('groups-'), GROUPS_DIR);
    const ledger = new GroupLedger({ dir, logger: () => {}, lookMs: 3600_000 });
    // This process stands for a program: nothing here signals it.
    const p = { pid: process.pid, gone: false };
    ledger.add(p);
    try {
      await eventually('the record is published', () => existsSync(dir) && readdirSync(dir).some((file) => file.endsWith('.json')), 5000);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      const files = readdirSync(dir);
      expect(files).toHaveLength(1);
      const [name] = files;
      expect(name).toMatch(/^[0-9a-f]{16}\.json$/);
      expect(statSync(join(dir, name!)).mode & 0o777).toBe(0o600);
      expect(parseRecord(readFileSync(join(dir, name!), 'utf8'))).toEqual({
        v: 1,
        pgid: process.pid,
        start: startToken(process.pid)!,
        host: process.pid,
        hostStart: startToken(process.pid)!,
        members: [],
      });
    } finally {
      ledger.remove(p);
      await ledger.close(0);
    }
    expect(readdirSync(dir)).toEqual([]);
  });

  test('a sweep keeps the records of a host that runs and of a later format, and removes what is not a record only once it is old', async () => {
    const dir = join(tempDir('groups-'), GROUPS_DIR);
    const mine = writeRecord(dir, record({ host: process.pid, hostStart: startToken(process.pid)! }), '1'.repeat(16));
    const later = writeRecord(dir, JSON.stringify({ v: 9 }), '2'.repeat(16));
    const fresh = writeRecord(dir, '{"v":1,"pgid"', '3'.repeat(16));
    const old = writeRecord(dir, '{"v":1,"pgid"', '4'.repeat(16));
    const day = new Date(Date.now() - 25 * 3600_000);
    utimesSync(old, day, day);
    // Its host gone, its group too: it goes without a word.
    const gone = writeRecord(dir, record({}), '5'.repeat(16));
    const { lines: log, logger } = logs();
    await sweepGroups({ dir, logger });
    expect([mine, later, fresh].every(existsSync)).toBe(true);
    expect([old, gone].some(existsSync)).toBe(false);
    expect(log.join(' ')).toContain('unreadable ownership record');
    // No directory: nothing to do.
    await sweepGroups({ dir: join(dir, 'none'), logger });

    // Standalone macOS chat-host.mjs preserves native sysctl (non-`ps:`) records
    // for the native node's sweepGroups() instead of deleting them.
    const nativeRec = writeRecord(dir, record({ host: 999999, hostStart: '1700000000.123456' }), '6'.repeat(16));
    const psGoneRec = writeRecord(dir, record({ host: 999999, hostStart: 'ps:Thu Jan 1 00:00:00 1970' }), '7'.repeat(16));
    await sweepGroups({ dir, logger, standaloneDarwin: true });
    expect(existsSync(nativeRec)).toBe(true);
    expect(existsSync(psGoneRec)).toBe(false);
  });

  test('Linux groupMembers traverses /proc/<pid>/task/*/children without full /proc scan and falls back when a recorded member exits or children is unavailable', async () => {
    const procRoot = tempDir('fake-proc-');
    const starts = new Map<number, string>();
    const pgids = new Map<number, number>();

    const writeProc = (pid: number, ppid: number, pgid: number, start: string, tasks: Record<number, number[]> | null) => {
      starts.set(pid, start);
      pgids.set(pid, pgid);
      const dir = join(procRoot, String(pid));
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'stat'), `${pid} (cmd ${pid}) S ${ppid} ${pgid} ${pgid} 0 -1 0 0 0 0 0 1 1 0 0 20 0 1 0 100 0 10\n`);
      if (tasks) {
        for (const [tid, kids] of Object.entries(tasks)) {
          const tdir = join(dir, 'task', String(tid));
          mkdirSync(tdir, { recursive: true });
          writeFileSync(join(tdir, 'children'), kids.length ? `${kids.join(' ')} \n` : '');
        }
      }
    };

    // Unrelated process 9001 in /proc (must NOT be touched on the children fast-path!).
    writeProc(1, 0, 1, 's1', { 1: [100, 9001] });
    writeProc(9001, 1, 9001, 's9001', { 9001: [] });
    // Group 100: leader 100 has main thread 100 -> child 101 and worker thread 105 -> child 102;
    // child 101 -> grandchild 103 (in group 100) + detached child 104 (in its own group 104).
    writeProc(100, 1, 100, 's100', { 100: [101], 105: [102] });
    writeProc(101, 100, 100, 's101', { 101: [103, 104] });
    writeProc(102, 100, 100, 's102', { 102: [] });
    writeProc(103, 101, 100, 's103', { 103: [] });
    writeProc(104, 101, 104, 's104', { 104: [] });

    const baseOpts = {
      platform: 'linux' as const,
      procRoot,
      startTokenOf: (pid: number) => starts.get(pid) ?? null,
      pgidOfPid: (pid: number) => pgids.get(pid) ?? null,
    };

    // 1. Fast-path: traverses task/*/children of group 100 without touching /proc/9001/stat.
    const readSpy = spyOn(fsp, 'readFile');
    try {
      const res1 = await groupMembers([100], {
        ...baseOpts,
        known: new Map([
          [
            100,
            new Map([
              [100, 's100'],
              [101, 's101'],
            ]),
          ],
        ]),
      });
      expect(
        res1
          ?.get(100)
          ?.map((m) => m.pid)
          .sort((a, b) => a - b),
      ).toEqual([100, 101, 102, 103]);
      const readPaths = readSpy.mock.calls.map((c) => String(c[0]));
      expect(readPaths.some((p) => p.includes('/9001/'))).toBe(false);
    } finally {
      readSpy.mockRestore();
    }

    // 2. Previously recorded member 101 exits, reparenting grandchild 103 to PID 1:
    // fast-path sees 101 exited and falls back to full /proc scan, still finding 103!
    rmSync(join(procRoot, '101'), { recursive: true, force: true });
    starts.delete(101);
    pgids.delete(101);
    writeProc(103, 1, 100, 's103', { 103: [] });
    writeProc(1, 0, 1, 's1', { 1: [100, 103, 9001] });
    writeProc(100, 1, 100, 's100', { 100: [], 105: [102] });

    const resExited = await groupMembers([100], {
      ...baseOpts,
      known: new Map([
        [
          100,
          new Map([
            [100, 's100'],
            [101, 's101'],
          ]),
        ],
      ]),
    });
    expect(
      resExited
        ?.get(100)
        ?.map((m) => m.pid)
        .sort((a, b) => a - b),
    ).toEqual([100, 102, 103]);

    // 3. Kernel without CONFIG_PROC_CHILDREN (`task/<tid>` exists without `children` file): falls back cleanly to full /proc scan.
    rmSync(join(procRoot, '100', 'task', '100', 'children'), { force: true });
    const resNoChildren = await groupMembers([100], {
      ...baseOpts,
      known: new Map([[100, new Map([[100, 's100']])]]),
    });
    expect(
      resNoChildren
        ?.get(100)
        ?.map((m) => m.pid)
        .sort((a, b) => a - b),
    ).toEqual([100, 102, 103]);
  });

  test('chatMachine.housekeep sweeps stale group records in <run>/chat-agents', async () => {
    const run = join(tempDir('cg-hk-'), 'r');
    mkdirSync(run, { mode: 0o700 });
    const records = join(run, GROUPS_DIR);
    writeRecord(records, record({}));
    await housekeep(run);
    expect(readdirSync(records)).toEqual([]);
  });
});

extendedDescribe('what a host that was killed left', () => {
  test('a process that has the recorded number but started at another time is not signalled', async () => {
    const dir = join(tempDir('groups-'), GROUPS_DIR);
    const other = detached('sleep 30', tempDir('groups-'));
    const pid = other.pid!;
    // The recorded program and its member both have this number by now.
    const file = writeRecord(dir, record({ pgid: pid, start: 'an earlier process', members: [{ pid, start: 'an earlier one' }] }));
    const { lines: log, logger } = logs();
    await sweepGroups({ dir, logger, timing: { termMs: 300, pollMs: 20 } });
    expect(alive(pid)).toBe(true);
    expect(existsSync(file)).toBe(false);
    expect(log.join('\n')).toContain('left alone');
  });

  test('a group whose program is gone is ended through a process on record, and left alone when none of its processes is', async () => {
    const work = tempDir('groups-');
    const dir = join(tempDir('groups-'), GROUPS_DIR);
    for (const onRecord of [false, true]) {
      const bgFile = join(work, `bg-${onRecord}`);
      // It ends at its input's end, as an agent whose host went.
      const leader = detached(`sleep 30 & echo $! > ${bgFile}; read x`, work);
      const start = startToken(leader.pid!)!;
      expect(start).not.toBeNull();
      const bg = own(await pidIn(bgFile));
      leader.stdin!.end();
      await eventually('the program is gone', () => !alive(leader.pid!), 5000);
      expect(pgidOf(bg)).toBe(leader.pid!);
      const members = onRecord ? [{ pid: bg, start: startToken(bg)! }] : [];
      const file = writeRecord(dir, record({ pgid: leader.pid!, start, members }));
      const { lines: log, logger } = logs();
      await sweepGroups({ dir, logger, timing: { termMs: 2000, pollMs: 20 } });
      expect(existsSync(file)).toBe(false);
      if (onRecord) {
        await eventually('the group is gone', () => !groupThere(leader.pid!), 5000);
        expect(log.join('\n')).toContain(`ending process group ${leader.pid}`);
      } else {
        expect(alive(bg)).toBe(true);
        expect(log.join('\n')).toContain('left alone');
      }
    }
  });

  test('a host that runs keeps its groups, even provable ones', async () => {
    const dir = join(tempDir('groups-'), GROUPS_DIR);
    const p = detached('sleep 30', tempDir('groups-'));
    const file = writeRecord(
      dir,
      record({ pgid: p.pid!, start: startToken(p.pid!)!, host: process.pid, hostStart: startToken(process.pid)! }),
    );
    await sweepGroups({ dir, logger: () => {}, timing: { termMs: 300, pollMs: 20 } });
    expect(alive(p.pid!)).toBe(true);
    expect(existsSync(file)).toBe(true);
  });

  test("the host's look puts what the program left in its group on record, and the record goes with the group", async () => {
    const work = tempDir('groups-');
    const dir = join(tempDir('groups-'), GROUPS_DIR);
    const ledger = new GroupLedger({ dir, logger: () => {}, lookMs: 50 });
    const procs = new AgentProcesses({ ledger });
    const p = await procs.spawn([SH, '-c', `sleep 30 & echo $! > ${work}/bg; cat > /dev/null`], { cwd: work, env });
    own(p.pid, true);
    const bg = own(await pidIn(join(work, 'bg')));
    await eventually('the member is on record', () => recorded(dir, bg), 5000);
    await p.stop({ grace: 100, term: 300, drain: 100 });
    await eventually('what it left is gone', () => !alive(bg), 5000);
    await procs.close();
    expect(readdirSync(dir)).toEqual([]);
  });

  test('aborting registration never releases the exec gate and leaves no active group', async () => {
    const dir = tempDir('groups-');
    const ready = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    class PausedLedger extends GroupLedger {
      override async add(...args: Parameters<GroupLedger['add']>) {
        await super.add(...args);
        ready.resolve();
        await release.promise;
      }
    }
    const ledger = new PausedLedger({ dir: join(dir, GROUPS_DIR), logger: discard, lookMs: 100 });
    const procs = new AgentProcesses({ ledger });
    try {
      const ac = new AbortController();
      const pending = procs.spawn([SH, '-c', 'echo executed > ran'], { cwd: dir, env, signal: ac.signal });
      await ready.promise;
      ac.abort(Error('cancelled registration'));
      release.resolve();
      await expect(pending).rejects.toThrow('cancelled registration');
      expect(existsSync(join(dir, 'ran'))).toBe(false);
      expect(procs.size).toBe(0);
    } finally {
      release.resolve();
      await procs.close();
    }
    expect(readdirSync(join(dir, GROUPS_DIR))).toEqual([]);
  });

  test('losing a holder ends only its proven group and releases its chat after cleanup', async () => {
    const dir = tempDir('groups-');
    const ledger = new GroupLedger({ dir: join(dir, GROUPS_DIR), logger: discard, lookMs: 50 });
    const procs = new AgentProcesses({ ledger });
    await procs.recover(200);
    try {
      const group = procs.forSession('first');
      const p = await group.spawn([SH, '-c', `trap '' TERM; sleep 30 & echo $! > ${dir}/bg; cat`], { cwd: dir, env });
      own(p.pid, true);
      const member = own(await pidIn(join(dir, 'bg')));
      await eventually('group committed', () => recorded(join(dir, GROUPS_DIR), member), 5000);
      const sibling = await procs.forSession('second').spawn([SH, '-c', 'cat'], { cwd: dir, env });
      expect(ledger.ownsHolder(p)).toBe(true);
      process.kill(p.supervisor, 'SIGKILL');
      await p.exited;
      expect(p.status()).toContain('holder exited');
      await expect(group.spawn([SH, '-c', 'exit 1'], { cwd: dir, env })).rejects.toThrow('cannot restart');
      await p.stop({ grace: 100, term: 200 });
      await eventually('orphaned group gone', () => !groupThere(p.pid));
      expect(alive(sibling.pid)).toBe(true);
      const next = await group.spawn([SH, '-c', 'exit 0'], { cwd: dir, env });
      await next.stop({ grace: 500, term: 200 });
      expect(next.status()).toBe('exit status 0');
    } finally {
      await procs.close();
    }
    expect(readdirSync(join(dir, GROUPS_DIR))).toEqual([]);
  }, 20000);

  test('a corrupt record quarantines its chat and provider session even after reimport', async () => {
    const dir = tempDir('groups-');
    const opts = { dir, logger: discard, lookMs: 100 };
    const first = new AgentProcesses({ ledger: new GroupLedger(opts) });
    const other = new AgentProcesses({ ledger: new GroupLedger(opts) });
    try {
      const original = first.forSession('original', 'codex', 'provisional');
      const p = await original.spawn([SH, '-c', 'cat'], { cwd: dir, env });
      await original.bindSession('codex', 'private-thread');
      const [file] = readdirSync(dir).filter((n) => n.endsWith('.json'));
      expect(file).not.toContain('private-thread');
      writeFileSync(join(dir, file!), '{');
      const probe = (id: string, kind: string, session: string) =>
        other.forSession(id, kind, session).spawn([SH, '-c', 'exit 0'], { cwd: dir, env, drain: 0 });
      await expect(probe('original', 'codex', '')).rejects.toThrow('incomplete agent ownership');
      await expect(probe('reimport', 'codex', 'private-thread')).rejects.toThrow('incomplete agent ownership');
      const fresh = await probe('different', 'pi', 'private-thread');
      await fresh.stop({ grace: 500, term: 200, drain: 0 });
      expect(fresh.status()).toBe('exit status 0');
      expect(alive(p.pid)).toBe(true);
    } finally {
      await Promise.all([first.close(), other.close()]);
    }
  });

  test('an unverifiable group blocks only its recorded chat on a later host', async () => {
    const dir = tempDir('groups-');
    const unrelated = detached('exec sleep 30', dir);
    const file = writeRecord(
      dir,
      record({
        session: sessionKey('blocked'),
        conversation: sessionKey(JSON.stringify(['kimi', 'chat-key'])),
        supervisor: { pid: GONE.host, start: GONE.hostStart },
        pgid: unrelated.pid!,
        start: 'another process',
      }),
    );
    const procs = new AgentProcesses({ ledger: new GroupLedger({ dir, logger: discard, lookMs: 100 }) });
    try {
      await expect(procs.forSession('blocked').spawn([SH, '-c', 'exit 0'], { cwd: dir, env })).rejects.toThrow('cannot restart');
      await expect(procs.forSession('new-chat', 'kimi', 'chat-key').spawn([SH, '-c', 'exit 0'], { cwd: dir, env })).rejects.toThrow(
        'cannot restart',
      );
      expect(existsSync(file)).toBe(true);
      const other = await procs.forSession('other').spawn([SH, '-c', 'exit 0'], { cwd: dir, env });
      await other.stop({ grace: 500, term: 100 });
      expect(other.status()).toBe('exit status 0');
      expect(alive(unrelated.pid!)).toBe(true);
    } finally {
      await procs.close();
    }
  }, 10000);

  describe('a chat host that is killed', () => {
    const HOST = join(import.meta.dir, '..', '..', 'tests', 'fixtures', 'testdata', 'hostmain.ts');

    /** A chat host in a process of its own whose one chat's agent runs
     * script; the host's pid and the agent's. */
    async function hostWithAgent(run: string, cwd: string, script: string | null) {
      const host = startHost(run, script);
      const sock = join(run, chat.SOCKET_NAME);
      await eventually('the host serves', () => dialOk(sock), 10_000);
      const c = await Client.dial(sock);
      await c.send({ op: chat.Op.New, kind: 'fake', cwd });
      expect(((await c.next()) as chat.Response).ok).toBe(true);
      c.close();
      let pid = 0;
      await eventually(
        'the agent runs',
        async () => {
          const s = await Client.dial(sock);
          await s.send({ op: chat.Op.HostStatus });
          const st = ((await s.next()) as chat.Response).hostStatus;
          s.close();
          pid = st?.sessions?.[0]?.pid ?? 0;
          return pid > 0 && st?.sessions?.[0]?.state === 'idle';
        },
        10_000,
      );
      own(pid, true);
      return { host, pid };
    }

    function startHost(run: string, script: string | null): ChildProcess {
      const child = spawn(process.execPath, [HOST, 'chat-host', '--base', join(run, '..', 'b'), '--run', run], {
        env: {
          ...process.env,
          HOME: join(run, '..'),
          TEST_HOST_PROCS: '1',
          TEST_HOST_LOOK_MS: '50',
          ...(script === null ? { TEST_HOST_STUBBORN: '1' } : { TEST_HOST_SCRIPT: script }),
        },
        stdio: ['ignore', 'ignore', 'ignore'],
      });
      children.push(child);
      return child;
    }

    async function dialOk(sock: string): Promise<boolean> {
      try {
        (await Client.dial(sock)).close();
        return true;
      } catch {
        return false;
      }
    }

    async function killed(c: ChildProcess): Promise<void> {
      const exited = new Promise((r) => c.once('exit', r));
      c.kill('SIGKILL');
      await exited;
    }

    function setup() {
      // A short path: the socket's must fit 104 bytes on macOS.
      const home = tempDir('/tmp/cg');
      const run = join(home, 'r');
      const cwd = join(home, 'w');
      mkdirSync(run, { mode: 0o700 });
      mkdirSync(cwd);
      return { run, cwd, records: join(run, GROUPS_DIR) };
    }

    test('control EOF ends the whole group before a replacement host starts', async () => {
      const { run, cwd, records } = setup();
      const { host, pid } = await hostWithAgent(run, cwd, `sleep 300 & echo $! > ${cwd}/bg; cat > /dev/null`);
      const bg = own(await pidIn(join(cwd, 'bg')));
      await eventually('the host looked at the group', () => recorded(records, bg), 5000);
      await killed(host);
      await eventually("the agent's program is gone", () => !alive(pid), 5000);
      await eventually('the holder reaps the background process', () => !alive(bg), 5000);
      const next = startHost(run, 'cat > /dev/null');
      await eventually('the group is gone', () => !groupThere(pid), 10_000);
      await eventually('its record is gone', () => readdirSync(records).length === 0, 5000);
      expect(next.exitCode).toBeNull();
    }, 15000);

    test('chatMachine.housekeep wires sweepGroups to <run>/chat-agents', async () => {
      const { run, cwd, records } = setup();
      const orphan = detached('exec sleep 300', cwd);
      const pid = orphan.pid!;
      const start = startToken(pid);
      expect(start).toBeTruthy();
      writeRecord(records, record({ pgid: pid, start: start! }));
      await housekeep(run);
      await eventually('the orphan group is gone', () => !groupThere(pid), 5000);
      expect(readdirSync(records)).toEqual([]);
    });

    test('the holder ends an agent ignoring input and SIGTERM as the next host starts', async () => {
      const { run, cwd, records } = setup();
      const { host, pid } = await hostWithAgent(run, cwd, null);
      await killed(host);
      await Bun.sleep(300);
      expect(alive(pid)).toBe(true);
      startHost(run, 'cat > /dev/null');
      await eventually('the group is gone', () => !groupThere(pid), 10_000);
      await eventually('its record is gone', () => readdirSync(records).length === 0, 5000);
    }, 15000);
  });
});
