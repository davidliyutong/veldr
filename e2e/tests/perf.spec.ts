// @covers-plugin chat terminals
// P0 extended end-to-end rendering performance scenario:
// 4 terminals × 200k lines + 2 streaming chats + continuous sidebar drag,
// recording long-task total duration, dropped frames, and JS heap budget.
//
// Run with: EXTENDED_TESTS=1 make e2e E2E_ARGS='tests/perf.spec.ts'

import { test, expect } from '../harness/fixtures';
import { log, newChat, send } from '../harness/chat';
import { paths } from '../harness/paths';
import { newTerminalTab, terminalOfPane } from '../harness/ui';
import { waitFor } from '../harness/wait';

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
      // Keys reach the program once the pane's stream is attached, which
      // under this test's load can come after the shell's prompt: type a
      // probe until the shell echoes it, then erase it (a Backspace too
      // many only rings the bell; a probe left would comment the line out).
      let probes = 0;
      await waitFor(
        async () => {
          await app.keyboard.type('#');
          probes++;
          return /^\$ #/m.test(await term.screen(addr));
        },
        { what: `typing into ${addr}`, timeout: 30_000 },
      );
      for (let k = 0; k < probes; k++) await app.keyboard.press('Backspace');
      await term.waitScreen(addr, /^\$ ?$/m);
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
