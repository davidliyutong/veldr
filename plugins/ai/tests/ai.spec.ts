import { switchHot } from '../../../e2e/harness/settings.ts';
// Hub AI Assistant (docs/features/43-ai-assistant.md): default-off plugin
// gating, Settings › Plugins enablement and AI Settings UI, offline API
// validation and same-origin AudioWorklet CSP, Git panel
// CommitButton integration, and a diff's hunk review in the real editor
// (each hunk's chip in a row of its own, covering no code, clickable).

import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { providerEditPath, type ProviderView } from '../../providers/shared/contract';
import { expect, test } from '../../../e2e/harness/fixtures';
import { git, gitConfig, repo } from '../../../e2e/harness/git';
import { repoRoot } from '../../../e2e/harness/paths';
import { cdInTerminal, newTerminalTab, showPanel, terminalOfPane } from '../../../e2e/harness/ui';

interface AiStatus {
  tasks: Record<string, { ready: boolean; provider: string; model: string; reason?: string; cloud: boolean }>;
  engines: { llama: { available: boolean }; speech: { available: boolean } };
  models: Array<{ id: string; role: string; state: string; license: string }>;
  cache: { entries: number; bytes: number; maxBytes: number; ttlDays: number };
}

test('model picker invalidates cached lists on same-hint key rotation and only refreshes on demand', async ({ app, instance }) => {
  let reads = 0;
  const server = createServer((req, res) => {
    if (req.url !== '/v1/models') {
      res.writeHead(404).end();
      return;
    }
    reads++;
    const model = req.headers.authorization === 'Bearer abc-first-1234' ? 'first-private-model' : 'second-private-model';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: model }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const provider = await instance.api<ProviderView>('POST', '/api/p/providers', {
      type: 'openai-compatible',
      name: 'Catalog Test',
      baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
      apiKey: 'abc-first-1234',
    });
    const path = '/api/p/providers';
    await instance.api('POST', path + providerEditPath(provider, '/models'), {});
    await app.locator('.sidebar-head button').last().click();
    const dialog = app.locator('[role=tabpanel] .settings-page');
    await dialog
      .locator('.settings-nav button')
      .filter({ hasText: /^AI Providers$/ })
      .click();
    await dialog.locator(`[data-provider="${provider.id}"] .provider-row-open`).click();
    const models = dialog.locator('[data-provider-models]');
    await expect(models).toContainText('first-private-model');
    const rotated = await instance.api<ProviderView>('PUT', path + providerEditPath(provider, '/key'), { apiKey: 'abc-other-1234' });
    expect(rotated.modelRevision).not.toBe(provider.modelRevision);
    await expect(models).toBeVisible();
    await expect(models).not.toContainText('first-private-model');
    expect((await instance.api<{ models: unknown[] }>('GET', path + '/' + provider.id + '/models')).models).toEqual([]);
    expect(reads).toBe(1);
    await instance.api('POST', path + providerEditPath(rotated, '/models'), {});
    await expect(models).toContainText('second-private-model');
    await expect(models).not.toContainText('first-private-model');
    expect(reads).toBe(2);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('AI Assistant is off by default, enables in Settings, validates API inputs, and serves AudioWorklet same-origin', async ({
  app,
  instance,
}) => {
  // Default-off: every /api/p/ai/* route refuses with 404 plugin_disabled.
  for (const [method, path, body] of [
    ['GET', '/api/p/ai/status', undefined],
    ['GET', '/api/p/ai/usage', undefined],
    ['GET', '/api/p/ai/cache', undefined],
    ['GET', '/api/p/ai/models', undefined],
    ['POST', '/api/p/ai/run', { task: 'explain', text: 'const x = 1;' }],
  ] as const) {
    const res = await instance.fetch(method, path, body);
    expect(res.status, `${method} ${path}`).toBe(404);
    expect(await res.json()).toMatchObject({ error: 'plugin_disabled' });
  }

  // Enable AI Assistant through Settings › Plugins in the UI.
  await app.locator('.sidebar-head button').last().click();
  const dialog = app.locator('[role=tabpanel] .settings-page');
  await expect(dialog).toBeVisible();
  await dialog
    .locator('.settings-nav button')
    .filter({ hasText: /^Plugins$/ })
    .click();
  const aiRow = dialog.locator('[data-plugins-page] [data-plugin="ai"]');
  await expect(aiRow).toBeVisible();
  await aiRow.locator('[role=switch]').click();

  // Status route is now live and lists all 7 tasks and the local models.
  await expect.poll(async () => (await instance.fetch('GET', '/api/p/ai/status')).status, { timeout: 10_000 }).toBe(200);
  const status = await instance.api<AiStatus>('GET', '/api/p/ai/status');
  expect(Object.keys(status.tasks).sort()).toEqual(['commit', 'complete', 'explain', 'polish', 'review', 'speech', 'translate']);
  expect(status.models.map((m) => m.id)).toEqual([
    'qwen2.5-coder-0.5b-fim',
    'qwen2.5-coder-1.5b-fim',
    'qwen2.5-coder-3b-fim',
    'qwen2.5-1.5b-instruct',
    'sensevoice-int8',
    'silero-vad',
  ]);

  // The AI assistant's page: read-only summary of all 7 tasks linking to
  // Settings › AI Providers › Purposes, then translation, dictation and
  // completion; statistics and the review cache on tabs of their own.
  await dialog
    .locator('.settings-nav button')
    .filter({ hasText: /^AI Assistant$/ })
    .click();
  await expect(dialog.locator('[data-ai-models-summary] .ai-task-row')).toHaveCount(7);
  await expect(dialog.locator('.ai-task-row .picker-button')).toHaveCount(0);
  await expect(dialog).toContainText('Inline completion');
  await expect(dialog).not.toContainText('OPENAI_API_KEY');
  await dialog.locator('[role=tab][data-value="cache"]').click();
  await expect(dialog).toContainText('Cached review explanations');
  await dialog.locator('[role=tab][data-value="settings"]').click();

  // Following a task summary link opens canonical Settings › AI Providers › Purposes with all 7 task pickers.
  await dialog.locator('[data-ai-models-summary] .ai-task-row button.link').first().click();
  await expect(dialog.locator('.providers-purpose[data-key^="purpose.ai."]:not([data-key$=".fallback"]) .picker-button')).toHaveCount(7);

  // Settings › AI: add an OpenAI-compatible endpoint with a key; the key is never answered.
  const providers = await instance.api<{ providers: Array<{ id: string; type: string }> }>('GET', '/api/p/providers');
  const registry = JSON.parse(readFileSync(join(repoRoot, 'spec/generated/registry.json'), 'utf8')) as {
    agents: { id: string; chat?: { isolation?: string } }[];
  };
  const subscriptions = registry.agents.filter((a) => a.chat?.isolation).map((a) => a.id);
  expect(subscriptions).toContain('pi');
  expect(providers.providers.map((p) => p.id)).toEqual([...subscriptions, 'local']);
  const created = await instance.api<ProviderView>('POST', '/api/p/providers', {
    type: 'openai-compatible',
    name: 'Local LLM',
    baseUrl: 'http://127.0.0.1:9/v1',
    apiKey: 'sk-e2e-secret-0123456789',
  });
  expect(created).toMatchObject({ id: 'local-llm', key: { set: true, hint: 'sk-…6789' } });
  expect(JSON.stringify(await instance.api('GET', '/api/p/providers'))).not.toContain('sk-e2e-secret');
  expect(JSON.stringify(await instance.api('GET', '/api/backend/settings'))).not.toContain('sk-e2e-secret');
  // An http endpoint on a public host is refused.
  expect(
    (await instance.fetch('POST', '/api/p/providers', { type: 'openai-compatible', name: 'x', baseUrl: 'http://example.com/v1' })).status,
  ).toBe(400);

  // A task with no model chosen says so; one on the endpoint fails with what the endpoint did.
  const unconfigured = await instance.fetch('POST', '/api/p/ai/run', { task: 'explain', text: 'const x = 1;' });
  expect(unconfigured.status).toBe(400);
  expect(await unconfigured.json()).toMatchObject({ error: 'not_configured' });
  await instance.fetch('PUT', '/api/backend/settings', { key: 'purpose.ai.explain', value: 'local-llm/qwen2.5' });
  const unreachable = await instance.fetch('POST', '/api/p/ai/run', { task: 'explain', text: 'const x = 1;' });
  expect(unreachable.status).toBe(502);
  // Which entry and model (provider), and what the network said (detail: the host and its error code).
  const said = (await unreachable.json()) as { error: string; provider: unknown; detail: string };
  expect(said).toMatchObject({ error: 'upstream_unreachable', provider: { id: 'local-llm', model: 'qwen2.5' } });
  expect(said.detail).toMatch(/^127\.0\.0\.1:9: \S/);

  // Removing the provider resets the purpose that used it.
  expect((await instance.fetch('DELETE', '/api/p/providers' + providerEditPath(created))).status).toBe(200);
  await expect
    .poll(
      async () =>
        (await instance.api<{ values: Record<string, { value: unknown }> }>('GET', '/api/backend/settings')).values['purpose.ai.explain']
          ?.value,
    )
    .toBe('');

  const badLang = await instance.fetch('POST', '/api/p/ai/run', { task: 'translate', text: 'hi', targetLanguage: 'not valid!' });
  expect(badLang.status).toBe(400);
  expect(await badLang.json()).toMatchObject({ error: 'bad_request' });

  const tooLarge = await instance.fetch('POST', '/api/p/ai/run', { task: 'explain', text: 'a'.repeat(520 * 1024) });
  expect(tooLarge.status).toBe(413);
  expect(await tooLarge.json()).toMatchObject({ error: 'too_large' });

  expect((await instance.fetch('GET', '/api/p/ai/usage?range=30d')).status).toBe(200);
  expect((await instance.fetch('GET', '/api/p/ai/cache')).status).toBe(200);
  expect((await instance.fetch('GET', '/api/p/ai/models')).status).toBe(200);
  const cleared = await instance.api<{ ok: boolean; removed: number }>('DELETE', '/api/p/ai/cache', { scope: 'all' });
  expect(cleared).toEqual({ ok: true, removed: 0 });

  // Same-origin AudioWorklet is served from the UI origin without relaxing script-src CSP.
  const uiAssets = await app.evaluate(async () => {
    const indexRes = await fetch('/');
    const workletRes = await fetch('/ai-pcm-worklet.js');
    return {
      csp: indexRes.headers.get('content-security-policy') ?? '',
      workletStatus: workletRes.status,
      workletText: await workletRes.text(),
    };
  });
  expect(uiAssets.csp).toContain("script-src 'self'");
  expect(uiAssets.csp).not.toMatch(/script-src[^;]*(?:blob:|data:)/);
  expect(uiAssets.workletStatus).toBe(200);
  expect(uiAssets.workletText).toContain("registerProcessor('ai-pcm-worklet'");
});

test("Git Source Control mounts the CommitButton when AI Assistant is enabled, opens the task's model with none chosen, is disabled with 0 staged files, and detaches when disabled", async ({
  app,
  instance,
  term,
}) => {
  gitConfig(instance);
  const workRepo = join(instance.work, 'ai-demo');
  repo(instance, workRepo, { 'hello.ts': 'export const n = 1;\n' });
  writeFileSync(join(workRepo, 'hello.ts'), 'export const n = 2;\n');

  await switchHot(instance, 'ai', true);

  await newTerminalTab(app);
  await cdInTerminal(app, term, await terminalOfPane(term, 1), workRepo);
  const panel = await showPanel(app, 'Source Control');
  const commitBtn = panel.locator('.ai-commit-btn');
  await expect(commitBtn).toBeVisible();
  // No model chosen: the button opens the task's purpose in Settings › AI.
  await expect(commitBtn).toBeEnabled();
  await commitBtn.click();
  await expect(app.locator('[role=tabpanel] .settings-page .providers-purpose[data-key="purpose.ai.commit"]')).toBeVisible();
  // With a model chosen and nothing staged, it is disabled.
  await instance.api('POST', '/api/p/providers', { type: 'openai', name: 'Work', apiKey: 'sk-e2e-0123456789abcd' });
  await instance.api('PUT', '/api/backend/settings', { key: 'purpose.ai.commit', value: 'work/gpt-5-mini' });
  await app.locator('.tab:not(.settings-tab)').first().click();
  await expect(commitBtn).toBeDisabled();

  // Turning plugins.ai.enabled back off detaches AI UI hooks cleanly.
  await switchHot(instance, 'ai', false);
  await expect(commitBtn).toHaveCount(0);
});

test('a commit message goes on while the sidebar is hidden', async ({ app, instance, term }) => {
  let answer: (() => void) | undefined;
  let closed = false;
  const server = createServer((req, res) => {
    if (!req.url?.endsWith('/chat/completions')) return void res.writeHead(404).end();
    res.on('close', () => (closed ||= !res.writableEnded));
    answer = () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const message = { role: 'assistant', content: 'feat: written behind the sidebar' };
      res.end(
        JSON.stringify({
          id: 'c1',
          object: 'chat.completion',
          model: 'fake-model',
          choices: [{ index: 0, message, finish_reason: 'stop' }],
        }),
      );
    };
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const provider = await instance.api<ProviderView>('POST', '/api/p/providers', {
      type: 'openai-compatible',
      name: 'Commit Test',
      baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
      apiKey: 'commit-test-key',
    });
    await switchHot(instance, 'ai', true);
    await instance.api('PUT', '/api/backend/settings', { key: 'purpose.ai.commit', value: `${provider.id}/fake-model` });
    gitConfig(instance);
    const dir = join(instance.work, 'behind');
    repo(instance, dir, { 'a.txt': 'one\n' });
    writeFileSync(join(dir, 'a.txt'), 'two\n');
    git(instance, dir, 'add', 'a.txt');
    await newTerminalTab(app);
    await cdInTerminal(app, term, await terminalOfPane(term, 1), dir);
    const panel = await showPanel(app, 'Source Control');
    const write = panel.locator('.ai-commit-btn');
    await expect(write).not.toHaveAttribute('aria-disabled', 'true');
    await write.click();
    await expect.poll(() => !!answer).toBe(true);
    await app.getByRole('navigation', { name: 'Panels' }).getByRole('button', { name: 'Source Control', exact: true }).click();
    await expect(write).toHaveCount(0);
    answer!();
    await showPanel(app, 'Source Control');
    await expect(app.locator('.git-message')).toHaveValue('feat: written behind the sidebar');
    expect(closed).toBe(false);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("a diff's hunk review: each hunk's chip in a row of its own above it, covering no code, and a click explains it", async ({
  app,
  instance,
  term,
}, testInfo) => {
  // An OpenAI-compatible endpoint on loopback that explains every hunk the prompt names.
  const asked: string[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      const ids = [...new Set(body.match(/p\d+_h-[0-9a-f]{16}(?:~\d+)?/g) ?? [])];
      asked.push(...ids);
      const content = JSON.stringify({ items: ids.map((hunkId) => ({ hunkId, summary: 'Renames the section.' })) });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ model: 'fake-model', choices: [{ message: { role: 'assistant', content } }], usage: {} }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    gitConfig(instance);
    const workRepo = join(instance.work, 'review-demo');
    const long = 'A line long enough to run under where a floating chip would sit, '.repeat(3);
    const lines = Array.from({ length: 12 }, (_, i) => `${i + 1}. **Item ${i + 1}**: ${long}`);
    repo(instance, workRepo, { 'NOTES.md': lines.join('\n') + '\n' });
    // A hunk at the very top and one in the middle.
    const edited = lines.map((l, i) => (i === 0 ? `1. **Renamed**: ${long}` : i === 5 ? `6. **Audit**: ${long}` : l));
    writeFileSync(join(workRepo, 'NOTES.md'), edited.join('\n') + '\n');

    await switchHot(instance, 'ai', true);
    const port = (server.address() as AddressInfo).port;
    const provider = await instance.api<{ id: string }>('POST', '/api/p/providers', {
      type: 'openai-compatible',
      name: 'Fake',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: 'sk-e2e-fake-0123456789',
    });
    await instance.api('PUT', '/api/backend/settings', { key: 'purpose.ai.review', value: `${provider.id}/fake-model` });

    await newTerminalTab(app);
    await cdInTerminal(app, term, await terminalOfPane(term, 1), workRepo);
    const panel = await showPanel(app, 'Source Control');
    await panel.getByRole('tree', { name: 'Changes' }).locator('[role="treeitem"][data-path="NOTES.md"]').click();
    const diff = app.locator('.git-diff').filter({ has: app.locator('.git-diff-host:not([hidden])') });
    // Its pane: the header (one row) has the diff's count and its controls.
    const header = app.locator('.pane').filter({ has: diff }).locator('.pane-header');
    // The editor's own diff is computed (the chips come from the models' texts first).
    await expect(header.getByText('2 changes', { exact: true })).toBeVisible();
    // Room for the two sides: Monaco shows a narrow diff inline.
    await app.getByRole('navigation', { name: 'Panels' }).getByRole('button', { name: 'Source Control', exact: true }).click();
    await expect(panel).toBeHidden();
    const chips = diff.locator('.ai-hunk-head .ai-hunk-chip');
    await expect(chips).toHaveCount(2);
    await expect(chips.first()).toHaveText('Explain hunk');

    // No chip shares a row with a line of code (or a deletion's lines), and
    // nothing covers it where it is clicked.
    const covered = async () =>
      diff.evaluate((root) => {
        const out: string[] = [];
        const rows = [...root.querySelectorAll('.editor.modified .view-line, .editor.modified .view-lines.line-delete')].map((l) =>
          l.getBoundingClientRect(),
        );
        for (const chip of root.querySelectorAll<HTMLElement>('.ai-hunk-head .ai-hunk-chip')) {
          const r = chip.getBoundingClientRect();
          if (r.height === 0) continue;
          for (const l of rows)
            if (l.height > 0 && r.top < l.bottom - 0.5 && r.bottom > l.top + 0.5)
              out.push(`${chip.textContent} over a line (${r.top}-${r.bottom} over ${l.top}-${l.bottom})`);
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          if (!hit || !chip.contains(hit)) out.push(`${chip.textContent} under ${hit?.className}`);
        }
        return out;
      });
    const sideBySide = () => diff.locator('.editor.original').first().isVisible();
    expect(await sideBySide()).toBe(true);
    await expect.poll(covered).toEqual([]);
    await app.screenshot({ path: testInfo.outputPath('hunk-rows-side-by-side.png') });

    // A real click explains the hunk: its card opens below it.
    await chips.nth(1).click();
    const card = diff.locator('.ai-viewzone-card');
    await expect(card).toContainText('Renames the section.');
    await expect(chips.nth(1)).toHaveText('Hide review');
    expect(asked).toHaveLength(1);
    await expect.poll(covered).toEqual([]);
    await app.screenshot({ path: testInfo.outputPath('hunk-rows-card.png') });
    // The card's own buttons take their clicks too: Close, then the chip shows it again.
    // (Monaco hides its view zones from accessibility: no roles to find them by.)
    await card.locator('button[aria-label="Close"]').click();
    await expect(card).toHaveCount(0);
    await expect(chips.nth(1)).toHaveText('Show review');
    await chips.nth(1).click();
    await expect(card).toContainText('Renames the section.');
    expect(asked).toHaveLength(1);

    // The inline view: the chips stay clear of the code and of the deleted
    // lines, which Monaco shows in zones of its own.
    await header.getByRole('button', { name: 'Inline View' }).click();
    await expect(header.getByRole('button', { name: 'Side by Side View' })).toBeVisible();
    await expect(diff.locator('.editor.modified .view-lines.line-delete')).toHaveCount(2);
    await expect(chips).toHaveCount(2);
    await expect.poll(covered).toEqual([]);
    await app.screenshot({ path: testInfo.outputPath('hunk-rows-inline.png') });
    await chips.nth(1).click();
    await expect(card).toHaveCount(0);
    await expect(chips.nth(1)).toHaveText('Show review');
  } finally {
    server.close();
  }
});
