import { expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from '../harness/fixtures';
import { git, gitConfig } from '../harness/git';
import { cdInTerminal, explorer, newTerminalTab, terminalOfPane } from '../harness/ui';
import { capture, newChat, newTerminal, prepare, restoreEditor, seedWorkspace, sendChat, showPanel } from './support';
import { DEMO_NOW } from './demo';
import { wants } from './manifest';

test.beforeEach(async ({ app, instance }) => {
  await prepare(app, instance);
});

(wants('chat') ? test : test.skip)('agent chat screenshot', async ({ app, remoteClient }) => {
  const pane = await newChat(app);
  await sendChat(pane, 'demo review');
  await expect(pane).toContainText('Training review');
  const edit = pane.locator('[role="log"] button').filter({ hasText: 'train.py' }).nth(1);
  await expect(edit).toBeVisible();
  await edit.click();
  await expect(pane.locator('.conv-diff')).toBeVisible();
  await sendChat(pane, 'permission train.py');
  await expect(pane.locator('.chat-state')).toHaveText('Waiting for you');
  await showPanel(app, 'chat');
  await capture(app, remoteClient.desktop, 'chat', async () => {
    await showPanel(app, 'chat');
    const chatHost = app.locator('.pane:has(.chat-pane)');
    await expect(chatHost).toContainText('Training review');
    if (!(await chatHost.locator('.conv-diff').isVisible()))
      await chatHost.locator('[role="log"] button').filter({ hasText: 'train.py' }).nth(1).click();
    await expect(chatHost.locator('.conv-diff')).toBeVisible();
    await expect(chatHost.locator('.chat-state')).toHaveText(/^(?:Waiting for you|等待你的回复)$/);
    // The panel's earlier sessions read: the demo chat's own session listed.
    await expect(app.locator('.agent-sessions [data-session]').first()).toBeVisible({ timeout: 30_000 });
  });
});

async function workspaceTerminal(
  app: Parameters<typeof newTerminalTab>[0],
  instance: Parameters<typeof seedWorkspace>[0],
  term: Parameters<typeof terminalOfPane>[0],
) {
  await seedWorkspace(instance);
  await newTerminal(app);
  const addr = await terminalOfPane(term, 1);
  await cdInTerminal(app, term, addr, instance.work);
  return addr;
}

(wants('files') ? test : test.skip)('file explorer screenshot', async ({ app, instance, remoteClient, term }) => {
  await workspaceTerminal(app, instance, term);
  const tree = await explorer(app);
  await tree.getByRole('treeitem', { name: 'train.py', exact: true }).click();
  await expect(app.locator('.files-editor .monaco-editor')).toContainText('log_interval');
  await capture(app, remoteClient.desktop, 'files', async () => {
    await restoreEditor(app, 'train.py');
    await expect(app.locator('.files-editor .monaco-editor')).toContainText('learning_rate');
    await expect(app.getByRole('navigation', { name: /Folder shown|文件夹/ }).locator('[aria-current="location"]')).toHaveAttribute(
      'data-path',
      instance.work,
    );
  });
});

(wants('quicklook') ? test : test.skip)('Quick Look screenshot', async ({ app, instance, remoteClient, term }) => {
  await workspaceTerminal(app, instance, term);
  const tree = await explorer(app);
  await tree.getByRole('treeitem', { name: 'plots', exact: true }).click();
  await tree.getByRole('treeitem', { name: 'loss.svg', exact: true }).click();
  await expect(app.locator('.files-editor img')).toBeVisible();
  await expect.poll(() => app.locator('.files-editor img').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1200);
  await capture(app, remoteClient.desktop, 'quicklook', async () => {
    await restoreEditor(app, 'loss.svg');
    await expect(app.locator('.files-editor img')).toBeVisible();
  });
});

(wants('diagnostics') ? test : test.skip)('diagnostic summary with log text excluded', async ({ app, instance, remoteClient, term }) => {
  await workspaceTerminal(app, instance, term);
  const tree = await explorer(app);
  await tree.getByRole('treeitem', { name: 'train.py', exact: true }).dblclick();
  await capture(
    app,
    remoteClient.desktop,
    'diagnostics',
    async () => {
      await restoreEditor(app, 'train.py');
      if (!(await app.locator('.output-panel').isVisible())) await app.getByRole('button', { name: /^(Output|输出)$/ }).click();
      await expect(app.locator('.output-panel')).toBeVisible();
      await app.getByRole('button', { name: /^(Review Diagnostics|预览诊断信息)/ }).click();
      const preview = app.locator('.output-preview pre');
      await expect(preview).toContainText('"format": 1');
      await expect(preview).not.toContainText('"logs":');
    },
    true,
    '.output-preview pre',
  );
});

(wants('latex') ? test : test.skip)('LaTeX Studio screenshot', async ({ app, instance, remoteClient, term }) => {
  await workspaceTerminal(app, instance, term);
  writeFileSync(
    join(instance.work, 'report.tex'),
    String.raw`$\eta_t = \eta_0 \cdot \frac{1+\cos(\pi t / T)}{2}$

\section{Learning rate schedule}
A cosine schedule gradually lowers the learning rate.
We compare the validation loss after each epoch with
a baseline that keeps the learning rate constant.

\subsection{Experimental setup}
We train both models on the same data and fix the seed.

\subsection{Validation}
The last checkpoint is evaluated on the held-out split.
\label{sec:validation}

\section{Discussion}
The training log reports the learning rate and the loss.

\bibliography{references}
`,
  );
  writeFileSync(join(instance.work, 'references.bib'), '@article{demo, title={Cosine schedules}}\\n');
  const tree = await explorer(app);
  await tree.getByRole('treeitem', { name: 'report.tex' }).dblclick();
  await capture(
    app,
    remoteClient.desktop,
    'latex',
    async () => {
      await restoreEditor(app, 'report.tex');
      const panel = await showPanel(app, 'latex');
      await expect(panel.locator('.katex')).toBeVisible();
    },
    true,
    '.latex-panel .katex',
  );
});

(wants('statistics') ? test : test.skip)('project statistics screenshot', async ({ app, instance, remoteClient, term }) => {
  await workspaceTerminal(app, instance, term);
  const tree = await explorer(app);
  await tree.getByRole('treeitem', { name: 'train.py', exact: true }).dblclick();
  await capture(
    app,
    remoteClient.desktop,
    'statistics',
    async () => {
      await restoreEditor(app, 'train.py');
      const panel = await showPanel(app, 'statistics');
      await panel.locator('.statistics-input').fill(instance.work);
      await panel.getByRole('button', { name: /^(Scan folder|扫描文件夹)$/ }).click();
      await expect(panel.locator('.statistics-rows')).toBeVisible();
    },
    true,
    '.statistics-chart',
  );
});

(wants('search') ? test : test.skip)('project search screenshot', async ({ app, instance, remoteClient, term }) => {
  await workspaceTerminal(app, instance, term);
  await capture(app, remoteClient.desktop, 'search', async () => {
    const panel = await showPanel(app, 'search');
    await panel.locator('.search-input').first().fill('learning_rate');
    // The panel keeps its options: the details stay open for the second
    // language (whose toggle has that language's name).
    if (!(await panel.locator('.search-details').isVisible())) await panel.getByRole('button', { name: 'Toggle Search Details' }).click();
    await panel.locator('.search-details input').first().fill('*.py');
    await panel.locator('.search-input').first().press('Enter');
    await expect(panel.locator('.search-results')).toContainText('train.py');
    await expect(panel.locator('.search-results')).toContainText('model.py');
    await panel.locator('.search-match').first().click();
    await expect(app.locator('.files-editor .monaco-editor')).toContainText('learning_rate');
  });
});

function commit(instance: Parameters<typeof gitConfig>[0], message: string, date: string) {
  execFileSync('git', ['commit', '-q', '-m', message], {
    cwd: instance.work,
    env: {
      HOME: instance.home,
      PATH: '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Ada Research',
      GIT_AUTHOR_EMAIL: 'ada@example.com',
      GIT_COMMITTER_NAME: 'Ada Research',
      GIT_COMMITTER_EMAIL: 'ada@example.com',
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_DATE: date,
    },
  });
}

function seedGit(instance: Parameters<typeof gitConfig>[0]) {
  gitConfig(instance);
  git(instance, instance.work, 'init', '-q');
  git(instance, instance.work, 'add', '-A');
  commit(instance, 'Initial training pipeline', '2026-11-20T10:00:00Z');
  appendFileSync(join(instance.work, 'docs', 'optimization.md'), '\nWarmup keeps early updates small.\n');
  git(instance, instance.work, 'add', '-A');
  commit(instance, 'Document warmup and cosine decay', '2026-11-21T11:30:00Z');
  git(instance, instance.work, 'checkout', '-q', '-b', 'feature/learning-rate');
  appendFileSync(join(instance.work, 'train.py'), '\n# Learning rates are included in every metrics record.\n');
  git(instance, instance.work, 'add', '-A');
  commit(instance, 'Add learning-rate metrics', '2026-11-22T14:45:00Z');
  git(instance, instance.work, 'checkout', '-q', 'main');
  appendFileSync(join(instance.work, 'configs', 'base.toml'), 'warmup_steps = 10\n');
  git(instance, instance.work, 'add', '-A');
  commit(instance, 'Configure a ten-step warmup', '2026-11-23T09:15:00Z');
  execFileSync('git', ['merge', '-q', '--no-ff', 'feature/learning-rate', '-m', 'Merge learning-rate observability'], {
    cwd: instance.work,
    env: {
      HOME: instance.home,
      PATH: '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Ada Research',
      GIT_AUTHOR_EMAIL: 'ada@example.com',
      GIT_COMMITTER_NAME: 'Ada Research',
      GIT_COMMITTER_EMAIL: 'ada@example.com',
      GIT_AUTHOR_DATE: '2026-11-24T16:20:00Z',
      GIT_COMMITTER_DATE: '2026-11-24T16:20:00Z',
    },
  });
  git(instance, instance.work, 'tag', '-a', 'v0.4.0', '-m', 'Training observability');
  appendFileSync(join(instance.work, 'README.md'), '\nMetrics now include the learning rate at every log interval.\n');
  git(instance, instance.work, 'add', 'README.md');
  appendFileSync(join(instance.work, 'train.py'), '\n# Next experiment: record validation loss every twenty steps.\n');
  writeFileSync(join(instance.work, 'evaluate.py'), '"""Run a fixed evaluation batch."""\nprint("val/loss=2.147")\n');
}

// Its commits are dated before demo.ts's day, which its windows' clock tells
// from the start (e2e/screenshots/README.md: Clocks).
test.describe('on the demo clock', () => {
  test.use({ appOptions: { fixedTime: DEMO_NOW } });

  (wants('git') ? test : test.skip)('Git graph and diff screenshot', async ({ app, instance, remoteClient, term }) => {
    await workspaceTerminal(app, instance, term);
    seedGit(instance);
    const panel = await showPanel(app, 'git');
    await panel.getByRole('tab', { name: /^Changes/ }).click();
    await expect(panel.getByRole('tree', { name: 'Changes' })).toContainText('train.py');
    await panel.locator('[data-panel-header] [data-action-more]').click();
    await app.getByRole('menuitem', { name: 'Open Git Graph' }).click();
    await expect(app.locator('.git-graph')).toContainText('Merge learning-rate observability');
    await app.locator('.git-graph-row').filter({ hasText: 'Add learning-rate metrics' }).click();
    await expect(app.locator('.git-detail')).toContainText('Ada Research');
    await app.locator('.git-detail .git-file').filter({ hasText: 'train.py' }).click();
    await expect(app.locator('.git-diff')).toBeVisible();
    await capture(app, remoteClient.desktop, 'git', async () => {
      await showPanel(app, 'git');
      // After the language's reload the graph draws its rows, then opens the
      // details it had open: a press before that would close them again.
      await expect(app.locator('.git-graph')).toContainText('v0.4.0');
      const detail = app.locator('.git-detail');
      await expect(detail)
        .toBeVisible({ timeout: 3000 })
        .catch(() => app.locator('.git-graph-row').filter({ hasText: 'Add learning-rate metrics' }).click());
      await expect(detail).toContainText('Ada Research');
      // The diff's file is named in its pane's header.
      await expect(
        app
          .locator('.pane')
          .filter({ has: app.locator('.git-diff') })
          .locator('.pane-header'),
      ).toContainText('train.py');
    });
  });
});
