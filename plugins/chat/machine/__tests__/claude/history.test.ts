// Claude Code's sessions and their import, from transcripts in temporary
// homes: the recorded transcript of a headless session
// (spec/vectors/chat/claude/claude-transcript-headless.jsonl) gives the
// events of the golden file testdata/golden/history.golden.json.
import { describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CLAUDE_MAX_NAME, Resolver, claudeEscape } from '../../../../../backend/machine/agents/sessions.ts';
import { ChatProtoError, Code, EventType, type Event } from '../../../../../backend/shared/proto/chatproto/index.ts';
import type { HistoryParams, RunParams, SessionsParams } from '../../adapter.ts';
import { claudeAdapter } from '../../claude/adapter.ts';
import { historyOf } from '../../claude/history.ts';
import { GOLDEN, VECTORS, devSdk, isolateHome, tempDir } from './testing.ts';

isolateHome();

/** The session of the recorded transcript. */
const HEADLESS = '00000000-0000-4000-8000-000000000001';

/** A home with the recorded transcript in the projects directory of /work. */
function claudeHome(): { home: string; env: Record<string, string>; dir: string } {
  const home = tempDir('chh');
  const dir = join(home, '.claude', 'projects', '-work');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, HEADLESS + '.jsonl'), readFileSync(join(VECTORS, 'claude-transcript-headless.jsonl')), { mode: 0o600 });
  return { home, env: { HOME: home }, dir };
}

const sig = () => AbortSignal.timeout(20_000);
const run = (env: Record<string, string>, cwd = '/work'): RunParams => ({
  kind: 'claude',
  argv: [],
  env,
  cwd,
  procs: null as never,
  logger: () => {},
});
const hp = (env: Record<string, string>, o: Partial<HistoryParams> = {}): HistoryParams => ({
  ...run(env),
  sessionId: HEADLESS,
  after: '',
  ...o,
});

async function readHistory(p: HistoryParams): Promise<Event[]> {
  const evs: Event[] = [];
  await claudeAdapter({ sdk: devSdk }).history(p, (ev) => evs.push(ev), sig());
  return evs;
}

const codeOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return 'no error';
  } catch (e) {
    return e instanceof ChatProtoError ? e.code : String(e);
  }
};

/** A small transcript of a session in cwd. */
const transcriptLines = (cwd: string, prompt: string, ...extra: string[]): string =>
  [
    '{"type":"session-owner","sessionId":"x"}',
    JSON.stringify({ type: 'user', cwd, timestamp: '2026-11-22T10:00:00Z', message: { role: 'user', content: prompt } }),
    ...extra,
  ].join('\n') + '\n';

describe('history', () => {
  test('the recorded conversation and its resumed suffixes match the stored events', async () => {
    const { env } = claudeHome();
    const expected = (JSON.parse(readFileSync(join(GOLDEN, 'history.golden.json'), 'utf8')) as { events: Event[] }).events;
    const stored = async (after = '') => (await readHistory(hp(env, { after }))).map(({ at: _, ...event }) => event);
    expect(await stored()).toEqual(expected);
    // Resume within the first response or just after a turn already closed by the host.
    const first = expected.findIndex((e) => e.item === 'msg_0001/1');
    const last = expected.findIndex((e) => e.item === 'msg_0030/0');
    expect(await stored('msg_0001/0')).toEqual(expected.slice(first));
    expect(await stored('msg_0030/0')).toEqual(expected.slice(last + 2));
  });

  test('history rejects missing items, unrelated directories and invalid session references', async () => {
    const { env } = claudeHome();
    expect(await codeOf(readHistory(hp(env, { after: 'msg_9999/0' })))).toBe(Code.NotFound);
    expect(await codeOf(readHistory(hp(env, { cwd: '/elsewhere' })))).toBe(Code.BadRequest);
    expect(await codeOf(readHistory(hp(env, { sessionId: '00000000-0000-4000-8000-000000000099' })))).toBe(Code.NotFound);
    expect(await codeOf(readHistory(hp(env, { sessionId: '../../etc/passwd' })))).toBe(Code.BadRequest);
  });

  test("a whole conversation starts with the session's title, the user's own first; none without one, nor after an item", async () => {
    const { env, dir } = claudeHome();
    const answer = JSON.stringify({
      type: 'assistant',
      cwd: '/work',
      message: { id: 'msg_1', role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
    });
    const titled = '00000000-0000-4000-8000-000000000011';
    const untitled = '00000000-0000-4000-8000-000000000012';
    writeFileSync(
      join(dir, titled + '.jsonl'),
      transcriptLines(
        '/work',
        'the first prompt',
        answer,
        // A short file can exceed the head's line budget before the session is renamed.
        '{"type":"progress"}\n'.repeat(256),
        '{"type":"custom-title","customTitle":"  Mine  "}',
        '{"type":"ai-title","aiTitle":"Made by Claude"}',
      ),
    );
    writeFileSync(join(dir, untitled + '.jsonl'), transcriptLines('/work', 'the first prompt', answer));
    const full = await readHistory(hp(env, { sessionId: titled }));
    expect(full[0]).toMatchObject({ t: EventType.Info, chat: { title: 'Mine' } });
    expect(await readHistory(hp(env, { sessionId: untitled }))).toEqual(full.slice(1));
    expect(await readHistory(hp(env, { sessionId: titled, after: 'msg_1/0' }))).toEqual([]);
  });

  test('a fork uses the top-level UUID across read boundaries, including for tool results', async () => {
    const home = tempDir('chuuid');
    const work = tempDir('chwork');
    const proj = join(home, '.claude', 'projects', claudeEscape(work));
    mkdirSync(proj, { recursive: true });
    const params = hp({ HOME: home }, { cwd: work });
    const id = (n: number) => `20000000-0000-4000-8000-00000000000${n}`;
    const lines: string[] = [];
    const add = (role: 'user' | 'assistant', content: unknown, messageId?: string) => {
      const n = lines.length;
      lines.push(
        JSON.stringify({
          type: role,
          parentUuid: n ? id(n) : null,
          sessionId: params.sessionId,
          cwd: work,
          timestamp: `2026-11-22T10:00:0${n}Z`,
          message: { id: messageId, role, content },
          uuid: id(n + 1),
        }),
      );
    };
    // A nested UUID and a quoted one precede the real field beyond the first read.
    add('user', 'first {"uuid":"fake-user-nested"} ' + 'x'.repeat(70_000));
    add('assistant', [{ type: 'tool_use', id: 'toolu_01', name: 'Bash', input: { command: 'echo ok', uuid: id(9) } }], 'msg_01');
    add('user', [{ type: 'tool_result', tool_use_id: 'toolu_01', content: '{"uuid":"fake-out"}', is_error: false }]);
    add('assistant', [{ type: 'text', text: 'answer one' }], 'msg_02');
    add('user', 'second prompt');
    add('assistant', [{ type: 'text', text: 'answer two' }], 'msg_03');
    writeFileSync(join(proj, `${params.sessionId}.jsonl`), lines.join('\n') + '\n', { mode: 0o600 });

    const evs = await readHistory(params);
    const users = evs.filter((e) => e.t === EventType.User);
    expect(users.map((e) => [e.item, e.entryUuid])).toEqual([
      [id(1), id(1)],
      [id(5), id(5)],
    ]);
    const updates = evs.filter((e) => e.t === EventType.Update);
    expect(updates.map((e) => [e.item, e.entryUuid])).toEqual([
      ['toolu_01', id(2)],
      ['toolu_01', id(3)],
      ['msg_02/0', id(4)],
      ['msg_03/0', id(6)],
    ]);
    // The result shares the tool's item id. Resume after its last occurrence.
    expect(await readHistory({ ...params, after: 'toolu_01' })).toEqual(evs.slice(evs.indexOf(updates[2]!)));

    const forked = await claudeAdapter({ sdk: devSdk }).fork!(
      { ...params, upToMessageId: updates[2]!.entryUuid, client: { name: 'test', version: '0' } },
      sig(),
    );
    const forkedText = await Bun.file(join(proj, `${forked.sessionId}.jsonl`)).text();
    expect(forkedText).toContain('answer one');
    expect(forkedText).not.toContain('second prompt');
    expect(forkedText).not.toContain('answer two');
  });

  test('historyOf retries cleanly if an in-place rewrite shifts offsets between find and resume passes', async () => {
    const { home, dir } = claudeHome();
    const sid = '00000000-0000-4000-8000-000000000022';
    const filePath = join(dir, sid + '.jsonl');
    const a1 = JSON.stringify({
      type: 'assistant',
      cwd: '/work',
      message: { id: 'msg_a', role: 'assistant', content: [{ type: 'text', text: 'first' }] },
    });
    const a2 = JSON.stringify({
      type: 'assistant',
      cwd: '/work',
      message: { id: 'msg_b', role: 'assistant', content: [{ type: 'text', text: 'second' }] },
    });
    writeFileSync(filePath, transcriptLines('/work', 'hello', a1, a2), { mode: 0o600 });

    const r = new Resolver({ home });
    const origOpen = r.openLocated.bind(r);
    let mutated = false;
    r.openLocated = async (kind, id) => {
      const res = await origOpen(kind, id);
      const origRead = res.fh.read.bind(res.fh);
      let passStarts = 0;
      res.fh.read = (async (...args: unknown[]) => {
        const pos = args[3];
        if (pos === 0) passStarts++;
        // On the 3rd read starting from an offset (right as the resume pass begins after describeOpen + find),
        // rewrite the file in place with extra prefix padding so the old byte offset no longer points at msg_a!
        if (!mutated && passStarts === 2 && typeof pos === 'number' && pos > 0) {
          mutated = true;
          writeFileSync(filePath, transcriptLines('/work', 'hello with extra prefix padding that shifts all byte offsets', a1, a2), {
            mode: 0o600,
          });
        }
        return (origRead as (...a: unknown[]) => unknown)(...args);
      }) as typeof origRead;
      return res;
    };

    const emitted: Event[] = [];
    await historyOf(r, { sessionId: sid, cwd: '/work', after: 'msg_a/0' }, (ev) => emitted.push(ev), sig());
    expect(mutated).toBe(true);
    expect(emitted.some((e) => e.item === 'msg_b/0')).toBe(true);
    expect(emitted.some((e) => e.item === 'msg_a/0')).toBe(false);
    r.close();
  });
});

describe('sessions', () => {
  test("a directory's transcripts, the latest first, a page at a time; another directory's, files not the user's own and names no session's left out", async () => {
    const { env, dir } = claudeHome();
    const write = (name: string, content: string, mod: Date) => {
      const p = join(dir, name);
      writeFileSync(p, content, { mode: 0o600 });
      utimesSync(p, mod, mod);
    };
    const base = Date.UTC(2026, 10, 22, 10);
    const at = (h: number) => new Date(base + h * 3_600_000);
    utimesSync(join(dir, HEADLESS + '.jsonl'), at(0), at(0));
    write(
      '00000000-0000-4000-8000-000000000002.jsonl',
      transcriptLines(
        '/work',
        'fix the\n  tests',
        '{"type":"ai-title","aiTitle":"Fix tests"}',
        '{"type":"custom-title","customTitle":"My name"}',
      ),
      at(2),
    );
    write('00000000-0000-4000-8000-000000000003.jsonl', transcriptLines('/work', 'first prompt'), at(1));
    // Another directory of the same escaped name.
    write('00000000-0000-4000-8000-000000000004.jsonl', transcriptLines('/wo-rk', 'other'), at(3));
    write('not-a-session.jsonl', transcriptLines('/work', 'x'), at(4));
    // No conversation yet.
    write('00000000-0000-4000-8000-000000000005.jsonl', '{"type":"session-owner"}\n', at(5));
    // A link to a transcript elsewhere.
    const outside = join(tempDir('cho'), 'o.jsonl');
    writeFileSync(outside, transcriptLines('/work', 'linked'));
    symlinkSync(outside, join(dir, '00000000-0000-4000-8000-000000000006.jsonl'));

    const sp = (o: Partial<SessionsParams> = {}): SessionsParams => ({
      ...run(env),
      cursor: '',
      ...o,
    });
    const { sessions, next } = await claudeAdapter({ sdk: devSdk }).sessions(sp(), sig());
    expect(next).toBe('');
    expect(sessions.map((s) => s.sessionId.slice(-1))).toEqual(['2', '3', '1']);
    expect(sessions.map((s) => s.title)).toEqual(['My name', 'first prompt', '回复问候语']);
    for (const s of sessions) {
      expect(s.cwd).toBe('/work');
      expect(s.updatedAt).toMatch(/^2026-11-22T1[0-2]:00:00Z$/);
    }

    // A page at a time.
    const paged: string[] = [];
    let cursor = '';
    const one = claudeAdapter({ sdk: devSdk, sessionsPage: 1 });
    for (let i = 0; i < 5; i++) {
      const page = await one.sessions(sp({ cursor }), sig());
      paged.push(...page.sessions.map((s) => s.sessionId.slice(-1)));
      if (page.next === '') break;
      cursor = page.next;
    }
    expect(paged).toEqual(['2', '3', '1']);
    expect(await codeOf(claudeAdapter({ sdk: devSdk }).sessions(sp({ cursor: 'x' }), sig()))).toBe(Code.BadRequest);
    expect(await codeOf(claudeAdapter({ sdk: devSdk }).sessions(sp({ cwd: 'relative' }), sig()))).toBe(Code.BadRequest);
    expect((await claudeAdapter({ sdk: devSdk }).sessions(sp({ cwd: '/nowhere' }), sig())).sessions).toEqual([]);
  });

  test("a long directory's transcripts are in the directories that start with the first 200 characters of its escaped name", async () => {
    const { env, home } = claudeHome();
    const long = '/' + 'a'.repeat(230);
    const dir = join(home, '.claude', 'projects', claudeEscape(long).slice(0, CLAUDE_MAX_NAME) + '-h4sh');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '00000000-0000-4000-8000-000000000007.jsonl'), transcriptLines(long, 'long'));
    const { sessions } = await claudeAdapter({ sdk: devSdk }).sessions({ ...run(env, long), cursor: '' }, sig());
    expect(sessions.map((s) => s.title)).toEqual(['long']);
  });
});
