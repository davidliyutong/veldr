import { switchHot } from '../../../e2e/harness/settings.ts';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from '../../../e2e/harness/fixtures';
import { cdInTerminal, explorer, newTerminalTab, terminalOfPane } from '../../../e2e/harness/ui';

test.use({ instanceOptions: { settings: { 'plugins.databases.enabled': true } } });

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
  const rows = pane.locator('.db-grid tbody tr[aria-selected]');
  // Virtual pages mount only the visible rows and an overscan region.
  // Check every code on the page, including after the window moves.
  const pageRows = async (first: number, last: number) => {
    const codes = Array.from({ length: last - first + 1 }, (_, i) => 'EVT-' + String(first + i).padStart(4, '0'));
    await gridWrap.evaluate((el) => {
      el.scrollTop = 0;
    });
    await expect(rows.first()).toContainText(codes[0]!);
    await expect
      .poll(() =>
        gridWrap.evaluate(async (el) => {
          const found = new Set<string>();
          if (!el.clientHeight) return [];
          el.scrollTop = 0;
          const step = Math.max(1, Math.floor(el.clientHeight * 0.8));
          for (let top = 0; top < el.scrollHeight; top += step) {
            el.scrollTop = top;
            await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
            for (const code of (el.querySelector('tbody')?.textContent ?? '').match(/EVT-\d{4}/g) ?? []) found.add(code);
          }
          return [...found].sort();
        }),
      )
      .toEqual(codes);
  };
  await expect(rows.first()).toContainText('EVT-0001');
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
  const row50 = rows.last();
  await expect(row50).toContainText('EVT-0050');
  const verticalCheck = await gridWrap.evaluate((el) => {
    const wrapRect = el.getBoundingClientRect();
    // Sticky positioning is applied to the individual th.db-th cells, not thead itself.
    const headCellRect = el.querySelector('thead th.db-th')!.getBoundingClientRect();
    const lastRowRect = [...el.querySelectorAll('tbody tr[aria-selected]')].at(-1)!.getBoundingClientRect();
    return {
      scrollTop: el.scrollTop,
      headTopOffset: Math.abs(headCellRect.top - wrapRect.top),
      lastRowVisible: lastRowRect.bottom <= wrapRect.bottom + 2 && lastRowRect.top >= wrapRect.top,
    };
  });
  expect(verticalCheck.scrollTop).toBeGreaterThan(200);
  expect(verticalCheck.headTopOffset).toBeLessThanOrEqual(2);
  expect(verticalCheck.lastRowVisible).toBe(true);
  await pageRows(1, 50);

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
  await pageRows(151, 180);
  await expect(rows.last()).toContainText('EVT-0180');
  await expect(nextBtn).toHaveAttribute('aria-disabled', 'true');

  // Change page size to 100 and step between pages 1 and 2.
  await pane.getByRole('button', { name: 'Rows per page' }).click();
  await app.getByRole('option', { name: '100', exact: true }).click();
  await expect(pane.locator('.db-status-rows')).toHaveText('1–100 of 180 rows');
  await expect(pane.locator('.db-page')).toHaveText('1 / 2');
  await pageRows(1, 100);

  await nextBtn.click();
  await expect(pane.locator('.db-status-rows')).toHaveText('101–180 of 180 rows');
  await expect(pane.locator('.db-page')).toHaveText('2 / 2');
  await pageRows(101, 180);

  await prevBtn.click();
  await expect(pane.locator('.db-status-rows')).toHaveText('1–100 of 180 rows');
  await expect(pane.locator('.db-page')).toHaveText('1 / 2');

  await expect(pane.locator('.ui-error')).toHaveCount(0);

  // A different client switches off the plugin while the grid is open.
  const plugins = () => instance.api<{ generation: number; bootId: string }>('GET', '/api/plugins');
  const before = await plugins();
  await switchHot(instance, 'databases', false);
  await expect(app.locator('.plugin-pane-off')).toBeVisible();
  const disabled = await instance.fetch('GET', '/api/p/databases/connections');
  expect(disabled.status).toBe(404);
  expect(await disabled.json()).toMatchObject({ error: 'plugin_disabled' });
  await app
    .locator('.plugin-pane-off')
    .getByRole('button', { name: /Turn On/ })
    .click();
  await expect(pane.locator('.db-obj-row', { hasText: 'events' })).toBeVisible();
  expect(await plugins()).toMatchObject({ generation: before.generation, bootId: before.bootId });
  expect(pageErrors).toEqual([]);
});

test('SQLite editing preserves 64-bit integer keys, leaves truncated cells untouched, and surfaces case-only concurrent conflicts', async ({
  app,
  instance,
  term,
}) => {
  const pageErrors: Error[] = [];
  app.on('pageerror', (err) => pageErrors.push(err));

  const dbPath = join(instance.work, 'editing.sqlite');
  const bigBody = 'large-payload-'.repeat(6000); // > 64 KiB -> truncated preview
  {
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE accounts (
          id INTEGER PRIMARY KEY,
          owner TEXT COLLATE NOCASE NOT NULL,
          balance INTEGER NOT NULL,
          bio TEXT NOT NULL
        );
      `);
      const ins = db.prepare('INSERT INTO accounts (id, owner, balance, bio) VALUES (?, ?, ?, ?)');
      ins.setReadBigInts(true);
      ins.run(9007199254740992n, 'Alice', 9007199254740992n, bigBody);
      ins.run(9007199254740993n, 'Bob', 9007199254740993n, bigBody);
    } finally {
      db.close();
    }
  }

  await newTerminalTab(app);
  await cdInTerminal(app, term, await terminalOfPane(term, 1), instance.work);
  const tree = await explorer(app);
  const dbFileRow = tree.locator(`[role="treeitem"][data-path="${dbPath}"]`);
  await expect(dbFileRow).toBeVisible();

  await dbFileRow.click({ button: 'right' });
  await app.getByRole('menuitem', { name: 'Open in Database Viewer', exact: true }).click();

  const pane = app.locator('.db-pane');
  await expect(pane.locator('.db-grid tbody tr')).toHaveCount(2);
  await expect(pane.locator('.db-grid tbody tr').nth(1)).toContainText('9007199254740993');

  // Enable SQLite editing and edit row 9007199254740993's balance while leaving truncated `bio` untouched.
  await app.getByRole('button', { name: 'Enable Editing' }).click();
  await pane.locator('.db-grid tbody tr').nth(1).dblclick();

  const dialog = app.locator('.db-row-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('#db-field-id')).toHaveValue('9007199254740993');
  await expect(dialog.locator('#db-field-bio')).toHaveAttribute('readonly', '');
  await dialog.locator('#db-field-balance').fill('9007199254740995');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toBeHidden();

  // Verify row 9007199254740993 updated with exact int64 and row 9007199254740992 + truncated bio stayed intact.
  await expect(pane.locator('.db-grid tbody tr').nth(1)).toContainText('9007199254740995');
  {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const stmt = db.prepare('SELECT id, owner, balance, bio FROM accounts ORDER BY id ASC');
      stmt.setReadBigInts(true);
      const rows = stmt.all() as Array<{ id: bigint; owner: string; balance: bigint; bio: string }>;
      expect(rows[0]).toEqual({ id: 9007199254740992n, owner: 'Alice', balance: 9007199254740992n, bio: bigBody });
      expect(rows[1]).toEqual({ id: 9007199254740993n, owner: 'Bob', balance: 9007199254740995n, bio: bigBody });
    } finally {
      db.close();
    }
  }

  // Open row 9007199254740992, mutate `owner` only in letter case ('Alice' -> 'alice') out-of-band, and submit.
  await pane.locator('.db-grid tbody tr').nth(0).dblclick();
  await expect(dialog).toBeVisible();
  {
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare("UPDATE accounts SET owner = 'alice' WHERE id = 9007199254740992").run();
    } finally {
      db.close();
    }
  }
  await dialog.locator('#db-field-balance').fill('9007199254740994');
  await dialog.getByRole('button', { name: 'Save' }).click();

  // Must surface 409 conflict showing 'alice', not overwrite the concurrent case-only edit.
  const conflict = dialog.locator('.db-conflict');
  await expect(conflict).toBeVisible();
  await expect(conflict.locator('.db-conflict-values')).toContainText('"owner": "alice"');
  await conflict.getByRole('button', { name: 'Reload Latest Row' }).click();
  await expect(dialog.locator('#db-field-owner')).toHaveValue('alice');
  await expect(dialog.locator('#db-field-balance')).toHaveValue('9007199254740992');

  expect(pageErrors).toEqual([]);
});
