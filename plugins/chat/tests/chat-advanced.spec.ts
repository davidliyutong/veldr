// Advanced chat, agent transcript, dictation habits, and collaboration E2E:
//   - Hidden earlier sessions (hide, Show Hidden, persistence, unhide, Undo)
//   - Claude JSONL structuredPatch & MultiEdit diff-line jump into Monaco editor
//   - Composer project folder & Git branch badge (menu, Git panel, branch switch)
//   - Single dictation-habit delete (row button, Undo, context menu)
//   - Managed config release removal (older removable, newest protected)
//   - Running-chat Collaboration MCP re-injection via live restart
//   - Multi-select stop agents in Agent Collaboration & Resume from toast

import { randomUUID } from 'node:crypto';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect, type Locator, type Page } from '../../../e2e/harness/fixtures';
import { chatPane, chats, log, newChat, onlyChat, send } from '../../../e2e/harness/chat';
import { git, gitConfig, repo } from '../../../e2e/harness/git';
import type { Instance } from '../../../e2e/harness/instance';
import { cdInTerminal, newTerminalTab, showPanel, terminalOfPane } from '../../../e2e/harness/ui';
import { waitFor } from '../../../e2e/harness/wait';

const MULTI_MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

/** Toast action button (Undo / Resume) matching a toast's message text. */
const toastAction = (page: Page, text: string | RegExp, button: string) =>
  page.locator('.ui-toast', { hasText: text }).getByRole('button', { name: button, exact: true });

/** Selects a panel tab directly or through the folded-tabs overflow menu. */
async function selectPanelTab(page: Page, panel: Locator, value: string, label: string) {
  const tab = panel.locator(`[role="tab"][data-value="${value}"]`);
  if (await tab.isVisible()) {
    await tab.click();
    return;
  }
  await panel.locator('[data-tabs-more]').click();
  await page.getByRole('menuitem', { name: new RegExp(`^${label}(?: \\(\\d+\\))?$`) }).click();
}

/** Live OS process id of a chat's agent from /api/p/chat/hosts?refresh=1 (0 if stopped). */
async function chatAgentPid(instance: Instance, chatId: string): Promise<number> {
  const res = await instance.api<{ hosts: Array<{ machine: string; sessions?: Array<{ chat: string; pid?: number }> }> }>(
    'GET',
    '/api/p/chat/hosts?refresh=1',
  );
  const host = res.hosts.find((h) => h.machine === 'local');
  return Number(host?.sessions?.find((s) => s.chat === chatId)?.pid ?? 0);
}

/** Opens a new Kimi Code chat tab and waits until the new chat is focused and ready. */
async function openAnotherChat(page: Page, instance: Instance): Promise<Locator> {
  const prevTabs = await page.getByRole('tablist', { name: 'Tabs' }).getByRole('tab').count();
  const prevChats = (await chats(instance)).length;
  await page.locator('[data-new-tab-kinds]').first().click();
  await page.getByRole('menuitem', { name: 'Kimi Code Chat' }).click();
  await expect(page.getByRole('tablist', { name: 'Tabs' }).getByRole('tab')).toHaveCount(prevTabs + 1);
  await waitFor(async () => (await chats(instance)).length === prevChats + 1, { what: 'new chat created on host' });
  const pane = chatPane(page);
  await expect(log(pane)).toContainText('Write to Kimi Code below to start.');
  await expect(pane.locator('.chat-state')).toHaveText('Ready');
  return pane;
}

test('hidden history sessions hide, reveal with Show Hidden, persist on hub, unhide, and support Undo', async ({ app, instance }) => {
  const first = await newChat(app);
  await send(first, 'alpha session');
  await expect(log(first)).toContainText('Echo #1: alpha session');

  const second = await openAnotherChat(app, instance);
  await send(second, 'beta session');
  await expect(log(second)).toContainText('Echo #1: beta session');

  const panel = await showPanel(app, 'Chats');
  const section = panel.locator('.agent-sessions');
  await expect(section).toBeVisible();

  const alphaRow = section.locator('[data-session]', { hasText: 'alpha session' });
  const betaRow = section.locator('[data-session]', { hasText: 'beta session' });
  await expect(alphaRow).toBeVisible({ timeout: 15_000 });
  await expect(betaRow).toBeVisible({ timeout: 15_000 });

  // Hide beta session and immediately restore it via the Undo toast.
  await betaRow.click({ button: 'right' });
  await app.getByRole('menuitem', { name: 'Hide from List', exact: true }).click();
  await expect(app.locator('[data-toasts]')).toContainText('Session hidden from your list. The agent keeps it.');
  await expect(betaRow).toHaveCount(0);
  await toastAction(app, 'Session hidden from your list.', 'Undo').click();
  await expect(betaRow).toBeVisible();
  await expect(section.getByRole('button', { name: /Hidden/ })).toHaveCount(0);

  // Hide alpha session via row context menu.
  await alphaRow.click({ button: 'right' });
  await app.getByRole('menuitem', { name: 'Hide from List', exact: true }).click();
  await expect(alphaRow).toHaveCount(0);
  await expect(betaRow).toBeVisible();

  // Persisted on the hub's sessions API (POST /api/m/local/p/chat/sessions).
  const listUrl = `/api/m/local/p/chat/sessions?kind=kimi&cwd=${encodeURIComponent(instance.home)}&refresh=1`;
  await waitFor(
    async () => {
      const res = await instance.api<{ hides?: boolean; sessions: Array<{ title?: string; hidden?: boolean }> }>('POST', listUrl);
      return res.hides === true && res.sessions.some((s) => s.title === 'alpha session' && s.hidden === true);
    },
    { what: 'alpha session marked hidden on hub' },
  );

  // Reveal hidden sessions via the toggle button.
  const showBtn = section.getByRole('button', { name: 'Show 1 Hidden' });
  await expect(showBtn).toBeVisible();
  await showBtn.click();
  await expect(section.getByRole('button', { name: 'Leave Out 1 Hidden' })).toHaveAttribute('aria-pressed', 'true');
  await expect(alphaRow).toBeVisible();
  await expect(alphaRow).toHaveAttribute('data-hidden', '');

  // Unhide via context menu.
  await alphaRow.click({ button: 'right' });
  await app.getByRole('menuitem', { name: 'Show in List', exact: true }).click();
  await expect(alphaRow).not.toHaveAttribute('data-hidden', '');
  await expect(section.getByRole('button', { name: /Hidden/ })).toHaveCount(0);
});

test('Claude structuredPatch and MultiEdit diffs jump straight to the clicked line in the editor', async ({ app, instance, term }) => {
  const samplePath = join(instance.work, 'sample.ts');
  const fileLines = Array.from({ length: 30 }, (_, i) => {
    const n = i + 1;
    return `export const line${String(n).padStart(2, '0')} = ${n};`;
  });
  writeFileSync(samplePath, fileLines.join('\n') + '\n');

  const sessionId = randomUUID();
  const baseTs = Date.parse('2026-12-01T10:00:00.000Z');
  const common = {
    isSidechain: false,
    userType: 'external',
    entrypoint: 'cli',
    cwd: instance.work,
    sessionId,
    version: '2.1.346',
    gitBranch: 'main',
  };
  let seq = 0;
  let parent: string | null = null;
  const entry = (fields: Record<string, unknown>) => {
    const uuid = `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
    const line = JSON.stringify({
      ...common,
      parentUuid: parent,
      uuid,
      timestamp: new Date(baseTs + seq * 1000).toISOString(),
      ...fields,
    });
    parent = uuid;
    return line;
  };

  const jsonlLines = [
    entry({
      type: 'user',
      message: { role: 'user', content: 'Update sample.ts with Edit and MultiEdit' },
      origin: { kind: 'human' },
      promptSource: 'typed',
    }),
    entry({
      type: 'assistant',
      message: {
        id: 'msg_edit_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_edit_1',
            name: 'Edit',
            input: {
              file_path: samplePath,
              old_string: 'export const line13 = 13;',
              new_string: 'export const line13 = 130;',
            },
          },
        ],
        stop_reason: 'tool_use',
      },
    }),
    entry({
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_edit_1', content: 'Updated sample.ts', is_error: false }],
      },
      toolUseResult: {
        filePath: samplePath,
        oldString: 'export const line13 = 13;',
        newString: 'export const line13 = 130;',
        structuredPatch: [
          {
            oldStart: 12,
            oldLines: 3,
            newStart: 12,
            newLines: 3,
            lines: [
              ' export const line12 = 12;',
              '-export const line13 = 13;',
              '+export const line13 = 130;',
              ' export const line14 = 14;',
            ],
          },
        ],
      },
    }),
    entry({
      type: 'assistant',
      message: {
        id: 'msg_multi_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_multi_1',
            name: 'MultiEdit',
            input: {
              file_path: samplePath,
              edits: [
                { old_string: 'export const line04 = 4;', new_string: 'export const line04 = 40;' },
                { old_string: 'export const line21 = 21;', new_string: 'export const line21 = 210;' },
              ],
            },
          },
        ],
        stop_reason: 'tool_use',
      },
    }),
    entry({
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_multi_1', content: 'Applied 2 edits', is_error: false }],
      },
      toolUseResult: {
        filePath: samplePath,
        edits: [
          { old_string: 'export const line04 = 4;', new_string: 'export const line04 = 40;' },
          { old_string: 'export const line21 = 21;', new_string: 'export const line21 = 210;' },
        ],
        structuredPatch: [
          {
            oldStart: 3,
            oldLines: 3,
            newStart: 3,
            newLines: 3,
            lines: [' export const line03 = 3;', '-export const line04 = 4;', '+export const line04 = 40;', ' export const line05 = 5;'],
          },
          {
            oldStart: 20,
            oldLines: 3,
            newStart: 20,
            newLines: 3,
            lines: [
              ' export const line20 = 20;',
              '-export const line21 = 21;',
              '+export const line21 = 210;',
              ' export const line22 = 22;',
            ],
          },
        ],
      },
    }),
    entry({
      type: 'assistant',
      message: {
        id: 'msg_done_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        content: [{ type: 'text', text: 'Applied both single-hunk Edit and two-hunk MultiEdit patches.' }],
        stop_reason: 'end_turn',
      },
    }),
  ];

  // Write the JSONL transcript directly under instance.home/.claude/ (zero edits to e2e/fakes/*).
  const fixtureFile = join(instance.work, 'claude-fixture.jsonl');
  writeFileSync(fixtureFile, jsonlLines.join('\n') + '\n');
  const script = join(instance.work, 'claude');
  writeFileSync(
    script,
    `#!/bin/sh
dir=$(pwd)
esc=$(printf %s "$dir" | sed 's/[^A-Za-z0-9]/-/g')
mkdir -p "$HOME/.claude/sessions" "$HOME/.claude/projects/$esc"
cp "${fixtureFile}" "$HOME/.claude/projects/$esc/${sessionId}.jsonl"
printf '{"pid":%s,"sessionId":"%s","cwd":"%s","startedAt":%s000}\\n' $$ "${sessionId}" "$dir" "$(date +%s)" >"$HOME/.claude/sessions/$$.json"
printf '\\033[2J\\033[H\\342\\217\\272 Done.\\n\\342\\224\\200\\342\\224\\200\\342\\224\\200\\n\\342\\235\\257 '
while read line; do :; done
`,
  );
  chmodSync(script, 0o755);

  await newTerminalTab(app);
  const addr = await terminalOfPane(term, 1);
  await cdInTerminal(app, term, addr, instance.work);
  await app.keyboard.type('./claude');
  await app.keyboard.press('Enter');
  await waitFor(() => term.agent(addr).agent === 'claude', { what: 'fake Claude detected', timeout: 30_000 });

  const openPreview = app.locator('button[data-agents-preview]');
  await expect(openPreview).toBeVisible({ timeout: 15_000 });
  await openPreview.click();

  const preview = app.getByRole('region', { name: 'Claude Code transcript preview' });
  await expect(preview).toContainText('Applied both single-hunk Edit and two-hunk MultiEdit patches.', { timeout: 15_000 });

  // Expand collapsed tool cards so both structuredPatch and MultiEdit diffs render.
  const collapsed = preview.locator('.conv-toggle[aria-expanded="false"]');
  while ((await collapsed.count()) > 0) await collapsed.first().click();

  const line13 = preview.locator('.conv-diff-lines.linked .conv-dl.add[data-line="13"]');
  const line21 = preview.locator('.conv-diff-lines.linked .conv-dl.add[data-line="21"]');
  await expect(line13).toBeVisible();
  await expect(line21).toBeVisible();

  // Click line 13 from Edit's structuredPatch -> Monaco opens sample.ts at Ln 13.
  const claudeTab = app.getByRole('tablist', { name: 'Tabs' }).getByRole('tab').first();
  await line13.click();
  const editorTab = app.getByRole('tab', { name: /sample\.ts/ });
  await expect(editorTab).toHaveAttribute('aria-selected', 'true');
  await expect(app.locator('.files-editor .monaco-editor')).toBeVisible();
  await expect(app.locator('.files-editor-status .files-cursor')).toHaveText('Ln 13, Col 1', { timeout: 15_000 });

  // Return to the terminal preview and click line 21 from MultiEdit's second hunk -> jumps to Ln 21.
  await claudeTab.click();
  await expect(preview).toBeVisible();
  while ((await collapsed.count()) > 0) await collapsed.first().click();
  await expect(line21).toBeVisible();
  await line21.click();
  await expect(editorTab).toHaveAttribute('aria-selected', 'true');
  await expect(app.locator('.files-editor-status .files-cursor')).toHaveText('Ln 21, Col 1', { timeout: 15_000 });
});

test('composer project and Git branch badge opens folder menu, opens Git panel, and tracks branch switches', async ({
  app,
  instance,
  term,
}) => {
  gitConfig(instance);
  const dir = join(instance.work, 'proj-alpha');
  repo(instance, dir, { 'README.md': '# proj-alpha\n' });
  git(instance, dir, 'checkout', '-b', 'feat/composer-badge');

  await newTerminalTab(app);
  const addr = await terminalOfPane(term, 1);
  await cdInTerminal(app, term, addr, dir);

  const pane = await newChat(app);
  const projectBadge = pane.locator('[data-meta="project"]');
  const branchBadge = pane.locator('[data-meta="branch"]');
  await expect(projectBadge).toHaveText('proj-alpha');
  await expect(branchBadge).toHaveText('feat/composer-badge', { timeout: 15_000 });

  // Clicking the project badge opens the folder context menu.
  await projectBadge.click();
  await expect(app.getByRole('menuitem', { name: 'Copy Path', exact: true })).toBeVisible();
  await app.keyboard.press('Escape');
  await expect(app.getByRole('menuitem', { name: 'Copy Path', exact: true })).toHaveCount(0);

  // Clicking the branch badge opens the Source Control (Git) panel on this repo.
  await branchBadge.click();
  const gitPanel = app.locator('aside.panel').filter({ has: app.locator('.ui-panel-header-title', { hasText: 'Source Control' }) });
  await expect(gitPanel).toBeVisible({ timeout: 10_000 });
  await expect(gitPanel).toContainText('feat/composer-badge', { timeout: 10_000 });

  // Switching branches via Source Control updates both the panel and the composer's branch badge.
  await gitPanel.getByRole('button', { name: 'feat/composer-badge', exact: true }).click();
  await app.getByRole('option', { name: /^main\b/ }).click();
  await expect(gitPanel).toContainText('main', { timeout: 15_000 });
  await expect(branchBadge).toHaveText('main', { timeout: 15_000 });
});

test('AI settings deletes a single dictation habit with Undo and context menu while keeping others', async ({ app, instance }) => {
  await instance.api('PUT', '/api/settings', { key: 'plugins.ai.enabled', value: true });
  await instance.api('POST', '/api/p/ai/dictation/habits', {
    surface: 'chat',
    raw: 'deploy cube net ease',
    final: 'Deploy Kubernetes',
  });
  await instance.api('POST', '/api/p/ai/dictation/habits', {
    surface: 'editor',
    raw: 'fix type script lint',
    final: 'Fix TypeScript lint',
  });

  // Open Settings › AI Assistant.
  await app.locator('.sidebar-head button').last().click();
  const settings = app.locator('[role=tabpanel] .settings-page');
  await expect(settings).toBeVisible();
  await settings
    .locator('.settings-nav button')
    .filter({ hasText: /^AI Assistant$/ })
    .click();

  const habits = settings.locator('.ai-habits');
  await expect(habits).toContainText('2 kept');
  await habits.getByRole('button', { name: 'Show', exact: true }).click();

  const list = habits.locator('.ai-habits-list');
  await expect(list.getByRole('row')).toHaveCount(2);
  const k8sRow = list.getByRole('row', { name: /Deploy Kubernetes/ });
  const tsRow = list.getByRole('row', { name: /Fix TypeScript lint/ });
  await expect(k8sRow).toBeVisible();
  await expect(tsRow).toBeVisible();

  // Delete a single habit via its row action button.
  await k8sRow.hover();
  await k8sRow.getByRole('button', { name: 'Forget This Dictation', exact: true }).click();
  await expect(app.locator('[data-toasts]')).toContainText('Dictation forgotten.');
  await expect(list.getByRole('row')).toHaveCount(1);
  await expect(k8sRow).toHaveCount(0);
  await expect(tsRow).toBeVisible();
  await expect(habits).toContainText('1 kept');

  const afterOne = await instance.api<{ habits: Array<{ final: string }> }>('GET', '/api/p/ai/dictation/habits');
  expect(afterOne.habits.map((h) => h.final)).toEqual(['Fix TypeScript lint']);

  // Undo brings the deleted habit back.
  await toastAction(app, 'Dictation forgotten.', 'Undo').click();
  await expect(habits).toContainText('2 kept');
  await expect(list.getByRole('row')).toHaveCount(2);

  // Delete the other habit via row context menu.
  await tsRow.click({ button: 'right' });
  await app.getByRole('menuitem', { name: 'Forget This Dictation', exact: true }).click();
  await expect(list.getByRole('row')).toHaveCount(1);
  await expect(k8sRow).toBeVisible();
  await expect(tsRow).toHaveCount(0);

  const finalHabits = await instance.api<{ habits: Array<{ final: string }> }>('GET', '/api/p/ai/dictation/habits');
  expect(finalHabits.habits.map((h) => h.final)).toEqual(['Deploy Kubernetes']);
});

test('Agent Collaboration managed config removes an older version while protecting the newest', async ({ app, instance }) => {
  gitConfig(instance);
  await instance.api('PUT', '/api/settings', { key: 'plugins.collab.enabled', value: true });

  const r1 = await instance.api<{ release: { version: string } }>('POST', '/api/p/collab/config/publish', {
    files: [{ path: 'rules/style.md', content: '# Style v1\n' }],
    summary: 'initial rules',
  });
  const r2 = await instance.api<{ release: { version: string } }>('POST', '/api/p/collab/config/publish', {
    files: [{ path: 'rules/style.md', content: '# Style v2\n' }],
    summary: 'updated rules',
  });

  // Wait for ManagedConfigTab's mount-time config/save check to finish so
  // `busy` has cleared before opening row context menus.
  const initialSave = app.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('/api/p/collab/config/save'), {
    timeout: 15_000,
  });
  const panel = await showPanel(app, 'Agent Collaboration');
  await selectPanelTab(app, panel, 'config', 'Managed Config');
  await initialSave;

  const latestRow = panel.locator(`[data-release="${r2.release.version}"]`);
  const olderRow = panel.locator(`[data-release="${r1.release.version}"]`);
  await expect(latestRow).toBeVisible({ timeout: 15_000 });
  await expect(olderRow).toBeVisible();
  await expect(olderRow.locator('[data-action="activate"]')).not.toHaveAttribute('aria-disabled', 'true');

  // Newest release is protected and offers no Remove menu item.
  await latestRow.click({ button: 'right' });
  await expect(app.getByRole('menuitem', { name: 'Copy Version', exact: true })).toBeVisible();
  await expect(app.getByRole('menuitem', { name: 'Remove from List…', exact: true })).toHaveCount(0);
  await app.keyboard.press('Escape');

  // Older unactivated release can be removed after confirmation.
  await olderRow.click({ button: 'right' });
  await app.getByRole('menuitem', { name: 'Remove from List…', exact: true }).click();
  const dialog = app.getByRole('dialog');
  await expect(dialog).toContainText(`Remove ${r1.release.version} from the list?`);
  await dialog.getByRole('button', { name: 'Remove from List…', exact: true }).click();

  await expect(olderRow).toHaveCount(0);
  await expect(latestRow).toBeVisible();

  const cfg = await instance.api<{ releases: Array<{ version: string }> }>('GET', '/api/p/collab/config');
  expect(cfg.releases.map((r) => r.version)).toEqual([r2.release.version]);
});

test('running fake-agent chat gets Collaboration MCP re-injected via UI restart while keeping session', async ({ app, instance, term }) => {
  await instance.api('PUT', '/api/settings', { key: 'plugins.collab.enabled', value: true });

  // Start chat while workspace Collaboration MCP is still OFF.
  const pane = await newChat(app);
  await send(pane, 'before collab');
  await expect(log(pane)).toContainText('Echo #1: before collab');
  await expect(pane.locator('.chat-state')).toHaveText('Ready');

  const before = await onlyChat(instance);
  const oldPid = await chatAgentPid(instance, before.id);
  const oldSessionId = String(before.sessionId ?? '');
  expect(oldPid).toBeGreaterThan(0);
  expect(oldSessionId).not.toBe('');
  await expect(pane.locator('[data-collab-mcp]')).toHaveCount(0);

  // Turn Collaboration MCP ON for the active workspace.
  const wsId = String((await term.layout()).workspaces?.[0]?.id ?? '');
  expect(wsId).not.toBe('');
  await instance.api('PUT', `/api/p/collab/workspaces/local/${encodeURIComponent(wsId)}`, { mcpEnabled: true });

  // The running chat's header now shows "Not collaborating" and offers one-click re-injection.
  const badge = pane.locator('[data-collab-mcp="none"]');
  await expect(badge).toBeVisible({ timeout: 15_000 });
  await badge.click();

  const popover = app.locator('[data-collab-reach]');
  await expect(popover).toBeVisible();
  await popover.locator('[data-action="enable-collab"]').click();

  const dialog = app.getByRole('dialog');
  await expect(dialog).toContainText('Enable collaboration for');
  await dialog.getByRole('button', { name: 'Enable and Restart', exact: true }).click();
  await expect(app.locator('[data-toasts]')).toContainText('collaborates now');

  // Wait until the chat finishes restarting with a new PID, same sessionId, and collab registration.
  await waitFor(
    async () => {
      const c = await onlyChat(instance);
      const pid = await chatAgentPid(instance, before.id);
      if (c.state !== 'idle' || pid <= 0 || pid === oldPid) return false;
      const sessions = await instance.api<{ sessions: Array<{ sessionId: string; workspaceId: string }> }>('GET', '/api/p/collab/sessions');
      return sessions.sessions.some((s) => s.sessionId === before.id && s.workspaceId === wsId);
    },
    { what: 'chat restarted with new PID and registered in collab', timeout: 20_000 },
  );

  const after = await onlyChat(instance);
  expect(after.sessionId).toBe(oldSessionId);
  expect(await chatAgentPid(instance, before.id)).not.toBe(oldPid);

  // Follow-up prompt runs on the resumed fake-agent session (turn #2).
  await send(pane, 'after collab');
  await expect(log(pane)).toContainText('Echo #2: after collab');
});

test('Agent Collaboration stops multiple selected agents and Resume restores them for follow-up work', async ({ app, instance, term }) => {
  await instance.api('PUT', '/api/settings', { key: 'plugins.collab.enabled', value: true });
  const wsId = String((await term.layout()).workspaces?.[0]?.id ?? '');
  expect(wsId).not.toBe('');
  await instance.api('PUT', `/api/p/collab/workspaces/local/${encodeURIComponent(wsId)}`, { mcpEnabled: true });

  const pane1 = await newChat(app);
  await send(pane1, 'alpha agent');
  await expect(log(pane1)).toContainText('Echo #1: alpha agent');
  await expect(pane1.locator('.chat-state')).toHaveText('Ready');

  const pane2 = await openAnotherChat(app, instance);
  await send(pane2, 'beta agent');
  await expect(log(pane2)).toContainText('Echo #1: beta agent');
  await expect(pane2.locator('.chat-state')).toHaveText('Ready');

  const all = await chats(instance);
  expect(all).toHaveLength(2);
  const alphaChat = all.find((c) => c.title === 'alpha agent')!;
  const betaChat = all.find((c) => c.title === 'beta agent')!;
  expect(alphaChat).toBeDefined();
  expect(betaChat).toBeDefined();

  // Wait until both chats are registered as live idle sessions in collab.
  await waitFor(
    async () => {
      const res = await instance.api<{ sessions: Array<{ sessionId: string; running?: boolean; state?: string }> }>(
        'GET',
        '/api/p/collab/sessions',
      );
      return [alphaChat.id, betaChat.id].every((id) => res.sessions.some((s) => s.sessionId === id && s.running && s.state === 'idle'));
    },
    { what: 'both agents live in collab', timeout: 15_000 },
  );

  const panel = await showPanel(app, 'Agent Collaboration');
  await selectPanelTab(app, panel, 'agents', 'Agents & Wake');

  const rowA = panel.locator(`[data-session="${alphaChat.id}"]`);
  const rowB = panel.locator(`[data-session="${betaChat.id}"]`);
  await expect(rowA).toBeVisible({ timeout: 15_000 });
  await expect(rowB).toBeVisible();

  // Multi-select both agents and invoke batch "Stop 2 Agents".
  // Click the title rather than the row center so we don't hit the cwd/workspace links.
  await rowA.locator('.collab-row-title').click({ modifiers: [MULTI_MOD] });
  await rowB.locator('.collab-row-title').click({ modifiers: [MULTI_MOD] });
  await expect(panel.locator('[role="row"][aria-selected="true"]')).toHaveCount(2);

  await panel.locator('[data-bulk="menu"]').click();
  await app.getByRole('menuitem', { name: 'Stop 2 Agents', exact: true }).click();

  // Both agents stop cleanly and the toast offers Resume.
  const resumeBtn = toastAction(app, '2 agents stopped.', 'Resume');
  await expect(resumeBtn).toBeVisible({ timeout: 15_000 });
  await waitFor(
    async () => {
      const cur = await chats(instance);
      return [alphaChat.id, betaChat.id].every((id) => cur.find((c) => c.id === id)?.state === 'closed');
    },
    { what: 'both chats closed after Stop 2 Agents', timeout: 15_000 },
  );

  // Click Resume in the toast and confirm both sessions' /resume calls succeed.
  const resumeA = app.waitForResponse(
    (r) => r.request().method() === 'POST' && r.url().includes(`/api/p/collab/sessions/${encodeURIComponent(alphaChat.id)}/resume`),
    { timeout: 15_000 },
  );
  const resumeB = app.waitForResponse(
    (r) => r.request().method() === 'POST' && r.url().includes(`/api/p/collab/sessions/${encodeURIComponent(betaChat.id)}/resume`),
    { timeout: 15_000 },
  );
  await resumeBtn.click();
  expect((await resumeA).status()).toBe(200);
  expect((await resumeB).status()).toBe(200);

  // Sending a follow-up message to each closed chat resumes its session seamlessly (turn #2).
  await send(chatPane(app), 'after resume beta');
  await expect(log(chatPane(app))).toContainText('Echo #2: after resume beta');
  expect(await chatAgentPid(instance, betaChat.id)).toBeGreaterThan(0);

  await app
    .getByRole('tablist', { name: 'Tabs' })
    .getByRole('tab', { name: /alpha agent/ })
    .click();
  const alphaPane = chatPane(app);
  await send(alphaPane, 'after resume alpha');
  await expect(log(alphaPane)).toContainText('Echo #2: after resume alpha');
  expect(await chatAgentPid(instance, alphaChat.id)).toBeGreaterThan(0);
});
