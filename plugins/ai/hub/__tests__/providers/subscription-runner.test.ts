import { running, testHub, testMachines } from '../../../../../backend/kernel/testing.ts';
import { builtins } from '../../../../../backend/hosts/common/source-fixtures.ts';
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from '../../../../../backend/shared/testdata/tempdir.ts';
import type { SubscriptionExecutionRuntime, SubscriptionProcess } from '../../../shared/providers/subscription.ts';
import {
  compareVersions,
  createSubscriptionRunner,
  DEFAULT_SUBSCRIPTION_GATE,
  parseCliVersion,
  sweepStaleScratch,
  versionDetail,
} from '../../providers/subscription-runner.ts';

interface FakeProcSpec {
  stdout?: string | Uint8Array;
  stderr?: string;
  exitCode?: number;
  /** Keep process running until SIGKILL or stop() is called. */
  hang?: boolean;
}

function makeFakeProcess(spec: FakeProcSpec = {}): { proc: SubscriptionProcess; signals: NodeJS.Signals[]; stopped: boolean } {
  const signals: NodeJS.Signals[] = [];
  let gone = !spec.hang;
  let statusStr = gone ? `exit status ${spec.exitCode ?? 0}` : '';
  let resolveExited!: () => void;
  const exited = gone ? Promise.resolve() : new Promise<void>((r) => (resolveExited = r));

  const bytes =
    spec.stdout instanceof Uint8Array
      ? spec.stdout
      : typeof spec.stdout === 'string' && spec.stdout.length > 0
        ? new TextEncoder().encode(spec.stdout)
        : undefined;

  let streamClosed = false;
  let closeStream: (() => void) | undefined;
  const stdout = new ReadableStream<Uint8Array>({
    start(ctrl) {
      if (bytes) ctrl.enqueue(bytes);
      if (!spec.hang) {
        streamClosed = true;
        ctrl.close();
      } else {
        closeStream = () => {
          if (!streamClosed) {
            streamClosed = true;
            try {
              ctrl.close();
            } catch {
              // already closed/cancelled
            }
          }
        };
      }
    },
    cancel() {
      streamClosed = true;
    },
  });

  const rec = {
    signals,
    stopped: false,
    proc: {
      stdout,
      exited,
      get gone() {
        return gone;
      },
      closeInput() {},
      signal(sig: NodeJS.Signals) {
        signals.push(sig);
        if (spec.hang && !gone) {
          gone = true;
          statusStr = `signal: ${sig}`;
          closeStream?.();
          resolveExited();
        }
      },
      async stop() {
        rec.stopped = true;
        if (!gone) {
          gone = true;
          statusStr = 'signal: SIGKILL';
          closeStream?.();
          resolveExited();
        }
      },
      status() {
        return statusStr;
      },
      stderr() {
        return spec.stderr ?? '';
      },
    } satisfies SubscriptionProcess,
  };
  return rec;
}

interface FakeRuntimeControls {
  runtime: SubscriptionExecutionRuntime;
  spawns: Array<{ argv: string[]; cwd: string; env: Record<string, string> }>;
  calls: {
    claudeList: unknown[];
    claudeRun: unknown[];
    codexList: unknown[];
    codexRun: unknown[];
    acpList: unknown[];
    acpRun: unknown[];
    evictWarm: Array<string | undefined>;
    closeWarm: number;
    drainProcesses: Array<number | undefined>;
  };
}

function makeFakeRuntime(
  overrides: {
    userEnv?: Record<string, string> | (() => Promise<Record<string, string>>);
    bins?: Record<string, string | undefined>;
    sdkCanProvision?: boolean | (() => Promise<boolean>);
    onSpawn?: (argv: string[], opts: { cwd: string; env: Record<string, string> }) => Promise<SubscriptionProcess> | SubscriptionProcess;
    onClaudeRun?: (
      req: Parameters<SubscriptionExecutionRuntime['claude']['run']>[0],
    ) => ReturnType<SubscriptionExecutionRuntime['claude']['run']>;
    onCodexRun?: (
      req: Parameters<SubscriptionExecutionRuntime['codex']['run']>[0],
    ) => ReturnType<SubscriptionExecutionRuntime['codex']['run']>;
    onAcpRun?: (req: Parameters<SubscriptionExecutionRuntime['acp']['run']>[0]) => ReturnType<SubscriptionExecutionRuntime['acp']['run']>;
  } = {},
): FakeRuntimeControls {
  const spawns: Array<{ argv: string[]; cwd: string; env: Record<string, string> }> = [];
  const calls: FakeRuntimeControls['calls'] = {
    claudeList: [],
    claudeRun: [],
    codexList: [],
    codexRun: [],
    acpList: [],
    acpRun: [],
    evictWarm: [],
    closeWarm: 0,
    drainProcesses: [],
  };
  const bins = overrides.bins ?? {
    claude: '/fake/bin/claude',
    codex: '/fake/bin/codex',
    kimi: '/fake/bin/kimi',
    grok: '/fake/bin/grok',
    agy: '/fake/bin/agy',
  };

  const runtime: SubscriptionExecutionRuntime = {
    async getUserEnv() {
      if (typeof overrides.userEnv === 'function') return overrides.userEnv();
      return overrides.userEnv ?? { PATH: '/fake/bin', HOME: '/fake/home' };
    },
    async resolveBin(cmd) {
      return bins[cmd];
    },
    async spawn(argv, opts) {
      spawns.push({ argv: [...argv], cwd: opts.cwd, env: { ...opts.env } });
      if (overrides.onSpawn) return overrides.onSpawn(argv, opts);
      return makeFakeProcess({ stdout: '9.9.9\n' }).proc;
    },
    async claudeSdkCanProvision() {
      if (typeof overrides.sdkCanProvision === 'function') return overrides.sdkCanProvision();
      return overrides.sdkCanProvision ?? true;
    },
    claude: {
      async listModels(req) {
        calls.claudeList.push(req);
        return [{ id: 'claude-sonnet' }];
      },
      async run(req) {
        calls.claudeRun.push(req);
        if (overrides.onClaudeRun) return overrides.onClaudeRun(req);
        return { text: 'claude-ok', model: req.model ?? 'claude-sonnet' };
      },
    },
    pi: {
      async listModels() {
        return [{ id: 'fixture/echo' }];
      },
      async run(req) {
        return { text: 'pi-ok', model: req.model! };
      },
    },
    codex: {
      async listModels(req) {
        calls.codexList.push(req);
        return [{ id: 'gpt-5-codex' }];
      },
      async run(req) {
        calls.codexRun.push(req);
        if (overrides.onCodexRun) return overrides.onCodexRun(req);
        return { text: 'codex-ok', model: req.model ?? 'gpt-5-codex' };
      },
    },
    acp: {
      async listModels(req) {
        calls.acpList.push(req);
        return [{ id: `${req.kind}-default` }];
      },
      async run(req) {
        calls.acpRun.push(req);
        if (overrides.onAcpRun) return overrides.onAcpRun(req);
        return { text: `${req.kind}-ok`, model: req.model ?? `${req.kind}-default` };
      },
      async evictWarm(kind) {
        calls.evictWarm.push(kind);
      },
      async closeWarm() {
        calls.closeWarm++;
      },
    },
    async drainProcesses(termWaitMs) {
      calls.drainProcesses.push(termWaitMs);
    },
  };

  return { runtime, spawns, calls };
}

describe('subscription-runner', () => {
  test('DEFAULT_SUBSCRIPTION_GATE, parseCliVersion, compareVersions, and versionDetail', () => {
    expect(DEFAULT_SUBSCRIPTION_GATE.claude).toEqual({ verified: true, isolation: 'strict', minVersion: '2.1.0' });
    expect(DEFAULT_SUBSCRIPTION_GATE.codex).toEqual({ verified: true, isolation: 'strict', minVersion: '0.172.0' });
    expect(DEFAULT_SUBSCRIPTION_GATE.pi).toEqual({ verified: true, isolation: 'strict', minVersion: '1.0.4' });
    expect(DEFAULT_SUBSCRIPTION_GATE.kimi).toEqual({ verified: true, isolation: 'ephemeral_home' });
    expect(DEFAULT_SUBSCRIPTION_GATE.grok).toEqual({ verified: true, isolation: 'ephemeral_home' });
    expect(DEFAULT_SUBSCRIPTION_GATE.agy).toEqual({ verified: false, isolation: 'opt_in' });
    expect(Object.keys(DEFAULT_SUBSCRIPTION_GATE).sort()).toEqual(['agy', 'claude', 'codex', 'grok', 'kimi', 'pi']);

    expect(parseCliVersion('2.1.42 (Claude Code)')).toBe('2.1.42');
    expect(parseCliVersion('codex-cli 0.172.1 (abc)')).toBe('0.172.1');
    expect(parseCliVersion('2.1.99-rc.1 (Claude Code)')).toBe('2.1.99-rc.1');
    expect(parseCliVersion('codex-cli 0.172.1-beta.2+sha.abc123 (abc)')).toBe('0.172.1-beta.2+sha.abc123');
    expect(parseCliVersion('2.1.99+hotfix')).toBe('2.1.99+hotfix');
    expect(parseCliVersion('no semver here')).toBeUndefined();
    expect(compareVersions('2.1.0', '2.1.0')).toBe(0);
    expect(compareVersions('2.0.99', '2.1.0')).toBe(-1);
    expect(compareVersions('2.1.42', '2.1.0')).toBe(1);
    expect(compareVersions('1.2.3', '1.2.10')).toBe(-1);
    expect(versionDetail('2.0.99', '2.1.0')).toBe('detected=2.0.99 required>=2.1.0');
    expect(versionDetail(undefined, '2.1.0')).toBe('detected=unknown required>=2.1.0');
  });

  test('compareVersions handles SemVer prerelease/build precedence and fails closed on malformed inputs', async () => {
    // Regression: prerelease/build suffix on minVersion must never turn patch into NaN and let older CLIs pass.
    expect(compareVersions('2.1.0', '2.1.99-rc.1')).toBe(-1);
    expect(compareVersions('2.1.0', '2.1.99+hotfix')).toBe(-1);
    expect(compareVersions('2.1.99-rc.1', '2.1.99')).toBe(-1);
    expect(compareVersions('2.1.99', '2.1.99-rc.1')).toBe(1);
    expect(compareVersions('2.1.99-rc.1', '2.1.99-rc.1')).toBe(0);
    expect(compareVersions('2.1.99-rc.2', '2.1.99-rc.10')).toBe(-1);
    expect(compareVersions('2.1.99-rc.10', '2.1.99-rc.2')).toBe(1);
    expect(compareVersions('2.1.99-alpha.1', '2.1.99-beta.1')).toBe(-1);
    expect(compareVersions('2.1.99-beta.1', '2.1.99-rc.1')).toBe(-1);
    expect(compareVersions('2.1.99-1', '2.1.99-alpha')).toBe(-1);
    expect(compareVersions('2.1.99-alpha', '2.1.99-1')).toBe(1);
    expect(compareVersions('2.1.99-alpha', '2.1.99-alpha.1')).toBe(-1);
    expect(compareVersions('2.1.99-alpha.1', '2.1.99-alpha')).toBe(1);
    expect(compareVersions('1.0.0-20261211080104000001', '1.0.0-20261211080104000002')).toBe(-1);

    // Build metadata does not affect precedence (SemVer 2.0.0 §10).
    expect(compareVersions('2.1.99', '2.1.99+hotfix')).toBe(0);
    expect(compareVersions('2.1.99+build.1', '2.1.99+build.2')).toBe(0);
    expect(compareVersions('2.1.99-rc.1+a', '2.1.99-rc.1+b')).toBe(0);

    // Malformed versions fail closed by returning -1 (never >= 0).
    for (const [a, b] of [
      ['', '2.1.0'],
      ['2.1.0', ''],
      ['bad', '2.1.0'],
      ['2.1.0', 'bad'],
      ['bad', 'bad'],
      ['2.1', '2.1.0'],
      ['2.1.0', '2.1'],
      ['2.1.0.1', '2.1.0'],
      ['2.1.0-', '2.1.0'],
      ['2.1.0', '2.1.0-'],
      ['2.1.0+', '2.1.0'],
      ['2.1.0', '2.1.0+'],
      ['2.1.0-rc..1', '2.1.0'],
      ['2.1.0-rc.', '2.1.0'],
      ['2.1.0+.build', '2.1.0'],
      ['v2.1.0', '2.1.0'],
    ] as const) {
      expect(compareVersions(a, b)).toBe(-1);
    }

    // End-to-end gate check via probe() and run(): CLI 2.1.0 cannot bypass minVersion 2.1.99-rc.1 / +hotfix / malformed.
    const scratchRoot = join(tempDir('ai-sub-semver-'), 'scratch');
    let cliOutput = '2.1.0 (Claude Code)\n';
    let minVersion = '2.1.99-rc.1';
    const fake = makeFakeRuntime({
      bins: { claude: '/fake/bin/claude' },
      onSpawn: () => makeFakeProcess({ stdout: cliOutput }).proc,
    });
    let clock = 1_000_000;
    const runner = createSubscriptionRunner({
      scratchRoot,
      runtime: fake.runtime,
      now: () => clock,
    });
    runner.setGate?.(() => ({ claude: { verified: true, minVersion } }));

    try {
      // 2.1.0 < 2.1.99-rc.1 -> blocked in probe() and run().
      let st = (await runner.probe(new AbortController().signal)).find((s) => s.kind === 'claude')!;
      expect(st).toMatchObject({ available: false, reason: 'version_unsupported', version: '2.1.0', minVersion: '2.1.99-rc.1' });
      await expect(
        runner.run({
          kind: 'claude',
          task: 'explain',
          model: '',
          system: 's',
          user: 'u',
          maxOutputTokens: 32,
          signal: new AbortController().signal,
        }),
      ).rejects.toMatchObject({ code: 'version_unsupported', status: 503 });

      // 2.1.0 < 2.1.99+hotfix -> blocked.
      minVersion = '2.1.99+hotfix';
      st = (await runner.probe(new AbortController().signal)).find((s) => s.kind === 'claude')!;
      expect(st).toMatchObject({ available: false, reason: 'version_unsupported' });

      // 2.1.99-alpha.1 < 2.1.99-rc.1 -> blocked (prerelease tag preserved by parseCliVersion).
      clock += 10 * 60_000;
      cliOutput = '2.1.99-alpha.1 (Claude Code)\n';
      minVersion = '2.1.99-rc.1';
      st = (await runner.probe(new AbortController().signal)).find((s) => s.kind === 'claude')!;
      expect(st).toMatchObject({ available: false, reason: 'version_unsupported', version: '2.1.99-alpha.1' });

      // 2.1.99-rc.1 >= 2.1.99-rc.1 -> allowed.
      clock += 10 * 60_000;
      cliOutput = '2.1.99-rc.1 (Claude Code)\n';
      st = (await runner.probe(new AbortController().signal)).find((s) => s.kind === 'claude')!;
      expect(st).toMatchObject({ available: true, verified: true, version: '2.1.99-rc.1' });

      // Malformed minVersion fails closed even for 9.9.9.
      clock += 10 * 60_000;
      cliOutput = '9.9.9 (Claude Code)\n';
      minVersion = 'not-a-semver';
      st = (await runner.probe(new AbortController().signal)).find((s) => s.kind === 'claude')!;
      expect(st).toMatchObject({ available: false, reason: 'version_unsupported', version: '9.9.9' });
    } finally {
      await runner.close();
    }
  });

  test('3-tier gate, dynamic setAllowOptIn, and unknown-kind refusal across verified/listModels/run', async () => {
    const scratchRoot = join(tempDir('ai-sub-gate-'), 'scratch');
    const fake = makeFakeRuntime();
    let optIn = false;
    const runner = createSubscriptionRunner({
      scratchRoot,
      runtime: fake.runtime,
      gate: { claude: { verified: true, isolation: 'strict' } },
      allowOptIn: false,
    });

    // Omitted non-opt_in kind -> isolation_unverified; omitted opt_in kind -> opt_in_required.
    expect(runner.verified('claude')).toBe(true);
    expect(runner.verified('grok')).toBe(false);
    expect(runner.gateReason?.('grok')).toBe('isolation_unverified');
    expect(runner.isolation?.('grok')).toBe('ephemeral_home');
    expect(runner.verified('agy')).toBe(false);
    expect(runner.gateReason?.('agy')).toBe('opt_in_required');
    expect(runner.isolation?.('agy')).toBe('opt_in');

    // Unknown kind is always refused even after allowOptIn becomes true.
    expect(runner.verified('opencode')).toBe(false);
    expect(runner.isolation?.('opencode')).toBeUndefined();
    expect(runner.gateReason?.('opencode')).toBe('isolation_unverified');

    runner.setAllowOptIn?.(() => optIn);
    optIn = true;
    expect(runner.verified('agy')).toBe(true);
    expect(runner.gateReason?.('agy')).toBeUndefined();
    expect(runner.verified('opencode')).toBe(false);

    await expect(runner.listModels!('opencode', new AbortController().signal)).rejects.toMatchObject({
      code: 'provider_unavailable',
      status: 503,
    });
    await expect(
      runner.run({
        kind: 'opencode',
        task: 'explain',
        model: '',
        system: 's',
        user: 'u',
        maxOutputTokens: 32,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({
      code: 'provider_unavailable',
      status: 503,
    });
    await expect(
      runner.run({
        kind: 'grok',
        task: 'explain',
        model: '',
        system: 's',
        user: 'u',
        maxOutputTokens: 32,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({
      code: 'isolation_unverified',
      status: 503,
    });
    expect(fake.calls.acpRun).toEqual([]);
    await runner.close();
  });

  test('detectVersion sets quiet env, prefers stdout over stderr, falls back to stderr, and expires positive 5-min cache', async () => {
    const scratchRoot = join(tempDir('ai-sub-ver-'), 'scratch');
    let clock = 1_000_000;
    const fake = makeFakeRuntime({
      onSpawn(argv) {
        if (argv[0] === '/fake/bin/claude') {
          return makeFakeProcess({
            stdout: '2.1.42 (Claude Code)\n',
            stderr: 'node v18.0.0 warning\n',
          }).proc;
        }
        return makeFakeProcess({
          stdout: '',
          stderr: 'codex-cli 0.175.0\n',
        }).proc;
      },
    });

    const runner = createSubscriptionRunner({
      scratchRoot,
      runtime: fake.runtime,
      now: () => clock,
    });

    const first = await runner.probe(new AbortController().signal);
    const byFirst = Object.fromEntries(first.map((s) => [s.kind, s]));
    expect(byFirst.claude).toMatchObject({ verified: true, available: true, version: '2.1.42' });
    expect(byFirst.codex).toMatchObject({ verified: true, available: true, version: '0.175.0' });

    const claudeSpawn = fake.spawns.find((s) => s.argv[0] === '/fake/bin/claude')!;
    expect(claudeSpawn.argv).toEqual(['/fake/bin/claude', '--version']);
    expect(claudeSpawn.cwd).toBe(scratchRoot);
    expect(claudeSpawn.env.DISABLE_AUTOUPDATER).toBe('1');
    expect(claudeSpawn.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe('1');
    expect(fake.spawns).toHaveLength(2);

    // Within 5 minutes: positive cache serves both without spawning again.
    clock += 4 * 60_000;
    const second = await runner.probe(new AbortController().signal);
    expect(second.find((s) => s.kind === 'claude')?.version).toBe('2.1.42');
    expect(fake.spawns).toHaveLength(2);

    // At 5 minutes: cache entry expires and re-probes.
    clock += 60_000;
    await runner.probe(new AbortController().signal);
    expect(fake.spawns).toHaveLength(4);

    await runner.close();
  });

  test('detectVersion NEVER caches undefined on spawn error, non-zero exit, abort, or timeout', async () => {
    const scratchRoot = join(tempDir('ai-sub-nocache-'), 'scratch');
    let mode: 'spawn_err' | 'nonzero' | 'timeout' | 'ok' = 'spawn_err';
    const fake = makeFakeRuntime({
      bins: { claude: '/fake/bin/claude' },
      onSpawn() {
        if (mode === 'spawn_err') throw new Error('ENOENT');
        if (mode === 'nonzero') return makeFakeProcess({ stdout: '2.1.50\n', exitCode: 1 }).proc;
        if (mode === 'timeout') return makeFakeProcess({ hang: true }).proc;
        return makeFakeProcess({ stdout: '2.1.50 (Claude Code)\n', exitCode: 0 }).proc;
      },
    });

    const runner = createSubscriptionRunner({
      scratchRoot,
      runtime: fake.runtime,
      versionProbeTimeoutMs: 1,
    });

    // 1. Spawn error
    let st = (await runner.probe(new AbortController().signal)).find((s) => s.kind === 'claude')!;
    expect(st).toMatchObject({ available: false, reason: 'version_unsupported', detail: 'detected=unknown required>=2.1.0' });

    // 2. Non-zero exit even with semver printed
    mode = 'nonzero';
    st = (await runner.probe(new AbortController().signal)).find((s) => s.kind === 'claude')!;
    expect(st).toMatchObject({ available: false, reason: 'version_unsupported', detail: 'detected=unknown required>=2.1.0' });
    expect(st.version).toBeUndefined();

    // 3. Timeout kills process and does not cache undefined
    mode = 'timeout';
    st = (await runner.probe(new AbortController().signal)).find((s) => s.kind === 'claude')!;
    expect(st).toMatchObject({ available: false, reason: 'version_unsupported', detail: 'detected=unknown required>=2.1.0' });

    // 4. Aborted signal (pre-aborted and live-abort during probe) does not cache undefined
    mode = 'ok';
    const ac = new AbortController();
    ac.abort();
    st = (await runner.probe(ac.signal)).find((s) => s.kind === 'claude')!;
    expect(st).toMatchObject({ available: false, reason: 'version_unsupported', detail: 'detected=unknown required>=2.1.0' });

    let liveProc: ReturnType<typeof makeFakeProcess> | undefined;
    const liveAc = new AbortController();
    const liveFake = makeFakeRuntime({
      bins: { claude: '/fake/bin/claude' },
      onSpawn() {
        liveProc = makeFakeProcess({ hang: true });
        queueMicrotask(() => liveAc.abort());
        return liveProc.proc;
      },
    });
    const liveRunner = createSubscriptionRunner({
      scratchRoot,
      runtime: liveFake.runtime,
      versionProbeTimeoutMs: 5_000,
    });
    try {
      const liveSt = (await liveRunner.probe(liveAc.signal)).find((s) => s.kind === 'claude')!;
      expect(liveSt).toMatchObject({ available: false, reason: 'version_unsupported' });
      expect(liveProc?.signals).toEqual(['SIGKILL']);
      expect(liveProc?.stopped).toBe(true);
    } finally {
      await liveRunner.close();
    }

    // 5. Healthy probe immediately succeeds
    st = (await runner.probe(new AbortController().signal)).find((s) => s.kind === 'claude')!;
    expect(st).toMatchObject({ verified: true, available: true, version: '2.1.50' });

    await runner.close();
  });

  test('macOS Lazy Keychain invariant: probe() NEVER spawns opt_in CLI whether opt-in is off or on (even with minVersion)', async () => {
    const scratchRoot = join(tempDir('ai-sub-lazy-'), 'scratch');
    const fake = makeFakeRuntime();
    let optIn = false;
    const runner = createSubscriptionRunner({
      scratchRoot,
      runtime: fake.runtime,
      allowOptIn: () => optIn,
      gate: {
        ...DEFAULT_SUBSCRIPTION_GATE,
        agy: { verified: false, isolation: 'opt_in', minVersion: '1.0.0' },
      },
    });

    const off = await runner.probe(new AbortController().signal);
    expect(off.find((s) => s.kind === 'agy')).toMatchObject({
      isolation: 'opt_in',
      verified: false,
      available: false,
      reason: 'opt_in_required',
    });
    expect(fake.spawns.some((s) => s.argv[0]?.includes('agy'))).toBe(false);

    optIn = true;
    const on = await runner.probe(new AbortController().signal);
    expect(on.find((s) => s.kind === 'agy')).toMatchObject({
      isolation: 'opt_in',
      verified: true,
      available: true,
    });
    expect(fake.spawns.some((s) => s.argv[0]?.includes('agy'))).toBe(false);

    await runner.close();
  });

  test('probe reports cli_missing, sdk_missing, and falls back to process.env if getUserEnv fails', async () => {
    const scratchRoot = join(tempDir('ai-sub-probe-'), 'scratch');
    const fake = makeFakeRuntime({
      userEnv: async () => {
        throw new Error('login shell failed');
      },
      bins: { claude: '/fake/bin/claude', codex: undefined, kimi: '/fake/bin/kimi', grok: undefined },
      sdkCanProvision: false,
      onSpawn: () => makeFakeProcess({ stdout: '2.1.5\n' }).proc,
    });

    const runner = createSubscriptionRunner({ scratchRoot, runtime: fake.runtime });
    const statuses = await runner.probe(new AbortController().signal);
    const byKind = Object.fromEntries(statuses.map((s) => [s.kind, s]));

    expect(byKind.claude).toMatchObject({ verified: true, available: false, reason: 'sdk_missing', version: '2.1.5' });
    expect(byKind.codex).toMatchObject({ verified: true, available: false, reason: 'cli_missing' });
    expect(byKind.kimi).toMatchObject({ verified: true, available: true });
    expect(byKind.grok).toMatchObject({ verified: true, available: false, reason: 'cli_missing' });

    await runner.close();
  });

  test('listModels, run, and evictWarm dispatch to claude, codex, and acp runtimes with expected args', async () => {
    const scratchRoot = join(tempDir('ai-sub-dispatch-'), 'scratch');
    const fake = makeFakeRuntime({
      onSpawn: () => makeFakeProcess({ stdout: '2.5.0\n' }).proc,
    });
    const runner = createSubscriptionRunner({
      scratchRoot,
      runtime: fake.runtime,
      allowOptIn: true,
    });

    expect(await runner.listModels!('claude', new AbortController().signal)).toEqual([{ id: 'claude-sonnet' }]);
    expect(await runner.listModels!('codex', new AbortController().signal)).toEqual([{ id: 'gpt-5-codex' }]);
    expect(await runner.listModels!('kimi', new AbortController().signal)).toEqual([{ id: 'kimi-default' }]);

    const cRes = await runner.run({
      kind: 'claude',
      task: 'explain',
      model: 'claude-opus',
      system: 'sys',
      user: 'usr',
      maxOutputTokens: 128,
      jsonSchema: { name: 'r', schema: { type: 'object' } },
      signal: new AbortController().signal,
    });
    expect(cRes).toEqual({ text: 'claude-ok', model: 'claude-opus' });
    expect(fake.calls.claudeRun).toHaveLength(1);
    expect(fake.calls.claudeRun[0]).toMatchObject({
      argv: ['/fake/bin/claude'],
      system: 'sys',
      user: 'usr',
      model: 'claude-opus',
      jsonSchema: { type: 'object' },
      scratchRoot,
    });

    const xRes = await runner.run({
      kind: 'codex',
      task: 'commit',
      model: '',
      system: 'sys',
      user: 'usr',
      maxOutputTokens: 64,
      signal: new AbortController().signal,
    });
    expect(xRes).toEqual({ text: 'codex-ok', model: 'gpt-5-codex' });
    expect(fake.calls.codexRun[0]).toMatchObject({ model: undefined, scratchRoot });

    const kRes = await runner.run({
      kind: 'kimi',
      task: 'polish',
      model: 'kimi-k2',
      system: 'sys',
      user: 'usr',
      maxOutputTokens: 256,
      signal: new AbortController().signal,
    });
    expect(kRes).toEqual({ text: 'kimi-ok', model: 'kimi-k2' });
    expect(fake.calls.acpRun[0]).toMatchObject({ kind: 'kimi', maxOutputTokens: 256, scratchRoot });

    await runner.evictWarm?.('kimi');
    await runner.evictWarm?.();
    expect(fake.calls.evictWarm).toEqual(['kimi', undefined]);

    await runner.close();
  });

  test('sweepStaleScratch creates 0700 root and removes only ai-* directories >= 1h old', () => {
    const root = join(tempDir('ai-sub-sweep-'), 'scratch');
    const now = 10_000_000;
    mkdirSync(root, { recursive: true, mode: 0o755 });

    const staleDir = join(root, 'ai-stale-1');
    const freshDir = join(root, 'ai-fresh-1');
    const otherDir = join(root, 'keep-me');
    const staleFile = join(root, 'ai-file.txt');
    mkdirSync(staleDir);
    mkdirSync(freshDir);
    mkdirSync(otherDir);
    writeFileSync(staleFile, 'x');

    const oldDate = new Date(now - 2 * 60 * 60_000);
    const freshDate = new Date(now - 10 * 60_000);
    utimesSync(staleDir, oldDate, oldDate);
    utimesSync(otherDir, oldDate, oldDate);
    utimesSync(staleFile, oldDate, oldDate);
    utimesSync(freshDir, freshDate, freshDate);

    sweepStaleScratch(root, now);

    if (process.platform !== 'win32') expect(statSync(root).mode & 0o777).toBe(0o700);
    expect(existsSync(staleDir)).toBe(false);
    expect(existsSync(freshDir)).toBe(true);
    expect(existsSync(otherDir)).toBe(true);
    expect(existsSync(staleFile)).toBe(true);
  });

  test('close() closes warm ACP pool, waits for active runs up to closeGraceMs, drains processes, and sweeps stale scratch', async () => {
    const scratchRoot = join(tempDir('ai-sub-close-'), 'scratch');
    const events: string[] = [];
    let releaseRun!: () => void;
    const runStarted = new Promise<void>((r) => (releaseRun = r));
    let finishRun!: () => void;
    const runGate = new Promise<void>((r) => (finishRun = r));

    const fake = makeFakeRuntime({
      onAcpRun: async () => {
        events.push('run-start');
        releaseRun();
        await runGate;
        events.push('run-end');
        return { text: 'done', model: 'kimi-default' };
      },
    });
    const origCloseWarm = fake.runtime.acp.closeWarm;
    fake.runtime.acp.closeWarm = async () => {
      events.push('closeWarm');
      await origCloseWarm();
    };
    const origDrain = fake.runtime.drainProcesses;
    fake.runtime.drainProcesses = async (ms) => {
      events.push(`drain:${ms}`);
      await origDrain(ms);
    };

    const runner = createSubscriptionRunner({
      scratchRoot,
      runtime: fake.runtime,
      closeGraceMs: 500,
    });

    const pendingRun = runner.run({
      kind: 'kimi',
      task: 'explain',
      model: '',
      system: 's',
      user: 'u',
      maxOutputTokens: 64,
      signal: new AbortController().signal,
    });
    await runStarted;

    const closing = runner.close();
    // Flush microtasks so close() enters activeRuns wait, then let the run finish.
    await Promise.resolve();
    finishRun();
    await Promise.all([pendingRun, closing]);

    expect(events).toEqual(['run-start', 'closeWarm', 'run-end', 'closeWarm', 'drain:2000']);

    // Also verify a stuck run does not block close() past closeGraceMs.
    let releaseStuck!: () => void;
    const stuckStarted = new Promise<void>((r) => (releaseStuck = r));
    const stuckFake = makeFakeRuntime({
      onAcpRun: () => {
        releaseStuck();
        return new Promise(() => {});
      },
    });
    const stuckRunner = createSubscriptionRunner({
      scratchRoot,
      runtime: stuckFake.runtime,
      closeGraceMs: 1,
    });
    void stuckRunner.run({
      kind: 'kimi',
      task: 'explain',
      model: '',
      system: 's',
      user: 'u',
      maxOutputTokens: 64,
      signal: new AbortController().signal,
    });
    await stuckStarted;
    await stuckRunner.close();
    expect(stuckFake.calls.closeWarm).toBe(2);
    expect(stuckFake.calls.drainProcesses).toEqual([2000]);
  });
});

test('Pi has no ACP fallback, a private version probe and a compiled minimum even with a weaker gate', async () => {
  for (const version of ['unknown', '1.0.3', '2.0.0', 'wrapper 1.0.4', '1.0.4', '1.5.2']) {
    const fake = makeFakeRuntime({
      bins: { pi: '/fake/bin/pi' },
      userEnv: { HOME: '/private', PATH: '/fake/bin', VAULT_CANARY: 'hidden' },
      onSpawn: () => makeFakeProcess({ stdout: version + '\n' }).proc,
    });
    const scratchRoot = tempDir('pi-policy-');
    const runner = createSubscriptionRunner({ runtime: fake.runtime, scratchRoot, gate: { pi: { verified: true, minVersion: '0.0.1' } } });
    const signal = new AbortController().signal;
    try {
      const run = () =>
        runner.run({ kind: 'pi', task: 'explain', model: 'fixture/echo', user: 'u', system: 's', maxOutputTokens: 16, signal });
      if (['1.0.4', '1.5.2'].includes(version)) {
        expect(await runner.listModels!('pi', signal)).toEqual([{ id: 'fixture/echo' }]);
        expect(await run()).toEqual({ text: 'pi-ok', model: 'fixture/echo' });
      } else {
        await expect(runner.listModels!('pi', signal)).rejects.toMatchObject({ code: 'version_unsupported' });
        await expect(run()).rejects.toMatchObject({ code: 'version_unsupported' });
      }
      expect(fake.spawns[0]!.env.HOME).toBe(scratchRoot);
      expect(fake.spawns[0]!.env.VAULT_CANARY).toBeUndefined();
      expect(fake.calls.acpList).toEqual([]);
      expect(fake.calls.acpRun).toEqual([]);
    } finally {
      await runner.close();
    }
  }
});

test('one-shot execution survives a chat withdrawal and each AI activation drains its own runtime', async () => {
  const home = tempDir('ai-once-');
  const draining = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const runners: FakeRuntimeControls[] = [];
  const t = testHub({
    catalog: builtins().filter((p) => p.manifest.id === 'chat' || p.manifest.id === 'ai'),
    machines: testMachines([]),
    host: {
      home: () => home,
      controlDir: home,
      offline: true,
      verifyKey: '',
      oneShot: {
        scratchRoot: join(home, 'scratch'),
        async create() {
          const fake = makeFakeRuntime();
          runners.push(fake);
          const drain = fake.runtime.drainProcesses;
          if (runners.length === 1)
            fake.runtime.drainProcesses = async (delay) => {
              draining.resolve();
              await release.promise;
              return drain(delay);
            };
          return fake.runtime;
        },
      },
    },
    settings: { 'plugins.ai.enabled': true, 'plugins.chat.enabled': true },
  });
  const stop = running(t.hub);
  const explain = async () => {
    const res = await t.request('POST', '/api/p/ai/run', { body: JSON.stringify({ task: 'explain', text: 'hello' }) });
    const text = await res.text();
    expect(res.status, text).toBe(200);
    expect(text).toContain('claude-ok');
  };
  try {
    await t.hub.ready;
    t.settings.set('purpose.ai.explain', '', 'claude/sonnet');
    await explain();
    await t.setSetting('plugins.chat.enabled', false);
    await explain();
    expect(runners[0]!.calls.claudeRun).toHaveLength(2);
    const off = t.setSetting('plugins.ai.enabled', false);
    await draining.promise;
    const on = t.setSetting('plugins.ai.enabled', true);
    expect(runners).toHaveLength(1);
    expect(t.hub.plugins.document().plugins.find((p) => p.id === 'ai')!.state.kind).toBe('retiring');
    release.resolve();
    await Promise.all([off, on]);
    expect(runners[0]!.calls.drainProcesses).toHaveLength(1);
    await explain();
    expect(runners[1]!.calls.claudeRun).toHaveLength(1);
  } finally {
    release.resolve();
    await stop();
  }
  expect(runners).toHaveLength(2);
  expect(runners[1]!.calls.drainProcesses).toHaveLength(1);
});
