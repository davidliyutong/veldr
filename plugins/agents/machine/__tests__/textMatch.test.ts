import { afterEach, beforeEach, expect, test } from 'bun:test';
import { appendFileSync, utimesSync } from 'node:fs';
import { sid, TestEnv } from '../../../../backend/machine/agents/testing.ts';
import { TextMatcher } from '../textMatch.ts';
import { rankedSessions } from '../candidates.ts';

const p = { pid: 1, cwd: '/work', argv: ['claude'] };
const signal = new AbortController().signal;
let env: TestEnv;
beforeEach(() => {
  env = new TestEnv();
});
afterEach(() => {
  env.r.close();
  env.remove();
});

function append(file: string, text: string, at = env.now) {
  const content = [{ type: 'text', text }];
  appendFileSync(
    file,
    JSON.stringify({ type: 'assistant', timestamp: new Date(at).toISOString(), message: { role: 'assistant', content } }) + '\n',
  );
  utimesSync(file, env.now / 1000, env.now / 1000);
}
const reply = '灯塔检查后发现铜线接头松动，请将接头固定，再检查备用灯。';

test('only new screen text and recent assistant replies may suggest a session, in either arrival order', async () => {
  const a = env.claudeTranscript('', p.cwd, sid(1), env.now);
  const b = env.claudeTranscript('', p.cwd, sid(2), env.now);
  const m = new TextMatcher();
  const read = () => m.recommend(env.r, 'claude', p, signal);
  append(a, reply);
  m.observe(reply, env.now);
  expect(await read()).toBeUndefined();
  env.now += 1000;
  m.observe('ready', env.now);
  m.observe('• ' + reply.slice(0, 15) + '\n  ' + reply.slice(15), env.now);
  expect(await read()).toBeUndefined();
  append(a, '**' + reply + '**');
  expect(await read()).toBe(sid(1));
  append(b, reply);
  expect(await read()).toBeUndefined();
  env.now += 11000;
  expect(await read()).toBeUndefined();
  const another = 'A copper contact failed near the southern staircase.';
  append(b, another);
  env.now += 500;
  // A terminal.read frame is plain text, wrapped at the pane width.
  m.observe('A copper contact failed \nnear the southern stairc\nase.', env.now);
  expect(await read()).toBe(sid(2));
  env.now += 11000;
  expect(await read()).toBeUndefined();
});

test('a common prefix with a missing reply is insufficient, as are repeated phrases', async () => {
  const m = new TextMatcher();
  m.observe('ready', env.now++);
  const a = env.claudeTranscript('', p.cwd, sid(1), env.now);
  append(a, reply + '还要检查供电开关和继电器的工作状况。');
  m.observe(reply, env.now);
  expect(await m.recommend(env.r, 'claude', p, signal)).toBeUndefined();
  append(a, 'ok '.repeat(100));
  m.observe('ok '.repeat(100), env.now);
  expect(await m.recommend(env.r, 'claude', p, signal)).toBeUndefined();
});

test('a recommendation outside the first page remains selectable without duplicating or growing the page', async () => {
  for (let i = 0; i < 10; i++) env.claudeTranscript('', p.cwd, sid(i), env.now, env.now + i);
  const list = await rankedSessions(env.r, 'claude', p, signal, sid(0));
  expect(list.map((c) => c.id)).toEqual([0, 9, 8, 7, 6, 5, 4, 3].map(sid));
});

test('a short answer embedded in other fresh output and a sibling differing only in one digit are insufficient', async () => {
  const file = env.claudeTranscript('', p.cwd, sid(1), env.now);
  const m = new TextMatcher();
  m.observe('ready', env.now++);
  append(file, reply);
  m.observe(reply + '\nA second agent is editing the configuration file.', env.now);
  expect(await m.recommend(env.r, 'claude', p, signal)).toBeUndefined();
  m.observe('ready', env.now++);
  append(file, reply + ' 编号 427');
  m.observe(reply + ' 编号 425', env.now);
  expect(await m.recommend(env.r, 'claude', p, signal)).toBeUndefined();
});

test('a new status line does not displace the start of a long assistant suffix', async () => {
  const m = new TextMatcher();
  m.observe('Notes\nWaiting for a reply\n> Ask a question', env.now++);
  const file = env.claudeTranscript('', p.cwd, sid(1), env.now);
  const text =
    'The lighthouse requires a new green cable for the west tower. The copper contact at the southern staircase is still in good condition. Replace the cable before the first boat arrives at the harbour.';
  append(file, text);
  m.observe('Notes\n• ' + text + '\nWorked for 3s • 04:45\n> Ask a question', env.now);
  expect(await m.recommend(env.r, 'claude', p, signal)).toBe(sid(1));
});

test('when too many sessions are fresh a match on the first page alone cannot recommend one', async () => {
  const m = new TextMatcher();
  m.observe('ready', env.now++);
  for (let i = 0; i < 9; i++) {
    const file = env.claudeTranscript('', p.cwd, sid(i), env.now, env.now);
    if (i === 0 || i === 8) append(file, reply);
  }
  m.observe(reply, env.now);
  expect(await m.recommend(env.r, 'claude', p, signal)).toBeUndefined();
});
