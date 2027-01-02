import { test, expect } from 'bun:test';
import { chmodSync, linkSync, mkdirSync, realpathSync, renameSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from '../../../../../backend/shared/testdata/tempdir.ts';
import { COLLAB_MCP_SERVER_NAME as name } from '../../../../../backend/shared/contracts/managedMcp.ts';
import { installBridge } from '../../pi/extension.ts';

const server = { name, command: '/test/program', args: ['collab-mcp'], env: {} };
const params = { builtinCollabMcpName: name, mcpServers: [server] };
test('Pi accepts only a host-supplied collaboration server and requires proof of registration', () => {
  const dir = realpathSync(tempDir('pi-bridge-'));
  expect(installBridge(dir, {})).toBeUndefined();
  for (const p of [
    { mcpServers: [server] },
    { ...params, mcpServers: [server, server] },
    { ...params, mcpServers: [{ ...server, command: 'other' }] },
    { ...params, builtinCollabMcpName: 'alien' },
  ]) {
    expect(() => installBridge(dir, p)).toThrow();
  }
  const installed = installBridge(dir, params)!;
  installed.verify();
  expect(() => installed.ready({ commands: [{ name: 'bridge', source: 'extension' }] })).toThrow();
  installed.remove();
  chmodSync(dir, 0o755);
  expect(() => installBridge(dir, params)).toThrow();
});

test('Pi rejects modified, replaced and linked extensions, including an identical copy', () => {
  const base = realpathSync(tempDir('pi-bridge-'));
  for (const op of ['change', 'replace', 'symbolic', 'hard', 'parent']) {
    const dir = join(base, op);
    mkdirSync(dir, { mode: 0o700 });
    const installed = installBridge(dir, params)!;
    const file = installed.file;
    const original = readFileSync(file);
    const other = join(base, op + '.bak');
    if (op === 'change') {
      chmodSync(file, 0o600);
      writeFileSync(file, Buffer.alloc(original.length));
      chmodSync(file, 0o400);
    } else if (op === 'parent') {
      renameSync(dir, other);
      symlinkSync(other, dir);
    } else if (op === 'hard') linkSync(file, other);
    else {
      renameSync(file, other);
      if (op === 'symbolic') symlinkSync(other, file);
      else writeFileSync(file, original, { mode: 0o400 });
    }
    expect(() => installed.verify()).toThrow();
    expect(() => installed.remove()).toThrow();
  }
});
