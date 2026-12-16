import { drawRectangle, holdWhiteboardReceipt } from '../../../e2e/harness/whiteboard';
import { expect, test } from '../../../e2e/harness/fixtures';
import { cdInTerminal, newTerminalTab, showPanel, terminalOfPane } from '../../../e2e/harness/ui';

interface WhiteboardRecord {
  id: string;
  title: string;
  version: number;
  bindingsVersion: number;
  revision: number;
  workspaces: Array<{ machine: string; workspace: string }>;
  data: {
    elements: Array<Record<string, unknown>>;
    appState?: Record<string, unknown>;
    files?: Record<string, unknown>;
  };
}

test('whiteboard duplicate creates a distinct copy with preserved scene content and workspace bindings', async ({
  app,
  instance,
  term,
  desktop,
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
  // An independent client can change links without moving the scene.
  // A stale picker must not restore the link that client just removed.
  const links = '/api/p/whiteboard/boards/' + copy.id + '/workspaces';
  const unbound = await instance.api<Omit<WhiteboardRecord, 'data'>>('PUT', links, {
    workspaces: [],
    expectedBindingsVersion: copy.bindingsVersion,
  });
  expect(unbound).toMatchObject({
    id: copy.id,
    title: copy.title,
    version: copy.version,
    workspaces: [],
    revision: copy.revision + 1,
    bindingsVersion: copy.bindingsVersion + 1,
  });
  const rejected = await instance.fetch('PUT', links, { workspaces: copy.workspaces, expectedBindingsVersion: copy.bindingsVersion });
  expect(rejected.status).toBe(409);
  expect(await rejected.json()).toMatchObject({ error: 'bindings_conflict' });
  expect(await instance.api('GET', '/api/p/whiteboard/boards/' + copy.id)).toMatchObject({ ...unbound, data: copy.data });

  // A new renderer must restore the background tab's title without
  // opening the sidebar or instantiating the canvas for the hidden tab.
  await newTerminalTab(app);
  await terminalOfPane(term, 2);
  const { win: fresh } = await desktop.connectRemote(instance);
  fresh.on('pageerror', (err) => pageErrors.push(err));
  const restored = fresh.getByRole('tab', { name: /System Design copy/ });
  await expect(restored).toBeVisible();
  await expect(restored).toHaveAttribute('aria-selected', 'false');
  await expect(fresh.locator('.whiteboard-excalidraw')).toHaveCount(0);
  await instance.api('PUT', `/api/p/whiteboard/boards/${encodeURIComponent(copy.id)}/title`, { title: 'Restored diagram' });
  await expect(fresh.getByRole('tab', { name: /Restored diagram/ })).toBeVisible();
  await expect(fresh.locator('.whiteboard-excalidraw')).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

test('whiteboard saved before a lost reply recovers after a paired hub restart without replay', async ({ app, instance }) => {
  test.setTimeout(100_000);
  await newTerminalTab(app);
  const board = await instance.api<WhiteboardRecord>('POST', '/api/p/whiteboard/boards', { title: 'Recovery sketch' });
  const path = '/api/p/whiteboard/boards/' + board.id;
  const panel = await showPanel(app, 'Whiteboards');
  await panel.locator('[data-board-id="' + board.id + '"]').click();
  const status = app.locator('.pane-header .whiteboard-status');
  const canvas = app.locator('.whiteboard-excalidraw canvas.interactive');
  await expect(canvas).toBeVisible({ timeout: 25000 });
  await expect(status).toContainText('Saved · v1');
  const link = await holdWhiteboardReceipt(app, path, true);
  let restarted: typeof instance | undefined;
  try {
    await drawRectangle(app);
    await expect.poll(() => link.evaluate((p) => p.report().committed), { timeout: 15000 }).toBe(true);
    const stored = await instance.api<WhiteboardRecord>('GET', path);
    expect(stored.version).toBe(2);
    expect(stored.data.elements).toMatchObject([{ type: 'rectangle' }]);
    await instance.stopHub(false);
    await expect(app.locator('.statusbar .conn.on')).toHaveCount(0, { timeout: 15000 });
    // A disconnected machine drops its layout. Lose the receipt while
    // the dirty copy has no mounted editor to handle it.
    await expect(canvas).toHaveCount(0);
    await link.evaluate((p) => p.release());
    restarted = await instance.again();
    await expect(app.locator('.statusbar .conn.on')).toBeVisible({ timeout: 30000 });
    await expect(canvas).toBeVisible({ timeout: 15000 });
    await expect(status).toContainText('Saved · v2', { timeout: 15000 });
    await expect(app.locator('[data-whiteboard-conflict]')).toHaveCount(0);
    const result = await link.evaluate((p) => p.report());
    expect(result.reads).toBeGreaterThan(0);
    expect(result.writes).toBe(1);
    expect(await restarted.api<WhiteboardRecord>('GET', path)).toEqual(stored);
  } finally {
    await link.evaluate((p) => p.restore()).catch(() => {});
    await link.dispose().catch(() => {});
    await restarted?.stopHub();
  }
});
