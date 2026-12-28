// @covers-plugin chat terminals
// Extended end-to-end rendering performance benchmarks in real Chromium:
//   - P0 baseline: 4 terminals × 200k lines + 2 streaming chats + continuous sidebar drag
//   - Scenario 1: 4-split terminal + continuous sidebar & right panel drag
//   - Scenario 2: background kept terminal flood (seq 1 200000) while foreground terminal stays responsive + smooth wheel scroll
//   - Scenario 3: streaming chat + virtualized conversation list scroll
//   - Scenario 4: tab / empty workspace / right sidebar panel switching
//
// Run with: EXTENDED_TESTS=1 make e2e E2E_ARGS='tests/perf.spec.ts'

import type { Page, TestInfo } from '@playwright/test';
import { test, expect } from '../harness/fixtures';
import { log, newChat, send } from '../harness/chat';
import { paths } from '../harness/paths';
import { clickBarAction, focusTerminal, mod, newTerminalTab, run, showPanel, terminalOfPane } from '../harness/ui';

const extended = process.env.EXTENDED_TESTS === '1';

interface PerfSnapshot {
  longTasks: { count: number; totalMs: number; maxMs: number };
  frames: {
    count: number;
    dropped: number;
    p50Ms: number;
    p95Ms: number;
    p99Ms: number;
    maxMs: number;
    buckets: { fast: number; ok: number; slow: number; jank: number };
  };
}

interface PageUsage {
  /** Script memory in use and its limit, in bytes (Chromium only). */
  heap?: number;
  heapLimit?: number;
  shown: number;
  kept: number;
  webgl: number;
  canvas: number;
}

interface CdpPerformanceSummary {
  deltaSec: {
    TaskDuration: number;
    ScriptDuration: number;
    LayoutDuration: number;
    RecalcStyleDuration: number;
  };
  after: {
    JSHeapUsedSize: number;
    Nodes: number;
  };
}

interface ScenarioReport {
  scenario: string;
  durationMs: number;
  longTasks: PerfSnapshot['longTasks'];
  frames: PerfSnapshot['frames'] & { droppedRatio: number };
  usage: PageUsage;
  jsHeapMB?: number;
  cdp?: CdpPerformanceSummary;
  budget: typeof BUDGET;
}

const SLUG = paths.slug;
const LINES_PER_TERMINAL = 200_000;
const TERMINAL_COUNT = 4;
const CHAT_COUNT = 2;

// Generous budgets for shared CI runners while still catching catastrophic regressions.
const BUDGET = {
  maxLongTaskTotalMs: 15_000,
  maxDroppedFrameRatio: 0.75,
  maxJsHeapMB: 512,
};

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

function metricMap(metrics: Array<{ name: string; value: number }>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of metrics) out[m.name] = m.value;
  return out;
}

/** Resets `window.__<slug>.perf`, starts frame-time collection, runs `fn`,
 * collects CDP `Performance.getMetrics` deltas & heap/DOM counts, and attaches
 * a structured JSON report for the scenario. */
async function measureScenario(app: Page, testInfo: TestInfo, name: string, fn: () => Promise<void>): Promise<ScenarioReport> {
  let cdp: Awaited<ReturnType<ReturnType<Page['context']>['newCDPSession']>> | undefined;
  let beforeMetrics: Record<string, number> | undefined;
  try {
    cdp = await app.context().newCDPSession(app);
    await cdp.send('Performance.enable');
    beforeMetrics = metricMap((await cdp.send('Performance.getMetrics')).metrics);
  } catch {
    cdp = undefined;
  }

  await app.evaluate((slug) => {
    const w = window as unknown as Record<string, { perf?: { reset(): void; startFrames(): () => void } }>;
    const root = w[`__${slug}`];
    if (!root?.perf) throw new Error('perf collector not exposed on window');
    root.perf.reset();
    (window as unknown as { __stopPerfFrames?: () => void }).__stopPerfFrames = root.perf.startFrames();
  }, SLUG);

  const startedAt = Date.now();
  let collected!: { snapshot: PerfSnapshot; usage: PageUsage };
  let afterMetrics: Record<string, number> | undefined;
  try {
    await fn();
  } finally {
    collected = await app.evaluate((slug) => {
      const w = window as unknown as Record<string, unknown> & { __stopPerfFrames?: () => void };
      w.__stopPerfFrames?.();
      delete w.__stopPerfFrames;
      const root = w[`__${slug}`] as { perf: { snapshot(): PerfSnapshot; pageUsage(): PageUsage } };
      return {
        snapshot: root.perf.snapshot(),
        usage: root.perf.pageUsage(),
      };
    }, SLUG);
    if (cdp) {
      try {
        afterMetrics = metricMap((await cdp.send('Performance.getMetrics')).metrics);
      } catch {
        // Ignore CDP read failures during teardown.
      }
      await cdp.detach().catch(() => {});
    }
  }

  const durationMs = Date.now() - startedAt;
  const cdpSummary: CdpPerformanceSummary | undefined =
    beforeMetrics && afterMetrics
      ? {
          deltaSec: {
            TaskDuration: round4(Math.max(0, (afterMetrics.TaskDuration ?? 0) - (beforeMetrics.TaskDuration ?? 0))),
            ScriptDuration: round4(Math.max(0, (afterMetrics.ScriptDuration ?? 0) - (beforeMetrics.ScriptDuration ?? 0))),
            LayoutDuration: round4(Math.max(0, (afterMetrics.LayoutDuration ?? 0) - (beforeMetrics.LayoutDuration ?? 0))),
            RecalcStyleDuration: round4(Math.max(0, (afterMetrics.RecalcStyleDuration ?? 0) - (beforeMetrics.RecalcStyleDuration ?? 0))),
          },
          after: {
            JSHeapUsedSize: afterMetrics.JSHeapUsedSize ?? 0,
            Nodes: afterMetrics.Nodes ?? 0,
          },
        }
      : undefined;

  const cdpHeapMB =
    cdpSummary && cdpSummary.after.JSHeapUsedSize > 0 ? Math.round((cdpSummary.after.JSHeapUsedSize / (1024 * 1024)) * 10) / 10 : undefined;
  const pageHeapMB =
    typeof collected.usage.heap === 'number' && collected.usage.heap > 0
      ? Math.round((collected.usage.heap / (1024 * 1024)) * 10) / 10
      : undefined;
  const jsHeapMB = cdpHeapMB ?? pageHeapMB;
  const droppedRatio = collected.snapshot.frames.count > 0 ? collected.snapshot.frames.dropped / collected.snapshot.frames.count : 0;

  const report: ScenarioReport = {
    scenario: name,
    durationMs,
    longTasks: collected.snapshot.longTasks,
    frames: { ...collected.snapshot.frames, droppedRatio: Math.round(droppedRatio * 1000) / 1000 },
    usage: collected.usage,
    jsHeapMB,
    ...(cdpSummary ? { cdp: cdpSummary } : {}),
    budget: BUDGET,
  };
  await testInfo.attach(`perf-${name}.json`, {
    body: JSON.stringify(report, null, 2),
    contentType: 'application/json',
  });
  return report;
}

function assertBudget(report: ScenarioReport): void {
  expect(report.frames.count).toBeGreaterThan(0);
  expect(report.longTasks.totalMs).toBeLessThan(BUDGET.maxLongTaskTotalMs);
  expect(report.frames.droppedRatio).toBeLessThan(BUDGET.maxDroppedFrameRatio);
  if (report.jsHeapMB !== undefined) {
    expect(report.jsHeapMB).toBeLessThan(BUDGET.maxJsHeapMB);
  }
}

async function dragHandle(app: Page, selector: string, offsets: readonly number[]): Promise<void> {
  const handle = app.locator(selector).first();
  await expect(handle).toBeVisible();
  const box = (await handle.boundingBox())!;
  const startX = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await app.mouse.move(startX, y);
  await app.mouse.down();
  for (const dx of offsets) {
    await app.mouse.move(startX + dx, y, { steps: 25 });
  }
  await app.mouse.up();
}

(extended ? test : test.skip)(
  '4 terminals × 200k lines + 2 streaming chats + sidebar drag stays within rendering and heap budgets',
  async ({ app, term }, testInfo) => {
    test.slow();

    // 1. Open 4 terminal tabs and start 200k-line output in each.
    const termAddrs: string[] = [];
    for (let i = 1; i <= TERMINAL_COUNT; i++) {
      await newTerminalTab(app);
      const addr = await terminalOfPane(term, i);
      termAddrs.push(addr);
      await app.keyboard.type(`seq 1 ${LINES_PER_TERMINAL} && echo perf-done-${i}`);
      await app.keyboard.press('Enter');
    }

    // 2. Open 2 streaming chats running concurrently.
    const chatPanes = [];
    for (let i = 0; i < CHAT_COUNT; i++) {
      const pane = await newChat(app);
      await send(pane, 'stream');
      chatPanes.push(pane);
    }

    // 3. Reset P0 perf counters and start the per-frame timing collector.
    await app.evaluate((slug) => {
      const root = (window as unknown as Record<string, { perf?: { reset(): void; startFrames(): () => void } }>)[`__${slug}`];
      if (!root?.perf) throw new Error('perf collector not exposed on window');
      root.perf.reset();
      (window as unknown as { __stopPerfFrames?: () => void }).__stopPerfFrames = root.perf.startFrames();
    }, SLUG);

    // 4. Perform continuous sidebar drags while terminals & streaming chats are active.
    const resizer = app.locator('.sidebar-resizer');
    await expect(resizer).toBeVisible();
    const box = (await resizer.boundingBox())!;
    const y = box.y + box.height / 2;
    await app.mouse.move(box.x + box.width / 2, y);
    await app.mouse.down();
    await app.mouse.move(box.x + 120, y, { steps: 30 });
    await app.mouse.move(box.x - 40, y, { steps: 30 });
    await app.mouse.move(box.x + 60, y, { steps: 30 });
    await app.mouse.up();

    // 5. Wait for all 4 terminals to complete 200k lines and chats to stream.
    for (let i = 0; i < termAddrs.length; i++) {
      await term.waitScreen(termAddrs[i], new RegExp(`^perf-done-${i + 1}$`, 'm'), 60_000);
    }
    await expect(log(chatPanes[CHAT_COUNT - 1])).toContainText('word100', { timeout: 30_000 });

    // 6. Stop frame collector and read rendering metrics + JS heap usage.
    const collected = await app.evaluate((slug) => {
      const w = window as unknown as Record<string, unknown> & { __stopPerfFrames?: () => void };
      w.__stopPerfFrames?.();
      delete w.__stopPerfFrames;
      const root = w[`__${slug}`] as { perf: { snapshot(): PerfSnapshot; pageUsage(): PageUsage } };
      return {
        snapshot: root.perf.snapshot(),
        usage: root.perf.pageUsage(),
      };
    }, SLUG);

    // Read CDP JSHeapUsedSize when Chromium is used (available even without performance.memory).
    let cdpHeapMB: number | undefined;
    try {
      const cdp = await app.context().newCDPSession(app);
      const { metrics } = await cdp.send('Performance.getMetrics');
      const used = metrics.find((m) => m.name === 'JSHeapUsedSize')?.value;
      if (typeof used === 'number' && used > 0) cdpHeapMB = Math.round((used / (1024 * 1024)) * 10) / 10;
      await cdp.detach();
    } catch {
      // Non-Chromium engine or CDP unavailable; fall back to performance.memory in pageUsage.
    }

    const pageHeapMB =
      typeof collected.usage.heap === 'number' && collected.usage.heap > 0
        ? Math.round((collected.usage.heap / (1024 * 1024)) * 10) / 10
        : undefined;
    const jsHeapMB = cdpHeapMB ?? pageHeapMB;
    const droppedRatio = collected.snapshot.frames.count > 0 ? collected.snapshot.frames.dropped / collected.snapshot.frames.count : 0;

    const report = {
      workload: { terminals: TERMINAL_COUNT, linesPerTerminal: LINES_PER_TERMINAL, streamingChats: CHAT_COUNT },
      longTasks: collected.snapshot.longTasks,
      frames: { ...collected.snapshot.frames, droppedRatio: Math.round(droppedRatio * 1000) / 1000 },
      usage: collected.usage,
      jsHeapMB,
      budget: BUDGET,
    };
    await testInfo.attach('perf-metrics.json', {
      body: JSON.stringify(report, null, 2),
      contentType: 'application/json',
    });

    // 7. Assert performance & memory budgets.
    expect(collected.snapshot.frames.count).toBeGreaterThan(0);
    expect(collected.snapshot.longTasks.totalMs).toBeLessThan(BUDGET.maxLongTaskTotalMs);
    expect(droppedRatio).toBeLessThan(BUDGET.maxDroppedFrameRatio);
    if (jsHeapMB !== undefined) {
      expect(jsHeapMB).toBeLessThan(BUDGET.maxJsHeapMB);
    }
  },
);

(extended ? test : test.skip)('scenario 1: 4-split terminal + continuous sidebar and panel drag', async ({ app, term }, testInfo) => {
  test.slow();

  await newTerminalTab(app);
  await terminalOfPane(term, 1);

  const focusedHeader = () => app.locator('.pane:has(> .pane-header.focused) > .pane-header');
  await clickBarAction(app, focusedHeader(), 'Split Right');
  await terminalOfPane(term, 2);
  await clickBarAction(app, focusedHeader(), 'Split Down');
  await terminalOfPane(term, 3);
  await app.locator('.tab-panes:not([hidden]) .pane .term-host').first().click();
  await clickBarAction(app, focusedHeader(), 'Split Down');
  await terminalOfPane(term, 4);
  await expect(app.locator('.tab-panes:not([hidden]) .pane')).toHaveCount(4);

  await showPanel(app, 'Explorer');

  const report = await measureScenario(app, testInfo, '4-split-sidebar-panel-drag', async () => {
    await dragHandle(app, '.sidebar-resizer', [110, -50, 40]);
    await dragHandle(app, '.panel-resizer', [-110, 60, -30]);
  });
  assertBudget(report);
});

(extended ? test : test.skip)(
  'scenario 2: background kept terminal output flood while foreground terminal stays responsive and scrolls smoothly',
  async ({ app, term }, testInfo) => {
    test.slow();

    await newTerminalTab(app);
    const bgAddr = await terminalOfPane(term, 1);
    await newTerminalTab(app);
    const fgAddr = await terminalOfPane(term, 2);
    await run(app, term, fgAddr, 'seq 1 400 && echo fg-scroll-seeded', /^fg-scroll-seeded$/m);

    const tabs = app.getByRole('tablist', { name: 'Tabs' }).getByRole('tab');
    await tabs.nth(0).click();
    await focusTerminal(app);
    await app.keyboard.type(`seq 1 ${LINES_PER_TERMINAL} && echo bg-flood-done`);
    await app.keyboard.press('Enter');

    await tabs.nth(1).click();
    await focusTerminal(app);

    const report = await measureScenario(app, testInfo, 'bg-flood-fg-scroll', async () => {
      await run(app, term, fgAddr, 'echo fg-ping-ok', /^fg-ping-ok$/m);
      const host = app.locator('.pane:has(> .pane-header.focused) .term-host');
      const box = (await host.boundingBox())!;
      await app.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      for (let i = 0; i < 20; i++) {
        await app.mouse.wheel(0, -24);
        await app.waitForTimeout(16);
      }
      for (let i = 0; i < 20; i++) {
        await app.mouse.wheel(0, 24);
        await app.waitForTimeout(16);
      }
      await term.waitScreen(bgAddr, /^bg-flood-done$/m, 60_000);
    });
    assertBudget(report);
  },
);

(extended ? test : test.skip)('scenario 3: streaming chat + virtualized list scroll', async ({ app }, testInfo) => {
  test.slow();

  const pane = await newChat(app);
  await send(pane, 'stream');
  const list = log(pane);
  await expect(list).toContainText('word200', { timeout: 30_000 });

  const report = await measureScenario(app, testInfo, 'streaming-chat-scroll', async () => {
    const box = (await list.boundingBox())!;
    await app.mouse.move(box.x + box.width / 2, box.y + box.height / 3);
    for (let i = 0; i < 24; i++) {
      await app.mouse.wheel(0, -40);
      await app.waitForTimeout(16);
    }
    await app.waitForTimeout(100);
    for (let i = 0; i < 24; i++) {
      await app.mouse.wheel(0, 60);
      await app.waitForTimeout(16);
    }
    await expect(list).toContainText('word500', { timeout: 30_000 });
  });
  assertBudget(report);
});

(extended ? test : test.skip)('scenario 4: tab, empty workspace, and right sidebar panel switching', async ({ app, term }, testInfo) => {
  test.slow();

  for (let i = 1; i <= 3; i++) {
    await newTerminalTab(app);
    await terminalOfPane(term, i);
  }

  // Create a second workspace and close its initial tab so switching to it
  // exercises the empty-workspace keep-alive path.
  await app.locator('.sidebar-head [data-head-action="workspace.new"]').click();
  const newWsDialog = app.getByRole('dialog', { name: /^New workspace/ });
  await expect(newWsDialog).toBeVisible();
  await newWsDialog.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(newWsDialog).toHaveCount(0);
  const wsRows = app.locator('.ws-item[data-m="local"]');
  await expect(wsRows).toHaveCount(2);

  const tabs = app.getByRole('tablist', { name: 'Tabs' }).getByRole('tab');
  // The application's Close Tab shortcut also works with focus inside a
  // terminal, where Ctrl+W deletes a word on Linux.
  await expect(tabs).toHaveCount(1);
  await focusTerminal(app);
  await app.keyboard.press(`${mod}+Shift+w`);
  await expect(tabs).toHaveCount(0);
  await expect(app.locator('.workspace-empty[data-empty="tabs"]')).toBeVisible();
  await wsRows.nth(0).click();
  await expect(tabs).toHaveCount(3);

  const report = await measureScenario(app, testInfo, 'tab-workspace-panel-switch', async () => {
    for (let round = 0; round < 2; round++) {
      for (let i = 0; i < 3; i++) {
        await tabs.nth(i).click();
        await app.waitForTimeout(32);
      }
      await wsRows.nth(1).click();
      await expect(app.locator('.workspace-empty[data-empty="tabs"]')).toBeVisible();
      await wsRows.nth(0).click();
      await expect(tabs).toHaveCount(3);
      for (const panel of ['Explorer', 'Source Control', 'Search'] as const) {
        await showPanel(app, panel);
        await app.waitForTimeout(32);
      }
    }
  });
  assertBudget(report);
});
