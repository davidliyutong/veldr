import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discard } from '#shared/lib/log.ts';
import { extended } from '#shared/testdata/extended.ts';
import { compareVersions, DEFAULT_SUBSCRIPTION_GATE, parseCliVersion, versionDetail } from '#features/ai/providers/subscription-runner.ts';
import { createBunSubscriptionRunner } from './ai-subscriptions.ts';

function writeExec(path: string, body: string): void {
  writeFileSync(path, body, { mode: 0o700 });
  chmodSync(path, 0o700);
}

describe('ai-subscriptions', () => {
  test('DEFAULT_SUBSCRIPTION_GATE exposes 3-tier isolation metadata and formats structured detail', () => {
    // Tier 1 (strict): Claude Code >= 2.1.0, Codex >= 0.172.0.
    // Tier 2 (ephemeral_home): Kimi Code, Grok.
    // Tier 3 (opt_in): Antigravity (agy).
    expect(DEFAULT_SUBSCRIPTION_GATE.claude).toEqual({ verified: true, isolation: 'strict', minVersion: '2.1.0' });
    expect(DEFAULT_SUBSCRIPTION_GATE.codex).toEqual({ verified: true, isolation: 'strict', minVersion: '0.172.0' });
    expect(DEFAULT_SUBSCRIPTION_GATE.kimi).toEqual({ verified: true, isolation: 'ephemeral_home' });
    expect(DEFAULT_SUBSCRIPTION_GATE.grok).toEqual({ verified: true, isolation: 'ephemeral_home' });
    expect(DEFAULT_SUBSCRIPTION_GATE.agy).toEqual({ verified: false, isolation: 'opt_in' });
    // The kinds' one-shots, and nothing else (shared/agents/kinds.ts).
    expect(Object.keys(DEFAULT_SUBSCRIPTION_GATE).sort()).toEqual(['agy', 'claude', 'codex', 'grok', 'kimi']);

    expect(parseCliVersion('2.1.42 (Claude Code)')).toBe('2.1.42');
    expect(compareVersions('2.1.0', '2.1.0')).toBe(0);
    expect(compareVersions('2.0.99', '2.1.0')).toBe(-1);
    expect(compareVersions('2.1.42', '2.1.0')).toBe(1);
    expect(versionDetail('2.0.99', '2.1.0')).toBe('detected=2.0.99 required>=2.1.0');
    expect(versionDetail(undefined, '2.1.0')).toBe('detected=unknown required>=2.1.0');
  });

  // A gate that does not name a kind leaves it unverified: never allowed,
  // whatever its kind declares.
  test('a kind the gate does not name is not verified', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ai-subs-gate-'));
    const runner = createBunSubscriptionRunner({
      nodeInstance: 'test',
      baseDir: join(dir, 'base'),
      scratchRoot: join(dir, 'scratch'),
      logger: discard,
      environ: async () => ({ PATH: '/usr/bin:/bin' }),
      gate: { claude: { verified: true, isolation: 'strict' } },
      allowOptIn: true,
    })!;
    try {
      expect(runner.verified('claude')).toBe(true);
      expect(runner.verified('grok')).toBe(false);
      expect(runner.gateReason?.('grok')).toBe('isolation_unverified');
      expect(runner.isolation?.('grok')).toBe('ephemeral_home');
      // opt_in still needs the user's opt-in, which this runner has.
      expect(runner.verified('agy')).toBe(true);
      expect(runner.verified('opencode')).toBe(false);
    } finally {
      // Closing makes the scratch directory again: it is removed after.
      await runner.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  extended('detectVersion sets quiet probe env, prefers stdout over stderr, falls back to stderr, and caches valid versions', async () => {
    if (process.platform === 'win32') return;
    const dir = mkdtempSync(join(tmpdir(), 'ai-subs-probe-'));
    const scratchRoot = join(dir, 'scratch');
    const baseDir = join(dir, 'base');
    const envLog = join(dir, 'env.log');
    const countFile = join(dir, 'count.txt');
    const claudeBin = join(dir, 'fake-claude');
    const codexBin = join(dir, 'fake-codex');
    try {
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

      const runner = createBunSubscriptionRunner({
        nodeInstance: 'test',
        baseDir,
        scratchRoot,
        logger: discard,
        environ: async () => ({ PATH: '/usr/bin:/bin' }),
        resolveBin: async (cmd) => (cmd === 'claude' ? claudeBin : cmd === 'codex' ? codexBin : undefined),
      })!;
      try {
        const first = await runner.probe(new AbortController().signal);
        const byKind = Object.fromEntries(first.map((s) => [s.kind, s]));
        expect(byKind.claude).toMatchObject({ verified: true, available: true, version: '2.1.42' });
        expect(byKind.codex).toMatchObject({ verified: true, available: true, version: '0.175.0' });

        const loggedEnv = readFileSync(envLog, 'utf8');
        expect(loggedEnv).toContain('DISABLE_AUTOUPDATER=1');
        expect(loggedEnv).toContain('CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1');

        // Second probe uses positive version cache (fake-claude runs only once).
        const second = await runner.probe(new AbortController().signal);
        expect(second.find((s) => s.kind === 'claude')?.version).toBe('2.1.42');
        expect(readFileSync(countFile, 'utf8').trim().split('\n')).toHaveLength(1);
      } finally {
        await runner.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  extended('detectVersion NEVER caches undefined after timeout, abort, non-zero exit, or spawn error', async () => {
    if (process.platform === 'win32') return;
    const dir = mkdtempSync(join(tmpdir(), 'ai-subs-nocache-'));
    const scratchRoot = join(dir, 'scratch');
    const baseDir = join(dir, 'base');
    const modeFile = join(dir, 'mode.txt');
    const fakeBin = join(dir, 'fake-claude');
    let resolveTo = join(dir, 'missing-bin');
    try {
      writeExec(
        fakeBin,
        `#!/bin/sh
mode=$(cat "${modeFile}")
case "$mode" in
  timeout)
    sleep 5
    echo "2.1.50 (Claude Code)"
    ;;
  fail)
    echo "2.1.50 (Claude Code)"
    exit 1
    ;;
  ok)
    echo "2.1.50 (Claude Code)"
    exit 0
    ;;
esac
`,
      );

      const runner = createBunSubscriptionRunner({
        nodeInstance: 'test',
        baseDir,
        scratchRoot,
        logger: discard,
        versionProbeTimeoutMs: 150,
        environ: async () => ({ PATH: '/usr/bin:/bin' }),
        resolveBin: async (cmd) => (cmd === 'claude' ? resolveTo : undefined),
      })!;
      try {
        // 1. Spawn error (binary does not exist) must not poison cache.
        const onSpawnErr = (await runner.probe(new AbortController().signal)).find((s) => s.kind === 'claude')!;
        expect(onSpawnErr).toMatchObject({
          available: false,
          reason: 'version_unsupported',
          minVersion: '2.1.0',
          detail: 'detected=unknown required>=2.1.0',
        });

        resolveTo = fakeBin;

        // 2. Non-zero exit (even with semver printed) must return unknown and NOT poison cache.
        writeFileSync(modeFile, 'fail');
        const onNonZero = (await runner.probe(new AbortController().signal)).find((s) => s.kind === 'claude')!;
        expect(onNonZero).toMatchObject({
          available: false,
          reason: 'version_unsupported',
          detail: 'detected=unknown required>=2.1.0',
        });
        expect(onNonZero.version).toBeUndefined();

        // 3. Probe timeout must NOT poison cache.
        writeFileSync(modeFile, 'timeout');
        const onTimeout = (await runner.probe(new AbortController().signal)).find((s) => s.kind === 'claude')!;
        expect(onTimeout).toMatchObject({
          available: false,
          reason: 'version_unsupported',
          detail: 'detected=unknown required>=2.1.0',
        });

        // 4. Aborted caller signal must NOT poison cache.
        const ac = new AbortController();
        ac.abort();
        const onAbort = (await runner.probe(ac.signal)).find((s) => s.kind === 'claude')!;
        expect(onAbort).toMatchObject({
          available: false,
          reason: 'version_unsupported',
          detail: 'detected=unknown required>=2.1.0',
        });

        // 5. Subsequent healthy probe immediately succeeds because none of the failures cached undefined.
        writeFileSync(modeFile, 'ok');
        const healthy = (await runner.probe(new AbortController().signal)).find((s) => s.kind === 'claude')!;
        expect(healthy).toMatchObject({ verified: true, available: true, version: '2.1.50' });
      } finally {
        await runner.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('version_unsupported includes structured detected/required Fail.detail in probe, run, and listModels', async () => {
    if (process.platform === 'win32') return;
    const dir = mkdtempSync(join(tmpdir(), 'ai-subs-detail-'));
    const scratchRoot = join(dir, 'scratch');
    const baseDir = join(dir, 'base');
    try {
      const runner = createBunSubscriptionRunner({
        nodeInstance: 'test',
        baseDir,
        scratchRoot,
        logger: discard,
        environ: async () => ({ PATH: '/usr/bin:/bin' }),
        resolveBin: async () => '/bin/true',
        probeVersion: async (kind) => (kind === 'claude' ? '2.0.99' : undefined),
      })!;
      try {
        const statuses = await runner.probe(new AbortController().signal);
        expect(statuses.find((s) => s.kind === 'claude')).toMatchObject({
          verified: false,
          available: false,
          reason: 'version_unsupported',
          version: '2.0.99',
          minVersion: '2.1.0',
          detail: 'detected=2.0.99 required>=2.1.0',
        });
        expect(statuses.find((s) => s.kind === 'codex')).toMatchObject({
          verified: false,
          available: false,
          reason: 'version_unsupported',
          minVersion: '0.172.0',
          detail: 'detected=unknown required>=0.172.0',
        });

        await expect(
          runner.run({
            kind: 'claude',
            task: 'explain',
            model: 'haiku',
            system: 's',
            user: 'u',
            maxOutputTokens: 64,
            signal: new AbortController().signal,
          }),
        ).rejects.toMatchObject({
          code: 'version_unsupported',
          status: 503,
          detail: 'detected=2.0.99 required>=2.1.0',
        });

        await expect(runner.listModels!('codex', new AbortController().signal)).rejects.toMatchObject({
          code: 'version_unsupported',
          status: 503,
          detail: 'detected=unknown required>=0.172.0',
        });
      } finally {
        await runner.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('macOS Lazy Keychain: opt_in_required blocks agy run/listModels and probe() never invokes agy', async () => {
    if (process.platform === 'win32') return;
    const dir = mkdtempSync(join(tmpdir(), 'ai-subs-optin-'));
    const scratchRoot = join(dir, 'scratch');
    const baseDir = join(dir, 'base');
    const agyProbeCalls: string[] = [];
    let optIn = false;
    try {
      const runner = createBunSubscriptionRunner({
        nodeInstance: 'test',
        baseDir,
        scratchRoot,
        logger: discard,
        allowOptIn: () => optIn,
        environ: async () => ({ PATH: '/usr/bin:/bin', HOME: dir }),
        resolveBin: async (cmd) => (cmd === 'agy' ? join(dir, 'missing-agy') : undefined),
        probeVersion: async (kind) => {
          if (kind === 'agy') agyProbeCalls.push(kind);
          return undefined;
        },
      })!;
      try {
        expect(runner.verified('agy')).toBe(false);
        expect(runner.gateReason?.('agy')).toBe('opt_in_required');
        expect(runner.isolation?.('agy')).toBe('opt_in');

        const sOff = await runner.probe(new AbortController().signal);
        expect(sOff.find((s) => s.kind === 'agy')).toMatchObject({
          isolation: 'opt_in',
          verified: false,
          available: false,
          reason: 'opt_in_required',
        });
        expect(agyProbeCalls).toEqual([]);

        await expect(
          runner.run({
            kind: 'agy',
            task: 'explain',
            model: '',
            system: 's',
            user: 'u',
            maxOutputTokens: 64,
            signal: new AbortController().signal,
          }),
        ).rejects.toMatchObject({ code: 'opt_in_required', status: 503 });
        await expect(runner.listModels!('agy', new AbortController().signal)).rejects.toMatchObject({
          code: 'opt_in_required',
          status: 503,
        });

        optIn = true;
        expect(runner.verified('agy')).toBe(true);
        expect(runner.gateReason?.('agy')).toBeUndefined();
        const sOn = await runner.probe(new AbortController().signal);
        expect(sOn.find((s) => s.kind === 'agy')).toMatchObject({ isolation: 'opt_in', verified: true, available: true });
        expect(agyProbeCalls).toEqual([]);
      } finally {
        await runner.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  extended(
    'macOS Lazy Keychain: probe() NEVER spawns agy whether opt-in is false or true, and opt-in enables agy run + listModels + warm pool cleanup',
    async () => {
      if (process.platform === 'win32') return;
      const dir = mkdtempSync(join(tmpdir(), 'ai-subs-lazy-'));
      const scratchRoot = join(dir, 'scratch');
      const baseDir = join(dir, 'base');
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

      try {
        let optIn = false;
        const runner = createBunSubscriptionRunner({
          nodeInstance: 'test',
          baseDir,
          scratchRoot,
          logger: discard,
          allowOptIn: () => optIn,
          environ: async () => ({
            PATH: '/usr/bin:/bin',
            HOME: dir,
            KIMI_CODE_HOME: kimiHome,
            GROK_HOME: grokHome,
          }),
          resolveBin: async (cmd) => (cmd === 'agy' ? agyBin : cmd === 'kimi' ? kimiBin : cmd === 'grok' ? grokBin : undefined),
        })!;

        try {
          // 1. With opt-in OFF: agy reports opt_in_required and is NEVER spawned.
          expect(runner.verified('agy')).toBe(false);
          expect(runner.gateReason?.('agy')).toBe('opt_in_required');
          expect(runner.isolation?.('agy')).toBe('opt_in');
          expect(runner.isolation?.('kimi')).toBe('ephemeral_home');
          expect(runner.isolation?.('grok')).toBe('ephemeral_home');

          const sOff = await runner.probe(new AbortController().signal);
          const byOff = Object.fromEntries(sOff.map((s) => [s.kind, s]));
          expect(byOff.agy).toMatchObject({ isolation: 'opt_in', verified: false, available: false, reason: 'opt_in_required' });
          expect(byOff.kimi).toMatchObject({ isolation: 'ephemeral_home', verified: true, available: true });
          expect(byOff.grok).toMatchObject({ isolation: 'ephemeral_home', verified: true, available: true });
          expect(existsSync(agySpawnLog)).toBe(false);

          await expect(
            runner.run({
              kind: 'agy',
              task: 'explain',
              model: '',
              system: 's',
              user: 'u',
              maxOutputTokens: 64,
              signal: new AbortController().signal,
            }),
          ).rejects.toMatchObject({ code: 'opt_in_required', status: 503 });
          await expect(runner.listModels!('agy', new AbortController().signal)).rejects.toMatchObject({
            code: 'opt_in_required',
            status: 503,
          });
          expect(existsSync(agySpawnLog)).toBe(false);

          // 2. Kimi & Grok listModels and consecutive warm-pooled runs work out of the box.
          expect(await runner.listModels!('kimi', new AbortController().signal)).toEqual([{ id: 'kimi-default', name: 'kimi Default' }]);
          expect(await runner.listModels!('grok', new AbortController().signal)).toEqual([{ id: 'grok-default', name: 'grok Default' }]);
          const k1 = await runner.run({
            kind: 'kimi',
            task: 'translate',
            model: '',
            system: 's',
            user: 'u1',
            maxOutputTokens: 64,
            signal: new AbortController().signal,
          });
          const k2 = await runner.run({
            kind: 'kimi',
            task: 'polish',
            model: '',
            system: 's',
            user: 'u2',
            maxOutputTokens: 64,
            signal: new AbortController().signal,
          });
          expect(k1.model).toBe('kimi-default');
          expect(k1.text).toBe(k2.text); // Warm pool reused same PID across consecutive calls!

          // 3. With opt-in ON: probe() STILL NEVER spawns agy (macOS Lazy Keychain invariant!).
          optIn = true;
          expect(runner.verified('agy')).toBe(true);
          expect(runner.gateReason?.('agy')).toBeUndefined();
          const sOn = await runner.probe(new AbortController().signal);
          expect(sOn.find((s) => s.kind === 'agy')).toMatchObject({ isolation: 'opt_in', verified: true, available: true });
          expect(existsSync(agySpawnLog)).toBe(false);

          // 4. Explicit listModels() & run() invoke agy lazily and reuse warm pool until evictWarm/close.
          expect(await runner.listModels!('agy', new AbortController().signal)).toEqual([{ id: 'agy-default', name: 'agy Default' }]);
          expect(existsSync(agySpawnLog)).toBe(true);
          const a1 = await runner.run({
            kind: 'agy',
            task: 'explain',
            model: '',
            system: 's',
            user: 'hi',
            maxOutputTokens: 64,
            signal: new AbortController().signal,
          });
          expect(a1.model).toBe('agy-default');
          expect(a1.text).toMatch(/^agy:pid=\d+$/);

          // Evicting warm worker + disabling opt-in immediately blocks agy again.
          await runner.evictWarm?.('agy');
          optIn = false;
          expect(runner.verified('agy')).toBe(false);
          await expect(runner.listModels!('agy', new AbortController().signal)).rejects.toMatchObject({
            code: 'opt_in_required',
            status: 503,
          });
        } finally {
          await runner.close();
        }
        expect(readdirSync(scratchRoot)).toEqual([]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
