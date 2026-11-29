// Hub AI Assistant (docs/features/43-ai-assistant.md): default-off plugin
// gating, Settings › Plugins enablement and AI Settings UI, offline API
// validation and same-origin AudioWorklet CSP, a viewer's refusals (a
// user whose grant is view, set in the hub's database) without review
// cache writes, and Git panel CommitButton integration.

import { spawn } from 'node:child_process';
import { readdirSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { expect, test } from '../harness/fixtures';
import { gitConfig, repo } from '../harness/git';
import { stopNodes, TestHome } from '../harness/home';
import { paths } from '../harness/paths';
import { waitFor } from '../harness/wait';
import { cdInTerminal, newTerminalTab, showPanel, terminalOfPane } from '../harness/ui';

interface AiStatus {
  tasks: Record<string, { ready: boolean; provider: string; model: string; reason?: string; cloud: boolean }>;
  engines: { llama: { available: boolean }; speech: { available: boolean } };
  models: Array<{ id: string; role: string; state: string; license: string }>;
  cache: { entries: number; bytes: number; maxBytes: number; ttlDays: number };
}

/** A hub of home's instance; stop leaves home in place. */
async function startHub(home: TestHome) {
  const proc = spawn(paths.hub, ['--instance', home.name, '--listen', '127.0.0.1:0', '--parent-stdio', '--local-only'], {
    cwd: home.dir,
    env: home.env(),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const logs: string[] = [];
  const exited = new Promise<void>((resolve) => proc.once('exit', () => resolve()));
  createInterface({ input: proc.stderr! }).on('line', (l) => logs.push(l));

  const stop = async () => {
    if (proc.exitCode === null) {
      proc.stdin?.end();
      const ok = await Promise.race([exited.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 10_000))]);
      if (!ok) {
        proc.kill('SIGKILL');
        await exited;
      }
    }
  };

  try {
    const baseURL = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('hub did not start:\n' + logs.slice(-40).join('\n'))), 20_000);
      createInterface({ input: proc.stdout! }).on('line', (l) => {
        try {
          const m = JSON.parse(l) as { event?: string; url?: string };
          if (m.event === 'ready' && m.url) {
            clearTimeout(timer);
            resolve(m.url);
          }
        } catch {
          logs.push(l);
        }
      });
      proc.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`hub exited (${code}):\n${logs.slice(-40).join('\n')}`));
      });
    });
    return { baseURL, stop };
  } catch (e) {
    await stop();
    throw e;
  }
}

/** The hub database of home's instance, which its hub created. */
const hubDB = (home: TestHome) => {
  const dataDir = join(home.dir, `.${paths.slug}-${home.name}`);
  const files = readdirSync(dataDir).filter((f) => f.startsWith('hub-') && f.endsWith('.db'));
  expect(files).toHaveLength(1);
  return join(dataDir, files[0]);
};

/** A hub whose every user is a viewer: the grants are read when the hub
 * starts, so a first run creates the database and its default grant, and
 * the second runs with the grant lowered to view. The first stops once
 * its local machine is ready, so that no node of it is still starting
 * when the second begins. stopHub leaves the home for a look at the
 * database; remove stops the rest and removes it. */
async function startViewerHub(settings: Record<string, unknown>) {
  const home = new TestHome(settings);
  try {
    const first = await startHub(home);
    await waitFor(
      async () => {
        const list = (await (await fetch(first.baseURL + '/api/machines')).json()) as Array<{ id: string; status: string }>;
        return list.find((m) => m.id === 'local')?.status === 'ready';
      },
      { what: 'the local machine to connect', timeout: 20_000 },
    );
    await first.stop();
    stopNodes(home.dir, home.name);
    const db = new DatabaseSync(hubDB(home));
    db.exec(`UPDATE access_grants SET level = 'view'`);
    db.close();
    const hub = await startHub(home);
    return { home, baseURL: hub.baseURL, stopHub: hub.stop, remove: () => home.remove() };
  } catch (e) {
    await home.remove();
    throw e;
  }
}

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
  const aiRow = dialog.locator('.plugin-row[data-plugin="ai"]');
  await expect(aiRow).toBeVisible();
  await aiRow.locator('input[type=checkbox]').click();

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

  // The AI assistant's page: each task with the shared model picker, then
  // translation, dictation, completion with its statistics, the cache, the usage.
  await dialog
    .locator('.settings-nav button')
    .filter({ hasText: /^AI Assistant$/ })
    .click();
  await expect(dialog.locator('.ai-task-row .picker-button')).toHaveCount(7);
  await expect(dialog).toContainText('Inline completion');
  await expect(dialog).toContainText('Cached review explanations');
  await expect(dialog).not.toContainText('OPENAI_API_KEY');

  // Settings › AI: add an OpenAI-compatible endpoint with a key; the key is never answered.
  const providers = await instance.api<{ providers: Array<{ id: string; type: string }> }>('GET', '/api/p/providers');
  expect(providers.providers.map((p) => p.id)).toEqual(['claude', 'codex', 'agy', 'kimi', 'grok', 'local']);
  const created = await instance.api<{ id: string; key: { set: boolean; hint?: string } }>('POST', '/api/p/providers', {
    type: 'openai-compatible',
    name: 'Local LLM',
    baseUrl: 'http://127.0.0.1:9/v1',
    apiKey: 'sk-e2e-secret-0123456789',
  });
  expect(created).toMatchObject({ id: 'local-llm', key: { set: true, hint: 'sk-…6789' } });
  expect(JSON.stringify(await instance.api('GET', '/api/p/providers'))).not.toContain('sk-e2e-secret');
  expect(JSON.stringify(await instance.api('GET', '/api/settings'))).not.toContain('sk-e2e-secret');
  // An http endpoint on a public host is refused.
  expect(
    (await instance.fetch('POST', '/api/p/providers', { type: 'openai-compatible', name: 'x', baseUrl: 'http://example.com/v1' })).status,
  ).toBe(400);

  // A task with no model chosen says so; one on the endpoint fails with what the endpoint did.
  const unconfigured = await instance.fetch('POST', '/api/p/ai/run', { task: 'explain', text: 'const x = 1;' });
  expect(unconfigured.status).toBe(400);
  expect(await unconfigured.json()).toMatchObject({ error: 'not_configured' });
  await instance.fetch('PUT', '/api/settings', { key: 'purpose.ai.explain', value: 'local-llm/qwen2.5' });
  const unreachable = await instance.fetch('POST', '/api/p/ai/run', { task: 'explain', text: 'const x = 1;' });
  expect(unreachable.status).toBe(502);
  expect(await unreachable.json()).toMatchObject({ error: 'upstream_unreachable', detail: { provider: 'local-llm', model: 'qwen2.5' } });

  // Removing the provider resets the purpose that used it.
  expect((await instance.fetch('DELETE', '/api/p/providers/local-llm')).status).toBe(200);
  await expect
    .poll(
      async () =>
        (await instance.api<{ values: Record<string, { value: unknown }> }>('GET', '/api/settings')).values['purpose.ai.explain']?.value,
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

  // Same-origin AudioWorklet is served without relaxing script-src CSP.
  const indexRes = await fetch(instance.baseURL + '/');
  const csp = indexRes.headers.get('content-security-policy') ?? '';
  expect(csp).toContain("script-src 'self'");
  expect(csp).not.toMatch(/script-src[^;]*(?:blob:|data:)/);
  const workletRes = await fetch(instance.baseURL + '/ai-pcm-worklet.js');
  expect(workletRes.status).toBe(200);
  expect(await workletRes.text()).toContain("registerProcessor('ai-pcm-worklet'");
});

test("AI Assistant refuses a viewer's write tasks and routes and writes no review cache for one", async () => {
  const ro = await startViewerHub({ 'plugins.ai.enabled': true });
  try {
    const req = (method: string, path: string, body?: unknown) =>
      fetch(ro.baseURL + path, {
        method,
        headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });

    // Read endpoints succeed for a viewer.
    for (const path of ['/api/p/ai/status', '/api/p/ai/usage?range=30d', '/api/p/ai/cache', '/api/p/ai/models']) {
      const res = await req('GET', path);
      expect(res.status, `GET ${path}`).toBe(200);
    }

    // Mutating tasks are refused with 403 forbidden.
    for (const body of [
      { task: 'commit', machine: 'local', repo: ro.home.work },
      { task: 'complete', prefix: 'const x = ' },
      { task: 'polish', text: 'um fix the bug' },
    ]) {
      const res = await req('POST', '/api/p/ai/run', body);
      expect(res.status, `POST /api/p/ai/run (${body.task})`).toBe(403);
      expect(await res.json()).toMatchObject({ error: 'forbidden' });
    }

    // Mutating cache, model and speech routes are refused with 403 forbidden.
    for (const [method, path, body] of [
      ['DELETE', '/api/p/ai/cache', { scope: 'all' }],
      ['POST', '/api/p/ai/models/silero-vad/install', undefined],
      ['DELETE', '/api/p/ai/models/silero-vad/install', undefined],
      ['DELETE', '/api/p/ai/models/silero-vad', undefined],
      ['GET', '/api/p/ai/speech/ws', undefined],
    ] as const) {
      const res = await req(method, path, body);
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(await res.json()).toMatchObject({ error: 'forbidden' });
    }

    // A viewer's explain and translate pass the level check (failing only on not_configured).
    for (const body of [
      { task: 'explain', text: 'const x = 1;' },
      { task: 'translate', text: 'hello', targetLanguage: 'zh-CN' },
    ]) {
      const res = await req('POST', '/api/p/ai/run', body);
      expect(res.status, `POST /api/p/ai/run (${body.task})`).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'not_configured' });
    }

    // No review cache row for a viewer, read once the hub has stopped.
    await ro.stopHub();
    const db = new DatabaseSync(hubDB(ro.home), { readOnly: true });
    try {
      const table = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ai_review_cache'`).get();
      if (table) expect(db.prepare('SELECT count(*) AS n FROM ai_review_cache').get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  } finally {
    await ro.stopHub();
    await ro.remove();
  }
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

  await instance.api('PUT', '/api/settings', { key: 'plugins.ai.enabled', value: true });

  await newTerminalTab(app);
  await cdInTerminal(app, term, await terminalOfPane(term, 1), workRepo);
  const panel = await showPanel(app, 'Source Control');
  const commitBtn = panel.locator('.ai-commit-btn');
  await expect(commitBtn).toBeVisible();
  // No model chosen: the button opens the task's purpose in Settings › AI.
  await expect(commitBtn).toBeEnabled();
  await commitBtn.click();
  await expect(app.locator('[role=tabpanel] .settings-page .ai-purpose[data-key="purpose.ai.commit"]')).toBeVisible();
  // With a model chosen and nothing staged, it is disabled.
  await instance.api('POST', '/api/p/providers', { type: 'openai', name: 'Work', apiKey: 'sk-e2e-0123456789abcd' });
  await instance.api('PUT', '/api/settings', { key: 'purpose.ai.commit', value: 'work/gpt-5-mini' });
  await app.locator('.tab:not(.settings-tab)').first().click();
  await expect(commitBtn).toBeDisabled();

  // Turning plugins.ai.enabled back off detaches AI UI hooks cleanly.
  await instance.api('PUT', '/api/settings', { key: 'plugins.ai.enabled', value: false });
  await expect(commitBtn).toHaveCount(0);
});
