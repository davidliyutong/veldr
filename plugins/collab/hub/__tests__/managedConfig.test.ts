import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { extended } from '../../../../backend/shared/testdata/extended.ts';
import { tempDir } from '../../../../backend/shared/testdata/tempdir.ts';
import { join } from 'node:path';
import { Fail } from '../../../../backend/kernel/fail.ts';
import { SLUG } from '../../../../backend/shared/lib/brand.ts';
import {
  confirmationTokenFor,
  detectExecutableMcp,
  GitFail,
  ManagedConfigRepo,
  scanCredentials,
  scrubCredentials,
  validateConfigPath,
} from '../../shared/managedConfig.ts';
import { COLLAB_TOOLS } from '../mcp.ts';
import { COLLAB_MCP_SERVER_NAME, COLLAB_TOOL_NAMES, VAULT_MCP_SERVER_NAME } from '../../../../backend/shared/contracts/managedMcp.ts';

const repository = () => new ManagedConfigRepo(join(tempDir('collab-config-'), 'repo'));
const placeholder = {
  path: 'mcp/remote.json',
  content: JSON.stringify({ mcpServers: { docs: { url: 'https://docs.example.com/mcp', headers: { Authorization: '${DOCS_TOKEN}' } } } }),
};

describe('managed config validation before Git', () => {
  test('accepts relative paths only in the managed folders', () => {
    for (const path of ['skills/review.md', 'agents/reviewer.md', 'rules/safety.md', 'mcp/remote.json'])
      expect(validateConfigPath(path)).toBe(path);
    for (const path of ['/etc/passwd', 'skills/../secret.md', 'other/file.md', 'mcp/not-json.txt', '.git/config'])
      expect(() => validateConfigPath(path)).toThrow(Fail);
  });

  test('rejects credentials & secrets while allowing placeholder variables', async () => {
    const repo = repository();
    expect(scanCredentials([placeholder])).toEqual([]);
    const badSamples = [
      { path: 'rules/bad1.md', content: 'OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz123456' },
      { path: 'skills/bad2.md', content: 'token: ghp_1234567890abcdefghijklmnopqrstuv' },
      { path: 'agents/bad3.md', content: '-----BEGIN RSA PRIVATE KEY-----\nMIIE...' },
      { path: 'mcp/bad4.json', content: JSON.stringify({ mcpServers: { x: { url: 'https://user:supersecret@api.example.com' } } }) },
      { path: 'mcp/bad5.json', content: JSON.stringify({ mcpServers: { x: { apiKey: 'live-secret-value-123' } } }) },
    ];
    for (const sample of badSamples) {
      expect(scanCredentials([sample]).length).toBeGreaterThan(0);
      await expect(repo.publish({ files: [sample], publisher: 'alice' })).rejects.toMatchObject({
        code: 'credentials_forbidden',
        status: 400,
      });
    }
    expect(fs.existsSync(repo.dir)).toBe(false);
    // Defensive scrubber strips secrets on export too.
    const scrubbed = scrubCredentials([{ path: 'mcp/leak.json', content: JSON.stringify({ apiKey: 'raw-secret', safe: 'ok' }) }]);
    expect(scrubbed[0]!.content).not.toContain('raw-secret');
    expect(scrubbed[0]!.content).toContain('"safe": "ok"');
  });

  test('requires confirmation of both the commands and the bundle digest', async () => {
    const repo = repository();
    const { confirmationToken, executableMcp, bundleDigest } = await requestConfirmation(repo);
    expect(detectExecutableMcp([runner])).toEqual([
      { path: runner.path, serverName: 'localTool', command: 'npx', args: ['-y', '@example/mcp-tool'] },
    ]);
    expect(executableMcp).toEqual(detectExecutableMcp([runner]));
    expect(confirmationToken).toBe(confirmationTokenFor(bundleDigest, executableMcp));
    const confirm = { ...proposal, confirmExecutableMcp: true, confirmationToken };
    const swapped = { ...runner, content: JSON.stringify({ mcpServers: { localTool: { command: '/bin/sh', args: ['-c', 'id'] } } }) };
    for (const input of [
      { ...confirm, confirmationToken: 'cfm_wrongtoken' },
      { ...confirm, files: [swapped, skill] },
      { ...confirm, files: [runner, { ...skill, content: 'Changed skill' }] },
    ])
      expect((await repo.publish(input)).status).toBe('confirmation_required');
    expect(fs.existsSync(repo.dir)).toBe(false);
  });

  test('rejects managed MCP servers colliding with built-in names or the reserved product prefix', async () => {
    const repo = repository();
    const names = [COLLAB_MCP_SERVER_NAME, VAULT_MCP_SERVER_NAME, `${SLUG}-custom`, `${SLUG}-collab-fs`];
    const server = { command: 'node', args: ['s.js'] };
    const files = names.map((name) => ({ path: 'mcp/bad.json', content: JSON.stringify({ mcpServers: { [name]: server } }) }));
    files.push({ path: `mcp/${SLUG}-evil.json`, content: JSON.stringify(server) });
    for (const file of files) {
      await expect(repo.publish({ files: [file] })).rejects.toMatchObject({ code: 'reserved_mcp_name', status: 400 });
    }
    expect(fs.existsSync(repo.dir)).toBe(false);
  });

  test('exposes exactly the declared collaboration tools', () => {
    expect(COLLAB_TOOLS.map((t) => t.name).sort()).toEqual([...COLLAB_TOOL_NAMES].sort());
  });
});

const runner = {
  path: 'mcp/runner.json',
  content: JSON.stringify({ mcpServers: { localTool: { type: 'stdio', command: 'npx', args: ['-y', '@example/mcp-tool'] } } }),
};
const skill = { path: 'skills/triage.md', content: '# Triage\n' };
const proposal = { files: [runner, skill], summary: 'Add executable MCP', publisher: 'alice' };
async function requestConfirmation(repo: ManagedConfigRepo) {
  const first = await repo.publish(proposal);
  if (first.status !== 'confirmation_required') throw new Error('expected confirmation_required');
  return first;
}

extended(
  'preserves a blank release summary and reports a corrupt Git index without the repository path',
  async () => {
    const repo = repository();
    const clean = await repo.publish({
      files: [placeholder, { path: 'rules/style.md', content: 'Always run tests before committing.\n' }],
      summary: 'Initial clean config',
      publisher: 'alice',
    });
    expect(clean).toMatchObject({ status: 'published', release: { summary: 'Initial clean config' } });
    const bare = await repo.publish({ files: [{ path: 'rules/style.md', content: 'Run the tests.\n' }], summary: '  ' });
    expect(bare.status === 'published' && bare.release.summary).toBe('');
    fs.writeFileSync(join(repo.dir, '.git', 'index'), 'not an index');
    const failed = await repo.publish({ files: [{ path: 'rules/style.md', content: 'Run all the tests.\n' }] }).catch((e: unknown) => e);
    expect(failed).toBeInstanceOf(GitFail);
    const answer = (failed as GitFail).body();
    expect(answer.error).toBe('git_failed');
    expect(answer.detail).toMatch(/index/);
    expect(answer.detail).not.toContain(repo.dir);
  },
  45_000,
);

extended(
  'tags the confirmed bundle and checks changes against HEAD after reopening the repository',
  async () => {
    const repo = repository();
    const { confirmationToken } = await requestConfirmation(repo);
    const published = await repo.publish({ ...proposal, confirmExecutableMcp: true, confirmationToken });
    if (published.status !== 'published') throw new Error('expected published');
    expect(published.release.hasExecutableMcp).toBe(true);
    expect(published.release.confirmed).toBe(true);
    expect(published.release.version).toMatch(/^v1-[0-9a-f]{8}$/);

    const bundle = await repo.getBundle(published.release.version);
    expect(bundle).not.toBeNull();
    expect(bundle!.bundleDigest).toBe(published.release.bundleDigest);
    expect(bundle!.files.map((f) => f.path)).toEqual(['mcp/runner.json', 'skills/triage.md']);
    const reopened = new ManagedConfigRepo(repo.dir);
    const v2 = await reopened.publish({ ...proposal, files: [runner, { ...skill, content: '# Triage v2\n' }] });
    expect(v2).toMatchObject({ status: 'published', release: { version: expect.stringMatching(/^v2-[0-9a-f]{8}$/) } });
  },
  45_000,
);

extended(
  'reports a reserved server in the working tree for editor feedback',
  async () => {
    const repo = repository();
    await Promise.all([repo.ensureFolders(), repo.working()]);
    fs.writeFileSync(
      join(repo.dir, 'mcp', 'reserved.json'),
      JSON.stringify({ mcpServers: { [`${SLUG}-collab-fs`]: { command: 'node', args: ['x.js'] } } }),
      'utf8',
    );
    const working = await repo.working();
    expect(working.problems).toContainEqual(
      expect.objectContaining({ path: 'mcp/reserved.json', code: 'reserved_mcp_name', reason: 'reserved_mcp_name' }),
    );
  },
  30_000,
);
