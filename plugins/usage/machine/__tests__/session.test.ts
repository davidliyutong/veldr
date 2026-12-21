import { lookupModelPriceEntry as modelPricing } from '../../../../backend/shared/testdata/pricing.ts';
// One session's usage: the same numbers as the spend counts for its
// transcripts, each response once across them, the latest request's model
// and context (not a subagent's, not a made-up message), no content in the
// answer, the cost cache's and the last read's records used, bounds, two
// reads at once, and the read ending with its request.
import { afterAll, describe, expect, test } from 'bun:test';
import { appendFileSync, closeSync, openSync, renameSync, utimesSync, writeFileSync, writeSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { waitFor } from '../../../../backend/kernel/testing.ts';
import { removeHomes, tempHome, testEnv, testNowSec, write } from '../../tests/fixtures/testdata/machine.ts';
import type { UsageEnv } from '../env.ts';
import { openRegular } from '../logs.ts';
import { selectPriceTier as tierOf, tierCost, type PriceTier as Tier } from '../../../pricing/shared/index.ts';
import { CostScanner, type CostReport } from '../scan.ts';
import {
  SESSION_LIMITS,
  SessionReader,
  cutModel,
  locateClaudeByCwd,
  locateCodexByCwd,
  locateGrokSession,
  locateKimiSession,
  readAntigravitySessionUsage,
  readOpenCodeSessionUsage,
  type SessionLimits,
  type SessionUsage,
  type Transcript,
} from '../session.ts';
import { Resolver } from '../../../../backend/machine/agents/sessions.ts';

import { near } from '../../tests/fixtures/testdata/costs.ts';
import { antigravitySession } from '../../tests/fixtures/testdata/antigravity.ts';

afterAll(removeHomes);

const MARKER = 'MARKER-5f1c-SECRET';

/** An assistant line as Claude Code 2.1.330 writes it: one content block
 * of a response. */
const claudeAssistant = (id: string, sec: number, model: string, usage: string, block: string, sidechain: boolean) =>
  `{"parentUuid":"8490b89a","isSidechain":${sidechain},"message":{"model":${JSON.stringify(model)},"id":${JSON.stringify(id)},"type":"message","role":"assistant","content":[${block}],"stop_reason":"tool_use","usage":${usage}},"type":"assistant","uuid":"54b56f9f-${sec}","timestamp":"2026-11-21T19:42:${String(sec % 60).padStart(2, '0')}.031Z","cwd":"/home/dev/project","sessionId":"e6cdc860-1055-488f-9ed2-8b8019061bb9","version":"2.1.330"}\n`;

const usages = [
  ['msg_1', 2, 22324, 31717, 571, 402, 3],
  ['msg_2', 2, 701, 54041, 172, 0, 2],
  ['msg_3', 2, 203, 54742, 190, 0, 2],
] as const;

/** A transcript in the shapes of Claude Code 2.1.330's, every text the
 * marker: responses logged block by block, their cache writes of an hour. */
function claude2130(): string {
  const blocks = [
    `{"type":"thinking","thinking":"","signature":"${MARKER}"}`,
    `{"type":"text","text":"${MARKER} I will write it."}`,
    `{"type":"tool_use","id":"toolu_01","name":"Write","input":{"file_path":"/home/dev/${MARKER}.txt","content":"${MARKER}"}}`,
  ];
  let s = `{"type":"user","message":{"role":"user","content":"${MARKER} write a file"},"timestamp":"2026-11-21T19:42:41.240Z"}\n`;
  s += `{"type":"attachment","attachment":{"type":"skill_listing","content":"${MARKER}${' skill'.repeat(20000)}"},"timestamp":"2026-11-21T19:42:41.300Z"}\n`;
  let sec = 44;
  for (const [id, input, cw, cr, out, think, lines] of usages) {
    const u = `{"input_tokens":${input},"cache_creation_input_tokens":${cw},"cache_read_input_tokens":${cr},"output_tokens":${out},"output_tokens_details":{"thinking_tokens":${think}},"cache_creation":{"ephemeral_1h_input_tokens":${cw},"ephemeral_5m_input_tokens":0}}`;
    for (let j = 0; j < lines; j++) s += claudeAssistant(id, sec++, 'claude-haiku-5-5', u, blocks[(3 - lines + j) % 3]!, false);
    s += `{"type":"user","message":{"role":"user","content":[{"tool_use_id":"toolu_01","type":"tool_result","content":"${MARKER}"}]},"toolUseResult":{"content":"${MARKER}"}}\n`;
  }
  return s + `{"type":"last-prompt","lastPrompt":"${MARKER}"}\n`;
}

/** A rollout in the shapes of Codex 0.170.0's: two responses, their token
 * counts (replays), the model's context window. */
const codex0170 = `{"timestamp":"2026-11-21T19:43:47.797Z","ordinal":0,"type":"session_meta","payload":{"id":"01a1","cwd":"/home/dev/project","base_instructions":{"text":"${MARKER}"}}}
{"timestamp":"2026-11-21T19:44:01.088Z","ordinal":9,"type":"turn_context","payload":{"turn_id":"t1","cwd":"/home/dev/project","model":"gpt-6.1-sol"}}
{"timestamp":"2026-11-21T19:44:03.027Z","ordinal":13,"type":"event_msg","payload":{"type":"item_completed","turn_id":"t1","item":{"type":"AgentMessage","content":[{"type":"Text","text":"${MARKER}"}]}}}
{"timestamp":"2026-11-21T19:44:03.431Z","ordinal":16,"type":"token_usage_record","payload":{"turn_id":"t1","response_id":"resp_1","usage":{"input_tokens":26763,"cached_input_tokens":13312,"cache_write_input_tokens":0,"output_tokens":46,"reasoning_output_tokens":0}}}
{"timestamp":"2026-11-21T19:44:04.504Z","ordinal":19,"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":26763},"last_token_usage":{"input_tokens":26763,"cached_input_tokens":13312,"output_tokens":46},"model_context_window":828400},"rate_limits":{"primary":{"used_percent":49.0}}}}
{"timestamp":"2026-11-21T19:44:07.894Z","ordinal":24,"type":"token_usage_record","payload":{"turn_id":"t1","response_id":"resp_2","usage":{"input_tokens":26834,"cached_input_tokens":26624,"cache_write_input_tokens":0,"output_tokens":107,"reasoning_output_tokens":84}}}
{"timestamp":"2026-11-21T19:44:07.896Z","ordinal":25,"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":53597},"last_token_usage":{"input_tokens":26834,"cached_input_tokens":26624,"output_tokens":107},"model_context_window":828400}}}
{"timestamp":"2026-11-21T19:44:07.920Z","ordinal":26,"type":"event_msg","payload":{"type":"token_count","info":null,"rate_limits":{"primary":{"used_percent":50.0}}}}
`;

const codexLegacy = `{"timestamp":"2026-11-14T10:00:00Z","type":"turn_context","payload":{"model":"gpt-5.3-codex","cwd":"/work/gamma"}}
{"timestamp":"2026-11-14T10:00:01Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":100},"last_token_usage":{"input_tokens":100,"cached_input_tokens":0,"output_tokens":10}}}}
{"timestamp":"2026-11-14T10:00:02Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":100},"last_token_usage":{"input_tokens":100,"cached_input_tokens":0,"output_tokens":10}}}}
{"timestamp":"2026-11-14T10:00:03Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":250},"last_token_usage":{"input_tokens":150,"cached_input_tokens":50,"output_tokens":20}}}}
`;

/** The transcripts at paths, each opened by its name as a regular file. */
const byName = (...paths: string[]): Transcript[] => paths.map((p) => ({ path: p, open: () => openRegular(p) }));

type OpenCodeMessage = {
  id: string;
  session: string;
  sec: number;
  cost: number;
  input: number;
  output: number;
  cached?: number;
  provider?: string;
  model?: string;
};

function openCode(
  home: string,
  sessions: [id: string, cwd: string, created: number, updated?: number, parent?: string][],
  messages: OpenCodeMessage[],
) {
  const path = join(home, '.local/share/opencode/opencode.db');
  if (sessions.length) write(path, '');
  const db = new DatabaseSync(path);
  try {
    if (sessions.length) {
      db.exec('CREATE TABLE session (id text PRIMARY KEY, parent_id text, directory text, time_created integer, time_updated integer)');
      db.exec('CREATE TABLE message (id text PRIMARY KEY, session_id text, time_created integer, time_updated integer, data text)');
      const insert = db.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?)');
      for (const [id, cwd, created, updated = created, parent = null] of sessions)
        insert.run(id, parent, cwd, created * 1000, updated * 1000);
    }
    const insert = db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)');
    for (const { id, session, sec, model, provider, cost, input, output, cached } of messages) {
      const time = sec * 1000;
      insert.run(
        id,
        session,
        time,
        time,
        JSON.stringify({
          role: 'assistant',
          time: { created: time },
          modelID: model ?? 'deepseek-v4-flash',
          providerID: provider ?? 'deepseek',
          cost,
          tokens: { input, output, reasoning: 0, cache: { read: cached ?? 0, write: 0 } },
        }),
      );
    }
    return path;
  } finally {
    db.close();
  }
}

function setup(l: Partial<SessionLimits> = {}) {
  const home = tempHome();
  const e = testEnv(home);
  const scanner = new CostScanner(e.base);
  const reader = new SessionReader(scanner, { ...SESSION_LIMITS, ...l });
  return {
    home,
    e,
    scanner,
    reader,
    cost: (provider: string, files: Transcript[], own?: Record<string, Tier>, env: UsageEnv = e) => reader.cost(env, provider, files, own),
  };
}

/** A report's rows as one session's numbers. */
function totals(rep: CostReport) {
  const u = { input: 0, cached: 0, cacheWrite: 0, output: 0, reasoning: 0, requests: 0, cost: 0, priced: true };
  for (const r of rep.rows ?? []) {
    u.input += r.input!;
    u.cached += r.cached!;
    u.cacheWrite += r.cacheWrite!;
    u.output += r.output!;
    u.reasoning += r.reasoning ?? 0;
    u.requests += r.requests!;
    u.cost += r.cost!;
    u.priced &&= !!r.priced;
  }
  return u;
}

const same = (u: SessionUsage, t: ReturnType<typeof totals>) =>
  u.input === t.input &&
  u.cached === t.cached &&
  u.cacheWrite === t.cacheWrite &&
  u.output === t.output &&
  (u.reasoning ?? 0) === t.reasoning &&
  u.requests === t.requests &&
  u.priced === t.priced &&
  near(u.cost!, t.cost);

describe('one session', () => {
  const own: Record<string, Tier> = {
    'gpt-6.1-sol': { inputMax: null, input: 3, cached: 0.3, output: 20 },
    'gpt-5.3-codex': { inputMax: null, input: 2, cached: 0.2, output: 9 },
    'claude-haiku-5-5': { inputMax: null, input: 0.5, cached: 0.05, output: 4 },
    'claude-zeta': { inputMax: null, input: 7, cached: 0.7, output: 35 },
  };
  for (const [name, provider, rel, log] of [
    ['claude 2.1.330', 'claude', '.claude/projects/-home-dev-project/e6cdc860.jsonl', claude2130()],
    ['codex 0.170.0', 'codex', '.codex/sessions/2026/11/21/rollout-x.jsonl', codex0170],
    ['codex legacy', 'codex', '.codex/sessions/2026/11/14/rollout-old.jsonl', codexLegacy],
    ['claude without a price', 'claude', '.claude/projects/p/s.jsonl', claude2130().replaceAll('claude-haiku-5-5', 'claude-zeta-1')],
  ] as const) {
    for (const prices of [undefined, own]) {
      test(`the spend’s numbers: ${name}, ${prices ? 'the user’s prices' : 'the table’s'}`, async () => {
        const { home, e, scanner, reader, cost } = setup();
        const p = join(home, rel);
        write(p, log);
        const u1 = await cost(provider, byName(p), prices);
        const want = totals(await scanner.scan(e, { since: 0, providers: [provider], prices }));
        expect(want.requests).toBeGreaterThan(0);
        expect(same(u1, want)).toBe(true);
        // From the cost cache now, read by a reader that kept nothing.
        const u2 = await new SessionReader(scanner).cost(e, provider, byName(p), prices);
        expect(same(u2, want)).toBe(true);
        expect([u2.model, u2.contextUsed]).toEqual([u1.model, u1.contextUsed]);
        void reader;
      });
    }
  }

  test('Pi reads only v3 assistant costs, preserving zero and absent prices across scans', async () => {
    const { home, e, scanner, reader } = setup();
    const id = '00000001-abcd-4ef0-8abc-000000000001';
    const path = join(home, 'custom/sessions/project/stamp_' + id + '.jsonl');
    const env = { ...e, env: { PI_CODING_AGENT_DIR: '~/custom' } };
    const header = (version: number, uuid = id) => JSON.stringify({ type: 'session', id: uuid, version, cwd: '/work/demo' }) + '\n';
    const entry = (id: string, total?: number, type = 'message') =>
      JSON.stringify({
        type,
        id,
        timestamp: '2026-11-15T10:00:00Z',
        message: {
          role: 'assistant',
          model: 'gpt-6.1-sol',
          content: MARKER,
          usage: { input: 100, output: 10, cacheRead: 5, cacheWrite: 7, totalTokens: 122, cost: { input: 99, total } },
        },
      }) + '\n';
    const transcript = (price: number) =>
      header(3) + entry('1', price) + entry('1', price) + entry('2', 0) + entry('3', 42, 'branch_summary');
    write(path, transcript(0.25));
    write(path.replace('stamp_', 'old_'), header(2) + entry('4', 123));
    write(path.replace('stamp_', 'wrong_'), header(3, 'unrelated') + entry('5', 123));
    const options = { since: 0, providers: ['pi'], prices: own };
    const scan = await scanner.scan(env, options);
    expect(totals(scan)).toMatchObject({ input: 200, output: 20, cached: 10, cacheWrite: 14, requests: 2, priced: true, cost: 0.25 });
    const first = await reader.cost(env, 'pi', byName(path), own);
    expect(same(first, totals(scan))).toBe(true);
    expect(first.contextUsed).toBe(112);
    expect(JSON.stringify(first)).not.toContain(MARKER);
    appendFileSync(path, entry('6').trimEnd());
    expect(totals(await scanner.scan(env, options))).toEqual(totals(scan));
    appendFileSync(path, '\n');
    const stamp = new Date(testNowSec * 1000);
    utimesSync(path, stamp, stamp);
    const next = await scanner.scan(env, options);
    expect(next.unpriced).toEqual(['pi/gpt-6.1-sol']);
    expect(totals(next)).toMatchObject({ requests: 3, cost: 0.25, priced: false });
    expect(same(await reader.cost(env, 'pi', byName(path), own), totals(next))).toBe(true);

    // The locator found a replacement with the same size and time as both caches.
    write(path + '.new', transcript(0.75) + entry('6'));
    utimesSync(path + '.new', stamp, stamp);
    renameSync(path + '.new', path);
    const replaced = await reader.cost(env, 'pi', byName(path), own);
    expect(replaced).toMatchObject({ requests: 3, cost: 0.75, priced: false });
    expect(same(replaced, totals(await scanner.scan(env, options)))).toBe(true);
  });

  test('Claude Code’s blocks one response; its context; Codex’s replays; its window', async () => {
    const { home, cost } = setup();
    const cp = join(home, 'c.jsonl');
    write(cp, claude2130());
    const u = await cost('claude', byName(cp));
    const price = modelPricing('claude', 'claude-haiku-5-5').price!;
    const cached = 31717 + 54041 + 54742;
    const cw = 22324 + 701 + 203;
    expect(u).toMatchObject({
      model: 'claude-haiku-5-5',
      input: 6,
      cached,
      cacheWrite: cw,
      output: 571 + 172 + 190,
      reasoning: 402,
      requests: 3,
      priced: true,
      contextUsed: 2 + 54742 + 203,
    });
    expect(near(u.cost!, tierCost(price.tiers[0]!, 6, cached, 0, cw, 571 + 172 + 190))).toBe(true);
    const xp = join(home, 'x.jsonl');
    write(xp, codex0170);
    const x = await cost('codex', byName(xp));
    expect(x).toMatchObject({
      model: 'gpt-6.1-sol',
      input: 26763 - 13312 + (26834 - 26624),
      cached: 13312 + 26624,
      output: 153,
      reasoning: 84,
      requests: 2,
      contextUsed: 26834,
      contextSize: 828400,
    });
    const gp = modelPricing('codex', 'gpt-6.1-sol').price!;
    expect(
      near(
        x.cost!,
        tierCost(tierOf(gp, 26763), 26763 - 13312, 13312, 0, 0, 46) + tierCost(tierOf(gp, 26834), 26834 - 26624, 26624, 0, 0, 107),
      ),
    ).toBe(true);
  });

  test('no content in the answer: numbers and a model', async () => {
    const { home, cost } = setup();
    const cp = join(home, 'c.jsonl');
    write(cp, claude2130());
    const sub = join(home, 'c/subagents/agent-1.jsonl');
    write(sub, claude2130());
    const xp = join(home, 'x.jsonl');
    write(xp, codex0170);
    for (const [provider, paths] of [
      ['claude', [cp, sub]],
      ['codex', [xp]],
    ] as const) {
      const u = await cost(provider, byName(...paths));
      expect(u.requests).toBeGreaterThan(0);
      const b = JSON.stringify(u);
      expect(u.priceVersion).toMatch(/^[a-f0-9]{64}$/);
      expect(b).not.toContain(MARKER);
      expect(b).not.toContain('project');
      expect(
        Object.keys(u).every((k) =>
          [
            'model',
            'input',
            'cached',
            'cacheWrite',
            'output',
            'reasoning',
            'requests',
            'cost',
            'priced',
            'priceVersion',
            'contextUsed',
            'contextSize',
          ].includes(k),
        ),
      ).toBe(true);
    }
  });

  test('a response in several transcripts counts once, with the most output', async () => {
    const { home, cost } = setup();
    const usage = (o: number) => `{"input_tokens":10,"cache_read_input_tokens":1000,"cache_creation_input_tokens":0,"output_tokens":${o}}`;
    const block = `{"type":"text","text":"${MARKER}"}`;
    const mp = join(home, '.claude/projects/p/s.jsonl');
    write(
      mp,
      claudeAssistant('msg_A', 1, 'claude-opus-5-5', usage(5), block, false) +
        claudeAssistant('msg_A', 2, 'claude-opus-5-5', usage(50), block, false) +
        claudeAssistant('msg_A', 3, 'claude-opus-5-5', usage(30), block, false) +
        claudeAssistant('msg_B', 4, 'claude-opus-5-5', usage(7), block, false),
    );
    const sub = join(home, '.claude/projects/p/s/subagents/agent-a.jsonl');
    write(sub, claudeAssistant('msg_A', 5, 'claude-opus-5-5', usage(60), block, true));
    expect(await cost('claude', byName(mp, sub))).toMatchObject({ requests: 2, output: 60 + 7, input: 20, cached: 2000 });
  });

  test('subagents counted, one gone left out; the context is the main chain’s', async () => {
    const { home, cost } = setup();
    const block = `{"type":"text","text":"${MARKER}"}`;
    const u1 = '{"input_tokens":100,"cache_read_input_tokens":2000,"cache_creation_input_tokens":300,"output_tokens":40}';
    const u2 = '{"input_tokens":5,"cache_read_input_tokens":4000,"cache_creation_input_tokens":0,"output_tokens":9}';
    const mp = join(home, '.claude/projects/p/s.jsonl');
    write(
      mp,
      claudeAssistant('msg_1', 1, 'claude-opus-5-5', u1, block, false) +
        claudeAssistant('msg_2', 2, 'claude-opus-5-5', u2, block, false) +
        claudeAssistant('msg_3', 3, 'claude-haiku-5-5', u1, block, true) +
        claudeAssistant('msg_4', 4, '<synthetic>', '{"input_tokens":0,"output_tokens":0}', block, false),
    );
    const sub = join(home, '.claude/projects/p/s/subagents/agent-a.jsonl');
    write(sub, claudeAssistant('msg_5', 9, 'claude-haiku-5-5', u1, block, true));
    const gone = join(home, '.claude/projects/p/s/subagents/agent-gone.jsonl');
    const u = await cost('claude', byName(mp, sub, gone));
    expect(u).toMatchObject({
      requests: 4,
      input: 305,
      output: 129,
      cached: 10000,
      cacheWrite: 900,
      model: 'claude-opus-5-5',
      contextUsed: 4005,
    });
    expect((await cost('claude', byName(mp))).requests).toBe(3);
  });

  test('the context: a legacy rollout’s last count; no request yet; Claude’s past a long tail', async () => {
    const { home, cost } = setup();
    const xp = join(home, 'old.jsonl');
    write(xp, codexLegacy);
    expect(await cost('codex', byName(xp))).toMatchObject({ model: 'gpt-5.3-codex', requests: 2, contextUsed: 150 });
    const np = join(home, 'new.jsonl');
    write(
      np,
      '{"timestamp":"2026-11-16T10:00:00Z","type":"session_meta","payload":{"cwd":"/w"}}\n{"timestamp":"2026-11-16T10:00:01Z","type":"turn_context","payload":{"turn_id":"t1","model":"gpt-6.1-sol","cwd":"/w"}}\n',
    );
    const n = await cost('codex', byName(np));
    expect(n).toMatchObject({ model: 'gpt-6.1-sol', requests: 0, priced: true });
    expect(n.contextUsed).toBeUndefined();
    const cp = join(home, 'c.jsonl');
    const tail = `{"type":"attachment","attachment":{"content":"${'x'.repeat(300 << 10)}"}}\n`;
    write(
      cp,
      claudeAssistant(
        'msg_1',
        1,
        'claude-opus-5-5',
        '{"input_tokens":3,"cache_read_input_tokens":20,"cache_creation":{"ephemeral_5m_input_tokens":100,"ephemeral_1h_input_tokens":0},"cache_creation_input_tokens":100,"output_tokens":1}',
        '{"type":"text","text":"x"}',
        false,
      ) + tail.repeat(4),
    );
    expect(await cost('claude', byName(cp))).toMatchObject({ contextUsed: 123, model: 'claude-opus-5-5' });
  });

  test('read on when it grew; the last read used while it is unchanged', async () => {
    const { home, cost } = setup();
    const cp = join(home, 's.jsonl');
    const line = (id: string, sec: number, out: number) =>
      claudeAssistant(
        id,
        sec,
        'claude-opus-5-5',
        `{"input_tokens":1,"cache_read_input_tokens":10,"output_tokens":${out}}`,
        '{"type":"text","text":"x"}',
        false,
      );
    write(cp, line('m1', 1, 5));
    expect((await cost('claude', byName(cp))).requests).toBe(1);
    appendFileSync(cp, line('m2', 2, 7));
    const t = new Date(Date.now() + 60_000);
    utimesSync(cp, t, t);
    expect(await cost('claude', byName(cp))).toMatchObject({ requests: 2, output: 12 });
    // A rewrite with an extra line keeps the old offset on a newline.
    writeFileSync(cp, line('m1', 1, 3) + line('m2', 2, 6) + line('m3', 3, 4));
    utimesSync(cp, t, t);
    expect(await cost('claude', byName(cp))).toMatchObject({ requests: 3, output: 13 });
    // Simulate a one-nanosecond ctime change even on a coarse filesystem.
    const before = statSync(cp, { bigint: true });
    writeFileSync(cp, line('m1', 1, 9) + line('m2', 2, 6) + line('m3', 3, 4));
    utimesSync(cp, t, t);
    const rewritten = {
      path: cp,
      open: async () => {
        const fh = await openRegular(cp);
        const metadata = Object.create(before, { ctimeNs: { value: before.ctimeNs + 1n }, isFile: { value: () => true } });
        return Object.assign(fh, { stat: async () => metadata });
      },
    };
    expect(await cost('claude', [rewritten])).toMatchObject({ requests: 3, output: 19 });
  });

  test('records past the retention leave the numbers', async () => {
    const { home, cost } = setup();
    const cp = join(home, 's.jsonl');
    write(cp, claude2130().replaceAll('2026-11-21T', '2025-01-21T'));
    expect((await cost('claude', byName(cp))).requests).toBe(0);
  });
});

describe('bounds and errors', () => {
  test('a transcript too large, a session of too many records: too_large; no transcript: not found', async () => {
    const big = setup({ maxFileBytes: 1000 });
    const cp = join(big.home, 'c.jsonl');
    write(cp, claude2130());
    await expect(big.cost('claude', byName(cp))).rejects.toMatchObject({ code: 'too_large' });
    const many = setup({ maxRecords: 2 });
    write(join(many.home, 'c.jsonl'), claude2130());
    await expect(many.cost('claude', byName(join(many.home, 'c.jsonl')))).rejects.toMatchObject({ code: 'too_large' });
    await expect(many.cost('claude', byName(join(many.home, 'none.jsonl')))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(many.cost('claude', [])).rejects.toMatchObject({ code: 'not_found' });
    await expect(many.cost('gemini', byName(cp))).rejects.toMatchObject({ code: 'bad_params' });
  });

  test('Grok, Kimi, OpenCode (with subagent), and Antigravity session usage', async () => {
    const { home, e, reader, cost } = setup();
    const sid = 'e6cdc860-1055-488f-9ed2-8b8019061bb9';
    const cwd = '/work/demo';
    // Grok
    write(
      join(home, '.grok/sessions', encodeURIComponent(cwd), sid, 'updates.jsonl'),
      JSON.stringify({
        method: 'session/update',
        params: {
          _meta: { agentTimestampMs: (testNowSec - 60) * 1000 },
          update: {
            sessionUpdate: 'turn_completed',
            usage: { modelUsage: { 'grok-4.6-0709': { modelCalls: 2, inputTokens: 6000, cachedReadTokens: 1000, outputTokens: 200 } } },
          },
        },
      }) + '\n',
    );
    const grokFiles = await locateGrokSession(e, '', cwd);
    expect(await cost('grok', grokFiles)).toMatchObject({
      model: 'grok-4.6-0709',
      input: 5000,
      cached: 1000,
      output: 200,
      requests: 2,
      contextUsed: 3000,
    });
    // Kimi with main + subagent
    write(join(home, '.kimi-code/sessions/ws/session_' + sid, 'state.json'), JSON.stringify({ cwd }));
    write(
      join(home, '.kimi-code/sessions/ws/session_' + sid, 'agents/main/wire.jsonl'),
      JSON.stringify({
        type: 'usage.record',
        time: testNowSec - 30,
        model: 'kimi-code/k2.5',
        usage: { inputOther: 800, inputCacheRead: 200, inputCacheCreation: 0, output: 60 },
      }) + '\n',
    );
    write(
      join(home, '.kimi-code/sessions/ws/session_' + sid, 'agents/sub1/wire.jsonl'),
      JSON.stringify({
        type: 'usage.record',
        time: testNowSec - 20,
        model: 'kimi-code/k2.5',
        usage: { inputOther: 400, inputCacheRead: 100, inputCacheCreation: 0, output: 30 },
      }) + '\n',
    );
    const kimiFiles = await locateKimiSession(e, '', cwd);
    expect(await cost('kimi', kimiFiles)).toMatchObject({
      model: 'kimi-k2.5',
      input: 1200,
      cached: 300,
      output: 90,
      requests: 2,
      contextUsed: 1000,
    });
    // OpenCode with child subagent session
    openCode(
      home,
      [
        ['ses_parent1', cwd, testNowSec - 100, testNowSec],
        ['ses_child1', cwd, testNowSec - 50, testNowSec, 'ses_parent1'],
      ],
      [
        { id: 'm1', session: 'ses_parent1', sec: testNowSec - 40, cost: 0.2, input: 500, output: 50, cached: 100 },
        { id: 'm2', session: 'ses_child1', sec: testNowSec - 20, cost: 0.1, input: 200, output: 20, cached: 50 },
      ],
    );
    const ocUsage = await readOpenCodeSessionUsage(e, reader, { session: 'ses_parent1', cwd: '' });
    expect(ocUsage).toMatchObject({
      model: 'deepseek-v4-flash',
      input: 700,
      cached: 150,
      output: 70,
      requests: 2,
      contextUsed: 600,
      priced: true,
    });
    expect(near(ocUsage.cost!, 0.3)).toBe(true);
    // Antigravity conversation database located by workspace cwd
    const agPath = join(home, '.gemini/antigravity/conversations', `${sid}.db`);
    antigravitySession(agPath, { model: 'claude-opus-4-6', prompt: 1000, output: 80, cached: 400 }, { cwd, sec: testNowSec - 60 });
    const agUsage = await readAntigravitySessionUsage(e, reader, { session: '', cwd });
    expect(agUsage).toMatchObject({
      model: 'claude-opus-4-6',
      input: 1000,
      cached: 400,
      output: 80,
      requests: 1,
      contextUsed: 1400,
      priced: true,
    });
  });

  test('SQLite-backed session reads share SessionReader’s parallel slot bound', async () => {
    const { home, e, scanner } = setup();
    const p = join(home, 's.jsonl');
    write(p, claude2130());
    openCode(
      home,
      [['ses_slot01', '/work/slot', testNowSec - 20, testNowSec]],
      [{ id: 'm1', session: 'ses_slot01', sec: testNowSec - 10, cost: 0.05, input: 100, output: 10 }],
    );

    const reader = new SessionReader(scanner, { ...SESSION_LIMITS, parallel: 1 });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const heldEntered = Promise.withResolvers<void>();
    const held = reader.cost(
      e,
      'claude',
      [
        {
          path: p,
          open: async () => {
            heldEntered.resolve();
            await gate;
            return openRegular(p);
          },
        },
      ],
      undefined,
    );
    await heldEntered.promise;
    let dbSettled = false;
    const queued = readOpenCodeSessionUsage(e, reader, { session: 'ses_slot01', cwd: '' }).then((u) => {
      dbSettled = true;
      return u;
    });
    // Aborted DB read waiting for slot fails without running or stealing the slot.
    const ac = new AbortController();
    const aborted = readOpenCodeSessionUsage({ ...e, signal: ac.signal }, reader, { session: 'ses_slot01', cwd: '' });
    await new Promise((r) => setTimeout(r, 0));
    expect(dbSettled).toBe(false);
    ac.abort(new Error('cancelled while queued'));
    await expect(aborted).rejects.toThrow('cancelled while queued');
    expect(dbSettled).toBe(false);
    release();
    await held;
    expect(await queued).toMatchObject({ model: 'deepseek-v4-flash', requests: 1 });
    expect(dbSettled).toBe(true);
  });

  test('the reads kept are bounded', async () => {
    const { home, reader, cost } = setup({ memoFiles: 2 });
    for (let i = 0; i < 4; i++) {
      const p = join(home, `s${i}.jsonl`);
      write(p, claude2130());
      await cost('claude', byName(p));
    }
    expect(reader.kept).toBe(2);
  });

  test('a model’s name cut at a character', () => {
    expect(cutModel('m'.repeat(200))).toHaveLength(128);
    const cut = cutModel('m'.repeat(127) + 'é' + 'x');
    expect(cut).toBe('m'.repeat(127));
    expect(cutModel('short')).toBe('short');
  });

  test('a cancelled waiting read passes the slot to the next request', async () => {
    const { home, e, scanner } = setup();
    const p = join(home, 's.jsonl');
    write(p, claude2130());
    const reader = new SessionReader(scanner, { ...SESSION_LIMITS, parallel: 1 });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const active = reader.cost(e, 'claude', [{ path: p, open: async () => (await gate, openRegular(p)) }], undefined);
    const ac = new AbortController();
    const cancelled = reader.cost({ ...e, signal: ac.signal }, 'claude', byName(p), undefined);
    const next = reader.cost(e, 'claude', byName(p), undefined);
    ac.abort(new Error('the hub stopped waiting'));
    await expect(cancelled).rejects.toThrow('the hub stopped waiting');
    release();
    expect(await next).toEqual(await active);
  });

  test('two reads at once; the others wait their turn; a read ends with its request', async () => {
    const { home, e, cost } = setup();
    const p = join(home, 's.jsonl');
    write(p, claude2130());
    let open = 0;
    let most = 0;
    const releases: (() => void)[] = [];
    const slow: Transcript[] = [
      {
        path: p,
        open: async () => {
          open++;
          most = Math.max(most, open);
          await new Promise<void>((r) => releases.push(r));
          open--;
          return openRegular(p);
        },
      },
    ];
    const runs = [cost('claude', slow), cost('claude', slow), cost('claude', slow)];
    await waitFor('two reads in flight', () => releases.length === 2);
    await new Promise((r) => setTimeout(r, 0));
    expect(most).toBe(2);
    releases.shift()!();
    await waitFor('third read enters slot', () => releases.length === 2);
    expect(most).toBe(2);
    while (releases.length) releases.shift()!();
    await Promise.all(runs);
    expect(most).toBe(2);
    const ac = new AbortController();
    ac.abort(new Error('the hub stopped waiting'));
    await expect(cost('claude', byName(p), undefined, { ...e, signal: ac.signal })).rejects.toThrow('the hub stopped waiting');
  });

  test('Antigravity conversation_summaries.db locates CLI conversations with empty trajectory_metadata_blob and supports resumed sinceMs fallback', async () => {
    const { home, e, reader } = setup();
    const sid = 'a1cdc860-1055-488f-9ed2-8b8019061bb9';
    const cwd = '/work/cli-proj';
    // CLI databases omit trajectory metadata. The adjacent summary locates the workspace.
    const agPath = join(home, '.gemini/antigravity-cli/conversations', `${sid}.db`);
    antigravitySession(agPath, { model: 'gemini-4-neon', prompt: 20000, output: 500, cached: 100000 });
    const oldTime = new Date((testNowSec - 3600) * 1000);
    utimesSync(agPath, oldTime, oldTime);

    // conversation_summaries.db provides workspace_uris for the CLI conversation.
    const sumPath = join(home, '.gemini/antigravity-cli/conversation_summaries.db');
    write(sumPath, '');
    const sum = new DatabaseSync(sumPath);
    sum.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id text PRIMARY KEY,
        workspace_uris text NOT NULL,
        parent_conversation_id text NOT NULL DEFAULT '',
        nesting_depth integer NOT NULL DEFAULT 0,
        status text NOT NULL DEFAULT '',
        not_fully_idle numeric NOT NULL DEFAULT 0,
        killed numeric NOT NULL DEFAULT 0,
        last_modified_time datetime NOT NULL
      )
    `);
    sum
      .prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(sid, JSON.stringify([`file://${cwd}`]), '', 0, 'CASCADE_RUN_STATUS_IDLE', 0, 0, oldTime.toISOString().replace('T', ' '));
    sum.close();

    // Even when sinceMs is AFTER the conversation's mtime (resumed session before first new write),
    // two-pass fallback finds the conversation and reports 1M contextSize from the price table.
    const usage = await readAntigravitySessionUsage(e, reader, {
      session: '',
      cwd,
      sinceMs: testNowSec * 1000,
    });
    expect(usage).toMatchObject({
      model: 'gemini-4-neon',
      input: 20000,
      cached: 100000,
      output: 500,
      contextUsed: 120000,
      contextSize: 1048576,
      requests: 1,
      priced: true,
    });
  });

  test('two-pass sinceMs fallback locates resumed Claude, Codex, Grok, Kimi and OpenCode sessions by cwd', async () => {
    const { home, e, reader, cost } = setup();
    const sid = 'b2cdc860-1055-488f-9ed2-8b8019061bb9';
    const cwd = '/work/resumed';
    const oldSec = testNowSec - 7200;
    const oldDate = new Date(oldSec * 1000);
    const futureSinceMs = (testNowSec + 60) * 1000;
    const r = new Resolver({ home, now: e.now });

    // Claude by cwd
    const claudePath = join(home, '.claude/projects/-work-resumed', `${sid}.jsonl`);
    write(
      claudePath,
      JSON.stringify({
        type: 'assistant',
        timestamp: oldDate.toISOString(),
        cwd,
        message: {
          role: 'assistant',
          id: 'm1',
          model: 'claude-opus-5-5',
          usage: { input_tokens: 50, cache_read_input_tokens: 950, output_tokens: 20 },
        },
      }) + '\n',
    );
    utimesSync(claudePath, oldDate, oldDate);
    const cFiles = await locateClaudeByCwd(e, r, cwd, futureSinceMs);
    expect(await cost('claude', cFiles)).toMatchObject({ model: 'claude-opus-5-5', contextUsed: 1000, contextSize: 1000000 });

    // Codex by cwd
    const dayDir = oldDate.toISOString().slice(0, 10).replaceAll('-', '/');
    const codexPath = join(home, '.codex/sessions', dayDir, `rollout-2026-11-16T00-00-00-${sid}.jsonl`);
    write(
      codexPath,
      JSON.stringify({
        timestamp: oldDate.toISOString(),
        type: 'session_meta',
        payload: { id: sid, cwd, timestamp: oldDate.toISOString() },
      }) +
        '\n' +
        JSON.stringify({ timestamp: oldDate.toISOString(), type: 'turn_context', payload: { turn_id: 't1', model: 'gpt-6.1-sol', cwd } }) +
        '\n' +
        JSON.stringify({
          timestamp: oldDate.toISOString(),
          type: 'token_usage_record',
          payload: { turn_id: 't1', response_id: 'r1', usage: { input_tokens: 400, cached_input_tokens: 100, output_tokens: 30 } },
        }) +
        '\n',
    );
    utimesSync(codexPath, oldDate, oldDate);
    const xFiles = await locateCodexByCwd(e, r, cwd, futureSinceMs, undefined);
    expect(await cost('codex', xFiles)).toMatchObject({ model: 'gpt-6.1-sol', contextSize: 1_050_000, requests: 1 });

    // Grok by cwd
    const grokPath = join(home, '.grok/sessions', encodeURIComponent(cwd), sid, 'updates.jsonl');
    write(
      grokPath,
      JSON.stringify({
        method: 'session/update',
        params: {
          _meta: { agentTimestampMs: oldSec * 1000 },
          update: {
            sessionUpdate: 'turn_completed',
            usage: { modelUsage: { 'grok-4.6-0709': { modelCalls: 1, inputTokens: 1000, cachedReadTokens: 200, outputTokens: 50 } } },
          },
        },
      }) + '\n',
    );
    utimesSync(grokPath, oldDate, oldDate);
    expect(await cost('grok', await locateGrokSession(e, '', cwd, futureSinceMs))).toMatchObject({
      model: 'grok-4.6-0709',
      contextUsed: 1000,
      contextSize: 500_000,
    });

    // Kimi by cwd
    write(join(home, '.kimi-code/sessions/ws', `session_${sid}`, 'state.json'), JSON.stringify({ cwd }));
    const kimiPath = join(home, '.kimi-code/sessions/ws', `session_${sid}`, 'wire.jsonl');
    write(
      kimiPath,
      JSON.stringify({
        type: 'usage.record',
        time: oldSec,
        model: 'kimi-code/k3.1-pro',
        usage: { inputOther: 500, inputCacheRead: 500, inputCacheCreation: 0, output: 40 },
      }) + '\n',
    );
    utimesSync(kimiPath, oldDate, oldDate);
    expect(await cost('kimi', await locateKimiSession(e, '', cwd, futureSinceMs))).toMatchObject({
      model: 'kimi-k3.1-pro',
      contextUsed: 1000,
      contextSize: 1_048_576,
    });

    // OpenCode by cwd
    openCode(
      home,
      [['ses_old1', cwd, oldSec]],
      [
        {
          id: 'm1',
          session: 'ses_old1',
          sec: oldSec,
          model: 'claude-opus-5-5',
          provider: 'anthropic',
          cost: 0,
          input: 300,
          output: 20,
          cached: 700,
        },
      ],
    );
    expect(await readOpenCodeSessionUsage(e, reader, { session: '', cwd, sinceMs: futureSinceMs })).toMatchObject({
      model: 'claude-opus-5-5',
      contextUsed: 1000,
      contextSize: 1000000,
    });
  });

  test('OpenCode SQL directory filter finds sessions older than the 64 globally newest and memoizes unchanged DBs', async () => {
    const { home, e, reader } = setup();
    const targetCwd = '/work/target-proj';
    const ocPath = openCode(
      home,
      [
        ['ses_target', targetCwd, testNowSec - 500],
        ...Array.from({ length: 80 }, (_, i): [string, string, number] => [`ses_other_${i}`, `/work/other-${i}`, testNowSec - 100 + i]),
      ],
      [{ id: 'm_target', session: 'ses_target', sec: testNowSec - 500, cost: 0.15, input: 300, output: 30 }],
    );

    const u1 = await readOpenCodeSessionUsage(e, reader, { session: '', cwd: targetCwd });
    expect(u1).toMatchObject({ model: 'deepseek-v4-flash', input: 300, requests: 1 });
    expect(reader.dbReads).toBe(1);

    // Unchanged DB hits stamp memo with zero additional SQLite reads.
    const u2 = await readOpenCodeSessionUsage(e, reader, { session: '', cwd: targetCwd });
    expect(u2).toEqual(u1);
    expect(reader.dbReads).toBe(1);

    // Modifying the DB updates its stamp and triggers a fresh read.
    openCode(home, [], [{ id: 'm_target2', session: 'ses_target', sec: testNowSec - 10, cost: 0.25, input: 400, output: 40 }]);
    const bump = new Date(Date.now() + 60_000);
    utimesSync(ocPath, bump, bump);
    const u3 = await readOpenCodeSessionUsage(e, reader, { session: '', cwd: targetCwd });
    expect(u3).toMatchObject({ input: 700, requests: 2 });
    expect(reader.dbReads).toBe(2);
    reader.close();
  });

  test('Antigravity session reads memoize unchanged DBs and locateKimiSession respects the global session scan cap', async () => {
    const { home, e, reader } = setup();
    const sid = 'c3cdc860-1055-488f-9ed2-8b8019061bb9';
    const cwd = '/work/ag-memo';
    const agPath = join(home, '.gemini/antigravity/conversations', `${sid}.db`);
    antigravitySession(agPath, { model: 'claude-opus-4-6', prompt: 500, output: 50, cached: 200 }, { cwd, sec: testNowSec - 30 });

    const r1 = await readAntigravitySessionUsage(e, reader, { session: '', cwd });
    expect(r1).toMatchObject({ input: 500, output: 50, requests: 1 });
    expect(reader.dbReads).toBe(1);
    const r2 = await readAntigravitySessionUsage(e, reader, { session: '', cwd });
    expect(r2).toEqual(r1);
    expect(reader.dbReads).toBe(1);
    reader.close();

    // Kimi global scan budget caps total session directories inspected across workspaces.
    for (let w = 0; w < 5; w++) {
      for (let s = 0; s < 4; s++) {
        const dir = join(home, '.kimi-code/sessions', `ws-${w}`, `session_${s}`);
        write(join(dir, 'state.json'), JSON.stringify({ cwd: '/work/never-matches' }));
        write(join(dir, 'wire.jsonl'), '\n');
      }
    }
    await expect(locateKimiSession(e, '', '/work/target-kimi', undefined, 6)).rejects.toMatchObject({ code: 'not_found' });
  });

  test('SessionReader invalidates memo on mid-file in-place edit (>4 KiB before offset) + append', async () => {
    const { home, cost } = setup();
    const p = join(home, '.claude/projects/-home-dev-project/mid-edit.jsonl');
    const firstLine = claudeAssistant(
      'msg_mid_1',
      1,
      'claude-haiku-5-5',
      '{"input_tokens":100,"cache_read_input_tokens":0,"cache_creation_input_tokens":0,"output_tokens":111}',
      '{"type":"text","text":"hello"}',
      false,
    );
    const padLine = `{"type":"user","message":{"role":"user","content":"${'p'.repeat(5500)}"},"timestamp":"2026-11-21T19:42:42Z"}\n`;
    write(p, firstLine + padLine);

    const u1 = await cost('claude', byName(p));
    expect(u1).toMatchObject({ requests: 1, output: 111 });

    // Edit firstLine in-place (111 -> 888) while leaving trailing 4 KiB untouched, then append a second message.
    const fd = openSync(p, 'r+');
    try {
      const idx = firstLine.indexOf('"output_tokens":111') + '"output_tokens":'.length;
      writeSync(fd, Buffer.from('888', 'utf8'), 0, 3, idx);
    } finally {
      closeSync(fd);
    }
    const secondLine = claudeAssistant(
      'msg_mid_2',
      2,
      'claude-haiku-5-5',
      '{"input_tokens":50,"cache_read_input_tokens":0,"cache_creation_input_tokens":0,"output_tokens":22}',
      '{"type":"text","text":"world"}',
      false,
    );
    appendFileSync(p, secondLine);
    const later = new Date(Date.now() + 60_000);
    utimesSync(p, later, later);

    const u2 = await cost('claude', byName(p));
    expect(u2).toMatchObject({ requests: 2, output: 888 + 22 });
  });

  test('pricingDisabled preserves session token counts and contextUsed while omitting priceVersion and setting priced=false, cost=0', async () => {
    const { home, e, reader } = setup();
    const p = join(home, '.claude/projects/-home-dev-project/off.jsonl');
    write(
      p,
      claudeAssistant(
        'msg_off_1',
        1,
        'claude-opus-5-5',
        '{"input_tokens":1000,"cache_read_input_tokens":2000,"cache_creation_input_tokens":300,"output_tokens":500}',
        '{"type":"text","text":"hello"}',
        false,
      ),
    );
    const u = await reader.cost({ ...e, pricingDisabled: true }, 'claude', byName(p), {
      'claude-opus-5-5': { inputMax: null, input: 1, cached: 0.1, output: 5 },
    });
    expect(u.priceVersion).toBeUndefined();
    expect(u).toMatchObject({
      model: 'claude-opus-5-5',
      input: 1000,
      cached: 2000,
      cacheWrite: 300,
      output: 500,
      requests: 1,
      contextUsed: 3300,
      cost: 0,
      priced: false,
    });
  });
});

test('chat and spend share the first successful charge across restart, edits and disabling pricing', async () => {
  const { home, e, reader } = setup();
  const path = join(home, '.claude/projects/p/s.jsonl');
  write(path, claude2130().replaceAll('claude-haiku-5-5', 'claude-missing'));
  const env = { ...e, pricingScope: 'test-hub' };
  const before = await reader.cost(env, 'claude', byName(path), undefined);
  expect(before.priced).toBe(false);
  const custom = { 'claude-missing': { inputMax: null, input: 2, cached: 0.2, output: 5 } };
  const first = await reader.cost(env, 'claude', byName(path), custom);
  expect(first.priced).toBe(true);
  expect(first.cost).toBeGreaterThan(0);
  const scanner = new CostScanner(e.base);
  const report = await scanner.scan(e, {
    pricingScope: env.pricingScope,
    since: 0,
    providers: ['claude'],
    prices: { 'claude-missing': { ...custom['claude-missing'], input: 500 } },
  });
  expect(same(first, totals(report))).toBe(true);
  const disabled = await new SessionReader(scanner).cost({ ...env, pricingDisabled: true }, 'claude', byName(path), undefined);
  expect(disabled).toMatchObject({ cost: first.cost, priced: true });
  expect(disabled.contextSize).toBeUndefined();
});
