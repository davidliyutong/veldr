import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { call } from '../../../../backend/kernel/agent.ts';
import { machineOf, rig, type Rig } from '../../../../backend/machine/testing.ts';
import { DATA_DIR_NAME, SLUG, env as brandEnv } from '../../../../backend/shared/lib/brand.ts';
import { collabMachine, ManagedConfigReceiver } from '../index.ts';
import { computeBundleDigest, sha256Hex } from '../../shared/managedConfig.ts';
import { collabProtocol } from '../../protocol.ts';

let r: Rig | undefined;
const dirs: string[] = [];

function tempDir(): string {
  const d = fs.mkdtempSync(join(tmpdir(), `${SLUG}-collab-node-`));
  dirs.push(d);
  return d;
}

afterEach(async () => {
  await r?.close();
  r = undefined;
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeBundle(version: string, files: Array<{ path: string; content: string }>) {
  const stamped = files.map((f) => ({ ...f, sha256: sha256Hex(f.content) }));
  return {
    version,
    commitSha: sha256Hex(version).slice(0, 40),
    bundleDigest: computeBundleDigest(stamped),
    files: stamped,
  };
}

describe('node-side managed config receiver (§9.4)', () => {
  test('activates versions atomically via symlink swap, retains last 3 versions, and never touches $HOME', () => {
    const fakeHome = tempDir();
    // Pre-populate user $HOME agent configs to prove they remain completely untouched.
    const userFiles = [join(fakeHome, '.claude', 'settings.json'), join(fakeHome, '.codex', 'config.toml'), join(fakeHome, '.mcp.json')];
    for (const p of userFiles) {
      fs.mkdirSync(join(p, '..'), { recursive: true });
      fs.writeFileSync(p, `original-${p}\n`);
    }
    const homeBefore = fs.readdirSync(fakeHome).sort();

    const receiver = new ManagedConfigReceiver(join(fakeHome, DATA_DIR_NAME, 'collab-config'));

    // Activate 5 versions sequentially; only the last 3 must be retained!
    for (let i = 1; i <= 5; i++) {
      const bundle = makeBundle(`v${i}-deadbeef`, [
        { path: 'skills/review.md', content: `# Skill v${i}\n` },
        { path: 'rules/safety.md', content: `Rule v${i}\n` },
        { path: 'mcp/docs.json', content: JSON.stringify({ mcpServers: { docs: { url: `https://docs.example.com/v${i}` } } }) },
      ]);
      const res = receiver.activate(bundle);
      expect(res.activeVersion).toBe(`v${i}-deadbeef`);
      expect(res.retainedVersions.length).toBeLessThanOrEqual(3);
    }

    const status = receiver.status();
    expect(status.activeVersion).toBe('v5-deadbeef');
    expect(status.retainedVersions).toEqual(['v5-deadbeef', 'v4-deadbeef', 'v3-deadbeef']);

    // Verify `current` is an atomic symlink pointing inside versions/.
    const linkStat = fs.lstatSync(join(receiver.rootDir, 'current'));
    expect(linkStat.isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(join(receiver.rootDir, 'current', 'skills', 'review.md'), 'utf8')).toBe('# Skill v5\n');

    // Old versions v1 and v2 are pruned from disk.
    const onDisk = fs.readdirSync(join(receiver.rootDir, 'versions')).sort();
    expect(onDisk).toEqual(['v3-deadbeef', 'v4-deadbeef', 'v5-deadbeef']);

    // Tampered checksum / credential bundle is rejected WITHOUT modifying active `current` symlink!
    const badChecksum = makeBundle('v6-bad00000', [{ path: 'skills/a.md', content: 'tampered' }]);
    badChecksum.files[0]!.sha256 = '0'.repeat(64);
    expect(() => receiver.activate(badChecksum)).toThrow(/mismatch/);
    expect(receiver.status().activeVersion).toBe('v5-deadbeef');

    const badCreds = makeBundle('v6-cred0000', [
      { path: 'rules/leak.md', content: 'ANTHROPIC_API_KEY=sk-ant-api03-abcdefghijklmnopqrstuvwxyz12345' },
    ]);
    expect(() => receiver.activate(badCreds)).toThrow(/credentials/);
    expect(receiver.status().activeVersion).toBe('v5-deadbeef');

    // Session-only env injection: empty when disabled (default OFF), populated when enabled.
    expect(receiver.sessionEnv({ workspaceId: 'ws1', agentKind: 'claude', enabled: false })).toEqual({
      env: {},
      configDir: null,
      version: null,
    });
    const injected = receiver.sessionEnv({ workspaceId: 'ws1', agentKind: 'claude', sessionId: 'sess_1', enabled: true });
    expect(injected.version).toBe('v5-deadbeef');
    expect(injected.env[brandEnv('COLLAB_CONFIG_DIR')]).toBe(status.activePath!);
    expect(injected.env[brandEnv('COLLAB_CONFIG_VERSION')]).toBe('v5-deadbeef');
    expect(injected.env[brandEnv('COLLAB_SKILLS_DIR')]).toBe(join(status.activePath!, 'skills'));
    expect(injected.env[brandEnv('COLLAB_RULES_DIR')]).toBe(join(status.activePath!, 'rules'));
    expect(injected.env[brandEnv('COLLAB_MCP_DIR')]).toBe(join(status.activePath!, 'mcp'));

    // User's $HOME configs are 100% untouched!
    for (const p of userFiles) {
      expect(fs.readFileSync(p, 'utf8')).toBe(`original-${p}\n`);
    }
    const homeAfter = fs
      .readdirSync(fakeHome)
      .filter((x) => x !== DATA_DIR_NAME)
      .sort();
    expect(homeAfter).toEqual(homeBefore);
  });

  test('serves activateConfig, configStatus, and sessionConfigEnv over the node protocol wire', async () => {
    r = await rig({ features: [collabMachine()] });
    const m = machineOf(r.session);

    const before = await call(m, collabProtocol, 'configStatus', {});
    expect(before).toEqual({ activeVersion: null, activePath: null, retainedVersions: [] });

    const bundle = makeBundle('v1-abcdef12', [{ path: 'rules/core.md', content: 'Stay scoped.\n' }]);
    const act = await call(m, collabProtocol, 'activateConfig', bundle);
    expect(act.activeVersion).toBe('v1-abcdef12');
    expect(act.retainedVersions).toEqual(['v1-abcdef12']);

    const envOff = await call(m, collabProtocol, 'sessionConfigEnv', {
      workspaceId: 'ws1',
      agentKind: 'codex',
      enabled: false,
    });
    expect(envOff.env).toEqual({});

    const envOn = await call(m, collabProtocol, 'sessionConfigEnv', {
      workspaceId: 'ws1',
      agentKind: 'codex',
      sessionId: 's_wire',
      enabled: true,
    });
    expect(envOn.version).toBe('v1-abcdef12');
    expect(envOn.env[brandEnv('COLLAB_CONFIG_DIR')]).toBe(act.activePath);
    expect(envOn.env[brandEnv('COLLAB_SESSION_ID')]).toBe('s_wire');

    // Deactivated: no version is injected, the versions stay for the next
    // activation.
    expect(await call(m, collabProtocol, 'deactivateConfig', {})).toEqual({
      activeVersion: null,
      activePath: null,
      retainedVersions: ['v1-abcdef12'],
    });
    const envNone = await call(m, collabProtocol, 'sessionConfigEnv', { workspaceId: 'ws1', agentKind: 'codex', enabled: true });
    expect(envNone).toMatchObject({ env: {}, version: null });
    // Again: nothing to do.
    expect((await call(m, collabProtocol, 'deactivateConfig', {})).activeVersion).toBeNull();
    expect((await call(m, collabProtocol, 'activateConfig', bundle)).activeVersion).toBe('v1-abcdef12');
  });
});
