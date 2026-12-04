import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discard } from '#shared/lib/log.ts';
import {
  compareVersions,
  createBunSubscriptionRunner,
  DEFAULT_SUBSCRIPTION_GATE,
  parseCliVersion,
  versionDetail,
} from './ai-subscriptions.ts';

function writeExec(path: string, body: string): void {
  writeFileSync(path, body, { mode: 0o700 });
  chmodSync(path, 0o700);
}

describe('ai-subscriptions', () => {
  test('DEFAULT_SUBSCRIPTION_GATE relaxes claude to its genuine 2.1.0 isolation floor and formats structured detail', () => {
    // Claude Code 2.1.0 supports all isolation flags used by runClaudeOneshot;
    // verbatimPrompts is gracefully ignored on pre-2.1.248 CLIs.
    expect(DEFAULT_SUBSCRIPTION_GATE.claude).toEqual({ verified: true, minVersion: '2.1.0' });
    expect(DEFAULT_SUBSCRIPTION_GATE.codex).toEqual({ verified: true, minVersion: '0.172.0' });
    expect(DEFAULT_SUBSCRIPTION_GATE.agy.verified).toBe(false);
    expect(DEFAULT_SUBSCRIPTION_GATE.kimi.verified).toBe(false);
    expect(DEFAULT_SUBSCRIPTION_GATE.grok.verified).toBe(false);

    expect(parseCliVersion('2.1.42 (Claude Code)')).toBe('2.1.42');
    expect(compareVersions('2.1.0', '2.1.0')).toBe(0);
    expect(compareVersions('2.0.99', '2.1.0')).toBe(-1);
    expect(compareVersions('2.1.42', '2.1.0')).toBe(1);
    expect(versionDetail('2.0.99', '2.1.0')).toBe('detected=2.0.99 required>=2.1.0');
    expect(versionDetail(undefined, '2.1.0')).toBe('detected=unknown required>=2.1.0');
  });

  test('detectVersion sets quiet probe env, prefers stdout over stderr, falls back to stderr, and caches valid versions', async () => {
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

  test('detectVersion NEVER caches undefined after timeout, abort, non-zero exit, or spawn error', async () => {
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
});
