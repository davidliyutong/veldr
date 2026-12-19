import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, mkdirSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { Instance } from '../harness/instance';
import { paths } from '../harness/paths';
import { waitFor } from '../harness/wait';

const hub = await Instance.start({
  args: ['--offline'],
  settings: {
    'plugins.pricing.enabled': true,
    'pricing.prices': ['gpt-5 1 0 1'],
    'plugins.vscode.enabled': true,
    'plugins.ai.enabled': true,
  },
});
try {
  const prices = await hub.api<{ offline: boolean; version: string; attemptedAt?: string }>('GET', '/api/p/pricing');
  assert.equal(prices.offline, true);
  assert.equal(prices.version, '');
  assert.equal(prices.attemptedAt, undefined);
  const alias = 'offline-node';
  const key = readFileSync('/tmp/host.pub', 'utf8').trim();
  appendFileSync(join(hub.home, '.' + paths.slug + '-' + hub.name, 'known_hosts'), alias + ' ' + key + '\n');
  mkdirSync(join(hub.home, '.ssh'), { mode: 0o700, recursive: true });
  copyFileSync('/tmp/config', join(hub.home, '.ssh', 'config'));
  await hub.api('POST', '/api/machines', { target: alias, label: alias });
  await waitFor(async () => (await hub.machines()).some((m) => m.id !== 'local' && m.status === 'ready'), {
    what: 'offline SSH deployment',
    timeout: 45_000,
  });
  assert.equal((await hub.fetch('POST', '/api/m/local/code/start')).status, 202);
  const status = await waitFor(
    async () => {
      const s = await hub.api<{ phase: string; error?: string }>('GET', '/api/m/local/code/status');
      return s.phase === 'error' ? s : undefined;
    },
    { what: 'missing offline code-server' },
  );
  assert.match(status.error ?? '', /offline/i);
  assert.equal((await hub.api<{ offline: boolean }>('GET', '/api/p/usage?watch=1')).offline, true);
  for (const path of [
    '/api/p/usage/refresh',
    '/api/p/deps/check',
    '/api/p/pricing/check',
    '/api/p/ai/models/silero-vad/install',
    '/api/remote/cloud/login',
    '/api/m/local/p/chat/new',
  ]) {
    const chat = path.endsWith('/new');
    const res = await hub.fetch('POST', path, chat ? { kind: 'claude', cwd: hub.work } : undefined);
    const body = (await res.json()) as { error: string };
    console.log(path, res.status, body.error);
    assert.equal(body.error, chat ? 'sdk_unavailable' : 'offline', path);
  }
} catch (e) {
  console.error(hub.logs());
  throw e;
} finally {
  await hub.stop();
}
