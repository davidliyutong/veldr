import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from '../harness/fixtures';
import { cdInTerminal, explorer, newTerminalTab, showPanel, terminalOfPane } from '../harness/ui';

test.use({ instanceOptions: { settings: { 'plugins.databases.enabled': true } } });

interface WhiteboardRecord {
  id: string;
  title: string;
  version: number;
  workspaces: Array<{ machine: string; workspace: string }>;
  data: {
    elements: Array<Record<string, unknown>>;
    appState?: Record<string, unknown>;
    files?: Record<string, unknown>;
  };
}

/** Creates a local SQLite 3 database with a wide 16-column, 180-row table for scroll & pagination E2E. */
function seedWideSqliteDb(dbPath: string, rowCount = 180): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE events (
        id INTEGER PRIMARY KEY,
        event_code TEXT NOT NULL,
        region TEXT NOT NULL,
        service_name TEXT NOT NULL,
        host_name TEXT NOT NULL,
        environment TEXT NOT NULL,
        status_code INTEGER NOT NULL,
        latency_ms REAL NOT NULL,
        payload_bytes INTEGER NOT NULL,
        trace_id TEXT NOT NULL,
        span_id TEXT NOT NULL,
        actor_email TEXT NOT NULL,
        endpoint_path TEXT NOT NULL,
        user_agent TEXT NOT NULL,
        notes TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    const insert = db.prepare(`
      INSERT INTO events (
        id, event_code, region, service_name, host_name, environment,
        status_code, latency_ms, payload_bytes, trace_id, span_id,
        actor_email, endpoint_path, user_agent, notes, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    db.exec('BEGIN');
    const regions = ['us-east-1', 'eu-west-1', 'ap-southeast-1'];
    const services = ['gateway-api', 'auth-worker', 'billing-engine', 'search-indexer'];
    for (let i = 1; i <= rowCount; i++) {
      const code = `EVT-${String(i).padStart(4, '0')}`;
      insert.run(
        i,
        code,
        regions[i % regions.length]!,
        services[i % services.length]!,
        `node-${String((i % 12) + 1).padStart(2, '0')}.cluster.internal`,
        i % 2 === 0 ? 'production' : 'staging',
        i % 10 === 0 ? 503 : 200,
        Number((12.5 + (i % 75) * 1.25).toFixed(2)),
        1024 + i * 37,
        `trace-${String(i).padStart(8, '0')}-abcdef123456`,
        `span-${String(i).padStart(6, '0')}-987654`,
        `operator-${i}@example.org`,
        `/api/v2/workspaces/${(i % 9) + 1}/telemetry/items/${i}`,
        `TelemetryClient/1.0 (Platform-${i % 4})`,
        `Wide telemetry event note for row ${i} verifying horizontal scrolling across columns`,
        `2026-04-${String((i % 28) + 1).padStart(2, '0')}T12:${String(i % 60).padStart(2, '0')}:00Z`,
      );
    }
    db.exec('COMMIT');
  } finally {
    db.close();
  }
}

test('whiteboard duplicate creates a distinct copy with preserved scene content and workspace bindings', async ({
  app,
  instance,
  term,
}) => {
  const pageErrors: Error[] = [];
  app.on('pageerror', (err) => pageErrors.push(err));

  await newTerminalTab(app);
  await cdInTerminal(app, term, await terminalOfPane(term, 1), instance.work);
  const layout = await term.layout();
  const wsId = layout.workspaces?.[0]?.id ?? '';
  expect(wsId).toBeTruthy();

  const seedElement = {
    id: 'rect-arch-1',
    type: 'rectangle',
    x: 120,
    y: 80,
    width: 240,
    height: 110,
    angle: 0,
    strokeColor: '#1e1e1e',
    backgroundColor: '#a5d8ff',
    fillStyle: 'solid',
    strokeWidth: 2,
    strokeStyle: 'solid',
    roughness: 1,
    opacity: 100,
    groupIds: [],
    frameId: null,
    index: 'a0',
    roundness: { type: 3 },
    seed: 123456,
    version: 1,
    versionNonce: 654321,
    isDeleted: false,
    boundElements: null,
    updated: 1700000000000,
    link: null,
    locked: false,
  };
  const seedData = {
    elements: [seedElement],
    appState: { viewBackgroundColor: '#fef3c7', gridModeEnabled: true },
    files: {},
  };

  const original = await instance.api<WhiteboardRecord>('POST', '/api/p/whiteboard/boards', {
    title: 'System Design',
    data: seedData,
    workspaces: [{ machine: 'local', workspace: wsId }],
  });

  const panel = await showPanel(app, 'Whiteboards');
  const originalRow = panel.locator(`[data-board-id="${original.id}"]`);
  await expect(originalRow).toBeVisible();
  await expect(originalRow).toContainText('System Design');

  // Duplicate the board from its context menu.
  await originalRow.click({ button: 'right' });
  await app.getByRole('menuitem', { name: 'Duplicate', exact: true }).click();

  const copyRow = panel.locator('.whiteboard-row', { hasText: 'System Design copy' });
  await expect(copyRow).toBeVisible();
  const copyId = await copyRow.getAttribute('data-board-id');
  expect(copyId).toBeTruthy();
  expect(copyId).not.toBe(original.id);

  // Verify the duplicated board is stored separately with preserved scene content and workspace bindings.
  const copy = await instance.api<WhiteboardRecord>('GET', `/api/p/whiteboard/boards/${encodeURIComponent(copyId!)}`);
  expect(copy.id).toBe(copyId);
  expect(copy.title).toBe('System Design copy');
  expect(copy.workspaces).toEqual([{ machine: 'local', workspace: wsId }]);
  expect(copy.data.elements).toEqual([seedElement]);
  expect(copy.data.appState).toEqual(seedData.appState);

  // Mutating the original leaves the duplicate untouched.
  await instance.api('PUT', `/api/p/whiteboard/boards/${encodeURIComponent(original.id)}/title`, { title: 'System Design v2' });
  await expect(panel.locator(`[data-board-id="${original.id}"]`)).toContainText('System Design v2');
  const copyAfter = await instance.api<WhiteboardRecord>('GET', `/api/p/whiteboard/boards/${encodeURIComponent(copyId!)}`);
  expect(copyAfter.title).toBe('System Design copy');
  expect(copyAfter.data.elements).toEqual([seedElement]);

  // Open the duplicate in a Whiteboard tab and ensure Excalidraw mounts cleanly without errors.
  await copyRow.click();
  const boardTab = app.getByRole('tab', { name: /System Design copy/ });
  await expect(boardTab).toBeVisible();
  await expect(app.locator('.whiteboard-excalidraw')).toBeVisible({ timeout: 20_000 });
  await expect(app.locator('.pane-header .whiteboard-status')).toContainText('Saved · v1', { timeout: 20_000 });
  expect(pageErrors).toEqual([]);
});

test('database grid scrolls vertically and horizontally across a wide SQLite table and paginates cleanly', async ({
  app,
  instance,
  term,
}) => {
  const pageErrors: Error[] = [];
  app.on('pageerror', (err) => pageErrors.push(err));

  const dbPath = join(instance.work, 'telemetry.sqlite');
  seedWideSqliteDb(dbPath, 180);

  await newTerminalTab(app);
  await cdInTerminal(app, term, await terminalOfPane(term, 1), instance.work);
  const tree = await explorer(app);
  const dbFileRow = tree.locator(`[role="treeitem"][data-path="${dbPath}"]`);
  await expect(dbFileRow).toBeVisible();

  // Open the SQLite file in Database Viewer from the File Explorer context menu.
  await dbFileRow.click({ button: 'right' });
  await app.getByRole('menuitem', { name: 'Open in Database Viewer', exact: true }).click();

  const pane = app.locator('.db-pane');
  await expect(pane).toBeVisible();
  await expect(pane.locator('.db-obj-row', { hasText: 'events' })).toBeVisible();

  const gridWrap = pane.locator('.db-grid-wrap');
  const rows = pane.locator('.db-grid tbody tr');
  await expect(rows).toHaveCount(50);
  await expect(pane.locator('.db-status-rows')).toHaveText('1–50 of 180 rows');
  await expect(pane.locator('.db-page')).toHaveText('1 / 4');
  await expect(pane.locator('.ui-error')).toHaveCount(0);

  // Confirm the 16-column, 50-row page overflows in both axes.
  const metrics = await gridWrap.evaluate((el) => ({
    clientWidth: el.clientWidth,
    scrollWidth: el.scrollWidth,
    clientHeight: el.clientHeight,
    scrollHeight: el.scrollHeight,
  }));
  expect(metrics.scrollHeight).toBeGreaterThan(metrics.clientHeight + 200);
  expect(metrics.scrollWidth).toBeGreaterThan(metrics.clientWidth + 200);

  // Real vertical scroll via mouse wheel reaches the bottom of page 1 while keeping thead sticky.
  const box = (await gridWrap.boundingBox())!;
  await app.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await app.mouse.wheel(0, 600);
  await expect.poll(() => gridWrap.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);

  await gridWrap.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  const row50 = rows.nth(49);
  await expect(row50).toContainText('EVT-0050');
  const verticalCheck = await gridWrap.evaluate((el) => {
    const wrapRect = el.getBoundingClientRect();
    // Sticky positioning is applied to the individual th.db-th cells, not thead itself.
    const headCellRect = el.querySelector('thead th.db-th')!.getBoundingClientRect();
    const lastRowRect = el.querySelectorAll('tbody tr')[49]!.getBoundingClientRect();
    return {
      scrollTop: el.scrollTop,
      headTopOffset: Math.abs(headCellRect.top - wrapRect.top),
      lastRowVisible: lastRowRect.bottom <= wrapRect.bottom + 2 && lastRowRect.top >= wrapRect.top,
    };
  });
  expect(verticalCheck.scrollTop).toBeGreaterThan(200);
  expect(verticalCheck.headTopOffset).toBeLessThanOrEqual(2);
  expect(verticalCheck.lastRowVisible).toBe(true);

  // Real horizontal scroll via mouse wheel reaches the rightmost column while keeping the row gutter sticky.
  await app.mouse.wheel(600, 0);
  await expect.poll(() => gridWrap.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);

  await gridWrap.evaluate((el) => {
    el.scrollLeft = el.scrollWidth;
  });
  const horizontalCheck = await gridWrap.evaluate((el) => {
    const wrapRect = el.getBoundingClientRect();
    const gutterRect = el.querySelector('tbody tr td.db-gutter')!.getBoundingClientRect();
    const headers = [...el.querySelectorAll('thead th.db-th:not(.db-gutter):not(.db-fill)')];
    const lastHeader = headers.at(-1)!;
    const lastHeaderRect = lastHeader.getBoundingClientRect();
    return {
      scrollLeft: el.scrollLeft,
      gutterLeftOffset: Math.abs(gutterRect.left - wrapRect.left),
      lastColumnName: lastHeader.querySelector('.db-th-name')?.textContent?.trim(),
      lastHeaderVisible: lastHeaderRect.right <= wrapRect.right + 2 && lastHeaderRect.left >= wrapRect.left,
    };
  });
  expect(horizontalCheck.scrollLeft).toBeGreaterThan(200);
  expect(horizontalCheck.gutterLeftOffset).toBeLessThanOrEqual(2);
  expect(horizontalCheck.lastColumnName).toBe('created_at');
  expect(horizontalCheck.lastHeaderVisible).toBe(true);

  // Paginate forward across pages and verify rows & page indicators update cleanly.
  const nextBtn = pane.getByRole('button', { name: 'Next', exact: true });
  const prevBtn = pane.getByRole('button', { name: 'Previous', exact: true });
  await nextBtn.click();
  await expect(pane.locator('.db-status-rows')).toHaveText('51–100 of 180 rows');
  await expect(pane.locator('.db-page')).toHaveText('2 / 4');
  await expect(rows.first()).toContainText('EVT-0051');

  await nextBtn.click();
  await expect(pane.locator('.db-status-rows')).toHaveText('101–150 of 180 rows');
  await expect(pane.locator('.db-page')).toHaveText('3 / 4');

  await nextBtn.click();
  await expect(pane.locator('.db-status-rows')).toHaveText('151–180 of 180 rows');
  await expect(pane.locator('.db-page')).toHaveText('4 / 4');
  await expect(rows).toHaveCount(30);
  await expect(rows.last()).toContainText('EVT-0180');
  await expect(nextBtn).toHaveAttribute('aria-disabled', 'true');

  // Change page size to 100 and step between pages 1 and 2.
  await pane.getByRole('button', { name: 'Rows per page' }).click();
  await app.getByRole('option', { name: '100', exact: true }).click();
  await expect(pane.locator('.db-status-rows')).toHaveText('1–100 of 180 rows');
  await expect(pane.locator('.db-page')).toHaveText('1 / 2');
  await expect(rows).toHaveCount(100);

  await nextBtn.click();
  await expect(pane.locator('.db-status-rows')).toHaveText('101–180 of 180 rows');
  await expect(pane.locator('.db-page')).toHaveText('2 / 2');
  await expect(rows).toHaveCount(80);

  await prevBtn.click();
  await expect(pane.locator('.db-status-rows')).toHaveText('1–100 of 180 rows');
  await expect(pane.locator('.db-page')).toHaveText('1 / 2');

  await expect(pane.locator('.ui-error')).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});
