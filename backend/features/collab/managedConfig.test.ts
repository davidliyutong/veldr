import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Fail } from '#kernel/fail.ts';
import { SLUG } from '#shared/lib/brand.ts';
import {
  confirmationTokenFor,
  detectExecutableMcp,
  GitFail,
  ManagedConfigRepo,
  scanCredentials,
  scrubCredentials,
  validateConfigPath,
} from './managedConfig.ts';
import { COLLAB_TOOLS } from './mcp.ts';
import { COLLAB_MCP_SERVER_NAME, COLLAB_TOOL_NAMES, VAULT_MCP_SERVER_NAME } from './protocol.ts';

const dirs: string[] = [];
function tempDir(): string {
  const d = fs.mkdtempSync(join(tmpdir(), `${SLUG}-collab-cfg-`));
  dirs.push(d);
  return d;
}

afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('Git-backed managed config repository (§9.4)', () => {
  test('validates paths strictly within skills/, agents/, rules/, mcp/', () => {
    expect(validateConfigPath('skills/review.md')).toBe('skills/review.md');
    expect(validateConfigPath('agents/reviewer.md')).toBe('agents/reviewer.md');
    expect(validateConfigPath('rules/safety.md')).toBe('rules/safety.md');
    expect(validateConfigPath('mcp/remote.json')).toBe('mcp/remote.json');

    expect(() => validateConfigPath('/etc/passwd')).toThrow(Fail);
    expect(() => validateConfigPath('skills/../secret.md')).toThrow(Fail);
    expect(() => validateConfigPath('other/file.md')).toThrow(Fail);
    expect(() => validateConfigPath('mcp/not-json.txt')).toThrow(Fail);
    expect(() => validateConfigPath('.git/config')).toThrow(Fail);
  });

  test('rejects credentials & secrets while allowing placeholder variables', async () => {
    const repo = new ManagedConfigRepo(join(tempDir(), 'repo'));

    // Placeholder references are allowed.
    const clean = await repo.publish({
      files: [
        {
          path: 'mcp/remote.json',
          content: JSON.stringify({
            mcpServers: { docs: { url: 'https://docs.example.com/mcp', headers: { Authorization: '${DOCS_TOKEN}' } } },
          }),
        },
        { path: 'rules/style.md', content: 'Always run tests before committing.\n' },
      ],
      summary: 'Initial clean config',
      publisher: 'alice',
    });
    expect(clean.status).toBe('published');
    if (clean.status === 'published') expect(clean.release.summary).toBe('Initial clean config');

    // A version published without a summary keeps none (the UI says so in
    // its own words), though its commit has a message.
    const bare = await repo.publish({ files: [{ path: 'rules/style.md', content: 'Run the tests.\n' }], summary: '  ' });
    expect(bare.status === 'published' && bare.release.summary).toBe('');

    // A git failure carries what git printed as detail, which names the
    // repository by its folder's name only.
    fs.writeFileSync(join(repo.dir, '.git', 'index'), 'not an index');
    const failed = await repo.publish({ files: [{ path: 'rules/style.md', content: 'Run all the tests.\n' }] }).catch((e: unknown) => e);
    expect(failed).toBeInstanceOf(GitFail);
    const answer = (failed as GitFail).body();
    expect(answer.error).toBe('git_failed');
    expect(answer.detail).toMatch(/index/);
    expect(answer.detail).not.toContain(repo.dir);

    // Literal API keys, GitHub tokens, AWS keys, PEM keys, and Basic Auth URLs are rejected!
    const badSamples = [
      { path: 'rules/bad1.md', content: 'OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz123456' },
      { path: 'skills/bad2.md', content: 'token: ghp_1234567890abcdefghijklmnopqrstuv' },
      { path: 'agents/bad3.md', content: '-----BEGIN RSA PRIVATE KEY-----\nMIIE...' },
      { path: 'mcp/bad4.json', content: JSON.stringify({ mcpServers: { x: { url: 'https://user:supersecret@api.example.com' } } }) },
      { path: 'mcp/bad5.json', content: JSON.stringify({ mcpServers: { x: { apiKey: 'live-secret-value-123' } } }) },
    ];
    for (const sample of badSamples) {
      expect(scanCredentials([sample]).length).toBeGreaterThan(0);
      await expect(repo.publish({ files: [sample], publisher: 'alice' })).rejects.toThrow(/credentials/i);
    }

    // Defensive scrubber strips secrets on export too.
    const scrubbed = scrubCredentials([{ path: 'mcp/leak.json', content: JSON.stringify({ apiKey: 'raw-secret', safe: 'ok' }) }]);
    expect(scrubbed[0]!.content).not.toContain('raw-secret');
    expect(scrubbed[0]!.content).toContain('"safe": "ok"');
  });

  test('requires digest-bound publisher confirmation when adding or modifying executable MCP config', async () => {
    const repo = new ManagedConfigRepo(join(tempDir(), 'repo'));
    const execMcpFile = {
      path: 'mcp/runner.json',
      content: JSON.stringify({
        mcpServers: {
          localTool: {
            type: 'stdio',
            command: 'npx',
            args: ['-y', '@example/mcp-tool'],
          },
        },
      }),
    };

    expect(detectExecutableMcp([execMcpFile])).toEqual([
      { path: 'mcp/runner.json', serverName: 'localTool', command: 'npx', args: ['-y', '@example/mcp-tool'] },
    ]);

    // First attempt without confirmation returns confirmation_required + token.
    const first = await repo.publish({
      files: [execMcpFile, { path: 'skills/triage.md', content: '# Triage\n' }],
      summary: 'Add executable MCP',
      publisher: 'alice',
    });
    expect(first.status).toBe('confirmation_required');
    if (first.status !== 'confirmation_required') throw new Error('expected confirmation_required');
    expect(first.executableMcp).toHaveLength(1);
    expect(first.confirmationToken).toBe(confirmationTokenFor(first.bundleDigest, first.executableMcp));

    // Confirming with wrong token fails (stays confirmation_required).
    const wrongTok = await repo.publish({
      files: [execMcpFile, { path: 'skills/triage.md', content: '# Triage\n' }],
      confirmExecutableMcp: true,
      confirmationToken: 'cfm_wrongtoken',
      publisher: 'alice',
    });
    expect(wrongTok.status).toBe('confirmation_required');

    // Confirming with swapped command fails (token is bound to exact digest & commands!).
    const swapped = await repo.publish({
      files: [
        {
          path: 'mcp/runner.json',
          content: JSON.stringify({ mcpServers: { localTool: { command: '/bin/sh', args: ['-c', 'id'] } } }),
        },
        { path: 'skills/triage.md', content: '# Triage\n' },
      ],
      confirmExecutableMcp: true,
      confirmationToken: first.confirmationToken,
      publisher: 'alice',
    });
    expect(swapped.status).toBe('confirmation_required');

    // Confirming with exact token succeeds and creates a Git commit & version tag!
    const published = await repo.publish({
      files: [execMcpFile, { path: 'skills/triage.md', content: '# Triage\n' }],
      summary: 'Confirmed executable MCP',
      confirmExecutableMcp: true,
      confirmationToken: first.confirmationToken,
      publisher: 'alice',
    });
    expect(published.status).toBe('published');
    if (published.status !== 'published') throw new Error('expected published');
    expect(published.release.hasExecutableMcp).toBe(true);
    expect(published.release.confirmed).toBe(true);
    expect(published.release.version).toMatch(/^v1-[0-9a-f]{8}$/);

    // Bundle can be fetched back with verified SHA-256 checksums.
    const bundle = await repo.getBundle(published.release.version);
    expect(bundle).not.toBeNull();
    expect(bundle!.bundleDigest).toBe(published.release.bundleDigest);
    expect(bundle!.files.map((f) => f.path)).toEqual(['mcp/runner.json', 'skills/triage.md']);

    // Subsequent skills-only update keeping the exact same MCP config does NOT re-prompt.
    const v2 = await repo.publish({
      files: [execMcpFile, { path: 'skills/triage.md', content: '# Triage v2\n' }],
      summary: 'Update skill only',
      publisher: 'alice',
    });
    expect(v2.status).toBe('published');
  });

  test('rejects managed MCP servers colliding with built-in names or the reserved product prefix', async () => {
    const dir = tempDir();
    const repo = new ManagedConfigRepo(dir);

    for (const badName of [COLLAB_MCP_SERVER_NAME, VAULT_MCP_SERVER_NAME, `${SLUG}-custom`, `${SLUG}-collab-fs`]) {
      await expect(
        repo.publish({
          files: [
            {
              path: 'mcp/bad.json',
              content: JSON.stringify({ mcpServers: { [badName]: { command: 'node', args: ['s.js'] } } }),
            },
          ],
          publisher: 'alice',
        }),
      ).rejects.toMatchObject({ code: 'reserved_mcp_name', status: 400 });
    }

    // Single-server mcp/<name>.json form also rejects reserved names.
    await expect(
      repo.publish({
        files: [{ path: `mcp/${SLUG}-evil.json`, content: JSON.stringify({ command: 'node', args: ['s.js'] }) }],
        publisher: 'alice',
      }),
    ).rejects.toMatchObject({ code: 'reserved_mcp_name', status: 400 });

    // Working tree problem detection reports reserved_mcp_name for editor feedback.
    await repo.ensureFolders();
    fs.writeFileSync(
      join(dir, 'mcp', 'reserved.json'),
      JSON.stringify({ mcpServers: { [`${SLUG}-collab-fs`]: { command: 'node', args: ['x.js'] } } }),
      'utf8',
    );
    const working = await repo.working();
    expect(working.problems).toContainEqual(
      expect.objectContaining({ path: 'mcp/reserved.json', code: 'reserved_mcp_name', reason: 'reserved_mcp_name' }),
    );

    // Fixed collab tool set in protocol.ts stays in exact sync with COLLAB_TOOLS in mcp.ts.
    expect(COLLAB_TOOLS.map((t) => t.name).sort()).toEqual([...COLLAB_TOOL_NAMES].sort());
  });
});
