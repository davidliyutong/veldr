import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { join } from 'node:path';
import { discard } from '#shared/lib/log.ts';
import { extended } from '#shared/testdata/extended.ts';
import { oneShotHost, type BunSubscriptionOptions } from './ai-subscriptions.ts';
import { createSubscriptionRunner, type SubscriptionRunnerOptions } from '../../../plugins/ai/hub/providers/subscription-runner.ts';

function writeExec(path: string, body: string): void {
  writeFileSync(path, body, { mode: 0o700 });
  chmodSync(path, 0o700);
}

test.skipIf(process.platform !== 'win32')('the Bun host offers no subscription runner on Windows', () => {
  expect(oneShotHost({ nodeInstance: 'test', logger: discard })).toBeUndefined();
});

async function fixture(home: string, options: Partial<BunSubscriptionOptions & SubscriptionRunnerOptions>) {
  const scratchRoot = join(home, 'scratch');
  const host = oneShotHost({
    nodeInstance: 'test',
    baseDir: join(home, 'base'),
    scratchRoot,
    logger: discard,
    environ: async () => ({ HOME: home, PATH: '/usr/bin:/bin' }),
    ...options,
  })!;
  const runner = createSubscriptionRunner({
    resolveBin: async () => undefined,
    ...options,
    scratchRoot: host.scratchRoot,
    runtime: await host.create(),
  });
  const signal = new AbortController().signal;
  const probe = async (abort = signal) => Object.fromEntries((await runner.probe(abort)).map((row) => [row.kind, row] as const));
  const list = (kind: string) => runner.listModels!(kind, signal);
  const run = (kind: string, task: Parameters<typeof runner.run>[0]['task'] = 'explain', user = 'u') =>
    runner.run({ kind, task, model: kind === 'claude' ? 'haiku' : '', system: 's', user, maxOutputTokens: 64, signal });
  return { runner, scratchRoot, probe, list, run };
}

describe.skipIf(process.platform === 'win32')('ai-subscriptions', () => {
  test('the host passes the isolation gate and live opt-in to probes and explicit commands', async () => {
    const home = tempDir('ai-subs-gate-');
    let optIn = false;
    const probes: string[] = [];
    const { runner, probe, list, run } = await fixture(home, {
      gate: { claude: { verified: true, isolation: 'strict' } },
      allowOptIn: () => optIn,
      resolveBin: async (cmd) => (cmd === 'agy' ? join(home, 'missing-agy') : undefined),
      probeVersion: async (kind) => {
        probes.push(kind);
        return undefined;
      },
    });
    try {
      expect(runner.verified('claude')).toBe(true);
      expect(runner.verified('grok')).toBe(false);
      expect(runner.gateReason?.('grok')).toBe('isolation_unverified');
      expect(runner.isolation?.('grok')).toBe('ephemeral_home');
      expect(runner.gateReason?.('agy')).toBe('opt_in_required');
      expect((await probe()).agy).toMatchObject({ isolation: 'opt_in', verified: false, available: false, reason: 'opt_in_required' });
      const blocked = { code: 'opt_in_required', status: 503 };
      await expect(run('agy')).rejects.toMatchObject(blocked);
      await expect(list('agy')).rejects.toMatchObject(blocked);
      optIn = true;
      expect(runner.verified('agy')).toBe(true);
      expect(runner.gateReason?.('agy')).toBeUndefined();
      expect(runner.verified('opencode')).toBe(false);
      expect((await probe()).agy).toMatchObject({ isolation: 'opt_in', verified: true, available: true });
      expect(probes).toEqual([]);
    } finally {
      await runner.close();
    }
  });

  extended('a quiet probe prefers stdout, accepts stderr alone and caches successful versions', async () => {
    const dir = tempDir('ai-subs-probe-');
    const envLog = join(dir, 'env.log');
    const countFile = join(dir, 'count.txt');
    const claudeBin = join(dir, 'fake-claude');
    const codexBin = join(dir, 'fake-codex');
    // Stderr prints a bogus older version before stdout prints the real CLI version.
    writeExec(
      claudeBin,
      `#!/bin/sh
echo "x" >> "${countFile}"
printf "DISABLE_AUTOUPDATER=%s\\nCLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=%s\\n" "$DISABLE_AUTOUPDATER" "$CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC" > "${envLog}"
echo "node v18.0.0 deprecation warning" >&2
echo "2.1.42 (Claude Code)"
exit 0
`,
    );
    // Empty stdout: falls back to stderr.
    writeExec(
      codexBin,
      `#!/bin/sh
echo "codex-cli 0.175.0" >&2
exit 0
`,
    );

    const { runner, probe } = await fixture(dir, {
      resolveBin: async (cmd) => (cmd === 'claude' ? claudeBin : cmd === 'codex' ? codexBin : undefined),
    });
    try {
      const byKind = await probe();
      expect(byKind.claude).toMatchObject({ verified: true, available: true, version: '2.1.42' });
      expect(byKind.codex).toMatchObject({ verified: true, available: true, version: '0.175.0' });
      const loggedEnv = readFileSync(envLog, 'utf8');
      expect(loggedEnv).toContain('DISABLE_AUTOUPDATER=1');
      expect(loggedEnv).toContain('CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1');
      expect((await probe()).claude.version).toBe('2.1.42');
      expect(readFileSync(countFile, 'utf8').trim().split('\n')).toHaveLength(1);
    } finally {
      await runner.close();
    }
  });

  extended('a missing, failed, timed out or aborted probe never poisons the same binary’s cache', async () => {
    const home = tempDir('ai-subs-nocache-');
    const bin = join(home, 'fake-claude');
    const { runner, probe } = await fixture(home, {
      versionProbeTimeoutMs: 400,
      resolveBin: async (cmd) => (cmd === 'claude' ? bin : undefined),
    });
    const unknown = async (signal?: AbortSignal) => {
      const { claude } = await probe(signal);
      expect(claude).toMatchObject({
        available: false,
        reason: 'version_unsupported',
        minVersion: '2.1.0',
        detail: 'detected=unknown required>=2.1.0',
      });
      expect(claude.version).toBeUndefined();
    };
    try {
      await unknown();
      const version = '#!/bin/sh\necho "2.1.50 (Claude Code)"\n';
      writeExec(bin, version + 'exit 1\n');
      await unknown();
      writeExec(bin, version + 'exec sleep 60\n');
      await unknown();
      writeExec(bin, version);
      await unknown(AbortSignal.abort());
      expect((await probe()).claude).toMatchObject({ verified: true, available: true, version: '2.1.50' });
    } finally {
      await runner.close();
    }
  });

  test('probe, run and listModels report the detected and required versions', async () => {
    const { runner, probe, run, list } = await fixture(tempDir('ai-subs-detail-'), {
      resolveBin: async () => '/bin/true',
      probeVersion: async (kind) => (kind === 'claude' ? '2.0.99' : undefined),
    });
    try {
      const statuses = await probe();
      const reason = 'version_unsupported';
      const claude = 'detected=2.0.99 required>=2.1.0';
      const codex = 'detected=unknown required>=0.172.0';
      expect(statuses.claude).toMatchObject({
        verified: false,
        available: false,
        reason,
        version: '2.0.99',
        minVersion: '2.1.0',
        detail: claude,
      });
      expect(statuses.codex).toMatchObject({ verified: false, available: false, reason, minVersion: '0.172.0', detail: codex });
      await expect(run('claude')).rejects.toMatchObject({ code: reason, status: 503, detail: claude });
      await expect(list('codex')).rejects.toMatchObject({ code: reason, status: 503, detail: codex });
    } finally {
      await runner.close();
    }
  });

  extended('only explicit opted-in calls launch agy, while isolated ACP calls reuse a warm process and clean up', async () => {
    const dir = tempDir('ai-subs-lazy-');
    const agySpawnLog = join(dir, 'agy-spawns.log');
    const kimiHome = join(dir, 'kimi-home');
    const grokHome = join(dir, 'grok-home');
    mkdirSync(join(kimiHome, 'credentials'), { recursive: true, mode: 0o700 });
    writeFileSync(join(kimiHome, 'credentials', 'kimi-code.json'), '{"access_token":"k-tok"}\n', { mode: 0o600 });
    mkdirSync(grokHome, { recursive: true, mode: 0o700 });
    writeFileSync(join(grokHome, 'auth.json'), '{"https://auth.x.ai::cli":{"key":"g-tok"}}\n', { mode: 0o600 });

    const acpStub = join(dir, 'fake-acp-cli.ts');
    writeFileSync(
      acpStub,
      `
      import { appendFileSync } from 'node:fs';
      import { createInterface } from 'node:readline';
      const label = process.env.FAKE_ACP_LABEL || 'unknown';
      const logFile = process.env.FAKE_ACP_LOG;
      if (logFile) appendFileSync(logFile, label + ':' + process.argv.slice(2).join(' ') + '\\n');
      const rl = createInterface({ input: process.stdin });
      const send = (m: Record<string, unknown>) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
      let seq = 0;
      rl.on('line', (line) => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } } });
        } else if (msg.method === 'session/new') {
          const sid = label + '-s' + (++seq);
          send({
            id: msg.id,
            result: {
              sessionId: sid,
              configOptions: [
                {
                  type: 'select',
                  id: 'model',
                  name: 'Model',
                  category: 'model',
                  currentValue: label + '-default',
                  options: [{ value: label + '-default', name: label + ' Default' }],
                },
              ],
            },
          });
        } else if (msg.method === 'session/prompt') {
          const sid = String(msg.params?.sessionId ?? '');
          send({
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: label + ':pid=' + process.pid } } },
          });
          send({ id: msg.id, result: { stopReason: 'end_turn' } });
        } else if (msg.method === 'session/close') {
          send({ id: msg.id, result: {} });
        }
      });
      `,
    );

    const makeBin = (name: string, logPath?: string) => {
      const p = join(dir, `bin-${name}`);
      writeExec(
        p,
        `#!/bin/sh
FAKE_ACP_LABEL="${name}" ${logPath ? `FAKE_ACP_LOG="${logPath}"` : ''} exec "${process.execPath}" run "${acpStub}" "$@"
`,
      );
      return p;
    };
    const agyBin = makeBin('agy', agySpawnLog);
    const kimiBin = makeBin('kimi');
    const grokBin = makeBin('grok');

    let optIn = false;
    const { runner, scratchRoot, probe, list, run } = await fixture(dir, {
      allowOptIn: () => optIn,
      environ: async () => ({ PATH: '/usr/bin:/bin', HOME: dir, KIMI_CODE_HOME: kimiHome, GROK_HOME: grokHome }),
      resolveBin: async (cmd) => (cmd === 'agy' ? agyBin : cmd === 'kimi' ? kimiBin : cmd === 'grok' ? grokBin : undefined),
    });
    try {
      const off = await probe();
      expect(off.agy.reason).toBe('opt_in_required');
      const denied = { code: 'opt_in_required', status: 503 };
      await expect(run('agy')).rejects.toMatchObject(denied);
      await expect(list('agy')).rejects.toMatchObject(denied);
      expect(existsSync(agySpawnLog)).toBe(false);
      for (const kind of ['kimi', 'grok']) {
        expect(off[kind]).toMatchObject({ isolation: 'ephemeral_home', verified: true, available: true });
        expect(await list(kind)).toEqual([{ id: `${kind}-default`, name: `${kind} Default` }]);
      }
      const first = await run('kimi', 'translate', 'u1');
      expect(first.model).toBe('kimi-default');
      expect(first.text).toMatch(/^kimi:pid=\d+$/);
      expect((await run('kimi', 'polish', 'u2')).text).toBe(first.text);

      optIn = true;
      expect((await probe()).agy.available).toBe(true);
      expect(existsSync(agySpawnLog)).toBe(false);
      expect(await list('agy')).toEqual([{ id: 'agy-default', name: 'agy Default' }]);
      expect(existsSync(agySpawnLog)).toBe(true);
      const answer = await run('agy');
      expect(answer.model).toBe('agy-default');
      expect(answer.text).toMatch(/^agy:pid=\d+$/);
      await runner.evictWarm?.('agy');
      optIn = false;
      expect(runner.verified('agy')).toBe(false);
      await expect(list('agy')).rejects.toMatchObject(denied);
    } finally {
      await runner.close();
    }
    expect(readdirSync(scratchRoot)).toEqual([]);
  });
});

const piBin = process.env.PI_TEST_BIN;
if (piBin && process.platform !== 'win32')
  extended(
    'Pi subscriptions pass the installed CLI version probe, list and execute without the user configuration',
    async () => {
      const { localModel } = await import('../../../plugins/chat/machine/__tests__/pi/testdata/model.ts');
      const { realpathSync, symlinkSync } = await import('node:fs');
      const home = realpathSync(tempDir('pi-sub-'));
      const dir = join(home, '.pi', 'agent');
      const model = localModel(dir);
      const command = join(home, 'pi');
      const { runner, scratchRoot } = await fixture(home, {
        environ: async () => ({ HOME: home, PATH: process.env.PATH!, NODE_OPTIONS: '--not-allowed' }),
        resolveBin: async (bin) => (bin === 'pi' ? command : undefined),
      });
      try {
        const signal = AbortSignal.timeout(25000);
        symlinkSync(realpathSync(piBin), join(home, 'real-pi'));
        writeExec(
          command,
          [
            '#!/bin/sh',
            'set -eu',
            'dir=$(dirname "$0")',
            'if [ "$1" != "--version" ]; then',
            '  test ! -e "$PI_CODING_AGENT_DIR/models.json"',
            '  cp "$dir/.pi/agent/models.json" "$PI_CODING_AGENT_DIR/models.json"',
            'fi',
            'exec "$dir/real-pi" "$@"',
          ].join('\n'),
        );
        const status = (await runner.probe(signal)).find((v) => v.kind === 'pi');
        expect(status).toMatchObject({ available: true, verified: true, isolation: 'strict' });
        expect(await runner.listModels!('pi', signal)).toEqual([{ id: 'fixture/echo' }]);
        const req = {
          task: 'explain' as const,
          kind: 'pi',
          model: 'fixture/echo',
          system: 'system instruction',
          user: 'input',
          maxOutputTokens: 128,
          signal,
        };
        expect(await runner.run(req)).toMatchObject({ text: 'synthetic reply', model: 'fixture/echo' });
        runner.setGate!(() => ({ pi: { verified: false } }));
        await expect(runner.run(req)).rejects.toMatchObject({ code: 'isolation_unverified' });
        expect(model.requests).toHaveLength(1);
        expect(readdirSync(scratchRoot).filter((p) => p.startsWith('ai-pi-'))).toEqual([]);
      } finally {
        await runner.close();
        await model.close();
      }
    },
    35000,
  );
