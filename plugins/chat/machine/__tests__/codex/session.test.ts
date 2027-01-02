// The Codex adapter's session against scripts of the fake app-server: its
// requests answered or refused by method, lines passed over, the
// app-server's end, a graceful close, queues, plans, configuration, sign-in,
// threads another Codex has open, sessions and history, and what its
// process group left running.
import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { extended } from '../../../../../backend/shared/testdata/extended.ts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NAME } from '../../../../../backend/shared/lib/brand.ts';
import * as chat from '../../../../../backend/shared/proto/chatproto/index.ts';
import type { Event } from '../../../../../backend/shared/proto/chatproto/index.ts';
import { OPTION_ALLOW_ONCE, OPTION_REJECT_ONCE, planOption } from '../../adapter.ts';
import { MAX_LINE } from '../../../../../backend/shared/proto/chatproto/index.ts';
import { Models, Opt, policy } from '../../codex/config.ts';
import { RpcError } from '../../codex/rpc.ts';
import { codexAdapter } from '../../codex/adapter.ts';
import { callError, type CodexSession } from '../../codex/session.ts';
import {
  FakeRun,
  HANDSHAKE,
  PATIENCE,
  Script,
  TEST_TIMING,
  TestSink,
  adapter,
  codeOf,
  codexSessions,
  prompt,
  agentMessage,
  edited,
  fixture,
  invalid,
  policyProblems,
  resultOf,
  tempDir,
  text,
  turnEnds,
  type Msg,
} from './testing.ts';

setDefaultTimeout(30_000);

const THREAD = Script.THREAD;
const { start, launch, cleanups } = codexSessions();

const queued = (k: TestSink) => k.events.filter((ev) => ev.t === chat.EventType.Queued).map((ev) => `${ev.state}:${ev.message}`);
const inProgress = (id: string) => ({ turn: { id, status: 'inProgress', items: [] } });

/** The session's state the tests look at. */
const state = (s: CodexSession) => {
  const raw = s as unknown as {
    turn: { readonly turnId: string };
    pending: Map<string, unknown>;
    approvals: { readonly hasPlanAsk: boolean };
  };
  return {
    get turn() {
      return raw.turn.turnId;
    },
    get pending() {
      return raw.pending;
    },
    get hasPlanAsk() {
      return raw.approvals.hasPlanAsk;
    },
  };
};

describe("the session's own MCP servers", () => {
  test("go with its thread/start as overrides of their own (a collaborating chat's)", async () => {
    const sc = Script.thread();
    const f = new FakeRun('', HANDSHAKE, sc.file());
    const k = new TestSink();
    const p = f.params(tempDir());
    p.mcpServers = [{ name: 'test-collab', command: '/opt/test/bin', args: ['collab-mcp', '--session', 'C1'], env: {} }];
    await launch(p, k);
    expect(f.requests(1, 'thread/start')[0]!.config).toEqual({
      'mcp_servers.test-collab': { command: '/opt/test/bin', args: ['collab-mcp', '--session', 'C1'] },
    });
  });
});

describe('the app-server and its requests', () => {
  test('its requests are told by their method: one with the id of a call that waits is no answer; those not served are answered, never dropped', async () => {
    const sc = Script.thread();
    const turn = sc.request('turn/start');
    // Our ids: initialize 1, model/list 2, account/read 3, thread/start 4,
    // turn/start 5.
    sc.ask(5, 'item/commandExecution/requestApproval', {
      threadId: THREAD,
      itemId: 'exec-1',
      command: "/bin/zsh -lc 'touch x'",
      cwd: '/work',
    });
    sc.ask(7, 'item/tool/call', { threadId: THREAD, tool: 'x' });
    sc.ask(8, 'attestation/generate', {});
    sc.ask('s-9', 'some/futureRequest', {});
    sc.ask(10, 'mcpServer/elicitation/request', { threadId: THREAD });
    sc.ask(11, 'item/permissions/requestApproval', { threadId: THREAD });
    sc.ask(12, 'account/chatgptAuthTokens/refresh', { reason: 'unauthorized' });
    sc.reply(turn, inProgress('t1'));
    sc.turnStarted('t1');
    sc.turnCompleted('t1', 'completed');
    const { f, s, k } = await start(sc);
    k.permAns = [{ option: OPTION_ALLOW_ONCE }];
    await prompt(s, 'm1', 'touch it');
    await k.wait("the turn's end", turnEnds(1));
    expect(f.requests(1, 'turn/start').length).toBe(1);
    const r = f.replies(1);
    const answer = (id: string) => JSON.stringify(r.get(id));
    expect(answer('5')).toContain('"decision":"accept"');
    expect(answer('7')).toContain('"success":false');
    expect(answer('8')).toContain('"code":-32601');
    expect(answer('"s-9"')).toContain('"code":-32601');
    expect(answer('10')).toContain('"action":"decline"');
    expect(answer('11')).toContain('"permissions":{}');
    expect(answer('12')).toContain('"code":-32601');
    expect(k.perms.map((p) => p.kind)).toEqual([chat.PermissionKind.Command]);
    // The refusals are what the schema's answers allow.
    for (const [id, method] of [
      ['7', 'item/tool/call'],
      ['10', 'mcpServer/elicitation/request'],
      ['11', 'item/permissions/requestApproval'],
    ] as const)
      expect(invalid(resultOf('ServerRequest', method), r.get(id)!.result)).toBe('');
  });

  test('a permission the app-server settled on its own is not answered; a turn\'s cancel answers the one that waits "cancel"', async () => {
    const sc = Script.thread();
    sc.startTurn('t1');
    sc.line({ dir: 'in', msg: { id: 0, method: 'item/fileChange/requestApproval', params: { threadId: THREAD, itemId: 'p1' } } });
    sc.notify('serverRequest/resolved', { threadId: THREAD, requestId: 0 });
    sc.ask(1, 'item/tool/requestUserInput', {
      threadId: THREAD,
      itemId: 'q1',
      questions: [
        { id: 'a', header: 'A', question: 'Which?', isOther: false, isSecret: false, options: [{ label: 'x', description: '' }] },
      ],
    });
    sc.reply(sc.request('turn/interrupt'), {});
    sc.turnCompleted('t1', 'interrupted');
    const { f, s, k } = await start(sc);
    await prompt(s, 'm1', 'go');
    await k.wait('both asked', (k) => k.perms.length === 1 && k.questions.length === 1);
    // The resolved permission's wait ends.
    await k.wait('resolved permission ended', () => state(s).pending.size === 1, 5000);
    await s.cancel(AbortSignal.timeout(5000));
    await k.wait("the turn's end", turnEnds(1));
    const r = f.replies(1);
    expect(r.has('0')).toBe(false);
    expect(JSON.stringify(r.get('1'))).toContain('"answers":{}');
    const last = k.events.at(-1)!;
    expect([last.t, last.stopReason]).toEqual([chat.EventType.Turn, 'cancelled']);
  });

  test('lines that are no JSON-RPC message, one longer than the most, and unknown notifications and items are passed over; the turn goes on', async () => {
    const sc = Script.thread();
    sc.startTurn('t1');
    sc.raw('privateFrame123 {not json');
    sc.raw('[1,2,3]');
    sc.raw('{"id":99,"result":{}}');
    sc.line({ dir: 'in', big: MAX_LINE + 10 });
    sc.notify('vendor/privateFrame123', { x: 1 });
    sc.item(false, { type: 'someNewItem', id: 'n1' });
    sc.item(false, agentMessage('msg1', 'still here'));
    sc.turnCompleted('t1', 'completed');
    const { f, s, k } = await start(sc);
    await prompt(s, 'm1', 'go');
    await k.wait("the turn's end", turnEnds(1));
    expect(k.events.length).toBe(3);
    expect(JSON.stringify(k.events[1]!.update)).toContain('still here');
    const c = s.conn!;
    expect(f.log.lines.join(' ')).not.toContain('privateFrame123');
    expect([c.malformed, c.oversized, c.strayReplies, c.unknownCount()]).toEqual([2, 1, 1, 2]);
  });

  test('unfinished commands and subagents lose their oldest entry only when a new one exceeds capacity', async () => {
    const sc = Script.thread();
    sc.startTurn('t');
    const track = (id: string) => {
      sc.item(true, {
        type: 'commandExecution',
        id,
        command: 'sleep 1',
        cwd: '/work',
        status: 'inProgress',
        aggregatedOutput: null,
        exitCode: null,
        commandActions: [],
      });
      sc.item(true, { type: 'subAgentActivity', id: 'call-' + id, kind: 'started', agentThreadId: 'child-' + id, agentPath: 'helper' });
    };
    const output = (itemId: string) =>
      sc.notify('item/commandExecution/outputDelta', { threadId: THREAD, turnId: 't', itemId, delta: 'log' });
    track('old');
    track('kept');
    track('kept');
    output('old');
    track('new');
    for (const id of ['old', 'kept', 'new']) output(id);

    const f = new FakeRun('', HANDSHAKE, sc.file());
    const k = new TestSink();
    const s = await launch(f.params(tempDir()), k, codexAdapter({ timing: TEST_TIMING, maxTracked: 2 }));
    await prompt(s, 'm1', 'go');
    await k.wait('output from the newest command', (sink) => sink.events.some((e) => e.live && e.item === 'new'));
    expect(k.events.filter((e) => e.live).map((e) => e.item)).toEqual(['old', 'kept', 'new']);
    expect(k.chat.tasks?.map((task) => task.id)).toEqual(['child-kept', 'child-new']);
  });

  test('an app-server that ends in a turn ends the session with an error, and the turn with it', async () => {
    const sc = Script.thread();
    sc.startTurn('t1');
    sc.line({ dir: 'in', exit: 3 });
    const { s, k } = await start(sc);
    await prompt(s, 'm1', 'go');
    const err = await s.done;
    expect(err?.code).toBe(chat.Code.Ended);
    expect(err?.message).toBe('the app-server ended: exit status 3');
    const last = k.events.at(-1)!;
    expect([last.t, last.state, last.error?.code]).toEqual([chat.EventType.Turn, chat.TurnState.Error, chat.Code.Ended]);
    expect(await codeOf(s.prompt({ content: text('x'), message: '', clientId: '', recorded: true }, AbortSignal.timeout(1000)))).toBe(
      chat.Code.Ended,
    );
  });

  for (const tc of [
    { mode: '', want: ['eof'], min: 0 },
    { mode: 'ignore-eof', want: ['eof', 'term'], min: TEST_TIMING.grace },
    { mode: 'ignore-eof,ignore-term', want: ['eof', 'term'], min: TEST_TIMING.grace + TEST_TIMING.term },
  ]) {
    extended(
      `close ends the app-server gracefully: its input first, SIGTERM after the grace, SIGKILL after more (${tc.mode || 'exits'})`,
      async () => {
        const sc = Script.thread();
        const f = new FakeRun(tc.mode, HANDSHAKE, { realProcess: true }, sc.file());
        const { s } = await start(f);
        const began = Date.now();
        await s.close(AbortSignal.timeout(10_000));
        let settled = false;
        void s.done.then(() => (settled = true));
        await Promise.resolve();
        expect(settled).toBe(true);
        expect(await s.done).toBeUndefined();
        expect(f.events(1)).toEqual(tc.want);
        expect(Date.now() - began).toBeGreaterThanOrEqual(tc.min);
      },
    );
  }

  extended('what the app-server left running in its group ends with it: after a close and after its own exit', async () => {
    for (const crash of [false, true]) {
      const sc = Script.thread();
      if (crash) {
        // Trigger the crash only after the child has installed its signal handler.
        sc.startTurn('crash');
        sc.line({ dir: 'in', exit: 3 });
      }
      const f = new FakeRun('', HANDSHAKE, { realProcess: true }, sc.file());
      const pidFile = join(tempDir(), 'child');
      f.env = { ...f.env, FAKE_CHILD: pidFile };
      const { s } = await start(f);
      let pid = 0;
      for (const deadline = Date.now() + PATIENCE; pid === 0; await Bun.sleep(10)) {
        if (Date.now() > deadline) throw new Error('the leftover did not start');
        try {
          pid = Number(readFileSync(pidFile, 'utf8'));
        } catch {
          // not yet
        }
      }
      cleanups.push(async () => {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // gone
        }
      });
      if (crash) await prompt(s, 'm1', 'go');
      else await s.close(AbortSignal.timeout(PATIENCE));
      await s.done;
      const alive = () => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      const deadline = Date.now() + TEST_TIMING.grace + 2 * TEST_TIMING.term + 5000;
      while (alive()) {
        if (Date.now() > deadline) throw new Error(`the app-server's leftover still runs (${crash ? 'crash' : 'close'})`);
        await Bun.sleep(20);
      }
    }
  });
});

describe('prompts, queues and plans', () => {
  test('a message sent while a compaction runs waits for its end; one withdrawn never goes; the others start the next turn, told taken', async () => {
    const sc = Script.thread();
    sc.reply(sc.request('thread/compact/start'), {});
    sc.turnStarted('t1');
    sc.item(true, { type: 'contextCompaction', id: 'c1' });
    sc.gate('compact-done');
    sc.item(false, { type: 'contextCompaction', id: 'c1' });
    sc.turnCompleted('t1', 'completed');
    sc.completeTurn('t2');
    const { f, s, k } = await start(sc);
    await s.compact(AbortSignal.timeout(5000));
    await k.wait("the compaction's start", (k) => k.count((ev) => ev.t === chat.EventType.Notice) === 1);
    await prompt(s, 'm1', 'one');
    await prompt(s, 'm2', 'two');
    await s.cancelQueued('m1');
    expect(await codeOf(s.cancelQueued('m1'))).toBe(chat.Code.NotFound);
    expect(f.requests(1, 'turn/steer').length).toBe(0);
    f.release('compact-done');
    await k.wait("the next turn's end", turnEnds(2));
    expect(queued(k)).toEqual(['queued:m1', 'queued:m2', 'cancelled:m1', 'taken:m2']);
    const ts = f.requests(1, 'turn/start');
    expect(ts.length).toBe(1);
    expect(ts[0]!.clientUserMessageId).toBe('m2');
  });

  test('a plan refused keeps planning; a prompt while a plan waits for its approval ends it and starts the next turn with the message', async () => {
    const sc = Script.thread();
    sc.planTurn('t1');
    sc.planTurn('t2');
    sc.planTurn('t3');
    const { f, s, k } = await start(sc, { mode: chat.Mode.Plan });
    k.permAns = [{ option: OPTION_REJECT_ONCE }];
    await prompt(s, 'm1', 'plan');
    await k.wait("the refused plan's end", turnEnds(1));
    // The approval is asked after the turn's end; once refused, nothing
    // waits.
    await k.wait('the refusal', (k) => k.perms.length === 1 && !state(s).hasPlanAsk);
    await prompt(s, 'm2', 'plan again');
    await k.wait("the second plan's approval", (k) => k.perms.length === 2);
    k.permAns = [{ option: OPTION_REJECT_ONCE }];
    await prompt(s, 'm3', 'change it');
    await k.wait("the third turn's end", turnEnds(3));
    expect(s.st.mode).toBe(chat.Mode.Plan);
    for (const p of f.requests(1, 'turn/start')) expect((p.collaborationMode as Msg).mode).toBe('plan');
    const got = k.events.flatMap((ev): string[] => {
      if (ev.t === chat.EventType.Turn) return [`${ev.state}:${ev.item}`];
      if (ev.t === chat.EventType.Queued || ev.t === chat.EventType.User) return [`${ev.t}:${ev.message ?? ''}${ev.state ?? ''}`];
      return [];
    });
    expect(got.slice(0, 7)).toEqual(['start:t1', 'end:t1', 'start:t2', 'end:t2', 'queued:m3queued', 'queued:m3taken', 'start:t3']);
  });

  test('plan approval remembers the pre-plan mode, includes full access when allowed, and restores Full without downgrading', async () => {
    const sc = Script.thread();
    sc.planTurn('t1');
    sc.completeTurn('t2');
    sc.planTurn('t3');
    sc.completeTurn('t4');
    sc.planTurn('t5');
    const f = new FakeRun('', HANDSHAKE, sc.file());
    let allowFull = true;
    const k = new TestSink();
    k.allowFull = () => allowFull;
    const p = f.params(tempDir(), { mode: chat.Mode.Full });
    p.settings = { ...p.settings, allowFull: true };
    const s = await launch(p, k);

    // Full -> Plan -> plan card offers plan:full first (primary), and approving restores Full.
    await s.setConfig(Opt.Mode, chat.Mode.Plan);
    k.permAns = [{ option: planOption(chat.Mode.Full) }];
    await prompt(s, 'm1', 'plan in full');
    await k.wait('t2 end', turnEnds(2));
    expect(k.perms[0]!.options.map((o) => o.optionId)).toEqual([
      planOption(chat.Mode.Full),
      planOption(chat.Mode.Default),
      planOption(chat.Mode.AcceptEdits),
      OPTION_REJECT_ONCE,
    ]);
    expect(s.st.mode).toBe(chat.Mode.Full);
    const ts1 = f.requests(1, 'turn/start');
    expect(ts1[1]!.approvalPolicy).toBe('never');
    expect((ts1[1]!.sandboxPolicy as Msg).type).toBe('dangerFullAccess');

    // AcceptEdits -> Plan -> plan card puts plan:acceptEdits first.
    await s.setConfig(Opt.Mode, chat.Mode.AcceptEdits);
    await s.setConfig(Opt.Mode, chat.Mode.Plan);
    k.permAns = [{ option: planOption(chat.Mode.AcceptEdits) }];
    await prompt(s, 'm2', 'plan in acceptEdits');
    await k.wait('t4 end', turnEnds(4));
    expect(k.perms[1]!.options.map((o) => o.optionId)).toEqual([
      planOption(chat.Mode.AcceptEdits),
      planOption(chat.Mode.Default),
      planOption(chat.Mode.Full),
      OPTION_REJECT_ONCE,
    ]);
    expect(s.st.mode).toBe(chat.Mode.AcceptEdits);

    // When allowFull is turned off live, plan:full is omitted and refused even if answered directly.
    allowFull = false;
    await s.setConfig(Opt.Mode, chat.Mode.Plan);
    k.permAns = [{ option: planOption(chat.Mode.Full) }];
    await prompt(s, 'm3', 'plan without full');
    await k.wait('t5 plan ask settled', (sink) => sink.perms.length === 3 && !state(s).hasPlanAsk);
    expect(k.perms[2]!.options.map((o) => o.optionId)).toEqual([
      planOption(chat.Mode.AcceptEdits),
      planOption(chat.Mode.Default),
      OPTION_REJECT_ONCE,
    ]);
    expect(s.st.mode).toBe(chat.Mode.Plan);
    expect(f.requests(1, 'turn/start').length).toBe(5);
  });

  test('mid-turn mode switch takes effect immediately for subsequent Codex approvals', async () => {
    const sc = Script.thread();
    sc.startTurn('t1');
    // 1. First approval pauses the turn in Default so the user switches to AcceptEdits mid-turn.
    sc.ask(10, 'item/commandExecution/requestApproval', { threadId: THREAD, turnId: 't1', itemId: 'c1', command: 'echo 1' });
    // 2. Under AcceptEdits (upgraded from Default), in-workspace file edit auto-accepts; grantRoot & command still ask.
    sc.ask(11, 'item/fileChange/requestApproval', { threadId: THREAD, turnId: 't1', itemId: 'f1' });
    sc.ask(12, 'item/fileChange/requestApproval', { threadId: THREAD, turnId: 't1', itemId: 'f2', grantRoot: '/outside' });
    sc.ask(13, 'item/commandExecution/requestApproval', { threadId: THREAD, turnId: 't1', itemId: 'c2', command: 'echo 2' });
    // 3. After switching to Full mid-turn, both command and file approvals auto-accept immediately.
    sc.ask(14, 'item/commandExecution/requestApproval', { threadId: THREAD, turnId: 't1', itemId: 'c3', command: 'echo 3' });
    sc.ask(15, 'item/fileChange/requestApproval', { threadId: THREAD, turnId: 't1', itemId: 'f3', grantRoot: '/outside' });
    sc.turnCompleted('t1', 'completed');

    const f = new FakeRun('', HANDSHAKE, sc.file());
    const k = new TestSink();
    k.allowFull = () => true;
    const p = f.params(tempDir(), { mode: chat.Mode.Default });
    p.settings = { ...p.settings, allowFull: true };
    const s = await launch(p, k);

    // Use an event-driven queue so we can switch mode while the turn is active without polling.
    const prompts: Array<{ kind: string; resolve: (a: { option: string }) => void }> = [];
    const waiters: Array<() => void> = [];
    const waitPrompt = (n: number) =>
      prompts.length >= n
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            const check = () => {
              if (prompts.length >= n) resolve();
              else waiters.push(check);
            };
            waiters.push(check);
          });
    k.permission = (req) =>
      new Promise((resolve) => {
        k.perms.push(req);
        prompts.push({ kind: req.kind, resolve });
        for (const fn of waiters.splice(0)) fn();
      });

    await prompt(s, 'm1', 'do work');
    // Wait for c1 prompt, switch to AcceptEdits, then answer c1.
    await waitPrompt(1);
    await s.setConfig(Opt.Mode, chat.Mode.AcceptEdits);
    prompts[0]!.resolve({ option: OPTION_ALLOW_ONCE });

    // f1 auto-accepted; f2 (with grantRoot) prompts as #2.
    await waitPrompt(2);
    expect(prompts[1]!.kind).toBe(chat.PermissionKind.File);
    prompts[1]!.resolve({ option: OPTION_ALLOW_ONCE });

    // c2 prompts as #3; switch to Full before answering c2.
    await waitPrompt(3);
    expect(prompts[2]!.kind).toBe(chat.PermissionKind.Command);
    await s.setConfig(Opt.Mode, chat.Mode.Full);
    prompts[2]!.resolve({ option: OPTION_ALLOW_ONCE });

    // c3 and f3 both auto-accept without prompting, and the turn completes.
    await k.wait('turn 1 end', turnEnds(1));
    expect(prompts.length).toBe(3);
    for (const id of ['10', '11', '12', '13', '14', '15']) expect(f.replies(1).get(id)?.result).toEqual({ decision: 'accept' });
  });

  test("the host's view of the turn is a moment behind: a prompt it did not record that finds the turn ended starts the next after its user event; one it recorded is not told again", async () => {
    const sc = Script.thread();
    for (const id of ['t1', 't2']) {
      sc.completeTurn(id);
    }
    const { f, s, k } = await start(sc);
    const send = (msg: string, recorded: boolean) =>
      s.prompt({ content: text(msg), message: msg, clientId: 'c-' + msg, recorded }, AbortSignal.timeout(PATIENCE));
    await send('one', true);
    // The turn ends between the host's look and the prompt.
    await k.wait("the first turn's end", turnEnds(1));
    await send('two', false);
    await k.wait("the second turn's end", turnEnds(2));
    const got = k.events.flatMap((ev): string[] => {
      if (ev.t === chat.EventType.Turn) return [`${ev.state}:${ev.item}`];
      if (ev.t === chat.EventType.User || ev.t === chat.EventType.Queued) return [`${ev.t}:${ev.clientId}${ev.state ?? ''}`];
      return [];
    });
    expect(got).toEqual(['start:t1', 'end:t1', 'user:c-two', 'start:t2', 'end:t2']);
    expect(k.events.find((ev) => ev.t === chat.EventType.User)!.content).toEqual(text('two'));
    const ts = f.requests(1, 'turn/start');
    expect(ts.length).toBe(2);
    expect(ts[1]!.clientUserMessageId).toBe('two');
  });

  test("a question without options takes the user's own words; the answers go back by the questions' ids", async () => {
    const sc = Script.thread();
    const turn = sc.request('turn/start');
    sc.ask(6, 'item/tool/requestUserInput', {
      threadId: THREAD,
      turnId: 't1',
      itemId: 'q-1',
      questions: [
        { id: 'name', header: 'Name', question: 'What is it called?', isOther: false, isSecret: false, options: null },
        {
          id: 'color',
          header: 'Color',
          question: 'Which color?',
          isOther: false,
          isSecret: false,
          options: [{ label: 'red', description: '' }],
        },
      ],
    });
    sc.reply(turn, inProgress('t1'));
    sc.turnStarted('t1');
    sc.turnCompleted('t1', 'completed');
    const { f, s, k } = await start(sc);
    k.questAns = [{ answers: { name: ['Widget'], color: ['red'], other: ['dropped'] } }];
    await prompt(s, 'm1', 'ask me');
    await k.wait("the turn's end", turnEnds(1));
    expect(k.questions.length).toBe(1);
    const qs = k.questions[0]!.questions;
    expect(qs.map((q) => !!q.allowOther)).toEqual([true, false]);
    const answer = f.replies(1).get('6')!.result;
    expect(answer).toEqual({ answers: { name: { answers: ['Widget'] }, color: { answers: ['red'] } } });
    expect(invalid(resultOf('ServerRequest', 'item/tool/requestUserInput'), answer)).toBe('');
  });

  test("a message this session told (queued and taken) whose turn does not start ends in an error the log keeps: after a plan that waited, after a steer the turn's end beat", async () => {
    const turnStates = (k: TestSink) =>
      k.events.flatMap((ev): string[] =>
        ev.t === chat.EventType.Turn ? [ev.state!] : ev.t === chat.EventType.Queued ? [`${ev.state}:${ev.message}`] : [],
      );
    {
      const sc = Script.thread();
      sc.startTurn('t1');
      sc.item(false, { type: 'plan', id: 'plan-t1', text: '# Plan' });
      sc.turnCompleted('t1', 'completed');
      sc.fail(sc.request('turn/start'), 'the model is overloaded');
      const { s, k } = await start(sc, { mode: chat.Mode.Plan });
      await prompt(s, 'm1', 'plan');
      await k.wait("the plan's approval", (k) => k.perms.length === 1);
      // The host saw the approval wait: the message is not recorded.
      expect(
        await codeOf(s.prompt({ content: text('change it'), message: 'm2', clientId: 'c-m2', recorded: false }, AbortSignal.timeout(5000))),
      ).toBe(chat.Code.Failed);
      expect(turnStates(k)).toEqual(['start', 'end', 'queued:m2', 'taken:m2', 'error']);
    }
    {
      const sc = Script.thread();
      sc.startTurn('t1');
      sc.fail(sc.request('turn/steer'), 'no active turn to steer');
      sc.fail(sc.request('turn/start'), 'the model is overloaded');
      const { s, k } = await start(sc);
      await prompt(s, 'm1', 'go');
      await k.wait("the turn's start", (k) => state(s).turn === 't1' && k.count((ev) => ev.t === chat.EventType.Turn) === 1);
      expect(
        await codeOf(
          s.prompt(
            { content: text('more'), message: 'm2', clientId: 'c-m2', recorded: false, delivery: chat.Delivery.Steer },
            AbortSignal.timeout(5000),
          ),
        ),
      ).toBe(chat.Code.Failed);
      expect(turnStates(k)).toEqual(['start', 'queued:m2', 'taken:m2', 'error']);
    }
  });

  test('every message told queued is told taken or cancelled in the end: steered into a turn the app-server ends in, or one whose turn was to start after the end', async () => {
    {
      const sc = Script.thread();
      sc.startTurn('t1');
      sc.reply(sc.request('turn/steer'), { turnId: 't1' });
      sc.gate('steer-exit');
      sc.line({ dir: 'in', exit: 3 });
      const { f, s, k } = await start(sc);
      await prompt(s, 'm1', 'go');
      await k.wait("the turn's start", () => state(s).turn === 't1');
      await prompt(s, 'm2', 'more', chat.Delivery.Steer);
      f.release('steer-exit');
      await s.done;
      expect(queued(k)).toEqual(['queued:m2', 'taken:m2']);
    }
    {
      const sc = Script.thread();
      const { s, k } = await start(sc);
      await s.close(AbortSignal.timeout(PATIENCE));
      await s.sendQueued([{ content: text('late'), message: 'm3', clientId: 'c-m3' }]);
      expect(queued(k)).toEqual(['cancelled:m3']);
    }
  });
});

describe('configuration, sign-in and threads', () => {
  test('options and setConfig take only what Codex offers', async () => {
    const sc = Script.thread();
    const { s, k } = await start(sc, { model: 'no-such-model', effort: 'ultra', mode: 'yolo' });
    expect(s.st).toEqual({ model: 'gpt-6-luna', effort: 'low', mode: chat.Mode.Default });
    for (const [id, v] of [
      [Opt.Model, 'nope'],
      [Opt.Effort, 'ultra'],
      [Opt.Mode, 'yolo'],
      ['other', 'x'],
    ])
      expect(await codeOf(s.setConfig(id!, v!))).toBe(chat.Code.BadRequest);
    await s.setConfig(Opt.Model, 'gpt-6.2-sol');
    await s.setConfig(Opt.Effort, 'ultra');
    // A model without the effort falls back to its own default.
    await s.setConfig(Opt.Model, 'gpt-6-luna');
    expect(s.st.effort).toBe('medium');
    await s.setConfig(Opt.Mode, chat.Mode.Full);
    expect(k.chat.config!.at(-1)!.currentValue).toBe(chat.Mode.Full);
    const full = policy(chat.Mode.Full, '/w');
    expect([full.approval, full.sandbox.type]).toEqual(['never', 'dangerFullAccess']);
  });

  test("a chat's models: the first Codex lists of Options.model, then Options.models", async () => {
    const sc = Script.thread();
    const { s } = await start(sc, { model: 'gpt-withdrawn', models: ['gpt-also-gone', 'gpt-6.2-sol', 'gpt-6-sol'] });
    expect(s.st.model).toBe('gpt-6.2-sol');
    await s.close(AbortSignal.timeout(PATIENCE));
  });

  test('the mode option marks full access, which the host gates', () => {
    const cfg = new Models().configOptions({ model: '', effort: '', mode: chat.Mode.Default });
    const mode = cfg.at(-1)!;
    expect(mode.category).toBe(chat.Category.Mode);
    for (const v of mode.options!) expect(!!v.full).toBe(v.value === chat.Mode.Full);
  });

  test('Codex without a sign-in it needs is not started', async () => {
    const sc = new Script();
    sc.reply(sc.request('initialize'), { userAgent: 'x/1' });
    sc.reply(sc.request('account/read'), { account: null, requiresOpenaiAuth: true });
    const f = new FakeRun('', HANDSHAKE, sc.file());
    expect(await codeOf(adapter().start(f.params(tempDir()), new TestSink(), AbortSignal.timeout(PATIENCE)))).toBe(chat.Code.AuthRequired);
    expect(f.requests(1, 'thread/start').length).toBe(0);
  });

  // A side chat (/btw) asks Codex which MCP servers the user's
  // configuration has and keeps them off for its thread, by request; a
  // chat of its own asks nothing of the kind.
  test("a side chat's thread starts none of the user's MCP servers again", async () => {
    for (const side of [true, false]) {
      const sc = new Script();
      sc.reply(sc.request('initialize'), { userAgent: 'x/1' });
      sc.reply(sc.request('account/read'), { account: { type: 'chatgpt' }, requiresOpenaiAuth: true });
      if (side) sc.reply(sc.request('config/read'), { config: { mcp_servers: { mine: { command: '/x' } } }, origins: {} });
      sc.fail(sc.request('thread/resume'), 'enough');
      const f = new FakeRun('', HANDSHAKE, sc.file());
      await codeOf(adapter().start({ ...f.params(tempDir(), {}, THREAD), side }, new TestSink(), AbortSignal.timeout(PATIENCE)));
      expect(f.requests(1, 'config/read').length).toBe(side ? 1 : 0);
      const config = f.requests(1, 'thread/resume')[0]?.config as Record<string, unknown> | undefined;
      expect([side, config?.['mcp_servers.mine.enabled']]).toEqual([side, side ? false : undefined]);
    }
  });

  test("a thread another Codex has open (a terminal's) is not taken up: the app-server's refusal is in_terminal", async () => {
    const sc = new Script();
    sc.reply(sc.request('initialize'), { userAgent: 'x/1' });
    sc.reply(sc.request('account/read'), { account: { type: 'chatgpt' }, requiresOpenaiAuth: true });
    sc.fail(sc.request('thread/resume'), `thread ${THREAD} already has an active writer`);
    const f = new FakeRun('', HANDSHAKE, sc.file());
    expect(await codeOf(adapter().start(f.params(tempDir(), {}, THREAD), new TestSink(), AbortSignal.timeout(PATIENCE)))).toBe(
      chat.Code.InTerminal,
    );
    for (const m of ['thread x already has a live local writer', 'thread x already has an active writer'])
      expect(callError(new RpcError(-32600, m)).code).toBe(chat.Code.InTerminal);
  });

  test("sessions lists a directory's threads through an app-server started for the question, which ends gracefully", async () => {
    const f = new FakeRun('', HANDSHAKE, fixture('13-resume.2.jsonl'));
    const cwd = tempDir();
    const { sessions, next } = await adapter().sessions(
      { kind: 'codex', argv: f.argv, env: f.env, cwd, procs: f.procs, logger: f.log.logger, cursor: '' },
      AbortSignal.timeout(PATIENCE),
    );
    expect(sessions[0]).toMatchObject({ sessionId: '00000000-0000-7000-8000-000000000006', title: 'Reply with the word hi.' });
    expect(Date.parse(sessions[0]!.updatedAt!) / 1000).toBe(1795347638);
    expect(next).toBe('');
    const l = f.requests(1, 'thread/list');
    expect(l.length).toBe(1);
    expect(l[0]!.cwd).toBe(cwd);
    expect(f.events(1)).toEqual(['eof']);
  });

  test("sessions ask a running chat's app-server rather than start one", async () => {
    const sc = Script.thread();
    sc.reply(sc.request('thread/list'), { data: [{ id: THREAD, preview: 'first\nsecond', cwd: '/w', updatedAt: 1 }], nextCursor: null });
    const f = new FakeRun('', HANDSHAKE, sc.file());
    const a = adapter();
    await launch(f.params(tempDir()), new TestSink(), a);
    // No program to start: the running app-server answers.
    const list = await a.sessions(
      { kind: 'codex', argv: ['/nonexistent'], env: {}, cwd: '/w', procs: f.procs, logger: f.log.logger, cursor: '' },
      AbortSignal.timeout(PATIENCE),
    );
    expect(list.sessions).toEqual([{ sessionId: THREAD, cwd: '/w', title: 'first', updatedAt: '1970-01-01T00:00:01Z' }]);
    expect(f.started()).toBe(1);
  });
});

describe('history', () => {
  const turnItems = (n: number) => {
    const id = (s: string) => s + n;
    return [
      { type: 'userMessage', id: id('u'), content: [{ type: 'text', text: id('hello '), text_elements: [] }] },
      { type: 'reasoning', id: id('r'), summary: ['thinking'], content: [] },
      {
        type: 'commandExecution',
        id: id('c'),
        command: "/bin/zsh -lc 'ls'",
        cwd: '/work',
        status: 'completed',
        aggregatedOutput: 'a\n',
        exitCode: 0,
        commandActions: [],
      },
      { type: 'agentMessage', id: id('m'), text: id('done '), phase: 'final_answer' },
    ];
  };
  const turnOf = (n: number, status: string) => ({
    id: 'turn' + n,
    status,
    items: turnItems(n),
    itemsView: 'full',
    startedAt: 1795347000 + n,
    completedAt: 1795347010 + n,
  });
  const run = async (sc: Script, after = '') => {
    const f = new FakeRun('', '', sc.file());
    const evs: Event[] = [];
    await adapter().history(
      { kind: 'codex', argv: f.argv, env: f.env, cwd: '/work', procs: f.procs, logger: f.log.logger, sessionId: THREAD, after },
      (ev) => evs.push(ev),
      AbortSignal.timeout(PATIENCE),
    );
    return { f, evs };
  };

  test("a thread's turns, every item, oldest first, after the thread's name", async () => {
    const sc = new Script();
    sc.reply(sc.request('initialize'), { userAgent: 'x/1' });
    // The thread's name, not its preview.
    sc.reply(sc.request('thread/list'), {
      data: [{ id: THREAD, name: '  Named thread\nmore', preview: 'hello 1', cwd: '/work' }],
      nextCursor: null,
    });
    // Oldest first: two pages.
    sc.reply(sc.request('thread/turns/list'), { data: [turnOf(1, 'completed'), turnOf(2, 'interrupted')], nextCursor: 'cursor-2' });
    sc.reply(sc.request('thread/turns/list'), { data: [turnOf(3, 'failed'), turnOf(4, 'inProgress')], nextCursor: null });
    const { f, evs } = await run(sc);
    for (const ev of evs) expect([ev.live, ev.seq]).toEqual([undefined, undefined]);
    expect(evs[0]).toEqual({ t: chat.EventType.Info, chat: { title: 'Named thread' } as chat.Chat });
    expect(evs.map((ev) => `${ev.t}:${ev.state ?? ''}${ev.stopReason ?? ''}:${ev.item ?? ''}`)).toEqual([
      'info::',
      'turn:start:turn1',
      'user::u1',
      'update::r1',
      'update::c1',
      'update::m1',
      'turn:endend_turn:turn1',
      'turn:start:turn2',
      'user::u2',
      'update::r2',
      'update::c2',
      'update::m2',
      'turn:endcancelled:turn2',
      'turn:start:turn3',
      'user::u3',
      'update::r3',
      'update::c3',
      'update::m3',
      'turn:error:turn3',
    ]);
    // A turn's times are its own.
    expect(evs[1]!.at).toBe(new Date(1795347001 * 1000).toISOString().replace('.000', ''));
    const tl = f.requests(1, 'thread/turns/list');
    expect(tl.length).toBe(2);
    expect([tl[0]!.itemsView, tl[0]!.sortDirection, tl[1]!.cursor, tl[0]!.threadId]).toEqual(['full', 'asc', 'cursor-2', THREAD]);
    const l = f.requests(1, 'thread/list');
    expect(l).toEqual([{ includedThreadIds: [THREAD], limit: 1 }]);
  });

  test('a thread without a name, or whose name cannot be read, has no info', async () => {
    for (const list of [
      (sc: Script) => sc.reply(sc.request('thread/list'), { data: [{ id: THREAD, preview: 'hello 1' }] }),
      (sc: Script) => sc.fail(sc.request('thread/list'), 'no'),
    ]) {
      const sc = new Script();
      sc.reply(sc.request('initialize'), { userAgent: 'x/1' });
      list(sc);
      sc.reply(sc.request('thread/turns/list'), { data: [turnOf(1, 'completed')], nextCursor: null });
      const { evs } = await run(sc);
      expect(evs[0]!.t).toBe(chat.EventType.Turn);
      expect(evs.some((ev) => ev.t === chat.EventType.Info)).toBe(false);
    }
  });

  test('after an item or a turn: the turns read newest first until it, only what came after it', async () => {
    const since = async (after: string) => {
      const sc = new Script();
      sc.reply(sc.request('initialize'), { userAgent: 'x/1' });
      sc.reply(sc.request('thread/turns/list'), { data: [turnOf(4, 'inProgress'), turnOf(3, 'completed')], nextCursor: 'c' });
      sc.reply(sc.request('thread/turns/list'), { data: [turnOf(2, 'completed'), turnOf(1, 'completed')], nextCursor: null });
      const { f, evs } = await run(sc, after);
      expect(f.requests(1, 'thread/turns/list')[0]!.sortDirection).toBe('desc');
      // A catch-up does not read the name.
      expect(f.requests(1, 'thread/list').length).toBe(0);
      return evs.map((ev) => `${ev.t}:${ev.item ?? ''}`);
    };
    expect(await since('c2')).toEqual([
      'update:m2',
      'turn:turn2',
      'turn:turn3',
      'user:u3',
      'update:r3',
      'update:c3',
      'update:m3',
      'turn:turn3',
    ]);
    expect(await since('turn2')).toEqual(['turn:turn3', 'user:u3', 'update:r3', 'update:c3', 'update:m3', 'turn:turn3']);
    expect(await since('nowhere')).toEqual([]);
  });

  test('catch-up reuses page cursors and emits each newer turn in order', async () => {
    const sc = new Script();
    sc.reply(sc.request('initialize'), { userAgent: 'x/1' });
    sc.reply(sc.request('thread/turns/list'), { data: [turnOf(3, 'completed')], nextCursor: 'middle' });
    sc.reply(sc.request('thread/turns/list'), { data: [turnOf(2, 'completed')], nextCursor: 'anchor' });
    sc.reply(sc.request('thread/turns/list'), { data: [turnOf(1, 'completed')], nextCursor: null });
    sc.reply(sc.request('thread/turns/list'), { data: [turnOf(2, 'completed')], nextCursor: 'anchor' });
    const { f, evs } = await run(sc, 'turn1');
    expect(f.requests(1, 'thread/turns/list').map((p) => p.cursor)).toEqual([undefined, 'middle', 'anchor', 'middle']);
    expect(evs.filter((e) => e.t === chat.EventType.User).map((e) => e.item)).toEqual(['u2', 'u3']);
  });
});

describe('async questions, models, FIFO queue/steer/interrupt, fork/rewind, and background tasks', () => {
  test('non-blocking item/tool/requestUserInput forwards async, autoResolutionMs and item, and survives turn completion', async () => {
    const sc = Script.thread();
    sc.startTurn('t1');
    sc.line({
      dir: 'in',
      msg: {
        id: 77,
        method: 'item/tool/requestUserInput',
        params: {
          threadId: THREAD,
          turnId: 't1',
          itemId: 'q-async-1',
          isBlocking: false,
          autoResolutionMs: 30_000,
          questions: [
            {
              id: 'env',
              header: 'Environment',
              question: 'Target environment?',
              isOther: true,
              isSecret: false,
              options: [{ label: 'staging', description: '' }],
            },
          ],
        },
      },
    });
    sc.turnCompleted('t1', 'completed');
    const { f, s, k } = await start(sc);
    let resolveQ!: (a: { answers: Record<string, string[]> }) => void;
    const origQuestion = k.question.bind(k);
    k.question = async (r, sig) => {
      k.questions.push(r);
      return await new Promise((resolve) => {
        resolveQ = resolve;
        sig.addEventListener('abort', () => resolve({ cancelled: true }), { once: true });
      });
    };
    await prompt(s, 'm1', 'deploy');
    await k.wait("the turn's end and async question", (sink) => turnEnds(1)(sink) && sink.questions.length === 1);
    expect(k.questions[0]!.async).toBe(true);
    expect(k.questions[0]!.autoResolutionMs).toBe(30_000);
    expect(k.questions[0]!.item).toBe('q-async-1');
    // Still open after turn completed; user answers now.
    resolveQ({ answers: { env: ['staging'] } });
    await k.wait('reply sent', () => f.replies(1).has('77'));
    expect(f.replies(1).get('77')!.result).toEqual({ answers: { env: { answers: ['staging'] } } });
    k.question = origQuestion;
  });

  test('agentMessage with async questions launches non-blocking question card, sends answer turn, and is superseded by manual prompt', async () => {
    // 1. User answers async question -> dispatched as a new turn.
    {
      const sc = Script.thread();
      sc.startTurn('t1');
      sc.item(false, {
        type: 'agentMessage',
        id: 'am-1',
        text: 'Which DB should we use?',
        phase: 'final_answer',
        delivery: 'async',
        questions: [{ title: 'Database', options: ['SQLite', 'Postgres'] }],
      });
      sc.turnCompleted('t1', 'completed');
      sc.completeTurn('t2');
      const { f, s, k } = await start(sc);
      k.questAns = [{ answers: { q1: ['Postgres'] } }];
      const answerQuestion = k.question.bind(k);
      k.question = async (request, signal) => {
        await k.wait('first turn completed before answering', turnEnds(1));
        return answerQuestion(request, signal);
      };
      await prompt(s, 'm1', 'start');
      await k.wait('second turn from async answer', turnEnds(2));
      expect(k.questions.length).toBe(1);
      expect(k.questions[0]!.async).toBe(true);
      expect(k.questions[0]!.item).toBe('am-1');
      expect(k.questions[0]!.questions[0]!.allowOther).toBe(true);
      const starts = f.requests(1, 'turn/start');
      expect(starts.length).toBe(2);
      expect(starts[1]!.input).toEqual([{ type: 'text', text: 'Database: Postgres', text_elements: [] }]);
      expect(policyProblems(f)).toEqual([]);
    }
    // 2. Manual prompt supersedes open async question without blocking.
    {
      const sc = Script.thread();
      sc.startTurn('t1');
      sc.item(false, {
        type: 'agentMessage',
        id: 'am-2',
        text: 'Follow up?',
        delivery: 'async',
        questions: [{ title: 'Continue?', options: ['Yes', 'No'] }],
      });
      sc.turnCompleted('t1', 'completed');
      sc.completeTurn('t2');
      const { f, s, k } = await start(sc);
      let abortReason: unknown = 'not-aborted';
      const origQ = k.question.bind(k);
      k.question = async (r, sig) => {
        sig.addEventListener('abort', () => (abortReason = sig.reason), { once: true });
        return origQ(r, sig);
      };
      await prompt(s, 'm1', 'start');
      await k.wait('async question asked', (sink) => turnEnds(1)(sink) && sink.questions.length === 1);
      // Async question does NOT make the session busy.
      expect(s.busy).toBe(false);
      await prompt(s, 'm2', 'manual override');
      await k.wait('second turn completed', turnEnds(2));
      expect(abortReason).toBe(chat.By.Superseded);
      const starts = f.requests(1, 'turn/start');
      expect(starts[1]!.input).toEqual([{ type: 'text', text: 'manual override', text_elements: [] }]);
    }
  });

  test('an async question answer steers into the active turn', async () => {
    const sc = Script.thread();
    sc.startTurn('t1');
    sc.item(false, { type: 'userMessage', id: 'u1', clientId: 'm1', content: text('start') });
    sc.item(false, {
      type: 'agentMessage',
      id: 'am-1',
      text: 'Which database?',
      delivery: 'async',
      questions: [{ title: 'Database' }],
    });
    sc.reply(sc.request('turn/steer'), { turnId: 't1' });
    sc.item(false, { type: 'userMessage', id: 'u2', content: text('Database: Postgres') });
    sc.turnCompleted('t1', 'completed');
    const { f, s, k } = await start(sc);
    k.questAns = [{ answers: { q1: ['Postgres'] } }];
    await prompt(s, 'm1', 'start');
    await k.wait('the turn with the async answer completed', turnEnds(1));

    expect(f.requests(1, 'turn/start')).toHaveLength(1);
    const steers = f.requests(1, 'turn/steer');
    expect(steers).toHaveLength(1);
    expect(steers[0]).toMatchObject({
      expectedTurnId: 't1',
      input: [{ type: 'text', text: 'Database: Postgres', text_elements: [] }],
    });
    const message = steers[0]!.clientUserMessageId;
    expect(k.events.filter((ev) => ev.t === chat.EventType.Queued && ev.message === message).map((ev) => ev.state)).toEqual([
      chat.QueuedState.Waiting,
      chat.QueuedState.Taken,
    ]);
  });

  test('models() lists models via probe when idle and reuses live app-server while updating live session models', async () => {
    // 1. Standalone probe when no session is running.
    {
      const sc = new Script();
      sc.reply(sc.request('initialize'), { userAgent: 'codex/0.171.0' });
      const f = new FakeRun('', HANDSHAKE, sc.file());
      const ms = await adapter().models!(
        {
          kind: 'codex',
          argv: f.argv,
          env: f.env,
          cwd: tempDir(),
          procs: f.procs,
          logger: f.log.logger,
          client: { name: NAME, version: '1.0' },
        },
        AbortSignal.timeout(PATIENCE),
      );
      expect(ms.length).toBeGreaterThan(0);
      expect(ms.find((m) => m.value === 'gpt-6-luna')).toMatchObject({
        value: 'gpt-6-luna',
        name: 'GPT-6-Luna',
        defaultEffort: 'medium',
        images: true,
      });
      expect(f.events(1)).toEqual(['eof']);
    }
    // 2. Reuses live app-server and updates live session models so setConfig accepts newly refreshed model.
    {
      const sc = new Script();
      sc.reply(sc.request('initialize'), { userAgent: 'codex/0.171.0 (test)' });
      sc.reply(sc.request('model/list'), {
        data: [
          {
            id: 'gpt-6-luna',
            model: 'gpt-6-luna',
            displayName: 'GPT-6-Luna',
            hidden: false,
            defaultReasoningEffort: 'low',
            supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'Low' }],
            inputModalities: ['text', 'image'],
          },
        ],
        nextCursor: null,
      });
      sc.reply(sc.request('thread/start'), { thread: { id: Script.THREAD }, model: 'gpt-6-luna', reasoningEffort: 'low' });
      sc.reply(sc.request('model/list'), {
        data: [
          {
            id: 'gpt-7-fresh',
            model: 'gpt-7-fresh',
            displayName: 'GPT-7 Fresh',
            description: 'Freshly added model',
            hidden: false,
            defaultReasoningEffort: 'high',
            supportedReasoningEfforts: [{ reasoningEffort: 'high', description: 'High' }],
            inputModalities: ['text'],
          },
        ],
        nextCursor: null,
      });
      const f = new FakeRun('', HANDSHAKE, sc.file());
      const a = adapter();
      const k = new TestSink();
      const s = await launch(f.params(tempDir()), k, a);
      const ms = await a.models!(
        {
          kind: 'codex',
          argv: ['/nonexistent'],
          env: {},
          cwd: tempDir(),
          procs: f.procs,
          logger: f.log.logger,
          client: { name: NAME, version: '1.0' },
        },
        AbortSignal.timeout(PATIENCE),
      );
      expect(f.started()).toBe(1);
      expect(ms).toEqual([
        {
          value: 'gpt-7-fresh',
          name: 'GPT-7 Fresh',
          description: 'Freshly added model',
          efforts: ['high'],
          defaultEffort: 'high',
          images: false,
        },
      ]);
      await s.setConfig(Opt.Model, 'gpt-7-fresh');
      expect(s.st.model).toBe('gpt-7-fresh');
      expect(s.st.effort).toBe('high');
    }
  });

  test('default prompts queue FIFO one-by-one, support per-message withdrawal, and never auto-steer', async () => {
    const sc = Script.thread();
    sc.startTurn('t1');
    sc.gate('t1-done');
    sc.turnCompleted('t1', 'completed');
    sc.startTurn('t2');
    sc.gate('t2-done');
    sc.turnCompleted('t2', 'completed');
    sc.completeTurn('t3');
    const { f, s, k } = await start(sc);
    await prompt(s, 'm1', 'first');
    await k.wait('t1 started', () => state(s).turn === 't1');
    await prompt(s, 'm2', 'second');
    await prompt(s, 'm3', 'withdrawn');
    await prompt(s, 'm4', 'fourth');
    // Withdraw m3 before t1 finishes.
    await s.cancelQueued('m3');
    expect(f.requests(1, 'turn/steer').length).toBe(0);
    f.release('t1-done');
    // Wait for t2 to start; m4 should STILL be queued (not concatenated into t2!).
    await k.wait('t2 started', () => state(s).turn === 't2');
    expect(queued(k)).toEqual(['queued:m2', 'queued:m3', 'queued:m4', 'cancelled:m3', 'taken:m2']);
    f.release('t2-done');
    await k.wait('t3 completed', turnEnds(3));
    const starts = f.requests(1, 'turn/start');
    expect(starts.map((x) => x.clientUserMessageId)).toEqual(['m1', 'm2', 'm4']);
    expect(f.requests(1, 'turn/steer').length).toBe(0);
  });

  test('steerQueued promotes a queued message via turn/steer; delivery interrupt & cancel(keepQueue) preserve unrelated queued items', async () => {
    // 1. steerQueued(..., 'steer')
    {
      const sc = Script.thread();
      sc.startTurn('t1');
      sc.reply(sc.request('turn/steer'), { turnId: 't1' });
      sc.item(false, { type: 'userMessage', id: 'u2', clientId: 'm2', content: [{ type: 'text', text: 'steer me', text_elements: [] }] });
      sc.turnCompleted('t1', 'completed');
      const { f, s, k } = await start(sc);
      await prompt(s, 'm1', 'first');
      await k.wait('t1 started', () => state(s).turn === 't1');
      await prompt(s, 'm2', 'steer me');
      await s.steerQueued('m2', chat.Delivery.Steer, AbortSignal.timeout(5000));
      await k.wait('t1 completed', turnEnds(1));
      expect(f.requests(1, 'turn/steer').length).toBe(1);
      expect(f.requests(1, 'turn/steer')[0]!.clientUserMessageId).toBe('m2');
      // Only one queued:m2 event (no duplicate on promotion), followed by taken:m2.
      expect(queued(k)).toEqual(['queued:m2', 'taken:m2']);
      expect(await codeOf(s.steerQueued('missing', chat.Delivery.Steer, AbortSignal.timeout(5000)))).toBe(chat.Code.NotFound);
    }
    for (const interrupt of [true, false]) {
      const sc = Script.thread();
      sc.startTurn('t1');
      sc.reply(sc.request('turn/interrupt'), {});
      sc.turnCompleted('t1', 'interrupted');
      sc.completeTurn('t2');
      sc.completeTurn('t3');
      const { f, s, k } = await start(sc);
      await prompt(s, 'm1', 'slow');
      await k.wait('t1 started', () => state(s).turn === 't1');
      if (interrupt) {
        await prompt(s, 'm2', 'queued-first');
        await prompt(s, 'm3', 'urgent-interrupt', chat.Delivery.Interrupt);
        await k.wait('all 3 turns settled', turnEnds(3));
        expect(f.requests(1, 'turn/interrupt').length).toBe(1);
      } else {
        await prompt(s, 'm2', 'kept-in-queue');
        await s.cancel(AbortSignal.timeout(5000), { keepQueue: true });
        await k.wait('t1 interrupted', turnEnds(1));
        // m2 is NOT cancelled and NOT prematurely drained before m3 starts.
        expect(queued(k)).toEqual(['queued:m2']);
        await prompt(s, 'm3', 'replacement');
        await k.wait('m3 and kept m2 completed', turnEnds(3));
      }
      expect(f.requests(1, 'turn/start').map((x) => x.clientUserMessageId)).toEqual(['m1', 'm3', 'm2']);
    }
  });

  test('adapter.fork runs thread/fork in an isolated probe process rather than reusing liveConn, and session.rewind calls thread/revert', async () => {
    const sc = Script.thread();
    sc.reply(sc.request('thread/revert'), { thread: { id: THREAD } });
    const forkSc = new Script();
    forkSc.reply(forkSc.request('initialize'), { userAgent: 'codex/0.171.0 (test)' });
    forkSc.reply(forkSc.request('thread/fork'), { thread: { id: '00000000-0000-7000-8000-0000000000bb' } });
    const f = new FakeRun('', HANDSHAKE, sc.file(), forkSc.file());
    const a = adapter();
    const k = new TestSink();
    const cwd = tempDir();
    const s = await launch(f.params(cwd), k, a);
    expect(s.liveConn).not.toBeNull();
    const forked = await a.fork!(
      {
        kind: 'codex',
        argv: f.argv,
        env: f.env,
        cwd,
        procs: f.procs,
        logger: f.log.logger,
        sessionId: THREAD,
        beforeTurnId: 'turn-2',
        client: { name: NAME, version: '1.0' },
      },
      AbortSignal.timeout(PATIENCE),
    );
    expect(forked).toEqual({ sessionId: '00000000-0000-7000-8000-0000000000bb' });
    // Regression: fork must never reuse a running session's liveConn (whose
    // app-server would hold a thread writer lock on the newly forked thread),
    // and its probe process must exit before fork() resolves.
    expect(f.started()).toBe(2);
    expect(f.requests(1, 'thread/fork')).toEqual([]);
    const fp = f.requests(2, 'thread/fork')[0]!;
    expect(fp).toMatchObject({
      threadId: THREAD,
      cwd,
      sandbox: 'read-only',
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      excludeTurns: true,
      beforeTurnId: 'turn-2',
    });
    expect(f.events(2)).toContain('eof');
    expect(s.liveConn).not.toBeNull();

    expect(await codeOf(s.rewind({}, AbortSignal.timeout(5000)))).toBe(chat.Code.BadRequest);
    const rev = await s.rewind({ beforeTurnId: 'turn-2' }, AbortSignal.timeout(5000));
    expect(rev).toEqual({ sessionId: THREAD });
    expect(f.requests(1, 'thread/revert')).toEqual([{ threadId: THREAD, beforeTurnId: 'turn-2' }]);
    expect(policyProblems(f)).toEqual([]);
  });

  test('adapter.fork cleans up its probe on error and skips spawning when aborted or missing sessionId', async () => {
    const sc = Script.thread();
    const errSc = new Script();
    errSc.reply(errSc.request('initialize'), { userAgent: 'codex/0.171.0 (test)' });
    errSc.fail(errSc.request('thread/fork'), 'no rollout found for thread');
    const emptySc = new Script();
    emptySc.reply(emptySc.request('initialize'), { userAgent: 'codex/0.171.0 (test)' });
    emptySc.reply(emptySc.request('thread/fork'), { thread: {} });
    const f = new FakeRun('', HANDSHAKE, sc.file(), errSc.file(), emptySc.file());
    const a = adapter();
    const cwd = tempDir();
    const s = await launch(f.params(cwd), new TestSink(), a);
    const base = {
      kind: 'codex',
      argv: f.argv,
      env: f.env,
      cwd,
      procs: f.procs,
      logger: f.log.logger,
      sessionId: THREAD,
      client: { name: NAME, version: '1.0' },
    };

    expect(await codeOf(a.fork!({ ...base, sessionId: '' }, AbortSignal.timeout(PATIENCE)))).toBe(chat.Code.BadRequest);
    const aborted = new AbortController();
    aborted.abort('cancelled');
    expect(await codeOf(a.fork!(base, aborted.signal))).toBe(chat.Code.Ended);
    expect(f.started()).toBe(1);

    expect(await codeOf(a.fork!(base, AbortSignal.timeout(PATIENCE)))).toBe(chat.Code.NotFound);
    expect(f.started()).toBe(2);
    expect(f.requests(1, 'thread/fork')).toEqual([]);
    expect(f.events(2)).toContain('eof');

    expect(await codeOf(a.fork!(base, AbortSignal.timeout(PATIENCE)))).toBe(chat.Code.Failed);
    expect(f.started()).toBe(3);
    expect(f.events(3)).toContain('eof');
    expect(s.liveConn).not.toBeNull();
  });

  test('rewind cancels open async requestUserInput entries in pending and supersedes active asyncAsk', async () => {
    const sc = Script.thread();
    sc.startTurn('t1');
    sc.line({
      dir: 'in',
      msg: {
        id: 88,
        method: 'item/tool/requestUserInput',
        params: {
          threadId: THREAD,
          turnId: 't1',
          itemId: 'q-async-rewind',
          isBlocking: false,
          questions: [{ id: 'pick', header: 'Pick', question: 'Which option?', isOther: true, isSecret: false, options: null }],
        },
      },
    });
    sc.item(false, {
      type: 'agentMessage',
      id: 'am-rewind',
      text: 'Also follow up?',
      delivery: 'async',
      questions: [{ title: 'Follow up', options: ['A', 'B'] }],
    });
    sc.turnCompleted('t1', 'completed');
    sc.reply(sc.request('thread/revert'), { thread: { id: THREAD } });
    const { f, s, k } = await start(sc);
    const aborted: Array<{ item?: string; reason: unknown }> = [];
    const origQ = k.question.bind(k);
    k.question = async (r, sig) => {
      sig.addEventListener('abort', () => aborted.push({ item: r.item, reason: sig.reason }), { once: true });
      return origQ(r, sig);
    };
    await prompt(s, 'm1', 'start');
    await k.wait('both async questions open after turn end', (sink) => turnEnds(1)(sink) && sink.questions.length === 2);
    expect(state(s).pending.size).toBe(1);
    await s.rewind({ beforeTurnId: 't1' }, AbortSignal.timeout(5000));
    expect(state(s).pending.size).toBe(0);
    await k.wait('cancelled reply sent for async requestUserInput', () => f.replies(1).has('88'));
    expect(f.replies(1).get('88')!.result).toEqual({ answers: {} });
    expect(aborted.find((a) => a.item === 'q-async-rewind')).toBeDefined();
    expect(aborted.find((a) => a.item === 'am-rewind')?.reason).toBe(chat.By.Superseded);
    expect(policyProblems(f)).toEqual([]);
  });

  test('background terminals and subagents populate Chat.tasks and stopTask terminates each', async () => {
    const sc = Script.thread();
    sc.startTurn('t1');
    sc.item(true, {
      type: 'commandExecution',
      id: 'exec-bg-1',
      command: "/bin/zsh -lc 'python3 -m http.server'",
      cwd: '/work',
      processId: 'pty-99',
      source: 'unifiedExecStartup',
      status: 'inProgress',
      commandActions: [],
    });
    sc.reply(sc.request('thread/backgroundTerminals/list'), {
      data: [
        {
          command: "/bin/zsh -lc 'python3 -m http.server'",
          cwd: '/work',
          itemId: 'exec-bg-1',
          processId: 'pty-99',
          osPid: 4242,
        },
      ],
      nextCursor: null,
    });
    sc.item(true, {
      type: 'subAgentActivity',
      id: 'sa-1',
      kind: 'started',
      agentThreadId: 'th-sub-1',
      agentPath: '/root/worker',
      model: 'gpt-6-luna',
    });
    sc.notify('turn/started', { threadId: 'th-sub-1', turn: { id: 'sub-turn-1', status: 'inProgress', items: [] } });
    sc.reply(sc.request('thread/backgroundTerminals/terminate'), { terminated: true });
    sc.reply(sc.request('thread/backgroundTerminals/list'), { data: [], nextCursor: null });
    sc.reply(sc.request('turn/interrupt'), {});
    sc.item(false, {
      type: 'subAgentActivity',
      id: 'sa-1-end',
      kind: 'interrupted',
      agentThreadId: 'th-sub-1',
      agentPath: '/root/worker',
    });
    sc.turnCompleted('t1', 'completed');
    const { f, s, k } = await start(sc);
    await prompt(s, 'm1', 'run server and worker');
    await k.wait('both tasks published', (sink) => (sink.chat.tasks?.length ?? 0) === 2 && sink.chat.tasks!.every((t) => t.stoppable));
    expect(k.chat.tasks).toMatchObject([
      {
        id: 'pty-99',
        kind: chat.TaskKind.Shell,
        status: chat.TaskStatus.Running,
        description: 'python3 -m http.server',
        command: 'python3 -m http.server',
        toolCallId: 'exec-bg-1',
        pid: 4242,
        backgrounded: true,
        stoppable: true,
      },
      {
        id: 'th-sub-1',
        kind: chat.TaskKind.Subagent,
        status: chat.TaskStatus.Running,
        description: '/root/worker',
        agentType: '/root/worker',
        toolCallId: 'sa-1',
        backgrounded: true,
        stoppable: true,
      },
    ]);
    expect(typeof k.chat.tasks![1]!.startedAt).toBe('string');
    // Stop background terminal -> thread/backgroundTerminals/terminate.
    await s.stopTask('pty-99', AbortSignal.timeout(5000));
    expect(f.requests(1, 'thread/backgroundTerminals/terminate')).toEqual([{ threadId: THREAD, processId: 'pty-99' }]);
    // Stop subagent -> turn/interrupt on child thread.
    await s.stopTask('th-sub-1', AbortSignal.timeout(5000));
    expect(f.requests(1, 'turn/interrupt')).toEqual([{ threadId: 'th-sub-1', turnId: 'sub-turn-1' }]);
    await k.wait('turn ended and tasks cleared', (sink) => turnEnds(1)(sink) && sink.chat.tasks === undefined);
    expect(await codeOf(s.stopTask('unknown-task', AbortSignal.timeout(5000)))).toBe(chat.Code.NotFound);
    expect(policyProblems(f)).toEqual([]);
  });

  test('child turns and collaboration results settle tasks without a subAgentActivity end', async () => {
    const sc = Script.thread();
    sc.reply(sc.request('turn/start'), inProgress('t1'));
    sc.turnStarted('t1');
    for (const id of ['worker', 'sibling']) {
      sc.item(true, { type: 'subAgentActivity', id: `call-${id}`, kind: 'started', agentThreadId: id, agentPath: `/root/${id}` });
      sc.notify('turn/started', { threadId: id, ...inProgress(`turn-${id}`) });
    }
    sc.notify('turn/completed', { threadId: 'worker', turn: { id: 'turn-worker', status: 'completed', items: [] } });
    sc.notify('item/completed', { threadId: 'worker', turnId: 'turn-worker', item: agentMessage('late', 'done') });
    sc.turnCompleted('t1', 'completed');

    sc.reply(sc.request('turn/start'), inProgress('t2'));
    sc.turnStarted('t2');
    sc.notify('turn/started', { threadId: 'worker', ...inProgress('worker-followup') });
    sc.notify('turn/completed', { threadId: 'worker', turn: { id: 'turn-worker', status: 'completed', items: [] } });
    sc.item(false, {
      type: 'collabAgentToolCall',
      id: 'list',
      tool: 'listAgents',
      status: 'completed',
      receiverThreadIds: [],
      agentsStates: { worker: { status: 'running' }, sibling: { status: 'shutdown' } },
    });
    sc.turnCompleted('t2', 'completed');

    sc.reply(sc.request('turn/start'), inProgress('t3'));
    sc.turnStarted('t3');
    sc.item(false, {
      type: 'collabAgentToolCall',
      id: 'wait',
      tool: 'wait',
      status: 'completed',
      receiverThreadIds: ['worker'],
      agentsStates: { worker: { status: 'errored' } },
    });
    sc.turnCompleted('t3', 'completed');

    const { s, k } = await start(sc);
    const statuses = (id: string) => k.events.filter((e) => e.item === `call-${id}`).map((e) => (e.update as Msg | undefined)?.status);

    await prompt(s, 'm1', 'start');
    await k.wait('first turn ended', turnEnds(1));
    expect(k.chat.tasks?.map((task) => task.id)).toEqual(['sibling']);
    expect(statuses('worker')).toEqual(['in_progress', 'completed']);

    await prompt(s, 'm2', 'follow up');
    await k.wait('second turn ended', turnEnds(2));
    expect(k.chat.tasks?.map((task) => task.id)).toEqual(['worker']);
    expect(statuses('worker')).toEqual(['in_progress', 'completed', 'in_progress']);
    expect(statuses('sibling')).toEqual(['in_progress', 'cancelled']);

    await prompt(s, 'm3', 'wait');
    await k.wait('third turn ended', turnEnds(3));
    expect(k.chat.tasks).toBeUndefined();
    expect(statuses('worker')).toEqual(['in_progress', 'completed', 'in_progress', 'failed']);
  });

  extended('rechecks a background terminal after the turn when no exit notification arrives', async () => {
    const sc = Script.thread();
    sc.startTurn('t1');
    const terminal = { command: 'make check', cwd: '/work', itemId: 'cmd-1', processId: '99' };
    sc.item(true, {
      type: 'commandExecution',
      id: terminal.itemId,
      command: terminal.command,
      cwd: terminal.cwd,
      processId: terminal.processId,
      status: 'inProgress',
      commandActions: [],
    });
    const running = { data: [terminal], nextCursor: null };
    sc.reply(sc.request('thread/backgroundTerminals/list'), running);
    sc.turnCompleted('t1', 'completed');
    sc.reply(sc.request('thread/backgroundTerminals/list'), running);
    sc.reply(sc.request('thread/backgroundTerminals/list'), { data: [], nextCursor: null });
    const { f, s, k } = await start(sc);
    await prompt(s, 'm1', 'check');
    await k.wait('the terminal is still running after the turn', (sink) => turnEnds(1)(sink) && sink.chat.tasks?.[0]?.id === '99');
    await k.wait('the stale terminal disappears', (sink) => sink.chat.tasks === undefined);
    expect(f.requests(1, 'thread/backgroundTerminals/list')).toHaveLength(3);
  });

  test('injectHistory sends thread/inject_items ResponseItems and maps -32601 to unsupported; handoffContext stays off stored events', async () => {
    // 1. Native thread/inject_items succeeds and sends ResponseItem user/assistant messages.
    {
      const sc = Script.thread();
      const inj = sc.request('thread/inject_items');
      sc.reply(inj, {});
      const { f, s } = await start(sc);
      await s.injectHistory(
        [
          { role: 'user', text: 'Original goal: fix auth' },
          { role: 'assistant', text: '[Previous assistant: Claude Code]\nUpdated login.ts.', agentKind: 'claude' },
        ],
        AbortSignal.timeout(PATIENCE),
      );
      const reqs = f.requests(1, 'thread/inject_items');
      expect(reqs).toHaveLength(1);
      expect(reqs[0]).toEqual({
        threadId: Script.THREAD,
        items: [
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Original goal: fix auth' }] },
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: '[Previous assistant: Claude Code]\nUpdated login.ts.' }],
          },
        ],
      });
    }
    // 2. Older app-server returning -32601 Method not found maps to Code.Unsupported for transparent fallback,
    //    and prompt({ content, handoffContext }) sends handoffContext on turn/start without polluting User/Queued events.
    {
      const sc = Script.thread();
      const inj = sc.request('thread/inject_items');
      sc.line({ dir: 'in', msg: { id: inj, error: { code: -32601, message: 'method not found: thread/inject_items' } } });
      sc.completeTurn('t1');
      const { f, s, k } = await start(sc);
      await expect(s.injectHistory([{ role: 'user', text: 'hello' }], AbortSignal.timeout(PATIENCE))).rejects.toMatchObject({
        error: { code: chat.Code.Unsupported },
      });
      await s.prompt(
        {
          content: [{ type: 'text', text: 'new prompt' }],
          handoffContext: '<handoff_context>\nattributed history\n</handoff_context>',
          message: 'm1',
          clientId: 'c1',
          recorded: false,
        },
        AbortSignal.timeout(PATIENCE),
      );
      await k.wait('turn ended', turnEnds(1));
      const starts = f.requests(1, 'turn/start');
      expect(starts).toHaveLength(1);
      expect(starts[0]!.input).toEqual([
        { type: 'text', text: '<handoff_context>\nattributed history\n</handoff_context>', text_elements: [] },
        { type: 'text', text: 'new prompt', text_elements: [] },
      ]);
      // Stored EventType.User emitted by adapter when recorded=false must contain ONLY clean user content!
      const userEv = k.events.find((e) => e.t === chat.EventType.User);
      expect(userEv?.content).toEqual([{ type: 'text', text: 'new prompt' }]);
    }
  });

  test('rewind marks internal usage stale so rate-limit updates do not resurrect pre-rewind token usage', async () => {
    const sc = Script.thread();
    sc.startTurn('turn-1');
    sc.line({
      dir: 'in',
      msg: {
        method: 'thread/tokenUsage/updated',
        params: {
          threadId: Script.THREAD,
          turnId: 'turn-1',
          tokenUsage: {
            total: { totalTokens: 50000, inputTokens: 40000, cachedInputTokens: 0, outputTokens: 10000, reasoningOutputTokens: 0 },
            last: { totalTokens: 50000, inputTokens: 40000, cachedInputTokens: 0, outputTokens: 10000, reasoningOutputTokens: 0 },
            modelContextWindow: 200000,
          },
        },
      },
    });
    sc.turnCompleted('turn-1', 'completed');
    const rev = sc.request('thread/revert');
    sc.reply(rev, {});
    sc.line({
      dir: 'in',
      msg: {
        method: 'account/rateLimits/updated',
        params: { rateLimits: { limitId: 'primary', primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 0 } } },
      },
    });
    const { s, k } = await start(sc);
    await prompt(s, 'm1', 'first');
    await k.wait('turn 1 ended', turnEnds(1));
    expect(k.chat.usage).toMatchObject({ used: 50000, size: 200000 });

    await s.rewind({ beforeTurnId: 'turn-1' }, AbortSignal.timeout(PATIENCE));
    expect(k.chat.usage).toMatchObject({ used: 0, size: 200000, stale: true });
    // After account/rateLimits/updated arrives, used MUST stay 0 and stale: true (never resurrect 50000!).
    await k.wait('rate limits updated', (sink) => (sink.chat.usage?.limits?.length ?? 0) > 0);
    expect(k.chat.usage).toMatchObject({ used: 0, size: 200000, stale: true });
  });

  test('resolving Codex default model from model/list updates appliedReport dynamically via sink.update', async () => {
    const sc = Script.thread();
    const hs = edited('01-handshake.jsonl', undefined, 'gpt-6.2-sol', 'gpt-5.4');
    const f = new FakeRun('', hs, sc.file());
    const k = new TestSink();
    k.chat.appliedReport = [
      { feature: 'context_window', status: 'unsupported', detail: 'unknown_model_max_window' },
      { feature: 'auto_compact', status: 'unsupported', detail: 'unknown_model_max_window' },
    ];
    const p = f.params(tempDir(), {}, '');
    p.settings = { ...p.settings, contextWindowTokens: 1_000_000, autoCompactRatio: 0.8 };
    await launch(p, k);
    const starts = f.requests(1, 'thread/start');
    expect(starts).toHaveLength(1);
    const cfg = starts[0]!.config as Record<string, unknown>;
    expect(cfg.model_context_window).toBe(1_000_000);
    expect(cfg.model_auto_compact_token_limit).toBe(800_000);
    expect(k.chat.appliedReport?.find((i) => i.feature === 'context_window')).toEqual({
      feature: 'context_window',
      status: 'native',
      detail: '1000000',
    });
    expect(k.chat.appliedReport?.find((i) => i.feature === 'auto_compact')).toEqual({
      feature: 'auto_compact',
      status: 'native',
      detail: '800000',
    });
  });
});
