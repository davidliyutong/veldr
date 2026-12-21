// How one-shot runs of the agents fail (oneshotfail.ts): a code only from
// what the CLI or SDK states in its data, and what the agent said kept as
// the failure's detail, a usage limit's text included when nothing names
// its kind.
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chatSpec } from '../../../../backend/shared/agents/kinds.ts';
import { discard } from '../../../../backend/shared/lib/log.ts';
import { Fail } from '../../../../backend/shared/lib/fail.ts';
import { acpSaid } from '../acp/oneshot.ts';
import { RequestError, RpcCode } from '../acp/rpc.ts';
import { AgentProcesses } from '../agentproc.ts';
import { claudeFailureCode, runClaudeOneshot } from '../claude/oneshot.ts';
import { codexFailureCode, codexSaid, runCodexOneshot } from '../codex/oneshot.ts';
import { OneshotCode, oneshotFail, stderrSaid } from '../oneshotfail.ts';

describe('the codes', () => {
  test('a failure answers with its code’s status, the agent’s text as detail', () => {
    const f = oneshotFail(OneshotCode.RateLimited, 'claude', "You've hit your limit · resets 3pm");
    expect([f.code, f.status, f.message, f.detail]).toEqual([
      'rate_limited',
      429,
      "claude: You've hit your limit · resets 3pm",
      "You've hit your limit · resets 3pm",
    ]);
    expect(oneshotFail(OneshotCode.QuotaExceeded, 'codex', 'x').status).toBe(502);
    expect(oneshotFail(OneshotCode.AuthRequired, 'codex', 'x').status).toBe(503);
    // Nothing said: the reason is the log's, there is no detail.
    const empty = oneshotFail(OneshotCode.ProviderError, 'codex', '', 'empty output');
    expect(empty.body()).toEqual({ error: 'provider_error', message: 'codex: empty output' });
    // An agent that ended: the end of its standard error.
    const tail = stderrSaid(`${'x'.repeat(400)}\nError: quota\n`);
    expect([tail.length, tail.startsWith('…'), tail.endsWith('\nError: quota')]).toEqual([300, true, true]);
  });

  test('Claude Code: the assistant message’s error kind, the result’s HTTP status, a refused rate limit', () => {
    expect(claudeFailureCode({ error: 'rate_limit' })).toBe(OneshotCode.RateLimited);
    expect(claudeFailureCode({ error: 'billing_error' })).toBe(OneshotCode.QuotaExceeded);
    expect(claudeFailureCode({ error: 'authentication_failed' })).toBe(OneshotCode.AuthRequired);
    expect(claudeFailureCode({ apiStatus: 429 })).toBe(OneshotCode.RateLimited);
    expect(claudeFailureCode({ apiStatus: 401 })).toBe(OneshotCode.AuthRequired);
    expect(claudeFailureCode({ limitRejected: true })).toBe(OneshotCode.RateLimited);
    expect(claudeFailureCode({ error: 'overloaded', apiStatus: 529 })).toBe(OneshotCode.ProviderError);
    expect(claudeFailureCode({})).toBe(OneshotCode.ProviderError);
  });

  test('Codex: codexErrorInfo, its HTTP status, and a snapshot’s depleted credits', () => {
    const e = (codexErrorInfo: unknown) => ({ message: 'm', codexErrorInfo }) as never;
    expect(codexFailureCode(e('usageLimitExceeded'))).toBe(OneshotCode.RateLimited);
    expect(codexFailureCode(e('rateLimitExceeded'))).toBe(OneshotCode.RateLimited);
    expect(codexFailureCode(e('usageLimitExceeded'), 'workspace_member_credits_depleted')).toBe(OneshotCode.QuotaExceeded);
    expect(codexFailureCode(e('unauthorized'))).toBe(OneshotCode.AuthRequired);
    expect(codexFailureCode(e({ responseStreamDisconnected: { httpStatusCode: 401 } }))).toBe(OneshotCode.AuthRequired);
    expect(codexFailureCode(e({ httpConnectionFailed: { httpStatusCode: 429 } }))).toBe(OneshotCode.RateLimited);
    expect(codexFailureCode(e('serverOverloaded'))).toBe(OneshotCode.ProviderError);
    expect(codexFailureCode(undefined)).toBe(OneshotCode.ProviderError);
    expect(codexSaid({ message: 'limit', additionalDetails: 'try at 3pm' } as never)).toBe('limit (try at 3pm)');
    expect(codexSaid(undefined)).toBe('');
  });

  test('ACP: its error’s message, and the data’s details', () => {
    expect(acpSaid(new RequestError(RpcCode.InternalError, 'Quota exceeded', { details: 'resets at 00:00 UTC' }))).toBe(
      'Quota exceeded (resets at 00:00 UTC)',
    );
    expect(acpSaid(new RequestError(RpcCode.AuthRequired, 'Authentication required'))).toBe('Authentication required');
  });
});

/** A Claude Code one-shot whose SDK yields frames. */
const claudeRun = (frames: unknown[]) =>
  runClaudeOneshot({
    argv: [process.execPath],
    spec: chatSpec('claude')!,
    userEnv: { PATH: process.env.PATH ?? '/usr/bin' },
    procs: new AgentProcesses(),
    sdk: {
      async load() {
        return {
          query() {
            return (async function* () {
              yield* frames;
            })();
          },
        } as never;
      },
    },
    system: 's',
    user: 'u',
    signal: new AbortController().signal,
  }).then(
    () => null,
    (e: unknown) => e as Fail,
  );

describe.skipIf(process.platform === 'win32')('a one-shot run’s failure', () => {
  test('Claude Code: a usage limit it names is rate_limited, with its text', async () => {
    const said = "You've hit your limit · resets 3pm (Asia/Shanghai)";
    const f = await claudeRun([
      { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour' } },
      { type: 'assistant', error: 'rate_limit', message: { model: 'claude-sonnet-4-5', content: [{ type: 'text', text: said }] } },
      { type: 'result', subtype: 'success', is_error: true, api_error_status: 429, result: said },
    ]);
    expect(f).toBeInstanceOf(Fail);
    expect(f!.body()).toEqual({ error: 'rate_limited', message: `claude: ${said}`, detail: said });
  });

  test('Claude Code: a limit it does not name stays provider_error, its text verbatim', async () => {
    const said = 'Claude AI usage limit reached|1767225600';
    const f = await claudeRun([{ type: 'result', subtype: 'success', is_error: true, result: said }]);
    expect([f?.code, f?.status, f?.detail]).toEqual(['provider_error', 502, said]);
    // An error subtype's errors are its text.
    const turns = await claudeRun([{ type: 'result', subtype: 'error_max_turns', is_error: true, errors: ['max turns reached'] }]);
    expect([turns?.code, turns?.detail, turns?.message]).toEqual(['provider_error', 'max turns reached', 'claude: max turns reached']);
    // A refused sign-in without an error result.
    const auth = await claudeRun([
      {
        type: 'assistant',
        error: 'authentication_failed',
        message: { content: [{ type: 'text', text: 'Invalid API key · Please run /login' }] },
      },
    ]);
    expect([auth?.code, auth?.detail]).toEqual(['auth_required', 'Invalid API key · Please run /login']);
  });

  test('Codex: an error it gives up on fails the turn with its kind and text', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-oneshot-fail-'));
    try {
      const home = join(dir, 'codex-home');
      mkdirSync(home);
      writeFileSync(join(home, 'auth.json'), '{"tokens":{"access_token":"dummy"}}\n', { mode: 0o600 });
      const said = "You've hit your usage limit. Try again at 3:00 PM.";
      const script = join(dir, 'fake-codex.ts');
      writeFileSync(
        script,
        `
        import { createInterface } from 'node:readline';
        const rl = createInterface({ input: process.stdin });
        const send = (m: unknown) => process.stdout.write(JSON.stringify(m) + '\\n');
        rl.on('line', (line) => {
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') send({ id: msg.id, result: { userAgent: 'codex-cli/0.172.0' } });
          else if (msg.method === 'account/read') send({ id: msg.id, result: { requiresOpenaiAuth: false } });
          else if (msg.method === 'thread/start') send({ id: msg.id, result: { thread: { id: 'thr_1' }, model: 'gpt-5-codex' } });
          else if (msg.method === 'turn/start') {
            send({ id: msg.id, result: { turn: { id: 'turn_1' } } });
            const error = { message: ${JSON.stringify(said)}, codexErrorInfo: 'usageLimitExceeded' };
            send({ method: 'error', params: { error, threadId: 'thr_1', turnId: 'turn_1', willRetry: false } });
            send({ method: 'turn/completed', params: { turn: { id: 'turn_1', status: 'failed', error } } });
          }
        });
        `,
      );
      const f = await runCodexOneshot({
        argv: [process.execPath, 'run', script],
        spec: chatSpec('codex')!,
        userEnv: { PATH: process.env.PATH ?? '/usr/bin', CODEX_HOME: home },
        procs: new AgentProcesses(),
        client: { name: 'test', version: '0.0.0' },
        system: 's',
        user: 'u',
        scratchRoot: join(dir, 'scratch'),
        logger: discard,
        signal: new AbortController().signal,
      }).then(
        () => null,
        (e: unknown) => e as Fail,
      );
      expect([f?.code, f?.status, f?.detail]).toEqual(['rate_limited', 429, said]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
