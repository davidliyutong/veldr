// Comprehensive tests for all 6 Agent SessionDrivers (Claude Code, Codex,
// Antigravity, Kimi Code, Grok, OpenCode), strict ambiguity detection, and
// OpenCode's read-only SQLite worker isolation.
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { extended } from '#shared/testdata/extended.ts';
import {
  appendFileSync,
  chmodSync,
  closeSync,
  mkdtempSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  watch as fsWatch,
  writeFileSync,
  writeSync,
  type FSWatcher,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionFrom, TranscriptCode } from '#shared/proto/agentproto/index.ts';
import { requireNativeAddon } from '../sys/libc.ts';
import { openCodeDbPaths } from './opencode.ts';
import type { ProcEntry, ProcSource } from './procs.ts';
import { Resolver } from './sessions.ts';
import { tailOneTranscript, tailTranscripts } from '../../../plugins/agents/machine/transcript.ts';

const dirs: string[] = [];
const resolvers: Resolver[] = [];

afterEach(() => {
  for (const r of resolvers.splice(0)) r.close();
  for (const d of dirs.splice(0)) {
    try {
      chmodSync(d, 0o755);
    } catch {
      // ignore
    }
    rmSync(d, { recursive: true, force: true });
  }
});

const sid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function makeTempEnv(opts: { peers?: (kind: string, cwd: string) => number; now?: number } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'drivers-test-'));
  dirs.push(root);
  const home = join(root, 'home');
  const work = join(root, 'work');
  mkdirSync(home, { recursive: true });
  mkdirSync(work, { recursive: true });
  const now = opts.now ?? 1_760_000_000_000;
  const procs = new Map<number, { ppid: number; pgid: number; start: number }>();
  const fds = new Map<number, string[]>();
  const envMap = new Map<number, Map<string, string>>();
  const procSource: ProcSource = {
    readsFiles: true,
    table: async () => [...procs.entries()].map(([pid, p]): ProcEntry => ({ pid, ppid: p.ppid, pgid: p.pgid })),
    start: async (pid) => procs.get(pid)?.start ?? null,
    environ: async (pid) => envMap.get(pid) ?? null,
    fds: async (pid) => fds.get(pid) ?? [],
  };
  const r = new Resolver({
    home,
    getenv: (k) => (k === 'HOME' ? home : undefined),
    peers: opts.peers ?? (() => 0),
    procs: procSource,
    now: () => now,
  });
  resolvers.push(r);
  return { root, home, work, now, procs, fds, envMap, r };
}

function setMtime(path: string, ms: number): void {
  const t = new Date(ms);
  utimesSync(path, t, t);
}

describe('Kimi Code SessionDriver', () => {
  test('resolves via argv, open FD, single unambiguous session, and rejects ambiguous peers / multiple sessions', async () => {
    let peerCount = 0;
    const e = makeTempEnv({ peers: () => peerCount });
    e.procs.set(100, { ppid: 1, pgid: 100, start: e.now - 10_000 });
    const s1 = sid(1);
    const s2 = sid(2);

    const s1Dir = join(e.home, '.kimi-code', 'sessions', 'ws-a', `session_${s1}`, 'agents', 'main');
    mkdirSync(s1Dir, { recursive: true });
    writeFileSync(join(e.home, '.kimi-code', 'sessions', 'ws-a', `session_${s1}`, 'state.json'), JSON.stringify({ cwd: e.work }));
    const wire1 = join(s1Dir, 'wire.jsonl');
    writeFileSync(
      wire1,
      JSON.stringify({ timestamp: 1_760_000_001, message: { type: 'TurnBegin', payload: { user_input: 'Hello Kimi' } } }) +
        '\n' +
        JSON.stringify({ timestamp: 1_760_000_002, message: { type: 'ContentPart', payload: { type: 'text', text: 'Hi from Kimi!' } } }) +
        '\n',
    );
    setMtime(wire1, e.now - 2000);

    // 1. Explicit argv remains a hint, even with peers.
    peerCount = 2;
    const byArgv = await e.r.resolveStatus('kimi', { pid: 100, argv: ['kimi', '--session', s1], cwd: e.work });
    expect(byArgv).toEqual({ status: 'resolved', found: { id: s1, source: SessionFrom.Argv } });

    // 2. Open /proc FD is unambiguous even with peers.
    e.fds.set(100, [wire1]);
    const byFd = await e.r.resolveStatus('kimi', { pid: 100, argv: ['kimi'], cwd: e.work });
    expect(byFd).toEqual({ status: 'resolved', found: { id: s1, source: SessionFrom.FD, ownerPid: 100 } });
    e.fds.delete(100);

    // 3. Peers > 0 without argv/FD -> explicit ambiguous!
    const withPeers = await e.r.resolveStatus('kimi', { pid: 100, argv: ['kimi'], cwd: e.work });
    expect(withPeers).toEqual({ status: 'ambiguous', found: null, reason: 'peers' });

    // 4. Single fresh session in cwd with peers === 0 -> unambiguous Start.
    peerCount = 0;
    const single = await e.r.resolveStatus('kimi', { pid: 100, argv: ['kimi'], cwd: e.work });
    expect(single).toEqual({ status: 'resolved', seen: [s1], found: { id: s1, source: SessionFrom.Start } });

    // 5. Two active sessions in same cwd without argv/FD -> explicit ambiguous!
    const s2Dir = join(e.home, '.kimi-code', 'sessions', 'ws-a', `session_${s2}`);
    mkdirSync(s2Dir, { recursive: true });
    writeFileSync(join(s2Dir, 'state.json'), JSON.stringify({ workDir: e.work }));
    const wire2 = join(s2Dir, 'wire.jsonl');
    writeFileSync(wire2, JSON.stringify({ type: 'user.message', content: 'second' }) + '\n');
    setMtime(wire2, e.now - 1000);

    const multi = await e.r.resolveStatus('kimi', { pid: 100, argv: ['kimi'], cwd: e.work });
    expect(multi).toMatchObject({ status: 'ambiguous', found: null, reason: 'multiple_sessions', candidates: 2 });

    // A second owner in the foreground job makes the latest file only a hint.
    const proc = { pid: 100, argv: ['kimi', '--session', s1], cwd: e.work };
    e.fds.set(100, [wire2]);
    const held = await e.r.resolveStatus('kimi', proc);
    expect(held.found).toEqual({ id: s2, source: SessionFrom.FD, ownerPid: 100 });
    const stamp = await e.r.stamp('kimi', proc, held.found!);
    e.procs.set(101, { ppid: 100, pgid: 100, start: e.now - 5000 });
    e.fds.set(101, [wire1]);
    expect(await e.r.stamp('kimi', proc, held.found!)).not.toBe(stamp);
    expect((await e.r.resolveStatus('kimi', proc)).found).toEqual({ id: s2, source: SessionFrom.Recent, ownerPid: 100 });

    // 6. locate, describe, and tailOneTranscript work cleanly.
    const loc = await e.r.locate('kimi', s1);
    expect(loc.path.endsWith('/agents/main/wire.jsonl')).toBe(true);
    expect(await e.r.describe('kimi', s1)).toMatchObject({ cwd: e.work });

    const tail = await tailOneTranscript(e.r, { kind: 'kimi', session: s1, from: 0, back: true });
    expect(tail.code).toBeUndefined();
    expect(tail.events.some((ev) => ev.t === 'user')).toBe(true);
    expect(tail.events.some((ev) => ev.t === 'update')).toBe(true);
  });
});

describe('Grok SessionDriver', () => {
  test('resolves via argv, open FD, single session, and flags ambiguous multiple sessions / peers', async () => {
    let peerCount = 0;
    const e = makeTempEnv({ peers: () => peerCount });
    e.procs.set(200, { ppid: 1, pgid: 200, start: e.now - 10_000 });
    const s1 = sid(11);
    const s2 = sid(12);
    const encCwd = encodeURIComponent(e.work);
    const d1 = join(e.home, '.grok', 'sessions', encCwd, s1);
    mkdirSync(d1, { recursive: true });
    const u1 = join(d1, 'updates.jsonl');
    writeFileSync(
      u1,
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: s1,
          update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Hi Grok' } },
          _meta: { agentTimestampMs: e.now - 2000 },
        },
      }) +
        '\n' +
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: s1,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello human' } },
            _meta: { agentTimestampMs: e.now - 1000 },
          },
        }) +
        '\n',
    );
    setMtime(u1, e.now - 1000);

    // Explicit argv
    expect(await e.r.resolveStatus('grok', { pid: 200, argv: ['grok', '--resume', s1], cwd: e.work })).toEqual({
      status: 'resolved',
      found: { id: s1, source: SessionFrom.Argv },
    });

    // Open FD
    e.fds.set(200, [u1]);
    expect(await e.r.resolveStatus('grok', { pid: 200, argv: ['grok'], cwd: e.work })).toEqual({
      status: 'resolved',
      found: { id: s1, source: SessionFrom.FD, ownerPid: 200 },
    });
    e.fds.delete(200);

    // Single unambiguous session
    expect(await e.r.resolveStatus('grok', { pid: 200, argv: ['grok'], cwd: e.work })).toEqual({
      status: 'resolved',
      seen: [s1],
      found: { id: s1, source: SessionFrom.Start },
    });

    // Peers > 0 -> ambiguous
    peerCount = 1;
    expect(await e.r.resolveStatus('grok', { pid: 200, argv: ['grok'], cwd: e.work })).toEqual({
      status: 'ambiguous',
      found: null,
      reason: 'peers',
    });
    peerCount = 0;

    // Two sessions in same cwd -> ambiguous
    const d2 = join(e.home, '.grok', 'sessions', encCwd, s2);
    mkdirSync(d2, { recursive: true });
    const u2 = join(d2, 'updates.jsonl');
    writeFileSync(u2, '{}\n');
    setMtime(u2, e.now - 500);
    expect(await e.r.resolveStatus('grok', { pid: 200, argv: ['grok'], cwd: e.work })).toMatchObject({
      status: 'ambiguous',
      found: null,
      reason: 'multiple_sessions',
      candidates: 2,
    });

    // locate, describe, tail
    expect(await e.r.describe('grok', s1)).toMatchObject({ cwd: e.work });
    const tail = await tailOneTranscript(e.r, { kind: 'grok', session: s1, from: 0, back: true });
    expect(tail.code).toBeUndefined();
    expect(tail.events.length).toBeGreaterThanOrEqual(2);
  });
});

describe('OpenCode SessionDriver (Read-Only SQLite Worker)', () => {
  function createOpenCodeDb(
    dbPath: string,
    sessions: Array<{ id: string; dir: string; title: string; updated: number; parentId?: string }>,
  ) {
    mkdirSync(join(dbPath, '..'), { recursive: true });
    const db = new Database(dbPath);
    try {
      db.exec(`
        CREATE TABLE session (
          id TEXT PRIMARY KEY,
          parent_id TEXT,
          directory TEXT,
          title TEXT,
          time_created INTEGER,
          time_updated INTEGER
        );
        CREATE TABLE message (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          time_created INTEGER,
          time_updated INTEGER,
          data TEXT NOT NULL
        );
        CREATE TABLE part (
          id TEXT PRIMARY KEY,
          message_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          time_created INTEGER,
          time_updated INTEGER,
          data TEXT NOT NULL
        );
      `);
      const insSess = db.prepare(
        'INSERT INTO session (id, parent_id, directory, title, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?)',
      );
      for (const s of sessions) {
        insSess.run(s.id, s.parentId ?? null, s.dir, s.title, s.updated - 5000, s.updated);
      }
      const insMsg = db.prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)');
      const insPart = db.prepare(
        'INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)',
      );
      if (sessions[0]) {
        const s0 = sessions[0].id;
        insMsg.run(
          'msg_1',
          s0,
          sessions[0].updated - 3000,
          sessions[0].updated - 3000,
          JSON.stringify({ role: 'user', time: { created: sessions[0].updated - 3000 } }),
        );
        insPart.run(
          'prt_1',
          'msg_1',
          s0,
          sessions[0].updated - 3000,
          sessions[0].updated - 3000,
          JSON.stringify({ type: 'text', text: 'Inspect OpenCode' }),
        );
        insPart.run(
          'prt_2',
          'msg_1',
          s0,
          sessions[0].updated - 2999,
          sessions[0].updated - 2999,
          JSON.stringify({ type: 'file', mime: 'image/png', url: 'data:image/png;base64,SECRET_IMG_DATA' }),
        );

        insMsg.run(
          'msg_2',
          s0,
          sessions[0].updated - 2000,
          sessions[0].updated - 1000,
          JSON.stringify({
            role: 'assistant',
            modelID: 'claude-sonnet',
            finish: 'stop',
            tokens: { input: 1200, output: 300, cache: { read: 400, write: 100 } },
            time: { created: sessions[0].updated - 2000, completed: sessions[0].updated - 1000 },
          }),
        );
        insPart.run(
          'prt_3',
          'msg_2',
          s0,
          sessions[0].updated - 1900,
          sessions[0].updated - 1900,
          JSON.stringify({ type: 'reasoning', text: 'Checking DB read-only' }),
        );
        insPart.run(
          'prt_4',
          'msg_2',
          s0,
          sessions[0].updated - 1800,
          sessions[0].updated - 1800,
          JSON.stringify({
            type: 'tool',
            callID: 'call_oc_1',
            tool: 'bash',
            state: { status: 'completed', input: { command: 'ls -la' }, output: 'ok\n' },
          }),
        );
        insPart.run(
          'prt_5',
          'msg_2',
          s0,
          sessions[0].updated - 1500,
          sessions[0].updated - 1500,
          JSON.stringify({ type: 'text', text: 'All read-only!' }),
        );
      }
    } finally {
      db.close();
    }
  }

  test('reads read-only SQLite DB inside 0555 directory without mutating or creating side files, handles ses_* IDs, and enforces ambiguity', async () => {
    let peerCount = 0;
    const e = makeTempEnv({ peers: () => peerCount });
    e.procs.set(300, { ppid: 1, pgid: 300, start: e.now - 10_000 });
    const dbDir = join(e.home, '.local', 'share', 'opencode');
    const dbPath = join(dbDir, 'opencode.db');
    const s1 = 'ses_abc1234567';
    const s2 = 'ses_def9876543';

    createOpenCodeDb(dbPath, [{ id: s1, dir: e.work, title: 'Read-only check', updated: e.now - 1000 }]);

    // Make DB file and its parent directory strictly read-only to prove ReadOnlySQLiteWorker never writes!
    chmodSync(dbPath, 0o444);
    chmodSync(dbDir, 0o555);
    try {
      // Single unambiguous session resolves cleanly in read-only mode.
      expect(await e.r.resolveStatus('opencode', { pid: 300, argv: ['opencode'], cwd: e.work })).toEqual({
        status: 'resolved',
        seen: [s1],
        found: { id: s1, source: SessionFrom.Start },
      });

      // Explicit argv is a hint even with peers.
      peerCount = 3;
      expect(await e.r.resolveStatus('opencode', { pid: 300, argv: ['opencode', '--session', s1], cwd: e.work })).toEqual({
        status: 'resolved',
        found: { id: s1, source: SessionFrom.Argv },
      });

      // Peers > 0 without argv -> explicit ambiguous!
      expect(await e.r.resolveStatus('opencode', { pid: 300, argv: ['opencode'], cwd: e.work })).toEqual({
        status: 'ambiguous',
        found: null,
        reason: 'peers',
      });
      peerCount = 0;

      // describe & tailOneTranscript read messages & parts strictly read-only without leaking image base64!
      expect(await e.r.describe('opencode', s1)).toMatchObject({ cwd: e.work });
      const tail = await tailOneTranscript(e.r, { kind: 'opencode', session: s1, from: 0, back: true });
      expect(tail.code).toBeUndefined();
      expect(tail.title).toBe('Read-only check');
      expect(tail.first).toBe(0);
      expect(tail.next).toBe(2);
      const serialized = JSON.stringify(tail.events);
      expect(serialized).toContain('Inspect OpenCode');
      expect(serialized).toContain('All read-only!');
      expect(serialized).toContain('"image":true');
      expect(serialized).not.toContain('SECRET_IMG_DATA');

      // Forward poll from next === 2 returns empty with next === 2.
      const fwd = await tailOneTranscript(e.r, { kind: 'opencode', session: s1, from: 2, back: false });
      expect(fwd.events).toEqual([]);
      expect(fwd.next).toBe(2);
    } finally {
      chmodSync(dbDir, 0o755);
      chmodSync(dbPath, 0o644);
    }

    // Add a second active session in the same cwd -> strict ambiguity!
    const db = new Database(dbPath);
    try {
      db.prepare('INSERT INTO session (id, parent_id, directory, title, time_created, time_updated) VALUES (?, NULL, ?, ?, ?, ?)').run(
        s2,
        e.work,
        'Second session',
        e.now - 2000,
        e.now - 500,
      );
    } finally {
      db.close();
    }
    expect(await e.r.resolveStatus('opencode', { pid: 300, argv: ['opencode'], cwd: e.work })).toMatchObject({
      status: 'ambiguous',
      found: null,
      reason: 'multiple_sessions',
      candidates: 2,
    });
  });

  test('rejects symlinked opencode.db', async () => {
    const e = makeTempEnv();
    const realDb = join(e.root, 'outside.db');
    createOpenCodeDb(realDb, [{ id: 'ses_link12345', dir: e.work, title: 'Outside', updated: e.now }]);
    const dbDir = join(e.home, '.local', 'share', 'opencode');
    mkdirSync(dbDir, { recursive: true });
    symlinkSync(realDb, join(dbDir, 'opencode.db'));

    const res = await e.r.resolveStatus('opencode', { pid: 301, argv: ['opencode'], cwd: e.work });
    expect(res.status).toBe('none');
    const tail = await tailOneTranscript(e.r, { kind: 'opencode', session: 'ses_link12345', from: 0, back: true });
    expect(tail.code).toBe(TranscriptCode.NotFound);
  });

  test('ignores relative XDG_DATA_HOME and unexpanded ~/ paths without HOME', async () => {
    const rRelative = new Resolver({
      home: '/tmp/nonexistent-oc-home',
      getenv: (k) => (k === 'XDG_DATA_HOME' ? 'relative/xdg' : k === 'HOME' ? '/tmp/nonexistent-oc-home' : undefined),
    });
    resolvers.push(rRelative);
    expect(rRelative.openCodeDirs()).toEqual(['/tmp/nonexistent-oc-home/.local/share/opencode']);

    // Also verify process-level relative XDG_DATA_HOME never resolves to relative "opencode".
    const e = makeTempEnv();
    e.envMap.set(302, new Map([['XDG_DATA_HOME', 'relative/xdg']]));
    const dbs = await openCodeDbPaths(e.r, 302, e.work);
    expect(dbs.every((p) => p.startsWith('/'))).toBe(true);

    // When HOME is unavailable (non-absolute / empty), ~/data produces no relative "opencode" entry.
    const rNoHome = new Resolver({
      home: 'relative-home',
      getenv: (k) => (k === 'XDG_DATA_HOME' ? '~/data' : undefined),
    });
    resolvers.push(rNoHome);
    expect(rNoHome.home()).toBe('');
    expect(rNoHome.openCodeDirs()).toEqual([]);
    expect(await openCodeDbPaths(rNoHome)).toEqual([]);
  });
});

describe('Antigravity (agy) main transcript & strict ambiguity across Claude/Codex/agy', () => {
  test('agy openTranscript prefers transcript_full.jsonl over compact transcript.jsonl and falls back when absent', async () => {
    const e = makeTempEnv();
    const s1 = sid(51);
    const convDir = join(e.home, '.gemini', 'antigravity', 'conversations');
    const logDir = join(e.home, '.gemini', 'antigravity', 'brain', s1, '.system_generated', 'logs');
    mkdirSync(convDir, { recursive: true });
    mkdirSync(logDir, { recursive: true });
    writeFileSync(join(convDir, `${s1}.db`), 'placeholder');
    const compact = join(logDir, 'transcript.jsonl');
    writeFileSync(
      compact,
      JSON.stringify({ type: 'USER_INPUT', content: 'Fix preview' }) +
        '\n' +
        JSON.stringify({ type: 'PLANNER_RESPONSE', thinking: 'Checking', content: 'Compact <truncated 1000 bytes> tail' }) +
        '\n',
    );

    const loc = await e.r.locate('agy', s1);
    expect(loc.path.endsWith(`/conversations/${s1}.db`)).toBe(true);

    // Without transcript_full.jsonl, falls back cleanly to transcript.jsonl.
    const fallbackTail = await tailOneTranscript(e.r, { kind: 'agy', session: s1, from: 0, back: true });
    expect(fallbackTail.code).toBeUndefined();
    expect(JSON.stringify(fallbackTail.events)).toContain('Fix preview');
    expect(JSON.stringify(fallbackTail.events)).toContain('Compact <truncated 1000 bytes> tail');

    // Once transcript_full.jsonl exists, prefer it even if compact transcript.jsonl has a newer mtime.
    const full = join(logDir, 'transcript_full.jsonl');
    writeFileSync(
      full,
      JSON.stringify({ type: 'USER_INPUT', content: 'Fix preview' }) +
        '\n' +
        JSON.stringify({ type: 'PLANNER_RESPONSE', thinking: 'Checking', content: 'Full untruncated reply!' }) +
        '\n',
    );
    setMtime(full, e.now - 5_000);
    setMtime(compact, e.now);

    const fullTail = await tailOneTranscript(e.r, { kind: 'agy', session: s1, from: 0, back: true });
    expect(fullTail.code).toBeUndefined();
    expect(JSON.stringify(fullTail.events)).toContain('Full untruncated reply!');
    expect(JSON.stringify(fullTail.events)).not.toContain('<truncated');
    expect(fullTail.file).not.toBe(fallbackTail.file);
  });

  test('Claude and Codex resolveStatus return explicit ambiguous on guesses and peers, never guessing wrong', async () => {
    let peerCount = 0;
    const e = makeTempEnv({ peers: () => peerCount });
    e.procs.set(400, { ppid: 1, pgid: 400, start: e.now - 10_000 });
    const s1 = sid(61);
    const s2 = sid(62);

    // Codex: two rollouts since start remain ambiguous.
    const d = new Date(e.now);
    const dated = join(
      e.home,
      '.codex',
      'sessions',
      String(d.getFullYear()),
      String(d.getMonth() + 1).padStart(2, '0'),
      String(d.getDate()).padStart(2, '0'),
    );
    mkdirSync(dated, { recursive: true });
    const r1 = join(dated, `rollout-2025-10-10T00-00-00-${s1}.jsonl`);
    const r2 = join(dated, `rollout-2025-10-10T00-00-01-${s2}.jsonl`);
    writeFileSync(
      r1,
      JSON.stringify({ type: 'session_meta', payload: { id: s1, cwd: e.work, timestamp: new Date(e.now - 2000).toISOString() } }) + '\n',
    );
    writeFileSync(
      r2,
      JSON.stringify({ type: 'session_meta', payload: { id: s2, cwd: e.work, timestamp: new Date(e.now - 1000).toISOString() } }) + '\n',
    );
    setMtime(r1, e.now - 2000);
    setMtime(r2, e.now - 1000);

    const codexRes = await e.r.resolveStatus('codex', { pid: 400, argv: ['codex'], cwd: e.work });
    expect(codexRes).toEqual({ status: 'ambiguous', found: null, reason: 'multiple_sessions', candidates: 2, seen: [s2, s1] });

    // Claude with peers > 0 and no PID record -> explicit ambiguous!
    peerCount = 1;
    const claudePeers = await e.r.resolveStatus('claude', { pid: 400, argv: ['claude'], cwd: e.work });
    expect(claudePeers).toEqual({ status: 'ambiguous', found: null, reason: 'peers' });

    // Claude with PID record -> unambiguous even with peers > 0!
    const claudeSessDir = join(e.home, '.claude', 'sessions');
    mkdirSync(claudeSessDir, { recursive: true });
    chmodSync(join(e.home, '.claude'), 0o700);
    chmodSync(claudeSessDir, 0o700);
    const recPath = join(claudeSessDir, '400.json');
    writeFileSync(recPath, JSON.stringify({ pid: 400, sessionId: s1, cwd: e.work, startedAt: e.now - 10_000 }));
    chmodSync(recPath, 0o600);
    const claudePid = await e.r.resolveStatus('claude', { pid: 400, argv: ['claude'], cwd: e.work });
    expect(claudePid).toEqual({ status: 'resolved', found: { id: s1, source: SessionFrom.PID } });
  });
});

describe('tailTranscripts fs.watch directory wakeup & cleanup', () => {
  test('wakes immediately on JSONL growth via fs.watch, ignores unrelated sibling files, and closes watchers on wakeup and abort', async () => {
    const e = makeTempEnv();
    const s1 = sid(81);
    const encCwd = encodeURIComponent(e.work);
    const sessDir = join(e.home, '.grok', 'sessions', encCwd, s1);
    mkdirSync(sessDir, { recursive: true });
    const file = join(sessDir, 'updates.jsonl');
    const mkChunk = (text: string, ts: number) =>
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: s1,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
          _meta: { agentTimestampMs: ts },
        },
      }) + '\n';
    writeFileSync(file, mkChunk('First line', e.now - 1000));

    const init = await tailOneTranscript(e.r, { kind: 'grok', session: s1, from: 0, back: true });
    expect(init.events).toHaveLength(1);

    let openWatchers = 0;
    let totalWatchers = 0;
    let watchReady = Promise.withResolvers<void>();
    const trackedWatch = ((dir: string, opts: { persistent?: boolean }, cb: (ev: string, fn: string | null) => void) => {
      const real = fsWatch(dir, opts, cb);
      openWatchers++;
      totalWatchers++;
      watchReady.resolve();
      let closed = false;
      const origClose = real.close.bind(real);
      real.close = () => {
        if (!closed) {
          closed = true;
          openWatchers--;
        }
        origClose();
      };
      return real;
    }) as unknown as typeof fsWatch;

    // 1. Appending a line wakes fs.watch well before the 5000ms waitMs deadline and closes all watchers.
    const startedAt = Date.now();
    const pending = tailTranscripts(e.r, [{ kind: 'grok', session: s1, from: init.next }], 5000, { watchDir: trackedWatch });
    await watchReady.promise;
    // Writing an unrelated sibling file in the same directory must not leak watchers or cause false completion.
    writeFileSync(join(sessDir, 'other-unrelated.tmp'), 'noise\n');
    await new Promise((r) => setTimeout(r, 0));
    appendFileSync(file, mkChunk('Second line', e.now));

    const grown = await pending;
    const elapsed = Date.now() - startedAt;
    expect(grown[0]?.events).toHaveLength(1);
    expect(JSON.stringify(grown[0]?.events)).toContain('Second line');
    expect(elapsed).toBeLessThan(1500);
    expect(totalWatchers).toBeGreaterThanOrEqual(1);
    expect(openWatchers).toBe(0);

    // 2. Aborting signal while waiting wakes immediately and closes all active watchers.
    watchReady = Promise.withResolvers<void>();
    const ac = new AbortController();
    const abortStart = Date.now();
    const waiting = tailTranscripts(e.r, [{ kind: 'grok', session: s1, from: grown[0]!.next }], 8000, {
      signal: ac.signal,
      watchDir: trackedWatch,
    });
    await watchReady.promise;
    expect(openWatchers).toBe(1);
    ac.abort();
    const abortedOut = await waiting;
    expect(Date.now() - abortStart).toBeLessThan(500);
    expect(abortedOut[0]?.events ?? []).toEqual([]);
    expect(openWatchers).toBe(0);

    // 3. Fallback when fs.watch throws: falls back cleanly without throwing or leaking.
    const throwingWatch = (() => {
      throw new Error('ENOSYS');
    }) as unknown as typeof fsWatch;
    const fbOut = await tailTranscripts(e.r, [{ kind: 'grok', session: s1, from: grown[0]!.next }], 30, {
      watchDir: throwingWatch,
    });
    expect(fbOut[0]?.events).toEqual([]);
  });

  test('wakes immediately on OpenCode SQLite DB updates via parent directory fs.watch', async () => {
    const e = makeTempEnv();
    const dbDir = join(e.home, '.local', 'share', 'opencode');
    mkdirSync(dbDir, { recursive: true });
    const dbPath = join(dbDir, 'opencode.db');
    const s1 = 'ses_watch12345';

    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER, time_updated INTEGER, data TEXT NOT NULL);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL, time_created INTEGER, time_updated INTEGER, data TEXT NOT NULL);
    `);
    db.prepare('INSERT INTO session VALUES (?, NULL, ?, ?, ?, ?)').run(s1, e.work, 'Watch OC', e.now - 2000, e.now - 1000);
    db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)').run(
      'msg_1',
      s1,
      e.now - 1000,
      e.now - 1000,
      JSON.stringify({ role: 'user', time: { created: e.now - 1000 } }),
    );
    db.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)').run(
      'prt_1',
      'msg_1',
      s1,
      e.now - 1000,
      e.now - 1000,
      JSON.stringify({ type: 'text', text: 'Initial OC prompt' }),
    );
    db.close();

    const init = await tailOneTranscript(e.r, { kind: 'opencode', session: s1, from: 0, back: true });
    expect(init.next).toBe(1);

    let openWatchers = 0;
    const watchReady = Promise.withResolvers<void>();
    const trackedWatch = ((dir: string, opts: { persistent?: boolean }, cb: (ev: string, fn: string | null) => void) => {
      const real: FSWatcher = fsWatch(dir, opts, cb);
      openWatchers++;
      watchReady.resolve();
      let closed = false;
      const origClose = real.close.bind(real);
      real.close = () => {
        if (!closed) {
          closed = true;
          openWatchers--;
        }
        origClose();
      };
      return real;
    }) as unknown as typeof fsWatch;

    const pending = tailTranscripts(e.r, [{ kind: 'opencode', session: s1, from: init.next }], 5000, { watchDir: trackedWatch });
    await watchReady.promise;
    const db2 = new Database(dbPath);
    db2
      .prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)')
      .run('msg_2', s1, e.now, e.now, JSON.stringify({ role: 'assistant', finish: 'stop', time: { created: e.now, completed: e.now } }));
    db2
      .prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)')
      .run('prt_2', 'msg_2', s1, e.now, e.now, JSON.stringify({ type: 'text', text: 'Live SQLite reply' }));
    db2.close();

    const grown = await pending;
    expect(JSON.stringify(grown[0]?.events)).toContain('Live SQLite reply');
    expect(openWatchers).toBe(0);
  });

  for (const native of [false, true]) {
    const run = native ? extended : test;
    run(
      'wakes immediately on Antigravity promotion from transcript.jsonl to transcript_full.jsonl and watches .system_generated before logs exists (' +
        (native ? 'fs.watch' : 'injected') +
        ')',
      async () => {
        let notify: ((ev: string, fn: string) => void) | undefined;
        const e = makeTempEnv();
        const s1 = sid(91);
        const convDir = join(e.home, '.gemini', 'antigravity', 'conversations');
        const sysGenDir = join(e.home, '.gemini', 'antigravity', 'brain', s1, '.system_generated');
        const logsDir = join(sysGenDir, 'logs');
        mkdirSync(convDir, { recursive: true });
        mkdirSync(logsDir, { recursive: true });
        writeFileSync(join(convDir, `${s1}.db`), 'placeholder');

        const compactPath = join(logsDir, 'transcript.jsonl');
        writeFileSync(compactPath, JSON.stringify({ type: 'USER_INPUT', content: 'Start prompt' }) + '\n');

        const init = await tailOneTranscript(e.r, { kind: 'agy', session: s1, from: 0, back: true });
        expect(init.events.length).toBeGreaterThanOrEqual(1);
        expect(JSON.stringify(init.events)).toContain('Start prompt');

        let openWatchers = 0;
        const watchedDirs: string[] = [];
        let watchReady = Promise.withResolvers<void>();
        const trackedWatch = ((dir: string, opts: { persistent?: boolean }, cb: (ev: string, fn: string | null) => void) => {
          watchedDirs.push(dir);
          if (!native) notify = cb;
          const real: FSWatcher = native
            ? fsWatch(dir, opts, cb)
            : ({
                on() {
                  return this;
                },
                close() {},
              } as unknown as FSWatcher);
          openWatchers++;
          watchReady.resolve();
          let closed = false;
          const origClose = real.close.bind(real);
          real.close = () => {
            if (!closed) {
              closed = true;
              openWatchers--;
            }
            origClose();
          };
          return real;
        }) as unknown as typeof fsWatch;

        // 1. While tailing compact transcript.jsonl, creating transcript_full.jsonl (without modifying transcript.jsonl)
        // must wake fs.watch immediately well before the 5000ms waitMs deadline.
        const startedAt = Date.now();
        const pending = tailTranscripts(e.r, [{ kind: 'agy', session: s1, from: init.next }], 5000, { watchDir: trackedWatch });
        await watchReady.promise;
        const fullPath = join(logsDir, 'transcript_full.jsonl');
        writeFileSync(
          fullPath,
          JSON.stringify({ type: 'USER_INPUT', content: 'Start prompt' }) +
            '\n' +
            JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'Promoted untruncated response!' }) +
            '\n',
        );
        notify?.('rename', 'transcript_full.jsonl');
        if (!native) expect(openWatchers).toBe(0);
        const promoted = await pending;
        if (native) expect(Date.now() - startedAt).toBeLessThan(1500);
        expect(promoted[0]?.file).not.toBe(init.file);
        expect(JSON.stringify(promoted[0]?.events)).toContain('Promoted untruncated response!');
        expect(openWatchers).toBe(0);

        // 2. When .system_generated exists without logs/, resolveWatchTargets watches .system_generated directly
        // so creating logs/transcript_full.jsonl wakes immediately.
        const s2 = sid(92);
        const sysGen2 = join(e.home, '.gemini', 'antigravity', 'brain', s2, '.system_generated');
        mkdirSync(sysGen2, { recursive: true });
        writeFileSync(join(convDir, `${s2}.db`), 'placeholder');

        watchedDirs.length = 0;
        watchReady = Promise.withResolvers<void>();
        const started2 = Date.now();
        const pending2 = tailTranscripts(e.r, [{ kind: 'agy', session: s2, from: 0 }], 5000, { watchDir: trackedWatch });
        await watchReady.promise;
        expect(watchedDirs).toContain(realpathSync(sysGen2));
        const logs2 = join(sysGen2, 'logs');
        mkdirSync(logs2, { recursive: true });
        writeFileSync(join(logs2, 'transcript_full.jsonl'), JSON.stringify({ type: 'USER_INPUT', content: 'Fresh logs dir' }) + '\n');
        notify?.('rename', 'logs');
        if (!native) expect(openWatchers).toBe(0);
        const created = await pending2;
        if (native) expect(Date.now() - started2).toBeLessThan(1500);
        expect(JSON.stringify(created[0]?.events)).toContain('Fresh logs dir');
        expect(openWatchers).toBe(0);
      },
    );
  }
});

describe('in-place edit & cache invalidation across rolloutMeta, Resolver.stamp, and tailOneTranscript', () => {
  test('rolloutMeta preserves cache on pure append and invalidates on header rewrite, replacement, or deletion', async () => {
    const e = makeTempEnv();
    const s1 = sid(93);
    const dir = join(e.home, '.codex', 'sessions', '2026', '11', '21');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `rollout-2026-11-21T10-00-00-${s1}.jsonl`);
    const metaLine = (cwd: string) =>
      JSON.stringify({
        timestamp: '2026-11-21T10:00:00Z',
        type: 'session_meta',
        payload: { id: s1, cwd, timestamp: '2026-11-21T10:00:00Z' },
      }) + '\n';
    writeFileSync(file, metaLine('/work/alpha'));

    const m1 = await e.r.rolloutMeta(file);
    expect(m1?.cwd).toBe('/work/alpha');

    // Pure append keeps valid cached metadata.
    appendFileSync(file, '{"type":"event_msg","payload":{"type":"task_started"}}\n');
    const bump = new Date(Date.now() + 60_000);
    utimesSync(file, bump, bump);
    const m2 = await e.r.rolloutMeta(file);
    expect(m2?.cwd).toBe('/work/alpha');

    // In-place header rewrite (same length!) invalidates cached rolloutMeta.
    const fd = openSync(file, 'r+');
    try {
      const idx = metaLine('/work/alpha').indexOf('alpha');
      writeSync(fd, Buffer.from('bravo', 'utf8'), 0, 5, idx);
    } finally {
      closeSync(fd);
    }
    const bump2 = new Date(Date.now() + 120_000);
    utimesSync(file, bump2, bump2);
    const m3 = await e.r.rolloutMeta(file);
    expect(m3?.cwd).toBe('/work/bravo');

    // Atomic replacement to a different cwd invalidates cache even with identical mtime.
    const tmp = file + '.new';
    writeFileSync(tmp, metaLine('/work/gamma'));
    utimesSync(tmp, bump2, bump2);
    renameSync(tmp, file);
    const m4 = await e.r.rolloutMeta(file);
    expect(m4?.cwd).toBe('/work/gamma');

    // Deletion evicts cached entry instead of returning stale metadata.
    rmSync(file);
    expect(await e.r.rolloutMeta(file)).toBeNull();
  });

  test('Resolver.stamp changes on same-size same-mtime SQLite update and atomic record replacement', async () => {
    const e = makeTempEnv();
    const dbDir = join(e.home, '.local', 'share', 'opencode');
    mkdirSync(dbDir, { recursive: true });
    const dbPath = join(dbDir, 'opencode.db');
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, time_created INTEGER, time_updated INTEGER);
      INSERT INTO session VALUES ('ses_stamp01', '/work/demo', 1700000000000, 1700000000000);
    `);
    db.close();

    const fixed = new Date(1_700_000_000_000);
    utimesSync(dbPath, fixed, fixed);
    const proc = { pid: 500, argv: ['opencode'], cwd: '/work/demo' };
    const st1 = await e.r.stamp('opencode', proc, { id: '', source: '' });

    // Same-size in-place SQLite UPDATE with identical mtime restored.
    const db2 = new Database(dbPath);
    db2.run('UPDATE session SET directory = ? WHERE id = ?', ['/work/edit', 'ses_stamp01']);
    db2.close();
    utimesSync(dbPath, fixed, fixed);
    const st2 = await e.r.stamp('opencode', proc, { id: '', source: '' });
    expect(st2).not.toBe(st1);

    // Claude <pid>.json atomic replacement with identical size and mtime changes stamp via inode.
    const claudeSessions = join(e.home, '.claude', 'sessions');
    mkdirSync(claudeSessions, { recursive: true });
    const recPath = join(claudeSessions, '501.json');
    const recA = JSON.stringify({ pid: 501, sessionId: sid(1), startedAt: 1700000000000 });
    const recB = JSON.stringify({ pid: 501, sessionId: sid(2), startedAt: 1700000000000 });
    writeFileSync(recPath, recA);
    utimesSync(recPath, fixed, fixed);
    const cProc = { pid: 501, argv: ['claude'], cwd: '/work/demo' };
    const cs1 = await e.r.stamp('claude', cProc, { id: '', source: '' });
    writeFileSync(recPath + '.new', recB);
    utimesSync(recPath + '.new', fixed, fixed);
    renameSync(recPath + '.new', recPath);
    const cs2 = await e.r.stamp('claude', cProc, { id: '', source: '' });
    expect(cs2).not.toBe(cs1);
  });

  test('tailOneTranscript preserves file identity on JSONL append and resets file identity + cursor on mid-file in-place edit', async () => {
    const e = makeTempEnv();
    const s1 = sid(94);
    const sessDir = join(e.home, '.grok', 'sessions', encodeURIComponent('/work/demo'), s1);
    mkdirSync(sessDir, { recursive: true });
    const updates = join(sessDir, 'updates.jsonl');
    const line1 =
      JSON.stringify({
        method: 'session/update',
        params: {
          _meta: { agentTimestampMs: 1_700_000_001_000 },
          update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'PROMPT-ALPHA' } },
        },
      }) + '\n';
    const padLine =
      JSON.stringify({
        method: 'session/update',
        params: {
          _meta: { agentTimestampMs: 1_700_000_002_000 },
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'P'.repeat(5000) } },
        },
      }) + '\n';
    writeFileSync(updates, line1 + padLine);

    const init = await tailOneTranscript(e.r, { kind: 'grok', session: s1, from: 0, back: true });
    expect(init.file).toBeTruthy();
    expect(JSON.stringify(init.events)).toContain('PROMPT-ALPHA');

    // Pure append keeps the same `file` identity and delivers only the appended line.
    const line3 =
      JSON.stringify({
        method: 'session/update',
        params: {
          _meta: { agentTimestampMs: 1_700_000_003_000 },
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'APPENDED-1' } },
        },
      }) + '\n';
    appendFileSync(updates, line3);
    const appended = await tailOneTranscript(e.r, { kind: 'grok', session: s1, from: init.next, back: false });
    expect(appended.file).toBe(init.file);
    expect(appended.first).toBe(init.next);
    expect(JSON.stringify(appended.events)).toContain('APPENDED-1');
    expect(JSON.stringify(appended.events)).not.toContain('PROMPT-ALPHA');

    // In-place mid-file edit (>4 KiB before cursor; trailing 4 KiB unchanged!) + append.
    const fd = openSync(updates, 'r+');
    try {
      writeSync(fd, Buffer.from('BRAVO', 'utf8'), 0, 5, line1.indexOf('ALPHA'));
    } finally {
      closeSync(fd);
    }
    const line4 =
      JSON.stringify({
        method: 'session/update',
        params: {
          _meta: { agentTimestampMs: 1_700_000_004_000 },
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'APPENDED-2' } },
        },
      }) + '\n';
    appendFileSync(updates, line4);

    const rewritten = await tailOneTranscript(e.r, { kind: 'grok', session: s1, from: appended.next, back: false });
    expect(rewritten.file).not.toBe(appended.file);
    expect(rewritten.first).toBe(0);
    expect(JSON.stringify(rewritten.events)).toContain('PROMPT-BRAVO');
    expect(JSON.stringify(rewritten.events)).toContain('APPENDED-2');
  });

  test('tailOneTranscript detects OpenCode in-place message/part updates and wakes tailTranscripts while keeping file stable on pure append', async () => {
    const e = makeTempEnv();
    const s1 = 'ses_mut0001';
    const dbDir = join(e.home, '.local', 'share', 'opencode');
    mkdirSync(dbDir, { recursive: true });
    const dbPath = join(dbDir, 'opencode.db');
    const db = new Database(dbPath);
    try {
      db.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER);
        CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
        CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
        INSERT INTO session VALUES ('${s1}', '/work/demo', 'Mutable', 1700000000000, 1700000001000);
        INSERT INTO message VALUES ('m1', '${s1}', 1700000000100, '{"role":"user"}');
        INSERT INTO part VALUES ('p1', 'm1', '${s1}', 1700000000101, '{"type":"text","text":"Hi"}');
        INSERT INTO message VALUES ('m2', '${s1}', 1700000000200, '{"role":"assistant"}');
        INSERT INTO part VALUES ('p2', 'm2', '${s1}', 1700000000201, '{"type":"text","text":"Streaming..."}');
      `);

      const init = await tailOneTranscript(e.r, { kind: 'opencode', session: s1, from: 0, back: true });
      expect(init.next).toBe(2);
      expect(JSON.stringify(init.events)).toContain('Streaming...');

      // Pure append of message 3 keeps `file` identical and returns only message 3.
      db.exec(`
        INSERT INTO message VALUES ('m3', '${s1}', 1700000000300, '{"role":"user"}');
        INSERT INTO part VALUES ('p3', 'm3', '${s1}', 1700000000301, '{"type":"text","text":"Follow-up"}');
      `);
      const appended = await tailOneTranscript(e.r, { kind: 'opencode', session: s1, from: init.next, back: false });
      expect(appended.file).toBe(init.file);
      expect(appended.first).toBe(2);
      expect(appended.next).toBe(3);
      expect(JSON.stringify(appended.events)).toContain('Follow-up');

      // In-place update to an existing part on message m2 (< from=3) changes `file`, resets first=0, and wakes long-poll!
      let notify: ((ev: string, fn: string) => void) | undefined;
      const watchReady = Promise.withResolvers<void>();
      const fakeWatch = ((_dir: string, _opts: { persistent?: boolean }, cb: (ev: string, fn: string | null) => void) => {
        notify = cb;
        watchReady.resolve();
        return {
          on() {
            return this;
          },
          close() {},
        } as unknown as FSWatcher;
      }) as unknown as typeof fsWatch;

      const waiting = tailTranscripts(e.r, [{ kind: 'opencode', session: s1, from: appended.next }], 5000, { watchDir: fakeWatch });
      await watchReady.promise;
      db.run('UPDATE part SET data = ? WHERE id = ?', ['{"type":"text","text":"Final completed answer"}', 'p2']);
      notify?.('change', 'opencode.db-wal');

      const [updated] = await waiting;
      expect(updated?.file).not.toBe(appended.file);
      expect(updated?.first).toBe(0);
      expect(updated?.next).toBe(3);
      expect(JSON.stringify(updated?.events)).toContain('Final completed answer');
    } finally {
      db.close();
    }
  });

  test('JSONL unchanged fast-path does 0 content reads, utimesSync verifies without reset & updates stamp, and mid-file tamper resets on same-size edit or append', async () => {
    const e = makeTempEnv();
    const s1 = sid(95);
    const sessDir = join(e.home, '.grok', 'sessions', encodeURIComponent('/work/demo'), s1);
    mkdirSync(sessDir, { recursive: true });
    const updates = join(sessDir, 'updates.jsonl');
    const line1 =
      JSON.stringify({
        method: 'session/update',
        params: {
          _meta: { agentTimestampMs: 1_700_000_001_000 },
          update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'PROMPT-ALPHA' } },
        },
      }) + '\n';
    const padLine =
      JSON.stringify({
        method: 'session/update',
        params: {
          _meta: { agentTimestampMs: 1_700_000_002_000 },
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'P'.repeat(5000) } },
        },
      }) + '\n';
    writeFileSync(updates, line1 + padLine);

    let fhReads = 0;
    const origOpen = e.r.openTranscript.bind(e.r);
    e.r.openTranscript = async (kind, id) => {
      const opened = await origOpen(kind, id);
      const origRead = opened.fh.read.bind(opened.fh);
      opened.fh.read = (async (...args: Parameters<typeof origRead>) => {
        fhReads++;
        return origRead(...args);
      }) as typeof opened.fh.read;
      return opened;
    };

    const addon = requireNativeAddon();
    const verifySpy = spyOn(addon, 'ioVerifyFilePrefixFd');
    const advanceSpy = spyOn(addon, 'ioAdvanceFilePrefixFd');
    try {
      const init = await tailOneTranscript(e.r, { kind: 'grok', session: s1, from: 0, back: true });
      expect(init.file).toBeTruthy();

      // 1. Unchanged JSONL forward poll: 0 content reads, 0 prefix verifications, 0 advances.
      fhReads = 0;
      verifySpy.mockClear();
      advanceSpy.mockClear();
      const idle1 = await tailOneTranscript(e.r, { kind: 'grok', session: s1, from: init.next, back: false });
      const idle2 = await tailOneTranscript(e.r, { kind: 'grok', session: s1, from: init.next, back: false });
      expect(idle1).toMatchObject({ file: init.file, first: init.next, next: init.next, events: [] });
      expect(idle2).toMatchObject({ file: init.file, first: init.next, next: init.next, events: [] });
      expect(fhReads).toBe(0);
      expect(verifySpy).toHaveBeenCalledTimes(0);
      expect(advanceSpy).toHaveBeenCalledTimes(0);

      // 2. utimesSync (metadata change, identical size & content): verifies once without reset,
      // skips tailJsonlTranscript, and refreshes cursor stamp so subsequent polls are 0-read again.
      const t1 = new Date(Date.now() + 60_000);
      utimesSync(updates, t1, t1);
      fhReads = 0;
      verifySpy.mockClear();
      advanceSpy.mockClear();
      const touched = await tailOneTranscript(e.r, { kind: 'grok', session: s1, from: init.next, back: false });
      expect(touched).toMatchObject({ file: init.file, first: init.next, next: init.next, events: [] });
      expect(verifySpy).toHaveBeenCalledTimes(1);
      expect(fhReads).toBe(0);
      expect(advanceSpy).toHaveBeenCalledTimes(0);

      fhReads = 0;
      verifySpy.mockClear();
      const afterTouchIdle = await tailOneTranscript(e.r, { kind: 'grok', session: s1, from: init.next, back: false });
      expect(afterTouchIdle).toMatchObject({ file: init.file, first: init.next, next: init.next, events: [] });
      expect(fhReads).toBe(0);
      expect(verifySpy).toHaveBeenCalledTimes(0);

      // 3. Mid-file tamper + same-size + utimesSync: MUST verify and reset cursor & file ID.
      const fd1 = openSync(updates, 'r+');
      try {
        writeSync(fd1, Buffer.from('BRAVO', 'utf8'), 0, 5, line1.indexOf('ALPHA'));
      } finally {
        closeSync(fd1);
      }
      const t2 = new Date(Date.now() + 120_000);
      utimesSync(updates, t2, t2);
      verifySpy.mockClear();
      const sameSizeReset = await tailOneTranscript(e.r, { kind: 'grok', session: s1, from: init.next, back: false });
      expect(verifySpy).toHaveBeenCalledTimes(1);
      expect(sameSizeReset.file).not.toBe(init.file);
      expect(sameSizeReset.first).toBe(0);
      expect(sameSizeReset.next).toBe(init.next);
      expect(JSON.stringify(sameSizeReset.events)).toContain('PROMPT-BRAVO');

      // 4. Mid-file tamper + append (growth): MUST ALWAYS run full verifyPrefix and reset cursor & file ID.
      const fd2 = openSync(updates, 'r+');
      try {
        writeSync(fd2, Buffer.from('CHARL', 'utf8'), 0, 5, line1.indexOf('ALPHA'));
      } finally {
        closeSync(fd2);
      }
      const line3 =
        JSON.stringify({
          method: 'session/update',
          params: {
            _meta: { agentTimestampMs: 1_700_000_005_000 },
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'APPENDED-AFTER-TAMPER' } },
          },
        }) + '\n';
      appendFileSync(updates, line3);
      verifySpy.mockClear();
      const growReset = await tailOneTranscript(e.r, { kind: 'grok', session: s1, from: sameSizeReset.next, back: false });
      expect(verifySpy).toHaveBeenCalledTimes(1);
      expect(growReset.file).not.toBe(sameSizeReset.file);
      expect(growReset.first).toBe(0);
      expect(JSON.stringify(growReset.events)).toContain('PROMPT-CHARL');
      expect(JSON.stringify(growReset.events)).toContain('APPENDED-AFTER-TAMPER');
    } finally {
      verifySpy.mockRestore();
      advanceSpy.mockRestore();
    }
  });

  test('concurrent tailOneTranscript coalesces to 1 verification, aborting caller A does not abort caller B, and aborting all cancels underlying verify', async () => {
    const e = makeTempEnv();
    const s1 = sid(96);
    const sessDir = join(e.home, '.grok', 'sessions', encodeURIComponent('/work/demo'), s1);
    mkdirSync(sessDir, { recursive: true });
    const updates = join(sessDir, 'updates.jsonl');
    const mkLine = (text: string, ts: number) =>
      JSON.stringify({
        method: 'session/update',
        params: {
          _meta: { agentTimestampMs: ts },
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
        },
      }) + '\n';
    writeFileSync(updates, mkLine('BASE-LINE', 1_700_000_001_000));

    const init = await tailOneTranscript(e.r, { kind: 'grok', session: s1, from: 0, back: true });
    let statDoneCount = 0;
    let statTarget = 0;
    let statReached = Promise.withResolvers<void>();
    const waitStats = async (n: number) => {
      statDoneCount = 0;
      statTarget = n;
      statReached = Promise.withResolvers<void>();
      return statReached.promise;
    };
    const origOpen = e.r.openTranscript.bind(e.r);
    e.r.openTranscript = async (kind, id) => {
      const opened = await origOpen(kind, id);
      const origStat = opened.fh.stat.bind(opened.fh);
      opened.fh.stat = (async (...args: Parameters<typeof origStat>) => {
        const res = await origStat(...args);
        statDoneCount++;
        if (statTarget > 0 && statDoneCount >= statTarget) statReached.resolve();
        return res;
      }) as typeof opened.fh.stat;
      return opened;
    };
    const flushMicrotasks = async () => {
      for (let i = 0; i < 4; i++) await Promise.resolve();
    };

    const addon = requireNativeAddon();
    const origVerify = addon.ioVerifyFilePrefixFd.bind(addon);
    let verifyCalls = 0;
    let gate = Promise.withResolvers<void>();
    let started = Promise.withResolvers<void>();
    const cancelRef: { token: { readonly isCancelled: boolean } | null } = { token: null };
    const verifySpy = spyOn(addon, 'ioVerifyFilePrefixFd').mockImplementation(async (fd, off, proof, requireNewline, checkStat, cancel) => {
      verifyCalls++;
      cancelRef.token = cancel ?? null;
      started.resolve();
      await gate.promise;
      return origVerify(fd, off, proof, requireNewline, checkStat, cancel);
    });
    try {
      // 1. Append a line, launch caller A (leader) and caller B (follower) concurrently.
      // Aborting caller A must NOT abort caller B or close leader's fd before verify completes.
      appendFileSync(updates, mkLine('CONC-APPEND-1', 1_700_000_002_000));
      const acA = new AbortController();
      const acB = new AbortController();
      const pA = tailOneTranscript(e.r, { kind: 'grok', session: s1, from: init.next, back: false }, { signal: acA.signal });
      await started.promise;
      const bJoined = waitStats(1);
      const pB = tailOneTranscript(e.r, { kind: 'grok', session: s1, from: init.next, back: false }, { signal: acB.signal });
      await bJoined;
      await flushMicrotasks();
      acA.abort(new DOMException('caller A aborted', 'AbortError'));
      await expect(pA).rejects.toThrow();
      expect(cancelRef.token?.isCancelled).toBe(false);

      gate.resolve();
      const resB = await pB;
      expect(verifyCalls).toBe(1);
      expect(resB.file).toBe(init.file);
      expect(resB.first).toBe(init.next);
      expect(JSON.stringify(resB.events)).toContain('CONC-APPEND-1');

      // 2. Three concurrent callers on growth coalesce to 1 verification and all succeed cleanly
      // without corrupting or sharing any NativePrefixHasher.
      verifyCalls = 0;
      gate = Promise.withResolvers<void>();
      started = Promise.withResolvers<void>();
      appendFileSync(updates, mkLine('CONC-APPEND-2', 1_700_000_003_000));
      const p1 = tailOneTranscript(e.r, { kind: 'grok', session: s1, from: resB.next, back: false });
      await started.promise;
      const followersJoined = waitStats(2);
      const p2 = tailOneTranscript(e.r, { kind: 'grok', session: s1, from: resB.next, back: false });
      const p3 = tailOneTranscript(e.r, { kind: 'grok', session: s1, from: resB.next, back: false });
      await followersJoined;
      await flushMicrotasks();
      gate.resolve();
      const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
      expect(verifyCalls).toBe(1);
      for (const res of [r1, r2, r3]) {
        expect(res.file).toBe(resB.file);
        expect(res.first).toBe(resB.next);
        expect(JSON.stringify(res.events)).toContain('CONC-APPEND-2');
      }

      // 3. Aborting ALL concurrent waiters cancels the underlying verification and evicts the in-flight slot.
      verifyCalls = 0;
      gate = Promise.withResolvers<void>();
      started = Promise.withResolvers<void>();
      const bump = new Date(Date.now() + 90_000);
      utimesSync(updates, bump, bump);
      const acC = new AbortController();
      const acD = new AbortController();
      const pC = tailOneTranscript(e.r, { kind: 'grok', session: s1, from: r1.next, back: false }, { signal: acC.signal });
      await started.promise;
      const dJoined = waitStats(1);
      const pD = tailOneTranscript(e.r, { kind: 'grok', session: s1, from: r1.next, back: false }, { signal: acD.signal });
      await dJoined;
      await flushMicrotasks();
      acC.abort(new DOMException('caller C aborted', 'AbortError'));
      await expect(pC).rejects.toThrow();
      expect(cancelRef.token?.isCancelled).toBe(false);
      acD.abort(new DOMException('caller D aborted', 'AbortError'));
      await expect(pD).rejects.toThrow();
      expect(cancelRef.token?.isCancelled).toBe(true);
      gate.resolve();
      await flushMicrotasks();

      // A fresh caller after full abort runs cleanly without seeing the aborted promise.
      gate = Promise.withResolvers<void>();
      gate.resolve();
      started = Promise.withResolvers<void>();
      const fresh = await tailOneTranscript(e.r, { kind: 'grok', session: s1, from: r1.next, back: false });
      expect(verifyCalls).toBe(2);
      expect(fresh).toMatchObject({ file: r1.file, first: r1.next, next: r1.next, events: [] });
    } finally {
      gate.resolve();
      verifySpy.mockRestore();
    }
  });

  test('OpenCode unchanged fast-path skips SQLite queries (including on 0444/0555) while UPDATE part invalidates sqliteStamp and resets', async () => {
    const e = makeTempEnv();
    const s1 = 'ses_fast0001';
    const dbDir = join(e.home, '.local', 'share', 'opencode');
    mkdirSync(dbDir, { recursive: true });
    const dbPath = join(dbDir, 'opencode.db');
    const db = new Database(dbPath);
    try {
      db.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER);
        CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
        CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
        INSERT INTO session VALUES ('${s1}', '/work/demo', 'Fast-path OC', 1700000000000, 1700000001000);
        INSERT INTO message VALUES ('m1', '${s1}', 1700000000100, '{"role":"user"}');
        INSERT INTO part VALUES ('p1', 'm1', '${s1}', 1700000000101, '{"type":"text","text":"Hello OC"}');
        INSERT INTO message VALUES ('m2', '${s1}', 1700000000200, '{"role":"assistant"}');
        INSERT INTO part VALUES ('p2', 'm2', '${s1}', 1700000000201, '{"type":"text","text":"Draft reply"}');
      `);

      const init = await tailOneTranscript(e.r, { kind: 'opencode', session: s1, from: 0, back: true });
      expect(init.next).toBe(2);
      expect(init.title).toBe('Fast-path OC');

      const withDbSpy = spyOn(e.r.sqlWorker(), 'withDb');
      try {
        // 1. Unchanged forward poll on WAL DB performs 0 SQLite queries.
        const idle = await tailOneTranscript(e.r, { kind: 'opencode', session: s1, from: init.next, back: false });
        expect(idle).toMatchObject({ file: init.file, first: 2, next: 2, title: 'Fast-path OC', events: [] });
        expect(withDbSpy).toHaveBeenCalledTimes(0);

        // 2. In-place UPDATE part invalidates sqliteStamp -> queries SQLite and resets cursor + file ID.
        db.run('UPDATE part SET data = ? WHERE id = ?', ['{"type":"text","text":"Final reply"}', 'p2']);
        const updated = await tailOneTranscript(e.r, { kind: 'opencode', session: s1, from: init.next, back: false });
        expect(withDbSpy).toHaveBeenCalledTimes(1);
        expect(updated.file).not.toBe(init.file);
        expect(updated.first).toBe(0);
        expect(updated.next).toBe(2);
        expect(JSON.stringify(updated.events)).toContain('Final reply');

        // 3. Subsequent unchanged poll hits the fast-path again with 0 SQLite queries.
        withDbSpy.mockClear();
        const idleAfter = await tailOneTranscript(e.r, { kind: 'opencode', session: s1, from: updated.next, back: false });
        expect(idleAfter).toMatchObject({ file: updated.file, first: 2, next: 2, title: 'Fast-path OC', events: [] });
        expect(withDbSpy).toHaveBeenCalledTimes(0);
      } finally {
        withDbSpy.mockRestore();
      }
    } finally {
      db.close();
    }

    // 4. Strictly read-only 0444 DB inside 0555 directory: sqliteStamp succeeds read-only and
    // unchanged forward polls skip SQLite completely without mutating files.
    const eRo = makeTempEnv();
    const roDir = join(eRo.home, '.local', 'share', 'opencode');
    mkdirSync(roDir, { recursive: true });
    const roPath = join(roDir, 'opencode.db');
    const roDb = new Database(roPath);
    try {
      roDb.exec(`
        CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER);
        CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
        CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
        INSERT INTO session VALUES ('${s1}', '/work/demo', 'ReadOnly OC', 1700000000000, 1700000001000);
        INSERT INTO message VALUES ('m1', '${s1}', 1700000000100, '{"role":"user"}');
        INSERT INTO part VALUES ('p1', 'm1', '${s1}', 1700000000101, '{"type":"text","text":"RO prompt"}');
      `);
    } finally {
      roDb.close();
    }
    chmodSync(roPath, 0o444);
    chmodSync(roDir, 0o555);
    try {
      const roInit = await tailOneTranscript(eRo.r, { kind: 'opencode', session: s1, from: 0, back: true });
      expect(roInit.next).toBe(1);
      const roSpy = spyOn(eRo.r.sqlWorker(), 'withDb');
      try {
        const roIdle = await tailOneTranscript(eRo.r, { kind: 'opencode', session: s1, from: roInit.next, back: false });
        expect(roIdle).toMatchObject({ file: roInit.file, first: 1, next: 1, title: 'ReadOnly OC', events: [] });
        expect(roSpy).toHaveBeenCalledTimes(0);
      } finally {
        roSpy.mockRestore();
      }
    } finally {
      chmodSync(roDir, 0o755);
      chmodSync(roPath, 0o644);
    }
  });
});
