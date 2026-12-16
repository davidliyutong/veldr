// The ACP adapter against a fake agent that replays the recordings of
// spec/vectors/chat/acp (testdata/fakeagent.ts), its records compared with
// the golden files of the same scenarios (testdata/golden).
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { waitFor } from '../../../../../backend/kernel/testing.ts';
import * as chat from '../../../../../backend/shared/proto/chatproto/index.ts';
import { ChatProtoError } from '../../../../../backend/shared/proto/chatproto/index.ts';
import { noticeMethod, Notice } from '../../../../../backend/shared/proto/agentproto/index.ts';
import { COLLAB_MCP_SERVER_NAME } from '../../../../collab/protocol.ts';
import { extended } from '../../../../../backend/shared/testdata/extended.ts';
import { AgentProcesses } from '../../agentproc.ts';
import type { Adapter, PromptParams, Session } from '../../adapter.ts';
import { acpAdapter } from '../../acp/adapter.ts';
import type { AcpSession } from '../../acp/session.ts';
import { optionByID, optionOf } from '../../acp/state.ts';
import {
  Host,
  answers,
  edit,
  fakeParams,
  from,
  golden,
  logs,
  msgLine,
  promptOf,
  recording,
  tempDir,
  without,
  type Step,
} from './testing.ts';

const PATIENCE = 10_000;
const timing = { initialize: PATIENCE, session: PATIENCE, load: PATIENCE, call: PATIENCE, grace: 2000, term: 2000, drain: 1000 };
const SID = 'session_00000000-0000-4000-8000-000000000001';

const never = () => new AbortController().signal;
const turnOver = (ev: chat.Event) => ev.t === chat.EventType.Turn && (ev.state === chat.TurnState.End || ev.state === chat.TurnState.Error);
const queuedTaken = (ev: chat.Event) => ev.t === chat.EventType.Queued && ev.state === chat.QueuedState.Taken;
const turnState = (state: string) => (ev: chat.Event) => ev.t === chat.EventType.Turn && ev.state === state;

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

/** A test's fake agent, the adapter and the recording host. */
class Harness {
  readonly dir = tempDir();
  readonly host = new Host(this.dir);
  readonly procs = new AgentProcesses();
  readonly log = logs();
  a: Adapter;

  constructor(t: Partial<typeof timing> = {}) {
    this.a = acpAdapter({ timing: { ...timing, ...t }, itemPrefix: () => 'x' });
  }

  rec(agent: string, name: string): Step[] {
    return recording(agent, name, this.dir);
  }

  kimiUntilPermission() {
    const steps = this.rec('kimi', '05-execute-permission');
    return steps.slice(0, steps.findIndex((step) => step.msg?.method === 'session/request_permission') + 1);
  }

  session(agent: 'agy' | 'kimi' | 'grok') {
    const name = agent === 'grok' ? '02-session-new-yolo-off' : '02-session-new';
    return this.rec(agent, '01-initialize').concat(this.rec(agent, name));
  }

  params(steps: Step[], env: Record<string, string> = {}) {
    this.host.answers = answers(steps);
    return fakeParams(this.dir, steps, this.procs, this.log.logger, env);
  }

  async start(p: ReturnType<Harness['params']>): Promise<AcpSession> {
    const s = (await this.a.start(p, this.host, AbortSignal.timeout(PATIENCE))) as AcpSession;
    cleanups.push(() => s.close(AbortSignal.timeout(PATIENCE)));
    return s;
  }

  /** Sends a prompt and waits for its turn's end. */
  async turn(s: AcpSession, content: unknown[]): Promise<chat.Event> {
    await s.prompt({ content, message: 'm', clientId: 'c', recorded: true });
    return this.host.await("the turn's end", turnOver);
  }

  async cancelTurn(s: AcpSession, steps: Step[]): Promise<void> {
    await s.prompt(input(promptOf(steps)));
    await this.host.await("the turn's start", turnState(chat.TurnState.Start));
    await s.cancel();
    expect((await this.host.await("the cancelled turn's end", turnOver)).stopReason).toBe('cancelled');
  }

  async close(s: Session): Promise<void> {
    await s.close(AbortSignal.timeout(PATIENCE));
    expect(await s.done).toBeUndefined();
  }

  golden(name: string): void {
    const got = this.host.lines();
    const want = golden(name);
    for (let i = 0; i < Math.max(got.length, want.length); i++) {
      if (JSON.stringify(got[i]) !== JSON.stringify(want[i])) expect({ line: i + 1, got: got[i] }).toEqual({ line: i + 1, got: want[i] });
    }
  }
}

// A queued message is sent before the host records a User event.
const input = (content: unknown[], queuedMessage?: string, clientId = ''): PromptParams => ({
  content,
  message: queuedMessage ?? '',
  clientId,
  recorded: queuedMessage === undefined,
});

async function rejects(p: Promise<unknown>): Promise<chat.ChatError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ChatProtoError) return e.error;
    throw e;
  }
  throw new Error('no error');
}

/** Fails for a permission that offers to allow or reject for good; the
 * number of permissions. */
function checkOptions(h: Host): number {
  for (const { options } of h.perms) {
    for (const o of options) expect([chat.OptionKind.AllowOnce, chat.OptionKind.RejectOnce] as string[]).toContain(o.kind);
  }
  return h.perms.length;
}

const pgidOf = (pid: number): number =>
  Number(
    readFileSync(`/proc/${pid}/stat`, 'utf8')
      .slice(readFileSync(`/proc/${pid}/stat`, 'utf8').lastIndexOf(')') + 2)
      .split(' ')[2],
  );

const sessionCapabilities = {
  images: true,
  compact: true,
  queue: true,
  plan: false,
  questions: false,
  effort: true,
  model: true,
  cancelQueued: true,
  steer: false,
  stopTask: false,
  fork: false,
  rewind: false,
  rewindFiles: false,
};
const autoCfg =
  '[{"id":"mode","name":"Mode","category":"mode","type":"select","currentValue":"auto","options":[{"value":"default","name":"Review"},{"value":"accept-edits","name":"Accept Edits"},{"value":"auto","name":"Auto"},{"value":"plan","name":"Plan"}]}]';

const AGY = '00000000-0000-4000-8000-0000000000a1';
const closeSession = (sessionId: string, id: number): [Step, Step] => [
  { dir: 'out', msg: { jsonrpc: '2.0', id, method: 'session/close', params: { sessionId } } },
  { dir: 'in', msg: { jsonrpc: '2.0', id, result: {} } },
];
const promptStep = (sessionId: string, id: number, ...messages: string[]): Step => ({
  dir: 'out',
  msg: { jsonrpc: '2.0', id, method: 'session/prompt', params: { sessionId, prompt: messages.map((text) => ({ type: 'text', text })) } },
});
const turnEnd = (id: number, stopReason = 'end_turn'): Step => ({ dir: 'in', msg: { jsonrpc: '2.0', id, result: { stopReason } } });
const cancel = (sessionId: string): Step => ({ dir: 'out', msg: { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } } });
const usage = (sessionId: string, used: number, size?: number): Step => ({
  dir: 'in',
  msg: { jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'usage_update', used, size } } },
});

const allow = { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' };
const reject = { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' };
const always = { optionId: 'allow_always', name: 'Always', kind: 'allow_always' };
const neverAllow = { optionId: 'reject_always', name: 'Never', kind: 'reject_always' };
function permission(sessionId: string, id: number, toolCallId: string, title: string, kind: string, options = [allow, reject]): Step {
  return {
    dir: 'in',
    msg: {
      jsonrpc: '2.0',
      id,
      method: 'session/request_permission',
      params: { sessionId, toolCall: { toolCallId, title, kind }, options },
    },
  };
}
function selection(id: number, optionId?: string): Step {
  const outcome = optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' };
  return { dir: 'out', msg: { jsonrpc: '2.0', id, result: { outcome } } };
}

describe('the ACP adapter', () => {
  test('a Kimi Code session: text, a file written and a command run with permissions, the mode set, a turn cancelled, an image', async () => {
    const h = new Harness();
    const prompts = ['03-prompt-hi', '04-permission-write', '05-execute-permission'].map((name) => h.rec('kimi', name));
    // The recording also has session/set_mode, which a session with the option does not send.
    const mode = from(h.rec('kimi', '06-set-mode-and-config-option'), 'session/set_config_option');
    const interrupted = h.rec('kimi', '07-cancel');
    const image = h.rec('kimi', '08-image');
    const s = await h.start(h.params(h.session('kimi').concat(...prompts, mode, interrupted, image)));
    expect(s.id).toBe(SID);
    // A process group of its own.
    if (process.platform === 'linux') expect(pgidOf(s.pid)).toBe(s.pid);
    for (const steps of prompts) {
      const ev = await h.turn(s, promptOf(steps));
      expect([ev.state, ev.stopReason]).toEqual([chat.TurnState.End, 'end_turn']);
    }
    for (const v of ['plan', 'default']) await s.setConfig('mode', v, never());
    await h.cancelTurn(s, interrupted);
    await h.turn(s, promptOf(image));
    await h.close(s);
    expect(checkOptions(h.host)).toBe(2);
    expect(h.host.lines().length).toBe(305);
    h.golden('kimi-session');
  });

  test("a Grok session told not to approve everything: permissions, the effort set, a turn cancelled, an image; its cost and context from the answers' _meta", async () => {
    const h = new Harness();
    const prompts = ['04-permission-write', '05c-execute-permission'].map((name) => h.rec('grok', name));
    const effort = h.rec('grok', '06-set-config-option-effort');
    const interrupted = h.rec('grok', '07-cancel');
    const image = h.rec('grok', '08b-image-32px');
    const p = h.params(h.session('grok').concat(...prompts, effort, interrupted, image));
    p.newSessionMeta = { yoloMode: false }; // the fake checks session/new's params
    const s = await h.start(p);
    for (const steps of prompts) expect((await h.turn(s, promptOf(steps))).stopReason).toBe('end_turn');
    for (const v of ['low', 'high']) await s.setConfig('reasoning_effort', v, never());
    await h.cancelTurn(s, interrupted);
    await h.turn(s, promptOf(image));
    await h.close(s);
    expect(checkOptions(h.host)).toBe(2);
    // The turns' costUsdTicks, 10^10 to the dollar; the context of the last
    // turn's last model call, of the model's window.
    const ticks = 201116800 + 200668000 + 167055600;
    const c = h.host.chat;
    expect(c.usage?.cost?.currency).toBe('USD');
    expect(Math.abs(c.usage!.cost!.amount - ticks / 1e10)).toBeLessThan(1e-12);
    expect([c.usage?.used, c.usage?.size]).toEqual([25008, 256000]);
    expect(c.capabilities).toEqual(sessionCapabilities);
    expect(c.agentVersion).toBeTruthy();
    h.golden('grok-session');
  });

  test("a session taken up by session/load (an agent without session/resume): its replay is dropped, the chat's log has it", async () => {
    const h = new Harness();
    const steps = without(h.rec('kimi', '09-list-load'), 'session/list');
    edit(steps, (m) => {
      const res = m.result as Record<string, Record<string, Record<string, unknown>>> | undefined;
      if (!res?.agentCapabilities) return false;
      delete res.agentCapabilities.sessionCapabilities!.resume;
      return true;
    });
    const after = h.rec('kimi', '09b-prompt-after-load');
    const p = h.params(steps.concat(after));
    p.resume = SID;
    const s = await h.start(p);
    await h.turn(s, promptOf(after));
    await h.close(s);
    h.golden('kimi-load');
  });

  for (const [agent, id] of [
    ['kimi', SID],
    ['grok', '00000000-0000-4000-8000-000000000003'],
  ] as const) {
    test(`a ${agent} session taken up by session/resume, which replays nothing`, async () => {
      const h = new Harness();
      const p = h.params(h.rec(agent, '10-resume'));
      p.resume = id;
      const s = await h.start(p);
      expect(s.id).toBe(id);
      await h.close(s);
      h.golden(`${agent}-resume`);
    });
  }

  for (const [agent, id, title] of [
    ['kimi', SID, 'Reply with the word hi'],
    ['grok', '00000000-0000-4000-8000-000000000007', 'Create hello.txt containing hi'],
  ] as const) {
    test(`a ${agent} import: the title the agent lists the session with, then the replay as stored events, turn by turn; again from where the first ended`, async () => {
      const h = new Harness();
      const listed = h.rec(agent, '09-list-load');
      const steps = without(listed, 'session/list');
      const hp = (steps: Step[], after = '') => ({ ...h.params(steps), sessionId: id, after, kind: agent });
      const all: chat.Event[] = [];
      await h.a.history(
        hp(listed),
        (ev) => {
          all.push(ev);
          h.host.event(ev);
        },
        never(),
      );
      h.golden(`${agent}-history`);
      // Every event is stored; the import starts with its notice and the
      // session's title.
      for (const ev of all) expect(ev.live || ev.seq).toBeFalsy();
      expect(all.filter((ev) => ev.t === chat.EventType.User).length).toBeGreaterThanOrEqual(3);
      expect([all[0]!.t, all[0]!.method]).toEqual([chat.EventType.Notice, noticeMethod(Notice.Imported)]);
      expect([all[1]!.t, all[1]!.chat?.title]).toEqual([chat.EventType.Info, title]);
      all.splice(1, 1);

      // From the last item of the second turn on: the turns after it.
      let second = -1;
      let third = -1;
      let n = 0;
      for (let i = 0; i < all.length; i++) {
        const ev = all[i]!;
        if (ev.t === chat.EventType.User && ++n === 3) {
          third = i;
          break;
        }
        if (n === 2 && ev.item) second = i;
      }
      const want = JSON.stringify(all.slice(third));
      let rest: chat.Event[] = [];
      await h.a.history(hp(steps, all[second]!.item), (ev) => rest.push(ev), never());
      expect(JSON.stringify(rest)).toBe(want);

      // A tool call's item is its id, as in a chat's live events: an earlier
      // item of the same turn gives the same.
      n = 0;
      let tool = '';
      for (const ev of all) {
        if (ev.t === chat.EventType.User) n++;
        if (n === 2 && ev.item && !ev.item.startsWith('h-')) {
          tool = ev.item;
          break;
        }
      }
      expect(tool).not.toBe('');
      rest = [];
      await h.a.history(hp(steps, tool), (ev) => rest.push(ev), never());
      expect(JSON.stringify(rest)).toBe(want);

      // An item the replay does not have: nothing.
      rest = [];
      await h.a.history(hp(steps, 'x-m-404'), (ev) => rest.push(ev), never());
      expect(rest).toEqual([]);
    });
  }

  for (const [agent, want] of [
    ['kimi', [`${SID} Reply with the word hi`, 'session_00000000-0000-4000-8000-000000000002 ']],
    [
      'grok',
      [
        '00000000-0000-4000-8000-000000000003 Image Color Query Without Attached File',
        '00000000-0000-4000-8000-000000000004 Run printf hi redirect to out.txt',
        '00000000-0000-4000-8000-000000000005 Create subdirectory with mkdir -p',
        '00000000-0000-4000-8000-000000000006 Create hello.txt and run echo hi',
        '00000000-0000-4000-8000-000000000007 Create hello.txt containing hi',
        '00000000-0000-4000-8000-000000000008 ',
      ],
    ],
  ] as const) {
    test(`${agent}: sessions lists the agent's sessions of a directory, the most recent first`, async () => {
      const h = new Harness();
      const steps = h.rec(agent, '09-list-load');
      const list = from(steps, 'session/load');
      const p = h.params(steps.slice(0, steps.length - list.length));
      const { sessions, next } = await h.a.sessions({ ...p, cursor: '' }, never());
      expect(next).toBe('');
      expect(sessions.map((s) => `${s.sessionId} ${s.title ?? ''}`)).toEqual([...want]);
      for (let i = 0; i < sessions.length; i++) {
        expect(sessions[i]!.cwd).toBe(h.dir);
        expect(sessions[i]!.updatedAt).toBeTruthy();
        if (i > 0) expect(Date.parse(sessions[i]!.updatedAt!)).toBeLessThanOrEqual(Date.parse(sessions[i - 1]!.updatedAt!));
      }
    });
  }

  test('requests the client does not serve are answered "method not found", never left waiting; vendor notifications, unknown updates and stray answers are passed over', async () => {
    const h = new Harness();
    const hi = h.rec('kimi', '03-prompt-hi');
    const sid = `"sessionId":"${SID}"`;
    // During a turn, after the prompt.
    const steps = h
      .session('kimi')
      .concat([hi[0]!])
      .concat([
        msgLine('in', `{"jsonrpc":"2.0","id":7,"method":"fs/write_text_file","params":{${sid},"path":"/etc/x","content":"y"}}`),
        msgLine('out', `{"jsonrpc":"2.0","id":7,"error":{"code":-32601,"message":"Method not found"}}`),
        msgLine('in', `{"jsonrpc":"2.0","id":"t-8","method":"terminal/create","params":{${sid},"command":"sh"}}`),
        msgLine('out', `{"jsonrpc":"2.0","id":"t-8","error":{"code":-32601,"message":"Method not found"}}`),
        msgLine('in', `{"jsonrpc":"2.0","method":"_x.ai/sessions/changed","params":{"upserted":[]}}`),
        msgLine('in', `{"jsonrpc":"2.0","method":"session/update","params":{${sid},"update":{"sessionUpdate":"brand_new_kind","x":1}}}`),
        msgLine(
          'in',
          `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"another","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"not ours"}}}}`,
        ),
        msgLine(
          'in',
          `{"jsonrpc":"2.0","method":"session/update","params":{${sid},"update":{"sessionUpdate":"user_message_chunk","content":{"type":"text","text":"an echo"}}}}`,
        ),
        msgLine('in', `{"jsonrpc":"2.0","id":9,"method":"_vendor/ask","params":{}}`),
        msgLine('out', `{"jsonrpc":"2.0","id":9,"error":{"code":-32601,"message":"Method not found"}}`),
        { dir: 'raw', msg: { jsonrpc: '2.0', id: 4242, result: {} } },
      ])
      .concat(hi.slice(1));
    const s = await h.start(h.params(steps));
    expect((await h.turn(s, promptOf(hi))).state).toBe(chat.TurnState.End);
    await h.close(s);
    expect(s.conn.vendor).toBe(1);
    const text = JSON.stringify(h.host.recs);
    for (const x of ['not ours', 'an echo', 'brand_new_kind']) expect(text).not.toContain(x);
    const log = h.log.lines.join('\n');
    expect(log).toContain('passed over update brand_new_kind');
    expect(log).toContain('passed over request fs/write_text_file');
    expect(log).toContain('an answer to a call this client did not make');
  });

  test('the tool is stored before its permission, then only the queued prompt still waiting starts a turn', async () => {
    const h = new Harness();
    const write = h.rec('kimi', '04-permission-write');
    const hi = h.rec('kimi', '03-prompt-hi');
    const s = await h.start(h.params(h.session('kimi').concat(write, hi)));
    const answer = Promise.withResolvers<string>();
    h.host.answers = [answer.promise];
    let stored = false;
    h.host.asked = (r) => {
      const id = (r.toolCall as { toolCallId: string }).toolCallId;
      stored = h.host.events.some((ev) => ev.item === id && !ev.live);
    };
    await s.prompt({ content: promptOf(write), message: 'm', clientId: 'c', recorded: true });
    await h.host.permissionAfter(0);
    expect(stored).toBe(true);
    await s.prompt(input(promptOf(hi), 'q1', 'c1'));
    await s.prompt(input([{ type: 'text', text: 'never mind' }], 'q2', 'c2'));
    await s.cancelQueued('q2');
    expect((await rejects(s.cancelQueued('q2'))).code).toBe(chat.Code.NotFound);
    answer.resolve(answers(write)[0]!);
    await h.host.await("the first turn's end", turnOver);
    const taken = await h.host.await('the queued message taken', queuedTaken);
    expect([taken.message, taken.clientId]).toEqual(['q1', 'c1']);
    await h.host.await("the queued message's turn", turnState(chat.TurnState.Start));
    await h.host.await("the queued message's turn's end", turnOver);
    await h.close(s);
    h.golden('kimi-queue');
  });

  test('cancel during a permission: the agent is told, the permission is answered cancelled, the queued message is withdrawn', async () => {
    const h = new Harness();
    const run = h.kimiUntilPermission();
    const steps = h
      .session('kimi')
      .concat(run)
      .concat([
        cancel(SID),
        selection(1),
        msgLine(
          'in',
          `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"${SID}","update":{"sessionUpdate":"tool_call_update","toolCallId":"2:tool_fake0002","status":"failed"}}}`,
        ),
        turnEnd(5, 'cancelled'),
      ]);
    const s = await h.start(h.params(steps));
    await s.prompt(input(promptOf(run)));
    await h.host.permissionAfter(0);
    await s.prompt(input(promptOf(run), 'q1'));
    await s.cancel();
    expect((await h.host.await("the turn's end", turnOver)).stopReason).toBe('cancelled');
    await h.close(s);
    h.golden('kimi-cancel-permission');
  });

  test('an agent that exits during a turn: the turn ends with an error, the session with the exit and the end of its standard error', async () => {
    const h = new Harness();
    const hi = h.rec('kimi', '03-prompt-hi');
    const steps = h
      .session('kimi')
      .concat(hi.slice(0, 5))
      .concat([{ dir: 'exit', code: 2, stderr: 'panic: boom\n' }]);
    const s = await h.start(h.params(steps));
    await h.turn(s, promptOf(hi));
    const e = await s.done;
    expect(e?.code).toBe(chat.Code.Ended);
    expect(e?.message).toContain('exit status 2');
    expect(e?.stderr).toBe('panic: boom\n');
    expect((await rejects(s.prompt(input(promptOf(hi))))).code).toBe(chat.Code.Ended);
    h.golden('kimi-exit');
  });

  const init = `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false},"clientInfo":{"name":"x","version":"1"}}}`;
  const initOK = `{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":false}}}`;
  for (const tt of [
    {
      name: 'auth',
      steps: (d: string) => [
        msgLine('out', init),
        msgLine('in', initOK),
        msgLine('out', `{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"${d}","mcpServers":[]}}`),
        msgLine('in', `{"jsonrpc":"2.0","id":2,"error":{"code":-32000,"message":"Authentication required"}}`),
      ],
      resume: '',
      code: chat.Code.AuthRequired,
    },
    {
      name: 'version',
      steps: () => [msgLine('out', init), msgLine('in', `{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":2}}`)],
      resume: '',
      code: chat.Code.Protocol,
    },
    {
      name: 'exit',
      steps: () => [msgLine('out', init), { dir: 'exit', code: 1, stderr: 'no configuration\n' }],
      resume: '',
      code: chat.Code.StartFailed,
      stderr: 'no configuration\n',
    },
    { name: 'no resume', steps: () => [msgLine('out', init), msgLine('in', initOK)], resume: 's1', code: chat.Code.Unsupported },
    {
      // The protocol's "not there" for a session to take up.
      name: 'unknown session',
      steps: (d: string) => [
        msgLine('out', init),
        msgLine('in', `{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true}}}`),
        msgLine('out', `{"jsonrpc":"2.0","id":2,"method":"session/load","params":{"sessionId":"s1","cwd":"${d}","mcpServers":[]}}`),
        msgLine('in', `{"jsonrpc":"2.0","id":2,"error":{"code":-32002,"message":"Resource not found","data":{"uri":"s1"}}}`),
      ],
      resume: 's1',
      code: chat.Code.NotFound,
    },
  ] as Array<{ name: string; steps: (d: string) => Step[]; resume: string; code: string; stderr?: string }>) {
    test(`an agent that does not get to a session: ${tt.name}`, async () => {
      const h = new Harness();
      const p = h.params(tt.steps(h.dir));
      p.resume = tt.resume;
      const e = await rejects(h.a.start(p, h.host, AbortSignal.timeout(PATIENCE)));
      expect([e.code, e.stderr]).toEqual([tt.code, tt.stderr]);
      if (tt.name === 'exit') expect(e.message).toContain('the agent exited before its session existed');
    });
  }

  // A session's own MCP servers (a collaborating chat's) go with
  // session/new, session/resume and session/load, as the stdio servers
  // every agent of the protocol runs.
  test("the session's own MCP servers go with the session it makes or takes up", async () => {
    const servers = `[{"name":"test-collab","command":"/opt/test/bin","args":["collab-mcp","--session","C1"],"env":[{"name":"A","value":"1"}]}]`;
    const withLoad = `{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true}}}`;
    for (const tt of [
      {
        resume: '',
        steps: (d: string) => [
          msgLine('out', init),
          msgLine('in', withLoad),
          msgLine('out', `{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"${d}","mcpServers":${servers}}}`),
          msgLine('in', `{"jsonrpc":"2.0","id":2,"error":{"code":-32000,"message":"Authentication required"}}`),
        ],
        code: chat.Code.AuthRequired,
      },
      {
        resume: 's1',
        steps: (d: string) => [
          msgLine('out', init),
          msgLine('in', withLoad),
          msgLine(
            'out',
            `{"jsonrpc":"2.0","id":2,"method":"session/load","params":{"sessionId":"s1","cwd":"${d}","mcpServers":${servers}}}`,
          ),
          msgLine('in', `{"jsonrpc":"2.0","id":2,"error":{"code":-32002,"message":"Resource not found","data":{"uri":"s1"}}}`),
        ],
        code: chat.Code.NotFound,
      },
    ]) {
      const h = new Harness();
      const p = h.params(tt.steps(h.dir));
      p.resume = tt.resume;
      p.mcpServers = [{ name: 'test-collab', command: '/opt/test/bin', args: ['collab-mcp', '--session', 'C1'], env: { A: '1' } }];
      // The agent's answer after the line it expected: a line of other
      // params would have ended the fake otherwise.
      expect((await rejects(h.a.start(p, h.host, AbortSignal.timeout(PATIENCE)))).code).toBe(tt.code);
    }
  });

  extended('a start that takes too long, or is called off', async () => {
    const h = new Harness();
    const slow = [msgLine('out', init)];
    const e = await rejects(h.a.start(h.params(slow), h.host, AbortSignal.timeout(200)));
    expect([e.code, e.message]).toEqual([chat.Code.StartFailed, 'the agent did not start in time']);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 200);
    expect((await rejects(h.a.start(h.params(slow), h.host, ac.signal))).code).toBe(chat.Code.Ended);
  });

  test('a command that is no absolute path is refused', async () => {
    const h = new Harness();
    const p = h.params([]);
    p.argv = ['kimi', 'acp'];
    expect((await rejects(h.a.start(p, h.host, never()))).code).toBe(chat.Code.BadRequest);
  });

  test("what a chat starts with: the mode of the host's settings, the agent's value of it; a model the agent does not offer is left", async () => {
    const h = new Harness();
    const six = from(h.rec('kimi', '06-set-mode-and-config-option'), 'session/set_config_option');
    const p = h.params(h.session('kimi').concat(six.slice(0, 4))); // mode plan
    p.options = { model: 'no-such-model', mode: chat.Mode.Plan, effort: 'max' };
    const s = await h.start(p);
    await h.close(s);
    expect(optionOf(h.host.chat.config ?? [], chat.Category.Mode)?.currentValue).toBe('plan');
    expect(optionOf(h.host.chat.config ?? [], chat.Category.Model)?.currentValue).toBe('kimi-code/k3.1-pro');
    expect(h.log.lines.join('\n')).toContain('no model "no-such-model" to start with');
  });

  test("a chat's models: the first the agent offers of Options.model, then Options.models (one withdrawn is passed over)", async () => {
    const h = new Harness();
    const steps = h.session('kimi');
    const sid = `"sessionId":"${SID}"`;
    steps.push(
      msgLine(
        'out',
        `{"jsonrpc":"2.0","id":3,"method":"session/set_config_option","params":{${sid},"configId":"model","value":"kimi-code/k3"}}`,
      ),
      msgLine('in', `{"jsonrpc":"2.0","id":3,"result":{}}`),
    );
    const p = h.params(steps);
    p.options = { model: 'kimi-code/withdrawn', models: ['kimi-code/also-gone', 'kimi-code/k3', 'kimi-code/k3-256k'] };
    const s = await h.start(p);
    await h.close(s);
    expect(optionOf(h.host.chat.config ?? [], chat.Category.Model)?.currentValue).toBe('kimi-code/k3');
  });

  test("an agent's session modes without a configuration option of category mode: an option of the chat's own, set by session/set_mode", async () => {
    const h = new Harness();
    const steps = h.session('kimi');
    edit(steps, (m) => {
      const res = m.result as Record<string, unknown[]> | undefined;
      if (!res?.configOptions) return false;
      res.configOptions = res.configOptions.slice(0, 2); // model and thinking
      return true;
    });
    const sid = `"sessionId":"${SID}"`;
    steps.push(
      msgLine('out', `{"jsonrpc":"2.0","id":3,"method":"session/set_mode","params":{${sid},"modeId":"plan"}}`),
      msgLine(
        'in',
        `{"jsonrpc":"2.0","method":"session/update","params":{${sid},"update":{"sessionUpdate":"current_mode_update","currentModeId":"yolo"}}}`,
      ),
      msgLine('in', `{"jsonrpc":"2.0","id":3,"result":{}}`),
    );
    const s = await h.start(h.params(steps));
    const o = optionByID(h.host.chat.config ?? [], 'mode');
    expect([o?.category, o?.currentValue, o?.options?.length]).toEqual([chat.Category.Mode, 'default', 4]);
    expect((await rejects(s.setConfig('mode', 'nope', never()))).code).toBe(chat.Code.BadRequest);
    expect((await rejects(s.setConfig('nope', 'plan', never()))).code).toBe(chat.Code.BadRequest);
    await s.setConfig('mode', 'plan', never());
    await h.close(s);
    // The agent's notification came before its answer; the answer sets what
    // was asked.
    expect(optionByID(h.host.chat.config ?? [], 'mode')?.currentValue).toBe('plan');
  });

  test('content the agent does not take is refused before it is sent', async () => {
    const h = new Harness();
    const steps = h.session('kimi');
    edit(steps, (m) => {
      const res = m.result as Record<string, Record<string, unknown>> | undefined;
      if (!res?.agentCapabilities) return false;
      res.agentCapabilities.promptCapabilities = {};
      return true;
    });
    // An agent without a /compact command: the recording advertises one in an
    // update after session/new's answer, which a start may or may not have seen.
    edit(steps, (m) => {
      const u = (m.params as { update?: { sessionUpdate?: string; availableCommands?: { name: string }[] } } | undefined)?.update;
      if (u?.sessionUpdate !== 'available_commands_update' || !u.availableCommands) return false;
      u.availableCommands = u.availableCommands.filter((c) => c.name !== 'compact');
      return true;
    });
    const s = await h.start(h.params(steps));
    for (const [content, code] of [
      [{ type: 'image', mimeType: 'image/png', data: 'AA==' }, chat.Code.Unsupported],
      [{ type: 'resource', resource: { uri: 'file:///x', text: '' } }, chat.Code.Unsupported],
      [{ type: 'video' }, chat.Code.BadRequest],
      ['text', chat.Code.BadRequest],
    ] as const) {
      expect([content, (await rejects(s.prompt(input([content])))).code]).toEqual([content, code]);
    }
    expect((await rejects(s.prompt(input([])))).code).toBe(chat.Code.BadRequest);
    expect((await rejects(s.compact())).code).toBe(chat.Code.Unsupported);
    expect(h.host.chat.capabilities.images).toBe(false);
    await h.close(s);
  });

  test('close closes the input of an agent that ends with it', async () => {
    const h = new Harness();
    const s = await h.start(h.params(h.session('kimi')));
    await h.close(s);
    expect(s.proc.status()).toBe('exit status 0');
  });

  test('concurrent closes drain the active reply once and withdraw the queue without dispatching it', async () => {
    const h = new Harness();
    const [close, closed] = closeSession(AGY, 4);
    const steps = h.session('agy').concat(promptStep(AGY, 3, 'first'), close, turnEnd(3), closed);
    const s = await h.start(h.params(steps));
    await s.prompt(input([{ type: 'text', text: 'first' }]));
    await s.prompt(input([{ type: 'text', text: 'later' }], 'q1'));
    const closing = Promise.all([h.close(s), h.close(s)]);
    expect((await rejects(s.cancelQueued('q1'))).code).toBe(chat.Code.Ended);
    await closing;
    expect(s.proc.status()).toBe('exit status 0');
    expect(h.host.events.filter((e) => e.t === chat.EventType.Turn).map((e) => e.state)).toEqual([
      chat.TurnState.Start,
      chat.TurnState.End,
    ]);
    expect(h.host.events.filter((e) => e.t === chat.EventType.Queued).map((e) => [e.state, e.message])).toEqual([
      [chat.QueuedState.Waiting, 'q1'],
      [chat.QueuedState.Cancelled, 'q1'],
    ]);
  });

  extended('close: an agent that stays gets SIGTERM, then SIGKILL; what it started in its group goes with it', async () => {
    const h = new Harness({ grace: 100, term: 200 });
    const pidfile = join(tempDir(), 'pid');
    const steps = h.session('kimi').concat([{ dir: 'child' }, { dir: 'stubborn' }]);
    const s = await h.start(h.params(steps, { ACP_FAKE_PIDFILE: pidfile }));
    let child = 0;
    await waitFor(
      'child pid written',
      () => {
        if (existsSync(pidfile)) child = Number(readFileSync(pidfile, 'utf8')) || 0;
        return child > 0;
      },
      5000,
    );
    expect(child).toBeGreaterThan(0);
    await h.close(s);
    expect(s.proc.status()).toBe('signal: SIGKILL');
    const alive = () => {
      try {
        process.kill(child, 0);
        return true;
      } catch {
        return false;
      }
    };
    await waitFor('child process exited', () => !alive(), 5000);
    expect(alive()).toBe(false);
  });

  test("the host's view of the turn is a moment behind: a prompt it did not record that finds the turn ended starts the next one after its user event; a recorded one is not told again", async () => {
    const h = new Harness();
    const hi = h.rec('kimi', '03-prompt-hi');
    const s = await h.start(h.params(h.session('kimi').concat(hi, hi)));
    const send = (clientId: string, recorded: boolean) => s.prompt({ content: promptOf(hi), message: 'm-' + clientId, clientId, recorded });
    await send('c1', true);
    await h.host.await("the first turn's end", turnOver);
    // The turn ends between the host's look and the prompt.
    await send('c2', false);
    const first = await h.host.await("the prompt's user event", (ev) => ev.t === chat.EventType.User || ev.t === chat.EventType.Turn);
    expect([first.t, first.clientId, first.content?.length]).toEqual([chat.EventType.User, 'c2', promptOf(hi).length]);
    await h.host.await("the second turn's start", turnState(chat.TurnState.Start));
    await h.host.await("the second turn's end", turnOver);
    await h.close(s);
    expect(h.host.events.filter((ev) => ev.t === chat.EventType.User).length).toBe(1);
  });

  test('Antigravity (agy) ACP: config options, dynamic thought_level, orthogonal auto + synthesized full, 1M context, /compact, and session/close', async () => {
    const h = new Harness();
    const steps = h.session('agy').concat(h.rec('agy', '03-prompt-and-config'));
    const p = h.params(steps);
    p.kind = 'agy';
    const s = await h.start(p);
    expect(s.id).toBe(AGY);
    // agy emits available_commands_update and usage_update right after session/new returns.
    await waitFor('agy initial updates', () => h.host.chat.capabilities.compact && h.host.chat.usage?.size === 1048576);
    const c = h.host.chat;
    expect(c.agentVersion).toBe('1.5.18');
    expect(c.capabilities).toEqual(sessionCapabilities);
    const modeOpt = optionOf(c.config ?? [], chat.Category.Mode)!;
    // Orthogonal Mode.Auto is NOT marked full; synthesized Mode.Full IS appended and marked full.
    expect(modeOpt.options?.find((o) => o.value === 'auto')?.full).toBeUndefined();
    expect(modeOpt.options?.find((o) => o.value === 'full')?.full).toBe(true);
    for (const safe of ['default', 'accept-edits', 'plan']) {
      expect(modeOpt.options?.find((o) => o.value === safe)?.full).toBeUndefined();
    }
    expect([c.usage?.used, c.usage?.size]).toEqual([0, 1048576]);

    // Turn 1: prompt + thought + reply + usage update.
    expect((await h.turn(s, [{ type: 'text', text: 'Reply with hi' }])).stopReason).toBe('end_turn');
    expect([h.host.chat.usage?.used, h.host.chat.usage?.size]).toEqual([12400, 1048576]);

    // Switching model dynamically updates thought_level options.
    await s.setConfig('model', 'claude-opus-5-5', never());
    expect(optionOf(h.host.chat.config ?? [], chat.Category.Model)?.currentValue).toBe('claude-opus-5-5');
    expect(optionOf(h.host.chat.config ?? [], chat.Category.ThoughtLevel)?.options?.map((o) => o.value)).toEqual(['low', 'medium', 'high']);

    // Manual /compact with custom instructions emits Notice.Command, Compacting, Compacted and runs a turn.
    await s.compact(never(), 'keep decisions');
    expect((await h.host.await("compact turn's end", turnOver)).stopReason).toBe('end_turn');
    expect(h.host.events.some((ev) => ev.t === chat.EventType.Notice && ev.method === noticeMethod(Notice.Command))).toBe(true);
    expect(h.host.events.some((ev) => ev.t === chat.EventType.Notice && ev.method === noticeMethod(Notice.Compacting))).toBe(true);
    expect(h.host.events.some((ev) => ev.t === chat.EventType.Notice && ev.method === noticeMethod(Notice.Compacted))).toBe(true);
    expect(h.host.chat.usage?.used).toBe(4200);
    expect(h.host.chat.usage?.stale).toBeUndefined();

    // Graceful close calls session/close (checked strictly by fakeagent script).
    await h.close(s);
  });

  test('ACP /compact resets usage to 0 (stale) when agent omits post-compact usage or reports a summarization spike, and preserves size', async () => {
    const h = new Harness();
    const sid = AGY;
    const steps = h.session('agy').concat([
      // Turn 1: establishes 12400 / 1048576 usage.
      promptStep(sid, 3, 'hello'),
      usage(sid, 12400, 1048576),
      turnEnd(3),
      // Turn 2 (/compact): emits a summarization spike >= 12400 (must be ignored) and no smaller post-compact update.
      promptStep(sid, 4, '/compact'),
      usage(sid, 15000, 1048576),
      turnEnd(4),
      // Turn 3 (normal turn): reports fresh smaller usage omitting size -> preserves 1048576 and clears stale.
      promptStep(sid, 5, 'next'),
      usage(sid, 3100),
      turnEnd(5),
      ...closeSession(sid, 6),
    ]);
    const p = h.params(steps);
    p.kind = 'agy';
    const s = await h.start(p);
    await waitFor('agy initial updates', () => h.host.chat.capabilities.compact && h.host.chat.usage?.size === 1048576);

    await h.turn(s, [{ type: 'text', text: 'hello' }]);
    expect(h.host.chat.usage).toMatchObject({ used: 12400, size: 1048576 });

    await s.compact(never());
    expect((await h.host.await("compact turn's end", turnOver)).stopReason).toBe('end_turn');
    expect(h.host.chat.usage).toMatchObject({ used: 0, size: 1048576, stale: true });
    expect(h.host.events.some((ev) => ev.t === chat.EventType.Notice && ev.method === noticeMethod(Notice.Compacting))).toBe(true);
    expect(h.host.events.some((ev) => ev.t === chat.EventType.Notice && ev.method === noticeMethod(Notice.Compacted))).toBe(true);

    // Next normal turn clears stale and preserves 1M window even when size is omitted.
    await h.turn(s, [{ type: 'text', text: 'next' }]);
    expect(h.host.chat.usage).toMatchObject({ used: 3100, size: 1048576 });
    expect(h.host.chat.usage?.stale).toBeUndefined();

    await h.close(s);
  });

  test('Antigravity (agy) session/list filters out sessions from other workspaces', async () => {
    const h = new Harness();
    const steps = h.rec('agy', '01-initialize').concat(h.rec('agy', '04-list'));
    const { sessions, next } = await h.a.sessions({ ...h.params(steps), kind: 'agy', cursor: '' }, never());
    expect(next).toBe('');
    expect(sessions.map((s) => `${s.sessionId} ${s.title}`)).toEqual([
      '00000000-0000-4000-8000-0000000000a1 Work session newer',
      '00000000-0000-4000-8000-0000000000a3 Work session older',
    ]);
  });

  test('Antigravity (agy) ACP invoke_subagent normalizes call, streams child transcript under parent, and clears tasks', async () => {
    const h = new Harness();
    const parentSid = AGY;
    const childSid = '00000000-0000-4000-8000-0000000000b2';
    const agyDir = join(h.dir, '.gemini', 'antigravity-cli');
    const parentLog = join(agyDir, 'brain', parentSid, '.system_generated', 'logs', 'transcript.jsonl');
    const childLog = join(agyDir, 'brain', childSid, '.system_generated', 'logs', 'transcript.jsonl');
    const steps = h
      .session('agy')
      .concat([
        promptStep(parentSid, 3, 'run ls in subagent'),
        msgLine(
          'in',
          `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"${parentSid}","update":{"sessionUpdate":"tool_call","toolCallId":"call_sub_1","name":"invoke_subagent","kind":"other","title":"Run invoke_subagent","status":"in_progress","rawInput":{"TypeName":"self","Role":"Shell Runner","Prompt":"Run ls"}}}}`,
        ),
        msgLine(
          'in',
          `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"${parentSid}","update":{"sessionUpdate":"tool_call_update","toolCallId":"call_sub_1","name":"invoke_subagent","kind":"other","title":"Run invoke_subagent","status":"completed","rawInput":{"TypeName":"self","Role":"Shell Runner","Prompt":"Run ls"}}}}`,
        ),
        turnEnd(3),
        ...closeSession(parentSid, 4),
      ]);
    const p = h.params(steps);
    p.kind = 'agy';
    p.env = { ...p.env, HOME: h.dir };
    const s = await h.start(p);

    // Pre-create parent and child transcript files after session opens so onTurnEnd drains them cleanly.
    mkdirSync(join(agyDir, 'brain', parentSid, '.system_generated', 'logs'), { recursive: true });
    mkdirSync(join(agyDir, 'brain', childSid, '.system_generated', 'logs'), { recursive: true });
    writeFileSync(
      parentLog,
      [
        JSON.stringify({
          step_index: 2,
          type: 'GENERIC',
          content: `Created the following subagent:\n{"conversationId":"${childSid}","logAbsoluteUri":"file://${childLog}"}`,
        }),
        JSON.stringify({
          step_index: 4,
          type: 'SYSTEM_MESSAGE',
          content: `[Message] sender=${childSid} content=README.md`,
        }),
      ].join('\n') + '\n',
    );
    writeFileSync(
      childLog,
      [
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          thinking: 'Listing files.',
          tool_calls: [{ name: 'run_command', args: { CommandLine: '"ls"' } }],
        }),
        JSON.stringify({
          step_index: 2,
          type: 'GENERIC',
          content: 'Command exited with code 0.\n\nCommand output:\nREADME.md\n',
        }),
      ].join('\n') + '\n',
    );

    expect((await h.turn(s, [{ type: 'text', text: 'run ls in subagent' }])).stopReason).toBe('end_turn');
    const nested = h.host.events.filter((ev) => ev.parent === 'call_sub_1');
    expect(nested.some((ev) => (ev.update as Record<string, unknown>).kind === 'execute')).toBe(true);
    expect(nested.some((ev) => (ev.update as Record<string, unknown>).sessionUpdate === 'agent_thought_chunk')).toBe(true);
    const parentDone = h.host.events.filter((ev) => !ev.parent && ev.item === 'call_sub_1').at(-1)!.update as Record<string, unknown>;
    expect(parentDone.kind).toBe('think');
    expect(parentDone.title).toBe('Shell Runner');
    expect(parentDone.status).toBe('completed');
    expect(h.host.chat.tasks).toBeUndefined();
    await h.close(s);
  });

  test('models() probes ACP models from configOptions and closes cleanly; enriches Grok efforts', async () => {
    const h = new Harness();
    const agySteps = h
      .rec('agy', '01-initialize')
      .concat(h.rec('agy', '02-session-new').slice(0, 2))
      .concat([...closeSession(AGY, 3)]);
    const agyModels = await h.a.models!({ ...h.params(agySteps), kind: 'agy' }, never());
    expect(agyModels).toEqual([
      { value: 'gemini-4-neon', name: 'Gemini 4 Neon', images: true },
      { value: 'claude-opus-5-5', name: 'Claude Opus 5.5', images: true },
      { value: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B', images: true },
    ]);

    const h2 = new Harness();
    const grokSteps = h2.session('grok');
    // Strip _meta from session/new expectation since models() sends empty mcpServers without newSessionMeta.
    edit(grokSteps, (m) => {
      if (m.method !== 'session/new') return false;
      delete (m.params as Record<string, unknown>)._meta;
      return true;
    });
    const grokModels = await h2.a.models!({ ...h2.params(grokSteps), kind: 'grok' }, never());
    expect(grokModels.length).toBeGreaterThan(0);
    expect(grokModels[0]?.images).toBe(true);
  });

  for (const missing of [false, true]) {
    test(`session/resume -32603 falls back to session/load and ${missing ? 'maps a missing session to not_found' : 'restores the session'}`, async () => {
      const h = new Harness();
      const sid = '00000000-0000-4000-8000-0000000000a9';
      const params = { sessionId: sid, cwd: h.dir, mcpServers: [] };
      const message = `Failed to read session ${sid}`;
      const steps = h.rec('agy', '01-initialize').concat([
        { dir: 'out', msg: { jsonrpc: '2.0', id: 2, method: 'session/resume', params } },
        { dir: 'in', msg: { jsonrpc: '2.0', id: 2, error: { code: -32603, message: `${message}; retry, or load it with session/load` } } },
        { dir: 'out', msg: { jsonrpc: '2.0', id: 3, method: 'session/load', params } },
        { dir: 'in', msg: { jsonrpc: '2.0', id: 3, ...(missing ? { error: { code: -32603, message } } : { result: {} }) } },
      ]);
      const start = h.start({ ...h.params(steps), resume: sid });
      if (missing) {
        expect((await rejects(start)).code).toBe(chat.Code.NotFound);
      } else {
        const s = await start;
        expect(s.id).toBe(sid);
        await h.close(s);
      }
    });
  }

  test('fork() calls session/fork when advertised and rejects unsupported otherwise', async () => {
    const h = new Harness();
    const forkedId = 'session_00000000-0000-4000-8000-000000000099';
    const forkSteps = h
      .rec('kimi', '01-initialize')
      .concat([
        msgLine('out', `{"jsonrpc":"2.0","id":2,"method":"session/fork","params":{"sessionId":"${SID}","cwd":"${h.dir}","mcpServers":[]}}`),
        msgLine('in', `{"jsonrpc":"2.0","id":2,"result":{"sessionId":"${forkedId}"}}`),
        ...closeSession(forkedId, 3),
      ]);
    expect(await h.a.fork!({ ...h.params(forkSteps), sessionId: SID }, never())).toEqual({ sessionId: forkedId });

    const h2 = new Harness();
    const noFork = h2.rec('agy', '01-initialize');
    expect((await rejects(h2.a.fork!({ ...h2.params(noFork), sessionId: SID }, never()))).code).toBe(chat.Code.Unsupported);

    // Partial forks must throw Unsupported without spawning an agent so the
    // host falls back to a consistent context-seeded fork.
    const h3 = new Harness();
    const base = { ...h3.params([]), sessionId: SID };
    for (const partial of [{ partial: true }, { upToMessageId: 'u1' }, { beforeTurnId: 't2' }, { lastTurnId: 't1' }]) {
      expect((await rejects(h3.a.fork!({ ...base, ...partial }, never()))).code).toBe(chat.Code.Unsupported);
    }
  });

  test('delivery interrupt cancels only the active turn and preserves unrelated queued messages; steer is unsupported', async () => {
    const h = new Harness();
    const run = h.kimiUntilPermission();
    const steps = h
      .session('kimi')
      .concat(run)
      .concat([
        cancel(SID),
        selection(1),
        turnEnd(5, 'cancelled'),
        promptStep(SID, 6, 'urgent'),
        turnEnd(6),
        promptStep(SID, 7, 'later'),
        turnEnd(7),
      ]);
    const s = await h.start(h.params(steps));
    await s.prompt(input(promptOf(run)));
    await h.host.permissionAfter(0);
    await s.prompt(input([{ type: 'text', text: 'later' }], 'q1', 'c1'));
    expect((await rejects(s.prompt({ ...input([{ type: 'text', text: 'nope' }], 'q-steer'), delivery: chat.Delivery.Steer }))).code).toBe(
      chat.Code.Unsupported,
    );
    expect((await rejects(s.steerQueued('q1', 'steer', never()))).code).toBe(chat.Code.Unsupported);
    await s.prompt({ ...input([{ type: 'text', text: 'urgent' }], 'q-int', 'c-int'), delivery: chat.Delivery.Interrupt });
    expect((await h.host.await('cancelled active turn', turnOver)).stopReason).toBe('cancelled');
    const taken1 = await h.host.await('interrupt prompt taken first', queuedTaken);
    expect(taken1.message).toBe('q-int');
    expect((await h.host.await('interrupt turn end', turnOver)).stopReason).toBe('end_turn');
    const taken2 = await h.host.await('unrelated queued prompt preserved', queuedTaken);
    expect(taken2.message).toBe('q1');
    expect((await h.host.await('queued turn end', turnOver)).stopReason).toBe('end_turn');
    await h.close(s);
  });

  for (const initial of [chat.Mode.AcceptEdits, chat.Mode.Default]) {
    test(`Grok enforces client-side permissions when starting in ${initial}`, async () => {
      const h = new Harness();
      const write = h.rec('grok', '04-permission-write');
      const exec = h.rec('grok', '05c-execute-permission');
      const p = h.params(h.session('grok').concat(write, exec));
      p.newSessionMeta = { yoloMode: false };
      const edits = initial === chat.Mode.AcceptEdits;
      if (edits) p.options = { mode: initial };
      else p.settings.allowFull = true;
      h.host.answers = edits ? ['allow-once'] : [];
      const s = await h.start(p);
      expect(optionOf(h.host.chat.config ?? [], chat.Category.Mode)?.currentValue).toBe(initial);
      if (edits) {
        const modeOpt = optionOf(h.host.chat.config ?? [], chat.Category.Mode)!;
        expect(modeOpt.id).toBe('mode');
        expect(modeOpt.options).toEqual([
          { value: chat.Mode.Default, name: 'Default' },
          { value: chat.Mode.AcceptEdits, name: 'Accept Edits' },
          { value: chat.Mode.Full, name: 'Full Access', full: true },
        ]);
        expect((await rejects(s.setConfig('mode', 'bogus', never()))).code).toBe(chat.Code.BadRequest);
      } else {
        await s.setConfig('mode', chat.Mode.Full, never());
        expect(optionOf(h.host.chat.config ?? [], chat.Category.Mode)?.currentValue).toBe(chat.Mode.Full);
      }
      expect((await h.turn(s, promptOf(write))).stopReason).toBe('end_turn');
      expect(h.host.perms).toHaveLength(0);
      expect((await h.turn(s, promptOf(exec))).stopReason).toBe('end_turn');
      expect(h.host.perms.map((req) => req.kind)).toEqual(edits ? [chat.PermissionKind.Command] : []);
      await h.close(s);
    });
  }

  test('Grok binds the preamble and Full approvals to the live turn across a cancelled compaction', async () => {
    const h = new Harness();
    const sid = '00000000-0000-4000-8000-000000000001';
    const steps = h
      .session('grok')
      .concat([
        promptStep(sid, 3, '/compact'),
        cancel(sid),
        permission(sid, 101, 'late', 'cancelled', 'execute'),
        selection(101),
        turnEnd(3, 'cancelled'),
        promptStep(sid, 4, 'rules', 'handoff', 'first'),
        permission(sid, 102, 'live', 'run', 'execute'),
        selection(102, 'allow_once'),
        turnEnd(4),
        promptStep(sid, 5, 'next'),
        permission(sid, 103, 'revoked', 'run again', 'execute'),
        selection(103, 'reject_once'),
        turnEnd(5),
        ...closeSession(sid, 6),
      ]);
    const p = h.params(steps);
    p.newSessionMeta = { yoloMode: false };
    p.options = { mode: chat.Mode.Full };
    p.settings.allowFull = true;
    let injected = 0;
    p.firstTurnPreamble = 'rules';
    p.onPreambleInjected = () => injected++;
    const s = await h.start(p);
    await s.compact();
    await s.prompt(input([{ type: 'text', text: 'withdrawn' }], 'drop'));
    await s.cancelQueued('drop');
    const first = [{ type: 'text', text: 'first' }];
    await s.prompt({ ...input(first, 'keep'), handoffContext: 'handoff' });
    expect(injected).toBe(0);
    await s.cancel(undefined, { keepQueue: true });
    expect((await h.host.await('compaction cancelled', turnOver)).stopReason).toBe('cancelled');
    expect((await h.host.await('queued turn', turnOver)).stopReason).toBe('end_turn');
    expect(h.host.perms).toHaveLength(0);
    expect(h.host.events.filter((ev) => ev.message === 'keep').map((ev) => ev.content)).toEqual([first, first]);

    h.host.answers = ['reject_once', 'reject_once'];
    const idle = permission(sid, 104, 'idle', 'between turns', 'execute').msg!;
    expect(await s.request('session/request_permission', idle.params, never())).toEqual(selection(104, 'reject_once').msg!.result);
    h.host.allowFull = () => false;
    expect((await h.turn(s, [{ type: 'text', text: 'next' }])).stopReason).toBe('end_turn');
    expect(h.host.perms).toHaveLength(2);
    expect(injected).toBe(1);
    await h.close(s);
  });

  test('Grok starts in AcceptEdits without a default flash and recognizes a write from tool metadata', async () => {
    const h = new Harness();
    const sid = '00000000-0000-4000-8000-000000000001';
    const steps = h
      .session('grok')
      .concat([
        promptStep(sid, 3, 'write file'),
        msgLine(
          'in',
          `{"jsonrpc":"2.0","id":10,"method":"session/request_permission","params":{"sessionId":"${sid}","toolCall":{"toolCallId":"tc-w","title":"write","_meta":{"x.ai/tool":{"kind":"write"}}},"options":[{"optionId":"allow-once","name":"Yes","kind":"allow_once"},{"optionId":"reject-once","name":"No","kind":"reject_once"}]}}`,
        ),
        msgLine('out', '{"jsonrpc":"2.0","id":10,"result":{"outcome":{"outcome":"selected","optionId":"allow-once"}}}'),
        turnEnd(3),
        ...closeSession(sid, 4),
      ]);
    const p = h.params(steps);
    p.newSessionMeta = { yoloMode: false };
    p.options = { mode: chat.Mode.AcceptEdits };
    h.host.answers = [];
    const seenModes: string[] = [];
    const origUpdate = h.host.update.bind(h.host);
    h.host.update = (fn) => {
      origUpdate(fn);
      const mv = optionOf(h.host.chat.config ?? [], chat.Category.Mode)?.currentValue;
      if (mv) seenModes.push(mv);
    };
    const s = await h.start(p);
    expect(seenModes).toEqual([chat.Mode.AcceptEdits]);
    expect((await h.turn(s, [{ type: 'text', text: 'write file' }])).stopReason).toBe('end_turn');
    expect(h.host.perms).toHaveLength(0);
    await h.close(s);
  });

  for (const allowFull of [true, false]) {
    test(`Antigravity distinguishes native auto from synthesized Full (allowFull=${allowFull})`, async () => {
      const h = new Harness();
      const sid = AGY;
      const steps = h.session('agy');
      if (allowFull)
        steps.push(
          msgLine(
            'out',
            `{"jsonrpc":"2.0","id":3,"method":"session/set_config_option","params":{"configId":"mode","sessionId":"${sid}","value":"auto"}}`,
          ),
          msgLine('in', `{"jsonrpc":"2.0","id":3,"result":{"configOptions":${autoCfg}}}`),
          msgLine(
            'in',
            `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"${sid}","update":{"sessionUpdate":"current_mode_update","currentModeId":"auto"}}}`,
          ),
          msgLine(
            'in',
            `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"${sid}","update":{"sessionUpdate":"config_option_update","configOptions":${autoCfg}}}}`,
          ),
        );
      steps.push(...closeSession(sid, allowFull ? 4 : 3));
      const p = h.params(steps);
      p.kind = 'agy';
      p.options = { mode: chat.Mode.Full };
      p.settings = { ...p.settings, allowFull };
      const s = await h.start(p);
      const mode = optionOf(h.host.chat.config ?? [], chat.Category.Mode)!;
      if (!allowFull) expect(mode.options?.map((o) => o.value)).toEqual(['default', 'accept-edits', 'auto', 'plan', 'full']);
      expect(mode.currentValue).toBe(allowFull ? 'full' : 'default');
      expect(mode.options?.find((o) => o.value === 'full')?.full).toBe(true);
      expect(mode.options?.find((o) => o.value === 'auto')?.full).toBeUndefined();
      expect(mode.options?.find((o) => o.value === 'accept-edits')?.full).toBeUndefined();
      await h.close(s);
    });
  }

  test('Antigravity Auto only grants built-in collab tools with an exact server, tool and kind match', async () => {
    const sid = AGY;
    const hAuto = new Harness();
    const mcpVec = hAuto.rec('agy', '05-mcp-permission');
    const collabServer = { name: COLLAB_MCP_SERVER_NAME, command: '/usr/bin/env', args: ['node', 'collab-mcp.js'], env: {} };
    // Match session/new with the injected built-in collab MCP server.
    const sessionNewWithCollab = hAuto.rec('agy', '02-session-new');
    edit(sessionNewWithCollab, (m) => {
      if (m.method !== 'session/new') return false;
      (m.params as { mcpServers: unknown[] }).mcpServers = [
        { name: collabServer.name, command: collabServer.command, args: collabServer.args, env: [] },
      ];
      return true;
    });
    const untrusted = [
      ['spoof-1', `${COLLAB_MCP_SERVER_NAME}-fs/write_file`, 'mcp'],
      ['spoof-2', `${COLLAB_MCP_SERVER_NAME}-fs/reply`, 'mcp'],
      ['spoof-3', `${COLLAB_MCP_SERVER_NAME}/unknown_tool`, 'mcp'],
      ['shell-1', 'rm -rf /tmp/demo', 'execute'],
      ['read-1', `${COLLAB_MCP_SERVER_NAME}/reply`, 'read'],
    ] as const;
    const autoSteps = hAuto
      .rec('agy', '01-initialize')
      .concat(sessionNewWithCollab)
      // Drop the recorded session/close to append the untrusted calls.
      .concat(mcpVec.slice(0, -2))
      .concat([
        // Turn 2: prefix spoofing & unknown tool & shell command MUST prompt user.
        promptStep(sid, 5, 'spoof test'),
        ...untrusted.flatMap(([toolCallId, title, kind], i) => [
          permission(sid, 301 + i, toolCallId, title, kind),
          selection(301 + i, 'reject_once'),
        ]),
        turnEnd(5),
        ...closeSession(sid, 6),
      ]);
    const pAuto = hAuto.params(autoSteps);
    pAuto.kind = 'agy';
    pAuto.options = { mode: chat.Mode.Auto };
    pAuto.mcpServers = [collabServer];
    pAuto.builtinCollabMcpName = COLLAB_MCP_SERVER_NAME;
    const sAuto = await hAuto.start(pAuto);
    expect(optionOf(hAuto.host.chat.config ?? [], chat.Category.Mode)?.currentValue).toBe('auto');
    // Turn 1 (recorded vector): built-in collab reply auto-approves silently (0 user prompts).
    expect((await hAuto.turn(sAuto, [{ type: 'text', text: 'Reply to teammate via collab MCP' }])).stopReason).toBe('end_turn');
    expect(hAuto.host.perms).toHaveLength(0);
    hAuto.host.answers = untrusted.map(() => 'reject_once');
    expect((await hAuto.turn(sAuto, [{ type: 'text', text: 'spoof test' }])).stopReason).toBe('end_turn');
    expect(hAuto.host.perms.map((req) => (req.toolCall as { title?: string })?.title)).toEqual(untrusted.map(([, title]) => title));
    await hAuto.close(sAuto);
  });

  test('Antigravity Full selects allow_once, prompts for reject_once only, and cancels permanent choices', async () => {
    const sid = AGY;
    const hFull = new Harness();
    const fullSteps = hFull
      .session('agy')
      .concat([
        msgLine(
          'out',
          `{"jsonrpc":"2.0","id":3,"method":"session/set_config_option","params":{"configId":"mode","sessionId":"${sid}","value":"auto"}}`,
        ),
        msgLine('in', `{"jsonrpc":"2.0","id":3,"result":{"configOptions":${autoCfg}}}`),
        promptStep(sid, 4, 'full test'),
        permission(sid, 401, 'full-1', 'run build', 'execute', [allow, always, reject]),
        selection(401, 'allow_once'),
        permission(sid, 402, 'full-2', 'only always+reject', 'execute', [always, reject]),
        selection(402, 'reject_once'),
        permission(sid, 403, 'full-3', 'only always+reject_always', 'execute', [always, neverAllow]),
        selection(403),
        turnEnd(4),
        ...closeSession(sid, 5),
      ]);
    const pFull = hFull.params(fullSteps);
    pFull.kind = 'agy';
    pFull.options = { mode: chat.Mode.Full };
    pFull.settings = { ...pFull.settings, allowFull: true };
    const sFull = await hFull.start(pFull);
    expect(optionOf(hFull.host.chat.config ?? [], chat.Category.Mode)?.currentValue).toBe('full');
    hFull.host.answers = ['reject_once'];
    expect((await hFull.turn(sFull, [{ type: 'text', text: 'full test' }])).stopReason).toBe('end_turn');
    expect(hFull.host.perms).toHaveLength(1);
    expect((hFull.host.perms[0]!.toolCall as { title?: string })?.title).toBe('only always+reject');
    expect(hFull.host.perms[0]!.options?.map((o) => o.kind)).toEqual(['reject_once']);
    await hFull.close(sFull);
  });

  test('Antigravity reports dynamic context and compaction options as native', async () => {
    const sid = AGY;
    const hDyn = new Harness();
    const dynNew = hDyn.rec('agy', '02-session-new');
    const dynCfg = [
      {
        id: 'context_window',
        name: 'Context window',
        category: 'context_window',
        type: 'select',
        currentValue: '200000',
        options: [
          { value: '200000', name: '200K' },
          { value: '1000000', name: '1M' },
        ],
      },
      {
        id: 'auto_compact',
        name: 'Auto compact',
        category: 'auto_compact',
        type: 'select',
        currentValue: '0.7',
        options: [
          { value: '0.7', name: '70%' },
          { value: '0.8', name: '80%' },
        ],
      },
    ];
    edit(dynNew, (m) => {
      if (!m.result) return false;
      (m.result as { configOptions: unknown[] }).configOptions.push(...dynCfg);
      return true;
    });
    const dynSteps = hDyn
      .rec('agy', '01-initialize')
      .concat(dynNew)
      .concat([
        msgLine(
          'out',
          `{"jsonrpc":"2.0","id":3,"method":"session/set_config_option","params":{"configId":"context_window","sessionId":"${sid}","value":"1000000"}}`,
        ),
        msgLine(
          'in',
          `{"jsonrpc":"2.0","id":3,"result":{"configOptions":${JSON.stringify([{ ...dynCfg[0], currentValue: '1000000' }, dynCfg[1]])}}}`,
        ),
        msgLine(
          'out',
          `{"jsonrpc":"2.0","id":4,"method":"session/set_config_option","params":{"configId":"auto_compact","sessionId":"${sid}","value":"0.8"}}`,
        ),
        msgLine(
          'in',
          `{"jsonrpc":"2.0","id":4,"result":{"configOptions":${JSON.stringify([
            { ...dynCfg[0], currentValue: '1000000' },
            { ...dynCfg[1], currentValue: '0.8' },
          ])}}}`,
        ),
        ...closeSession(sid, 5),
      ]);
    const pDyn = hDyn.params(dynSteps);
    pDyn.kind = 'agy';
    pDyn.settings = { ...pDyn.settings, contextWindowTokens: 1_000_000, autoCompactRatio: 0.8 };
    hDyn.host.chat.appliedReport = [
      { feature: 'context_window', status: 'unsupported', detail: 'acp_no_config_option' },
      { feature: 'auto_compact', status: 'unsupported', detail: 'acp_no_config_option' },
    ];
    const sDyn = await hDyn.start(pDyn);
    expect(hDyn.host.chat.appliedReport?.find((i) => i.feature === 'context_window')).toEqual({
      feature: 'context_window',
      status: 'native',
      detail: 'acp:1000000',
    });
    expect(hDyn.host.chat.appliedReport?.find((i) => i.feature === 'auto_compact')).toEqual({
      feature: 'auto_compact',
      status: 'native',
      detail: 'acp:0.8',
    });
    await hDyn.close(sDyn);
  });

  test('prompt handoffContext goes on wire only (clean User/Queued), queued /compact invalidates usage, and models() updates live sessions', async () => {
    const h = new Harness();
    const sid = AGY;
    const steps = h.session('agy').concat([
      promptStep(sid, 3, '<handoff_context>\nprior context\n</handoff_context>', 'continue work'),
      usage(sid, 9000, 1048576),
      turnEnd(3),
      // Turn 2: queued /compact triggered after Turn 1 finishes while queued.
      promptStep(sid, 4, '/compact'),
      turnEnd(4),
      // setConfig for a model discovered by adapter.models() refresh!
      msgLine(
        'out',
        `{"jsonrpc":"2.0","id":5,"method":"session/set_config_option","params":{"configId":"model","sessionId":"${sid}","value":"gemini-5-preview"}}`,
      ),
      msgLine(
        'in',
        `{"jsonrpc":"2.0","id":5,"result":{"configOptions":[{"id":"model","name":"Model","category":"model","type":"select","currentValue":"gemini-5-preview","options":[{"value":"gemini-5-preview","name":"Gemini 5 Preview"}]}]}}`,
      ),
      ...closeSession(sid, 6),
    ]);
    const p = h.params(steps);
    p.kind = 'agy';
    const s = await h.start(p);

    // Send prompt with handoffContext (recorded: false so adapter emits EventType.User) AND queue /compact behind it.
    await s.prompt({
      content: [{ type: 'text', text: 'continue work' }],
      handoffContext: '<handoff_context>\nprior context\n</handoff_context>',
      message: 'm1',
      clientId: 'c1',
      recorded: false,
    });
    await s.prompt({
      content: [{ type: 'text', text: '/compact' }],
      message: 'm2',
      clientId: 'c2',
      recorded: false,
    });
    expect((await h.host.await('turn 1 end', turnOver)).stopReason).toBe('end_turn');
    expect((await h.host.await('queued /compact end', turnOver)).stopReason).toBe('end_turn');

    // Stored User event MUST NOT contain handoffContext.
    const userEv = h.host.events.find((e) => e.t === chat.EventType.User);
    expect(userEv?.content).toEqual([{ type: 'text', text: 'continue work' }]);
    // Queued /compact emitted Notice.Compacting and marked usage stale.
    expect(h.host.events.some((e) => e.t === chat.EventType.Notice && e.method === noticeMethod(Notice.Compacting))).toBe(true);
    expect(h.host.chat.usage).toMatchObject({ used: 0, size: 1048576, stale: true });

    // Before models() refresh, setting an unknown model fails with BadRequest.
    expect((await rejects(s.setConfig('model', 'gemini-5-preview', never()))).code).toBe(chat.Code.BadRequest);

    // Probe models() returning gemini-5-preview: propagates to live Agy session automatically!
    const probeSteps = h
      .rec('agy', '01-initialize')
      .concat([
        msgLine('out', `{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"${h.dir}","mcpServers":[]}}`),
        msgLine(
          'in',
          `{"jsonrpc":"2.0","id":2,"result":{"sessionId":"${sid}","configOptions":[{"id":"model","name":"Model","category":"model","type":"select","currentValue":"gemini-5-preview","options":[{"value":"gemini-5-preview","name":"Gemini 5 Preview"}]}]}}`,
        ),
        ...closeSession(sid, 3),
      ]);
    const refreshed = await h.a.models!({ ...h.params(probeSteps), kind: 'agy' }, never());
    expect(refreshed.map((m) => m.value)).toEqual(['gemini-5-preview']);

    // Live session now accepts gemini-5-preview via setConfig!
    await s.setConfig('model', 'gemini-5-preview', never());
    expect(optionOf(h.host.chat.config ?? [], chat.Category.Model)?.currentValue).toBe('gemini-5-preview');
    await h.close(s);
  });

  test('native mode upgrades grant AllowOnce immediately and the next turn uses its own starting mode', async () => {
    const h = new Harness();
    const sid = '00000000-0000-4000-8000-000000000099';
    const options = [always, { ...allow, name: 'Allow' }, reject];
    const steps = h
      .rec('kimi', '01-initialize')
      .concat([
        msgLine('out', `{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"${h.dir}","mcpServers":[]}}`),
        msgLine(
          'in',
          `{"jsonrpc":"2.0","id":2,"result":{"sessionId":"${sid}","modes":{"availableModes":[{"id":"default","name":"Default"},{"id":"accept-edits","name":"Accept edits"},{"id":"yolo","name":"YOLO"}],"currentModeId":"default"}}}`,
        ),
        promptStep(sid, 3, 'work'),
        permission(sid, 101, 'c1', 'echo 1', 'execute', options),
        msgLine('out', `{"jsonrpc":"2.0","id":4,"method":"session/set_mode","params":{"modeId":"accept-edits","sessionId":"${sid}"}}`),
        msgLine('in', `{"jsonrpc":"2.0","id":4,"result":{}}`),
        selection(101, 'allow_once'),
        permission(sid, 102, 'f1', 'edit a.ts', 'edit', options),
        selection(102, 'allow_once'),
        permission(sid, 103, 'c2', 'echo 2', 'execute', options),
        msgLine('out', `{"jsonrpc":"2.0","id":5,"method":"session/set_mode","params":{"modeId":"yolo","sessionId":"${sid}"}}`),
        msgLine('in', `{"jsonrpc":"2.0","id":5,"result":{}}`),
        selection(103, 'allow_once'),
        permission(sid, 104, 'c3', 'echo 3', 'execute', options),
        selection(104, 'allow_once'),
        turnEnd(3),
        msgLine('out', `{"jsonrpc":"2.0","id":6,"method":"session/set_mode","params":{"modeId":"accept-edits","sessionId":"${sid}"}}`),
        msgLine('in', `{"jsonrpc":"2.0","id":6,"result":{}}`),
        promptStep(sid, 7, 'next'),
        permission(sid, 105, 'f2', 'edit b.ts', 'edit', options),
        selection(105, 'reject_once'),
        turnEnd(7),
        ...closeSession(sid, 8),
      ]);
    const p = h.params(steps);
    p.settings = { ...p.settings, allowFull: true };
    h.host.allowFull = () => true;
    const first = Promise.withResolvers<string>();
    const second = Promise.withResolvers<string>();
    h.host.answers = [first.promise, second.promise, 'reject_once'];
    const s = await h.start(p);
    await s.prompt({ content: [{ type: 'text', text: 'work' }], message: 'm1', clientId: 'c1', recorded: true });
    await h.host.permissionAfter(0);
    await s.setConfig('mode', 'accept-edits', never());
    first.resolve('allow_once');
    // The edit bypasses the host. The next command waits for the second answer.
    expect((await h.host.permissionAfter(1)).kind).toBe(chat.PermissionKind.Command);
    await s.setConfig('mode', 'yolo', never());
    second.resolve('allow_once');
    expect((await h.host.await('turn end', turnOver)).stopReason).toBe('end_turn');
    expect(h.host.perms).toHaveLength(2);
    await s.setConfig('mode', 'accept-edits', never());
    expect((await h.turn(s, [{ type: 'text', text: 'next' }])).stopReason).toBe('end_turn');
    expect(h.host.perms[2]?.kind).toBe(chat.PermissionKind.File);
    await h.close(s);
  });
});
