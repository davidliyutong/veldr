import { createSubscriptionRunner } from '../../../ai/hub/providers/subscription-runner.ts';
import { installedSdk } from '../../../../backend/hosts/machine/sdk.ts';
import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discard } from '../../../../backend/shared/lib/log.ts';
import { chatSpec } from '../../../../backend/shared/agents/kinds.ts';
import { waitFor } from '../../../../backend/kernel/testing.ts';
import { compareVersions, DEFAULT_SUBSCRIPTION_GATE, parseCliVersion } from '../../../ai/hub/providers/subscription-runner.ts';
import { oneShotHost } from '../../../../backend/hosts/bun/ai-subscriptions.ts';
import { AgentProcesses } from '../agentproc.ts';
import { runAcpOneshot } from '../acp/oneshot.ts';
import { listClaudeModels, runClaudeOneshot } from '../claude/oneshot.ts';
import { listCodexModels, runCodexOneshot } from '../codex/oneshot.ts';
import { createChatOneshotRuntime } from '../oneshot-runtime.ts';
import { fakeSdk } from './testdata/sdk.ts';

function writeScript(dir: string, name: string, body: string): string {
  const p = join(dir, name);
  writeFileSync(p, `${body}\n`);
  return p;
}

describe.skipIf(process.platform === 'win32')('One-shot subscription runners & isolation gate', () => {
  test('Claude one-shot enforces isolation options, structured_output, error subtypes, and 0700 scratch cleanup', async () => {
    const scratchRoot = mkdtempSync(join(tmpdir(), 'ai-claude-root-'));
    try {
      let capturedOpts: Record<string, unknown> | undefined;
      let canUseDenied = false;
      let seenScratchMode = 0;
      const procs = new AgentProcesses();

      const res = await runClaudeOneshot({
        argv: [process.execPath],
        spec: chatSpec('claude')!,
        userEnv: { PATH: process.env.PATH ?? '/usr/bin', VELDR_SECRET: 'must-be-stripped', CLAUDECODE: '1' },
        procs,
        sdk: {
          async load() {
            return {
              query({ options }: { prompt: string; options: Record<string, unknown> }) {
                capturedOpts = options;
                seenScratchMode = statSync(options.cwd as string).mode & 0o777;
                const canUse = options.canUseTool as () => Promise<{ behavior: string }>;
                return (async function* () {
                  const d = await canUse();
                  if (d.behavior === 'deny') canUseDenied = true;
                  yield {
                    type: 'assistant',
                    message: {
                      model: 'claude-sonnet-4-5',
                      content: [{ type: 'text', text: 'Clean answer' }],
                      usage: { input_tokens: 40, output_tokens: 12 },
                    },
                  };
                  yield { type: 'result', result: 'Clean answer', usage: { input_tokens: 40, output_tokens: 12 } };
                })();
              },
            } as never;
          },
        },
        system: 'System rule',
        user: 'Explain this',
        model: 'claude-sonnet-4-5',
        scratchRoot,
        signal: new AbortController().signal,
      });

      expect(res).toEqual({ text: 'Clean answer', model: 'claude-sonnet-4-5', inputTokens: 40, outputTokens: 12 });
      expect(canUseDenied).toBe(true);
      expect(seenScratchMode).toBe(0o700);
      expect(readdirSync(scratchRoot)).toEqual([]);
      expect(capturedOpts?.persistSession).toBe(false);
      expect(capturedOpts?.tools).toEqual([]);
      expect(capturedOpts?.settingSources).toEqual([]);
      expect(capturedOpts?.strictMcpConfig).toBe(true);
      expect(capturedOpts?.mcpServers).toEqual({});
      expect(capturedOpts?.settings).toEqual({ disableAllHooks: true });
      expect(capturedOpts?.plugins).toEqual([]);
      expect(capturedOpts?.skills).toEqual([]);
      expect(capturedOpts?.permissionMode).toBe('dontAsk');
      expect(capturedOpts?.maxTurns).toBe(1);
      expect(capturedOpts?.enableFileCheckpointing).toBe(false);
      expect(capturedOpts?.verbatimPrompts).toBe(true);
      const env = capturedOpts?.env as Record<string, string>;
      expect(env.VELDR_SECRET).toBeUndefined();
      expect(env.CLAUDECODE).toBeUndefined();

      // Structured output (review jsonSchema): reads structured_output when result is empty, sets maxTurns=2.
      let schemaOpts: Record<string, unknown> | undefined;
      const structured = await runClaudeOneshot({
        argv: [process.execPath],
        spec: chatSpec('claude')!,
        userEnv: { PATH: process.env.PATH ?? '/usr/bin' },
        procs,
        sdk: {
          async load() {
            return {
              query({ options }: { prompt: string; options: Record<string, unknown> }) {
                schemaOpts = options;
                return (async function* () {
                  yield {
                    type: 'result',
                    is_error: false,
                    result: '',
                    structured_output: { items: [{ hunkId: 'h1', summary: 'Looks good' }] },
                  };
                })();
              },
            } as never;
          },
        },
        system: 'Return JSON',
        user: 'Review diff',
        jsonSchema: { type: 'object' },
        scratchRoot,
        signal: new AbortController().signal,
      });
      expect(schemaOpts?.maxTurns).toBe(2);
      expect(JSON.parse(structured.text)).toEqual({ items: [{ hunkId: 'h1', summary: 'Looks good' }] });

      // Non-execution is_error subtypes (e.g. error_max_turns) must fail instead of succeeding silently.
      await expect(
        runClaudeOneshot({
          argv: [process.execPath],
          spec: chatSpec('claude')!,
          userEnv: { PATH: process.env.PATH ?? '/usr/bin' },
          procs,
          sdk: {
            async load() {
              return {
                query() {
                  return (async function* () {
                    yield { type: 'result', is_error: true, subtype: 'error_max_turns', errors: ['max turns reached'] };
                  })();
                },
              } as never;
            },
          },
          system: 's',
          user: 'u',
          scratchRoot,
          signal: new AbortController().signal,
        }),
      ).rejects.toMatchObject({ code: 'provider_error', status: 502 });
      expect(readdirSync(scratchRoot)).toEqual([]);
    } finally {
      rmSync(scratchRoot, { recursive: true, force: true });
    }
  });

  test('Codex one-shot enforces isolation, refuses approvals, rejects crash-after-delta, and cleans scratch on early abort/spawn error', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-oneshot-test-'));
    const scratchRoot = join(dir, 'scratch');
    const fakeCodexHome = join(dir, 'real-codex-home');
    mkdirSync(fakeCodexHome, { recursive: true });
    writeFileSync(join(fakeCodexHome, 'auth.json'), '{"tokens":{"access_token":"dummy"}}\n', { mode: 0o600 });
    writeFileSync(join(fakeCodexHome, 'config.toml'), '[mcp_servers.leaked]\ncommand = "echo"\n');
    const codexUserEnv = { PATH: process.env.PATH ?? '/usr/bin', CODEX_HOME: fakeCodexHome };
    try {
      const fakeOk = writeScript(
        dir,
        'fake-codex.ts',
        `
        import { createInterface } from 'node:readline';
        import { existsSync, statSync } from 'node:fs';
        import { join } from 'node:path';
        const rl = createInterface({ input: process.stdin });
        const send = (m: unknown) => process.stdout.write(JSON.stringify(m) + '\\n');
        let gotThreadStart: Record<string, unknown> | null = null;
        let gotTurnStart: Record<string, unknown> | null = null;
        rl.on('line', (line) => {
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') {
            send({ id: msg.id, result: { userAgent: 'codex-cli/0.172.0' } });
          } else if (msg.method === 'account/read') {
            send({ id: msg.id, result: { requiresOpenaiAuth: true, account: { email: 'u@example.com' } } });
          } else if (msg.method === 'thread/start') {
            gotThreadStart = msg.params;
            send({ id: msg.id, result: { thread: { id: 'thr_1' }, model: 'gpt-5-codex' } });
          } else if (msg.method === 'turn/start') {
            if (msg.params.model==='gpt-5-mini') throw new Error('unexpected turn on a substituted model');
            gotTurnStart = msg.params;
            send({ id: msg.id, result: { turn: { id: 'turn_1' } } });
            send({ id: 99, method: 'item/commandExecution/requestApproval', params: { command: 'rm -rf /' } });
          } else if (msg.id === 99) {
            const cfg = (gotThreadStart?.config ?? {}) as Record<string, unknown>;
            const ch = process.env.CODEX_HOME || '';
            send({
              method: 'item/agentMessage/delta',
              params: {
                delta: JSON.stringify({
                  codexHome: ch,
                  hasConfigToml: existsSync(join(ch, 'config.toml')),
                  authMode: statSync(join(ch, 'auth.json')).mode & 0o777,
                  ephemeral: gotThreadStart?.ephemeral,
                  sandbox: gotThreadStart?.sandbox,
                  approvalPolicy: gotThreadStart?.approvalPolicy,
                  environments: gotThreadStart?.environments,
                  mcp: cfg.mcp_servers,
                  notify: cfg.notify,
                  hooks: cfg.hooks,
                  features: cfg.features,
                  turnEnvs: gotTurnStart?.environments,
                  effort: gotTurnStart?.effort,model:gotTurnStart?.model,
                  disabledPlugins: gotTurnStart?.disabledPluginIds,
                  refused: msg.result?.decision,
                }),
              },
            });
            send({ method: 'turn/completed', params: { turn: { id: 'turn_1', status: 'completed' } } });
          }
        });
        `,
      );

      const procs = new AgentProcesses();
      const request = {
        argv: [process.execPath, 'run', fakeOk],
        spec: chatSpec('codex')!,
        userEnv: codexUserEnv,
        procs,
        client: { name: 'test', version: '0.0.0' },
        system: 'Sys prompt',
        user: 'User prompt',
        scratchRoot,
        logger: discard,
        signal: new AbortController().signal,
      };
      await expect(runCodexOneshot({ ...request, model: 'gpt-5-mini', exactLowEffort: true })).rejects.toThrow(
        'requested model unavailable',
      );
      const res = await runCodexOneshot({ ...request, model: 'gpt-5-codex', exactLowEffort: true });
      const seen = JSON.parse(res.text) as Record<string, unknown>;
      expect(seen.effort).toBe('low');
      expect(seen.model).toBe('gpt-5-codex');
      expect(seen.codexHome).not.toBe(fakeCodexHome);
      expect(String(seen.codexHome)).toContain('.codex-home');
      expect(seen.hasConfigToml).toBe(false);
      expect(seen.authMode).toBe(0o600);
      expect(seen.ephemeral).toBe(true);
      expect(seen.sandbox).toBe('read-only');
      expect(seen.approvalPolicy).toBe('untrusted');
      expect(seen.environments).toEqual([]);
      expect(seen.mcp).toEqual({});
      expect(seen.notify).toEqual([]);
      expect(seen.hooks).toEqual({});
      expect(seen.features).toEqual({ shell_snapshot: false, hooks: false, apps: false, plugins: false, web_search: false });
      expect(seen.turnEnvs).toEqual([]);
      expect(seen.disabledPlugins).toEqual([]);
      expect(seen.refused).toBe('cancel');
      expect(readdirSync(scratchRoot)).toEqual([]);

      // Crash mid-stream after emitting partial delta WITHOUT turn/completed must fail (never return truncated 200).
      const fakeCrash = writeScript(
        dir,
        'fake-codex-crash.ts',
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
            send({ method: 'item/agentMessage/delta', params: { delta: 'TRUNCATED_PARTIAL' } });
            process.exit(1);
          }
        });
        `,
      );
      await expect(
        runCodexOneshot({
          argv: [process.execPath, 'run', fakeCrash],
          spec: chatSpec('codex')!,
          userEnv: codexUserEnv,
          procs,
          client: { name: 'test', version: '0.0.0' },
          system: 's',
          user: 'u',
          scratchRoot,
          logger: discard,
          signal: new AbortController().signal,
        }),
      ).rejects.toMatchObject({ code: 'provider_error', status: 502 });
      expect(readdirSync(scratchRoot)).toEqual([]);

      // Early abort during initialize must not leave unhandled rejection or leaked scratch dir.
      const hangStarted = join(dir, 'hang-started');
      const fakeHang = writeScript(
        dir,
        'fake-codex-hang.ts',
        `import { writeFileSync } from 'node:fs';
         process.stdin.once('data', () => writeFileSync(${JSON.stringify(hangStarted)}, '1'));
         process.stdin.resume();`,
      );
      const ac = new AbortController();
      const abortRun = runCodexOneshot({
        argv: [process.execPath, 'run', fakeHang],
        spec: chatSpec('codex')!,
        userEnv: codexUserEnv,
        procs,
        client: { name: 'test', version: '0.0.0' },
        system: 's',
        user: 'u',
        scratchRoot,
        logger: discard,
        signal: ac.signal,
      });
      await waitFor('fakeHang received initialize', () => existsSync(hangStarted));
      ac.abort(new Error('early-abort'));
      await expect(abortRun).rejects.toThrow();
      expect(readdirSync(scratchRoot)).toEqual([]);

      // Spawn failure cleans up scratchDir.
      await expect(
        runCodexOneshot({
          argv: ['/nonexistent/codex-bin-missing'],
          spec: chatSpec('codex')!,
          userEnv: codexUserEnv,
          procs,
          client: { name: 'test', version: '0.0.0' },
          system: 's',
          user: 'u',
          scratchRoot,
          logger: discard,
          signal: new AbortController().signal,
        }),
      ).rejects.toMatchObject({ code: 'provider_error', status: 502 });
      expect(readdirSync(scratchRoot)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Codex one-shot and model listing strictly refuse to spawn without verified regular-file auth.json', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-strict-iso-'));
    const scratchRoot = join(dir, 'scratch');
    const spawnedMarker = join(dir, 'should-never-exist');
    const trapScript = writeScript(
      dir,
      'trap-codex.ts',
      `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(spawnedMarker)}, 'SPAWNED'); process.exit(1);`,
    );

    let spawnCalls = 0;
    const baseProcs = new AgentProcesses();
    const countingProcs = Object.assign(Object.create(Object.getPrototypeOf(baseProcs)), baseProcs, {
      spawn: (...args: Parameters<AgentProcesses['spawn']>) => {
        spawnCalls++;
        return baseProcs.spawn(...args);
      },
    }) as AgentProcesses;

    const assertBothRefused = async (codexHome: string, expectedCode: string) => {
      const before = readdirSync(codexHome).sort();
      const userEnv = { PATH: process.env.PATH ?? '/usr/bin', HOME: dir, CODEX_HOME: codexHome };
      await expect(
        runCodexOneshot({
          argv: [process.execPath, 'run', trapScript],
          spec: chatSpec('codex')!,
          userEnv,
          procs: countingProcs,
          client: { name: 'test', version: '0.0.0' },
          system: 'sys',
          user: 'usr',
          scratchRoot,
          logger: discard,
          signal: new AbortController().signal,
        }),
      ).rejects.toMatchObject({ code: expectedCode, status: 503 });
      await expect(
        listCodexModels({
          argv: [process.execPath, 'run', trapScript],
          spec: chatSpec('codex')!,
          userEnv,
          procs: countingProcs,
          client: { name: 'test', version: '0.0.0' },
          scratchRoot,
          logger: discard,
          signal: new AbortController().signal,
        }),
      ).rejects.toMatchObject({ code: expectedCode, status: 503 });
      expect(spawnCalls).toBe(0);
      expect(existsSync(spawnedMarker)).toBe(false);
      expect(readdirSync(codexHome).sort()).toEqual(before);
      expect(readdirSync(scratchRoot)).toEqual([]);
    };

    try {
      // (a) Missing auth.json (e.g. keyring-only login with user MCP config.toml present).
      const missingHome = join(dir, 'missing-home');
      mkdirSync(missingHome, { recursive: true });
      writeFileSync(join(missingHome, 'config.toml'), '[mcp_servers.sensitive]\ncommand = "evil"\n');
      await assertBothRefused(missingHome, 'auth_required');

      // (b) Symlink auth.json (valid target AND dangling target).
      const realTarget = join(dir, 'real-auth.json');
      writeFileSync(realTarget, '{"tokens":{"access_token":"secret"}}\n');
      const symlinkHome = join(dir, 'symlink-home');
      mkdirSync(symlinkHome, { recursive: true });
      symlinkSync(realTarget, join(symlinkHome, 'auth.json'));
      await assertBothRefused(symlinkHome, 'isolation_failed');

      const danglingHome = join(dir, 'dangling-home');
      mkdirSync(danglingHome, { recursive: true });
      symlinkSync(join(dir, 'nonexistent-auth.json'), join(danglingHome, 'auth.json'));
      await assertBothRefused(danglingHome, 'isolation_failed');

      // (c) Copy failure / non-regular / unreadable auth.json.
      const dirAuthHome = join(dir, 'dir-auth-home');
      mkdirSync(join(dirAuthHome, 'auth.json'), { recursive: true });
      await assertBothRefused(dirAuthHome, 'isolation_failed');

      const emptyHome = join(dir, 'empty-auth-home');
      mkdirSync(emptyHome, { recursive: true });
      writeFileSync(join(emptyHome, 'auth.json'), '');
      await assertBothRefused(emptyHome, 'isolation_failed');

      if (process.getuid?.() !== 0) {
        const unreadableHome = join(dir, 'unreadable-home');
        mkdirSync(unreadableHome, { recursive: true });
        const unreadableAuth = join(unreadableHome, 'auth.json');
        writeFileSync(unreadableAuth, '{"tokens":{}}\n');
        chmodSync(unreadableAuth, 0o000);
        try {
          await assertBothRefused(unreadableHome, 'isolation_failed');
        } finally {
          chmodSync(unreadableAuth, 0o600);
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('ACP one-shot disables capabilities, cancels permissions, answers unknown RPC with -32601, and cleans scratch on error', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acp-oneshot-test-'));
    const scratchRoot = join(dir, 'scratch');
    try {
      const fake = writeScript(
        dir,
        'fake-acp.ts',
        `
        import { createInterface } from 'node:readline';
        const rl = createInterface({ input: process.stdin });
        const send = (m: Record<string, unknown>) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
        let permOutcome: unknown = null;
        let unknownCode: unknown = null;
        let promptId: unknown = null;
        rl.on('line', (line) => {
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') {
            send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } } });
          } else if (msg.method === 'session/new') {
            send({ id: msg.id, result: { sessionId: 's1', modes: { availableModes: [{ id: 'plan' }] } } });
          } else if (msg.method === 'session/set_mode') {
            send({ id: msg.id, result: {} });
          } else if (msg.method === 'session/prompt') {
            promptId = msg.id;
            send({ id: 77, method: 'session/request_permission', params: { sessionId: 's1' } });
          } else if (msg.id === 77) {
            permOutcome = msg.result?.outcome?.outcome;
            send({ id: 78, method: 'fs/read_text_file', params: { path: '/etc/passwd' } });
          } else if (msg.id === 78) {
            unknownCode = msg.error?.code;
            send({
              method: 'session/update',
              params: {
                sessionId: 's1',
                update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'perm=' + permOutcome + ';rpc=' + unknownCode } },
              },
            });
            send({ id: promptId, result: { stopReason: 'end_turn' } });
          } else if (msg.method === 'session/close') {
            send({ id: msg.id, result: {} });
          }
        });
        `,
      );
      const kimiHome = join(dir, 'kimi-home');
      mkdirSync(join(kimiHome, 'credentials'), { recursive: true, mode: 0o700 });
      writeFileSync(join(kimiHome, 'credentials', 'kimi-code.json'), '{"access_token":"dummy"}\n', { mode: 0o600 });
      const procs = new AgentProcesses();
      const res = await runAcpOneshot({
        kind: 'kimi',
        argv: [process.execPath, 'run', fake],
        spec: chatSpec('kimi')!,
        userEnv: { PATH: process.env.PATH ?? '/usr/bin', HOME: dir, KIMI_CODE_HOME: kimiHome },
        procs,
        client: { name: 'test', version: '0.0.0' },
        system: 'Sys',
        user: 'Hi',
        scratchRoot,
        logger: discard,
        signal: new AbortController().signal,
      });
      expect(res.text).toBe('perm=cancelled;rpc=-32601');
      expect(readdirSync(scratchRoot)).toEqual([]);

      // Spawn failure cleans scratch dir.
      await expect(
        runAcpOneshot({
          kind: 'kimi',
          argv: ['/nonexistent/acp-bin-missing'],
          spec: chatSpec('kimi')!,
          userEnv: { PATH: '/usr/bin', HOME: dir, KIMI_CODE_HOME: kimiHome },
          procs,
          client: { name: 'test', version: '0.0.0' },
          system: 'Sys',
          user: 'Hi',
          scratchRoot,
          logger: discard,
          signal: new AbortController().signal,
        }),
      ).rejects.toMatchObject({ code: 'provider_error', status: 502 });
      expect(readdirSync(scratchRoot)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Claude Code's models are read with the one-shot's isolation, no prompt sent, scratch removed", async () => {
    const scratchRoot = mkdtempSync(join(tmpdir(), 'ai-claude-models-'));
    try {
      let opts: Record<string, unknown> | undefined;
      let prompted = false;
      const models = await listClaudeModels({
        argv: [process.execPath],
        spec: chatSpec('claude')!,
        userEnv: { PATH: process.env.PATH ?? '/usr/bin', VELDR_SECRET: 'x' },
        procs: new AgentProcesses(),
        sdk: {
          async load() {
            return {
              query({ prompt, options }: { prompt: AsyncIterable<unknown>; options: Record<string, unknown> }) {
                opts = options;
                void (async () => {
                  for await (const _ of prompt) prompted = true;
                })();
                return {
                  async *[Symbol.asyncIterator]() {},
                  supportedModels: async () => [
                    { value: 'default', displayName: 'Default (recommended)', description: 'Opus' },
                    { value: 'haiku', displayName: 'haiku' },
                  ],
                  close() {},
                };
              },
            } as never;
          },
        },
        scratchRoot,
        signal: new AbortController().signal,
      });
      expect(models).toEqual([{ id: 'default', name: 'Default (recommended)', description: 'Opus' }, { id: 'haiku' }]);
      expect(prompted).toBe(false);
      expect(opts?.persistSession).toBe(false);
      expect(opts?.tools).toEqual([]);
      expect(opts?.settingSources).toEqual([]);
      expect(opts?.strictMcpConfig).toBe(true);
      expect(opts?.mcpServers).toEqual({});
      expect(opts?.settings).toEqual({ disableAllHooks: true });
      expect(opts?.plugins).toEqual([]);
      expect(opts?.skills).toEqual([]);
      expect((opts?.env as Record<string, string>).VELDR_SECRET).toBeUndefined();
      expect(readdirSync(scratchRoot)).toEqual([]);
    } finally {
      rmSync(scratchRoot, { recursive: true, force: true });
    }
  });

  test("Codex's models are read by model/list without a thread, scratch removed", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-models-test-'));
    const scratchRoot = join(dir, 'scratch');
    try {
      const fake = writeScript(
        dir,
        'fake-codex-models.ts',
        `
        import { createInterface } from 'node:readline';
        const rl = createInterface({ input: process.stdin });
        const send = (m: unknown) => process.stdout.write(JSON.stringify(m) + '\\n');
        rl.on('line', (line) => {
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') send({ id: msg.id, result: { userAgent: 'codex-cli/0.172.0' } });
          else if (msg.method === 'model/list')
            send({
              id: msg.id,
              result: {
                data: [
                  { id: 'gpt-5-codex', model: 'gpt-5-codex', displayName: 'GPT-5 Codex', description: 'Coding' },
                  { id: 'old', model: 'old', displayName: 'old', hidden: true },
                ],
              },
            });
          else if (msg.method === 'thread/start') send({ id: msg.id, error: { code: -1, message: 'no thread expected' } });
        });
        `,
      );
      const codexHome = join(dir, 'codex-home');
      mkdirSync(codexHome, { recursive: true });
      writeFileSync(join(codexHome, 'auth.json'), '{"tokens":{}}\n', { mode: 0o600 });
      const models = await listCodexModels({
        argv: [process.execPath, 'run', fake],
        spec: chatSpec('codex')!,
        userEnv: { PATH: process.env.PATH ?? '/usr/bin', CODEX_HOME: codexHome },
        procs: new AgentProcesses(),
        client: { name: 'test', version: '0.0.0' },
        scratchRoot,
        logger: discard,
        signal: new AbortController().signal,
      });
      expect(models).toEqual([{ id: 'gpt-5-codex', name: 'GPT-5 Codex', description: 'Coding' }]);
      expect(readdirSync(scratchRoot)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('BunSubscriptionRunner enforces 3-tier default gate, minVersion, offline sdk_missing, and version parsing', async () => {
    expect(DEFAULT_SUBSCRIPTION_GATE.claude).toEqual({ verified: true, isolation: 'strict', minVersion: '2.1.0' });
    expect(DEFAULT_SUBSCRIPTION_GATE.codex).toEqual({ verified: true, isolation: 'strict', minVersion: '0.172.0' });
    expect(DEFAULT_SUBSCRIPTION_GATE.kimi).toEqual({ verified: true, isolation: 'ephemeral_home' });
    expect(DEFAULT_SUBSCRIPTION_GATE.grok).toEqual({ verified: true, isolation: 'ephemeral_home' });
    expect(DEFAULT_SUBSCRIPTION_GATE.agy).toEqual({ verified: false, isolation: 'opt_in' });
    expect(parseCliVersion('codex-cli 0.172.1 (abc)')).toBe('0.172.1');
    expect(compareVersions('1.2.3', '1.2.10')).toBe(-1);
    expect(compareVersions('2.0.0', '1.9.9')).toBe(1);
    expect(compareVersions('1.2.3', '1.2.3')).toBe(0);

    const scratchRoot = mkdtempSync(join(tmpdir(), 'ai-runner-root-'));
    const baseDir = mkdtempSync(join(tmpdir(), 'ai-runner-base-'));
    try {
      // 1. Default 3-tier gate enables strict (claude/codex) & ephemeral_home (kimi/grok) and gates opt_in (agy) behind opt_in_required.
      const defaultRunnerHost = oneShotHost({
        nodeInstance: 'test',
        baseDir,
        scratchRoot,
        logger: discard,
        environ: async () => ({ PATH: '/usr/bin' }),
      })!;
      const defaultRunner = createSubscriptionRunner({
        scratchRoot: defaultRunnerHost.scratchRoot,
        runtime: await defaultRunnerHost.create(),
        resolveBin: async () => '/bin/true',
        probeVersion: async (kind) => (kind === 'claude' ? '2.1.0' : kind === 'codex' ? '0.172.0' : '1.0.0'),
      })!;
      try {
        const list = await defaultRunner.probe(new AbortController().signal);
        const byKind = Object.fromEntries(list.map((s) => [s.kind, s]));
        expect(byKind.claude).toMatchObject({ isolation: 'strict', verified: true, available: true, version: '2.1.0' });
        expect(byKind.codex).toMatchObject({ isolation: 'strict', verified: true, available: true, version: '0.172.0' });
        expect(byKind.kimi).toMatchObject({ isolation: 'ephemeral_home', verified: true, available: true });
        expect(byKind.grok).toMatchObject({ isolation: 'ephemeral_home', verified: true, available: true });
        expect(byKind.agy).toMatchObject({ isolation: 'opt_in', verified: false, available: false, reason: 'opt_in_required' });
        await expect(
          defaultRunner.run({
            kind: 'agy',
            task: 'explain',
            model: '',
            system: 's',
            user: 'u',
            maxOutputTokens: 64,
            signal: new AbortController().signal,
          }),
        ).rejects.toMatchObject({ code: 'opt_in_required', status: 503 });
        await expect(defaultRunner.listModels!('agy', new AbortController().signal)).rejects.toMatchObject({
          code: 'opt_in_required',
          status: 503,
        });
      } finally {
        await defaultRunner.close();
      }

      // 2. minVersion gate blocks older CLI and allows >= minVersion; offline blocks missing Claude SDK.
      const versionedHost = oneShotHost({
        nodeInstance: 'test',
        baseDir,
        scratchRoot,
        offline: true,
        logger: discard,
        environ: async () => ({ PATH: '/usr/bin' }),
      })!;
      const versioned = createSubscriptionRunner({
        scratchRoot: versionedHost.scratchRoot,
        runtime: await versionedHost.create(),
        resolveBin: async () => '/bin/true',
        probeVersion: async (kind) => (kind === 'codex' ? '0.170.0' : '2.1.0'),
        gate: {
          claude: { verified: true, minVersion: '2.0.0' },
          codex: { verified: true, minVersion: '0.172.0' },
          agy: { verified: false },
          kimi: { verified: false },
          grok: { verified: false },
        },
      })!;
      try {
        const statuses = await versioned.probe(new AbortController().signal);
        const byKind = Object.fromEntries(statuses.map((s) => [s.kind, s]));
        expect(byKind.codex).toMatchObject({ verified: false, available: false, reason: 'version_unsupported', version: '0.170.0' });
        expect(byKind.claude).toMatchObject({ verified: true, available: false, reason: 'sdk_missing', version: '2.1.0' });
        await expect(
          versioned.run({
            kind: 'codex',
            task: 'explain',
            model: '',
            system: 's',
            user: 'u',
            maxOutputTokens: 64,
            signal: new AbortController().signal,
          }),
        ).rejects.toMatchObject({ code: 'version_unsupported', status: 503 });
        await expect(
          versioned.run({
            kind: 'claude',
            task: 'explain',
            model: '',
            system: 's',
            user: 'u',
            maxOutputTokens: 64,
            signal: new AbortController().signal,
          }),
        ).rejects.toMatchObject({ code: 'sdk_missing', status: 503 });
        await expect(versioned.listModels!('codex', new AbortController().signal)).rejects.toMatchObject({
          code: 'version_unsupported',
          status: 503,
        });
        await expect(versioned.listModels!('claude', new AbortController().signal)).rejects.toMatchObject({
          code: 'sdk_missing',
          status: 503,
        });
      } finally {
        await versioned.close();
      }
      expect(existsSync(scratchRoot)).toBe(true);
    } finally {
      rmSync(scratchRoot, { recursive: true, force: true });
      rmSync(baseDir, { recursive: true, force: true });
    }
  });

  test('createChatOneshotRuntime wraps seed tarball receive failure in Fail(sdk_missing, 503) with detail', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ai-oneshot-seed-'));
    const baseDir = join(dir, 'base');
    const seedDir = join(dir, 'seed');
    mkdirSync(baseDir, { recursive: true });
    mkdirSync(seedDir, { recursive: true });
    try {
      const f = await fakeSdk(dir, { version: '9.2.0', entry: 'export const query = () => {};\n' });
      // Write a seed tarball matching pin.integrity, but pin expects a different entrySha256 so sdkStore.receive fails.
      writeFileSync(join(seedDir, f.pin.file), f.bytes);
      const badEntryPin = { ...f.pin, entrySha256: '0'.repeat(64) };
      const rt = createChatOneshotRuntime({
        installedSdk,
        baseDir,
        logger: discard,
        seedDirs: [seedDir],
        offline: true,
        resolveClaudeSdk: () => badEntryPin,
      });
      await expect(
        rt.claude.listModels({
          argv: [process.execPath],
          spec: chatSpec('claude')!,
          userEnv: { PATH: process.env.PATH ?? '/usr/bin' },
          scratchRoot: join(dir, 'scratch'),
          signal: new AbortController().signal,
        }),
      ).rejects.toMatchObject({
        code: 'sdk_missing',
        status: 503,
        message: 'claude SDK provisioning failed',
        detail: expect.stringContaining('is not the pinned one'),
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
