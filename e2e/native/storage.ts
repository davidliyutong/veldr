// Seed the old owner before starting an isolated packaged workspace.
// Exercise the same extension and state worker realms as an installed Hub.
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { smokeEnvironment } from '../../backend/scripts/desktop-smoke.ts';
import { hubDBBeside, withShared } from '../../backend/shared/store/index.ts';
import { pluginPaths } from '../../backend/shared/plugins/storage.ts';
import { WhiteboardStore } from '../../plugins/whiteboard/hub/store.ts';

const executable = resolve(process.argv[2]);
// Install an actual multi-module ZIP larger than one service message.
// Its route must work on a fresh, independently supervised workspace.
function largePlugin(home: string, instance: string) {
  const env = { HOME: home, USERPROFILE: home, PATH: '/usr/bin:/bin', SHELL: '/bin/sh' };
  const run = (...args: string[]) => {
    const result = spawnSync(executable, ['plugin', ...args], { cwd: home, env, encoding: 'utf8', timeout: 30000 });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const board = join(home, 'whiteboard.zip');
  const packed = run('pack', join(import.meta.dir, '../../plugins/whiteboard'), '--out', board);
  run('install', board, '--allow-unsigned', packed.sha256, '--instance', instance);
  const dir = 'largeprobe';
  run('init', dir);
  for (const side of ['ui', 'extension']) {
    const payload = createHash('shake256', { outputLength: (4 << 20) + 16384 })
      .update(side)
      .digest('base64');
    appendFileSync(join(home, dir, side, 'index.ts'), '\nexport const fixture="' + payload + '";\n');
  }
  const file = join(home, dir + '.zip');
  const { sha256 } = run('pack', dir, '--out', file);
  const bytes = statSync(file).size;
  assert.ok(bytes > 8 << 20);
  assert.equal(createHash('sha256').update(readFileSync(file)).digest('hex'), sha256);
  const state = run('install', file, '--allow-unsigned', sha256, '--instance', instance);
  assert.equal(state.running, false);
  assert.ok(state.plugins.some((p: { id: string; digest: string }) => p.id === dir && p.digest === sha256));
  return bytes;
}

const out = mkdtempSync('/tmp/hie-store-');
try {
  process.env.E2E_DIR = out;
  const { Instance } = await import('../harness/instance.ts');
  const { paths } = await import('../harness/paths.ts');
  mkdirSync(paths.agents);
  await smokeEnvironment(executable, paths.agents);
  symlinkSync(executable, paths.hub);
  mkdirSync(paths.fakeBin);
  const marker = join(out, 'probe');
  writeFileSync(
    join(paths.fakeBin, 'codex'),
    '#!/bin/sh\n[ "$1" = "--version" ] || exit 1\necho probe >> ' + marker + '\necho codex-cli 0.190.0\n',
    { mode: 0o700 },
  );
  const text = '测试'.repeat(1500000);
  let source = '',
    target = '',
    id = '';
  let pluginBytes = 0;
  const hub = await Instance.start({
    args: ['--offline'],
    settings: { 'purpose.ai.explain': 'codex/' },
    prepare(instance) {
      pluginBytes = largePlugin(instance.home, instance.name);
      const base = join(instance.home, '.' + paths.slug + '-' + instance.name);
      source = hubDBBeside(join(base, 'settings.json'), 'settings');
      target = pluginPaths(base, 'whiteboard')!.database;
      const store = new WhiteboardStore(source, () => {});
      const entry = store.create({ title: 'Legacy', workspaces: [], nowMs: 101, data: { elements: [{ id: 'one', type: 'text', text }] } });
      if (!entry.ok) throw Error('cannot stage the legacy scene');
      id = entry.board.id;
    },
  });
  try {
    const greeting = await hub.api<{ message: string }>('GET', '/api/p/largeprobe/hello');
    assert.equal(greeting.message, '👋');
    const list = await hub.api<{ boards: { id: string }[] }>('GET', '/api/p/whiteboard/boards');
    assert.deepEqual(
      list.boards.map((b) => b.id),
      [id],
    );
    const status = await hub.api<{ tasks: { explain: { ready: boolean; reason?: string } } }>('GET', '/api/p/ai/status');
    assert.equal(status.tasks.explain.ready, true, JSON.stringify(status.tasks.explain));
    assert.match(readFileSync(marker, 'utf8'), /probe/);
    await hub.stopHub(false);
    withShared(source, (db) => assert.ok(!db.get("SELECT 1 FROM sqlite_master WHERE name='whiteboards'")));
    withShared(target, (db) => {
      const value = db.get<{ data: string }>('SELECT data FROM whiteboards WHERE id=?', id);
      assert.ok(value && JSON.parse(value.data).elements[0].text === text);
    });
    console.log(JSON.stringify({ migrated: Buffer.byteLength(text), oneShotProbe: true, pluginBytes }));
  } catch (error) {
    console.error(hub.logs());
    throw error;
  } finally {
    await hub.stop();
  }
} finally {
  rmSync(out, { recursive: true, force: true });
}
