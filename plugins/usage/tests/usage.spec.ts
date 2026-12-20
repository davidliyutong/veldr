// @covers-plugin usage pricing ai
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { PluginsDocument } from '../../../packages/hub-contract/src/plugins';
import { switchHot } from '../../../e2e/harness/settings';
import { execFileSync } from 'node:child_process';
import { paths, repoRoot } from '../../../e2e/harness/paths';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, expect } from '../../../e2e/harness/fixtures';
import { showPanel } from '../../../e2e/harness/ui';

// Seed a previous successful download before the isolated hub starts.
test.use({
  instanceOptions: {
    prepare(instance) {
      const settings = join(instance.home, '.' + paths.slug + '-' + instance.name, 'settings.json');
      execFileSync(
        'bun',
        [
          '-e',
          `
 import {PricingStore} from './plugins/pricing/hub/store.ts';
 import {hubDBBeside} from './backend/shared/store/index.ts';
 import {fixturePricing} from './backend/shared/testdata/pricing.ts';
 const store=new PricingStore(hubDBBeside(process.argv.at(-1),'settings'));
 try{store.replace(fixturePricing,new Date().toISOString())}finally{store.close()}
 `,
          settings,
        ],
        { cwd: repoRoot },
      );
    },
  },
});
interface Cost {
  priceVersion: string;
  machines: Record<string, { priceVersion?: string; prefixConflicts?: number }>;
  rows: { provider: string; model: string; cost: number; priced: boolean; machine: string }[];
}

function seedCost(instance: { home: string; work: string }, id = '1') {
  // One assistant message of claude-opus-5-5: 1M input tokens at $4 and
  // 100k output tokens at $20 per million make $6.
  const dir = join(instance.home, '.claude', 'projects', '-work');
  mkdirSync(dir, { recursive: true });
  const line = {
    type: 'assistant',
    timestamp: new Date().toISOString(),
    uuid: '00000000-0000-4000-8000-00000000000' + id,
    cwd: instance.work,
    message: {
      role: 'assistant',
      id: 'msg_e2e' + id,
      model: 'claude-opus-5-5',
      usage: { input_tokens: 1_000_000, output_tokens: 100_000 },
    },
  };
  writeFileSync(join(dir, '00000000-0000-4000-8000-0000000000a' + id + '.jsonl'), JSON.stringify(line) + '\n');
}

test('AI usage retains recorded charges when a custom rate changes', async ({ app, instance }) => {
  seedCost(instance);
  const cost = await instance.api<Cost>('GET', '/api/p/usage/cost?days=7&tz=0');
  const price = await instance.api<{ version: string }>('GET', '/api/p/pricing');
  expect(price.version).toHaveLength(64);
  expect(cost.priceVersion).toBe(price.version);
  expect(cost.machines.local.priceVersion).toBe(price.version);
  expect(cost.rows).toEqual([
    expect.objectContaining({
      provider: 'claude',
      model: 'claude-opus-5-5',
      cost: 6,
      priced: true,
      priceBasis: ['exact'],
      machine: 'local',
    }),
  ]);
  const panel = await showPanel(app, 'AI Usage');
  await expect(panel).toContainText('Claude $6.00');
  await expect(panel).toContainText('claude-opus-5-5');

  seedCost(instance, '2');
  // The user's price for the model: $1 in, $0.5 cached, $10 out → $2.
  await instance.api('PUT', '/api/backend/settings', { key: 'pricing.prices', value: ['claude-opus-5-5 1 0.5 10'] });
  const after = await instance.api<Cost>('GET', '/api/p/usage/cost?days=7&tz=0');
  expect(after.rows).toEqual([expect.objectContaining({ cost: 8, priced: true, priceBasis: expect.arrayContaining(['exact', 'user']) })]);
  await expect(panel).toContainText('Claude $8.00');
});

test('AI and usage stay live when pricing is withdrawn and reprice after publication', async ({ app, instance }) => {
  const server = createServer((req, res) => {
    if (req.url !== '/v1/chat/completions') {
      res.writeHead(404).end();
      return;
    }
    req.resume();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        model: 'quoted-test',
        choices: [{ message: { role: 'assistant', content: 'ok' } }],
        usage: { prompt_tokens: 100, completion_tokens: 50 },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const doc = () => instance.api<PluginsDocument>('GET', '/api/plugins');
  const consumers = (d: PluginsDocument) => d.plugins.filter((p) => p.id === 'ai' || p.id === 'usage').map((p) => p.state);
  const set = (key: string, value: unknown) => instance.api('PUT', '/api/backend/settings', { key, value });
  const totals = async () =>
    (await instance.api<{ totals: { requests: number; costUsdMicros: number } }>('GET', '/api/p/ai/usage?range=all')).totals;
  const run = (text: string) => instance.api('POST', '/api/p/ai/run', { task: 'explain', text });
  const cost = () => instance.api<Cost>('GET', '/api/p/usage/cost?days=7&tz=0');
  try {
    await set('usage.refresh', 'manual');
    await set('pricing.prices', ['quoted-test 10 1 20']);
    await switchHot(instance, 'ai', true);
    const provider = await instance.api<{ id: string }>('POST', '/api/p/providers', {
      type: 'openai-compatible',
      name: 'Cost Test',
      baseUrl: 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1',
      apiKey: 'fixture-only',
    });
    await set('purpose.ai.explain', provider.id + '/quoted-test');
    const before = await doc();
    expect(consumers(before)).toEqual([expect.objectContaining({ kind: 'active' }), expect.objectContaining({ kind: 'active' })]);
    await switchHot(instance, 'pricing', false);
    seedCost(instance);
    expect((await cost()).rows[0]).toMatchObject({ input: 1_000_000, cost: 0, priced: false });
    expect(await run('no quote')).toMatchObject({ text: 'ok' });
    expect(await totals()).toMatchObject({ requests: 1, inputTokens: 100, outputTokens: 50, costUsdMicros: 0 });
    expect(consumers(await doc())).toEqual(consumers(before));
    const panel = await showPanel(app, 'AI Usage');
    await expect(panel.locator('[data-pricing-off]')).toBeVisible();
    await expect(panel.locator('[data-ai-usage-summary]')).toBeVisible();
    await switchHot(instance, 'pricing', true);
    await expect(panel.locator('[data-pricing-off]')).toHaveCount(0);
    await expect(panel).toContainText('Claude $6.00');
    expect((await cost()).rows[0]).toMatchObject({ cost: 6, priced: true });
    expect(await run('fresh quote')).toMatchObject({ text: 'ok' });
    await expect.poll(totals).toMatchObject({ requests: 2, costUsdMicros: 4000 });
    const after = await doc();
    expect([after.generation, after.bootId, consumers(after)]).toEqual([before.generation, before.bootId, consumers(before)]);
    await switchHot(instance, 'ai', false);
    await expect(panel.locator('[data-ai-usage-summary]')).toHaveCount(0);
    await switchHot(instance, 'ai', true);
    await expect(panel.locator('[data-ai-usage-summary]')).toBeVisible();
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('AI usage reads OpenCode’s database on the machine, its steps at the cost OpenCode recorded', async ({ instance }) => {
  // A database of OpenCode's, its writer gone: the machine reads it
  // read-only (the TypeScript side in a worker thread of SQLite's).
  const dir = join(instance.home, '.local', 'share', 'opencode');
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, 'opencode.db'));
  db.exec(
    'CREATE TABLE message (id text PRIMARY KEY, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL)',
  );
  const now = Date.now();
  const step = {
    role: 'assistant',
    time: { created: now },
    modelID: 'deepseek-v4-flash',
    providerID: 'deepseek',
    cost: 0.25,
    path: { cwd: instance.work },
    tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
  };
  db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)').run('msg_e2e', 'ses_1', now, now, JSON.stringify(step));
  db.close();

  const cost = await instance.api<Cost>('GET', '/api/p/usage/cost?days=7&tz=0');
  expect(cost.rows).toEqual([
    expect.objectContaining({
      provider: 'opencode',
      model: 'deepseek-v4-flash',
      cost: 0.25,
      priced: true,
      priceBasis: ['recorded'],
      machine: 'local',
    }),
  ]);
});

test('an unrecognized variant has a prefix warning but is absent from the diagnostic summary by name', async ({ app, instance }) => {
  const dir = join(instance.home, '.claude', 'projects', '-work');
  mkdirSync(dir, { recursive: true });
  const model = 'claude-opus-5-5-private-variant';
  const line = {
    type: 'assistant',
    timestamp: new Date().toISOString(),
    uuid: '00000000-0000-4000-8000-000000000023',
    cwd: instance.work,
    message: { role: 'assistant', id: 'msg_missing', model, usage: { input_tokens: 10000, output_tokens: 30 } },
  };
  writeFileSync(join(dir, '00000000-0000-4000-8000-0000000000bb.jsonl'), JSON.stringify(line) + '\n');
  const cost = await instance.api<Cost>('GET', '/api/p/usage/cost?days=7&tz=0');
  expect(cost.machines.local.prefixConflicts).toBe(1);
  expect(cost.rows).toEqual([expect.objectContaining({ priceBasis: ['prefix-conflict'], model, cost: 0, priced: false })]);
  const panel = await showPanel(app, 'AI Usage');
  // Folded into one line that counts it; opened, it names the model.
  const notes = panel.locator('[data-price-notes]');
  await expect(notes.locator('summary')).toHaveText('About these prices · without a price: 1');
  await notes.locator('summary').click();
  await expect(notes).toContainText('Without prices (tokens counted, no cost): claude/' + model);
  await app.getByRole('navigation', { name: 'Panels' }).getByRole('button', { name: 'Output', exact: true }).click();
  await app.getByRole('button', { name: 'Review Diagnostics…' }).click();
  const preview = app.locator('.output-preview pre');
  await expect(preview).toContainText('"ambiguous": 1');
  await expect(preview).not.toContainText(model);
});

test.describe('offline usage', () => {
  test.use({ instanceOptions: { args: ['--offline'], settings: { 'usage.refresh': 'adaptive' } } });
  test('a headless offline hub refuses external checks and keeps token counts and hides costs in Electron', async ({ app, instance }) => {
    seedCost(instance);
    const snapshot = await instance.api('GET', '/api/p/usage?watch=1');
    expect(snapshot).toMatchObject({ offline: true, interval: 0, polling: false, status: {} });
    for (const path of ['/api/p/pricing/check', '/api/p/usage/refresh', '/api/m/local/p/usage/agy-read']) {
      const reply = await instance.fetch('POST', path);
      expect(reply.status).toBe(400);
      expect(await reply.json()).toMatchObject({ error: 'offline' });
    }
    const panel = await showPanel(app, 'AI Usage');
    await expect(panel).toContainText('Hub offline');
    await expect(panel).toContainText('Claude Unknown');
    const costs = await instance.api<Cost>('GET', '/api/p/usage/cost?days=7&tz=0');
    expect(costs.rows[0]).toMatchObject({ input: 1000000, output: 100000, cost: 0, priced: false });
    await expect(panel.locator('[data-action="usage.refresh"]')).toHaveAttribute('aria-disabled', 'true');
  });
});
