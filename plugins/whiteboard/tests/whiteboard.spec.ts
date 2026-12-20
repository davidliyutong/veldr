// @covers-plugin whiteboard
// Whiteboards end to end: a board is the hub's live session, every window
// shows it live, one window draws (docs/features/51-whiteboard.md).
import { writeFileSync } from 'node:fs';
import { drawRectangle } from '../../../e2e/harness/whiteboard';
import { Desktop, desktopUnavailable } from '../../../e2e/harness/desktop';
import { expect, test, type Page } from '../../../e2e/harness/fixtures';
import { cdInTerminal, mod, newTerminalTab, showPanel, terminalOfPane } from '../../../e2e/harness/ui';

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

type Api = { api<T = unknown>(method: string, path: string, body?: unknown): Promise<T> };

const boardPath = (id: string) => `/api/p/whiteboard/boards/${encodeURIComponent(id)}`;
/** The board's elements as the hub has them, deleted ones left out. */
const shapes = async (hub: Api, id: string) => (await hub.api<WhiteboardRecord>('GET', boardPath(id))).data.elements;
const ofType = (els: Array<Record<string, unknown>>, type: string) => els.filter((e) => e.type === type);

/** The board's canvas in a window, of a pane on screen. */
const canvasIn = (win: Page, id: string) => win.locator(`.pane:not(.kept) .whiteboard-pane[data-board-id="${id}"] .whiteboard-excalidraw`);

/** How much of the board's static canvas is drawn on (pixels unlike its background). */
const ink = (win: Page, id: string) =>
  win.evaluate((board: string) => {
    const c = document.querySelector<HTMLCanvasElement>(`.pane:not(.kept) .whiteboard-pane[data-board-id="${board}"] canvas.static`);
    const ctx = c?.getContext('2d');
    if (!c || !ctx || !c.width || !c.height) return -1;
    const d = ctx.getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 16) if (Math.abs(d[i] - d[0]) + Math.abs(d[i + 1] - d[1]) + Math.abs(d[i + 2] - d[2]) > 60) n++;
    return n;
  }, id);

async function openFromPanel(win: Page, id: string) {
  const panel = await showPanel(win, 'Whiteboards');
  await panel.locator(`[data-board-id="${id}"]`).click();
  await expect(canvasIn(win, id).locator('canvas.interactive')).toBeVisible({ timeout: 25_000 });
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
  const copy = await instance.api<WhiteboardRecord>('GET', boardPath(copyId!));
  expect(copy.id).toBe(copyId);
  expect(copy.title).toBe('System Design copy');
  expect(copy.workspaces).toEqual([{ machine: 'local', workspace: wsId }]);
  expect(copy.data.elements).toEqual([seedElement]);
  expect(copy.data.appState).toEqual(seedData.appState);

  // Mutating the original leaves the duplicate untouched.
  await instance.api('PUT', `${boardPath(original.id)}/title`, { title: 'System Design v2' });
  await expect(panel.locator(`[data-board-id="${original.id}"]`)).toContainText('System Design v2');
  const copyAfter = await instance.api<WhiteboardRecord>('GET', boardPath(copyId!));
  expect(copyAfter.title).toBe('System Design copy');
  expect(copyAfter.data.elements).toEqual([seedElement]);

  // Open the duplicate in a Whiteboard tab and ensure Excalidraw mounts cleanly without errors.
  await copyRow.click();
  const boardTab = app.getByRole('tab', { name: /System Design copy/ });
  await expect(boardTab).toBeVisible();
  await expect(canvasIn(app, copy.id).locator('canvas.interactive')).toBeVisible({ timeout: 20_000 });
  // An independent client can change links without moving the scene.
  // A stale picker must not restore the link that client just removed.
  const links = boardPath(copy.id) + '/workspaces';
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
  expect(await instance.api('GET', boardPath(copy.id))).toMatchObject({ ...unbound, data: copy.data });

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
  await instance.api('PUT', `${boardPath(copy.id)}/title`, { title: 'Restored diagram' });
  await expect(fresh.getByRole('tab', { name: /Restored diagram/ })).toBeVisible();
  await expect(fresh.locator('.whiteboard-excalidraw')).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

test('a plugin restart preserves a just-drawn stroke and rejoins the open board', async ({ app, instance }) => {
  await newTerminalTab(app);
  const board = await instance.api<WhiteboardRecord>('POST', '/api/p/whiteboard/boards', { title: 'Restart sketch' });
  await openFromPanel(app, board.id);
  const rectangles = async () => ofType(await shapes(instance, board.id), 'rectangle').map((e) => e.id);
  await drawRectangle(app, 0.3);
  // Restart without waiting for the first stroke to reach storage.
  await instance.restartPlugins();
  await expect.poll(rectangles, { timeout: 15_000 }).toHaveLength(1);
  const first = await rectangles();
  await expect(canvasIn(app, board.id).locator('canvas.interactive')).toBeVisible();
  await expect(app.locator('.pane-header .whiteboard-status')).toHaveCount(0);
  await expect.poll(() => ink(app, board.id)).toBeGreaterThan(0);
  await drawRectangle(app, 0.65);
  await expect.poll(rectangles, { timeout: 15_000 }).toHaveLength(2);
  expect(await rectangles()).toContain(first[0]);
});

test('a board in the main window and a detached window is one board: either draws without a prompt, and closing one asks nothing', async ({
  app,
  instance,
  remoteClient,
}) => {
  test.setTimeout(120_000);
  const pageErrors: Error[] = [];
  app.on('pageerror', (err) => pageErrors.push(err));
  await newTerminalTab(app);
  const board = await instance.api<WhiteboardRecord>('POST', '/api/p/whiteboard/boards', { title: 'Shared sketch' });
  await openFromPanel(app, board.id);

  // A second tab of the same board, from a whiteboard tab's landing, moved to a window of its own.
  await app.locator('[data-new-tab-kinds]').first().click();
  await app.getByRole('menuitem', { name: 'Whiteboard', exact: true }).click();
  await app.locator(`.whiteboard-landing [data-landing-item][data-board-id="${board.id}"]`).click();
  await expect(app.getByRole('tab', { name: /Shared sketch/ })).toHaveCount(2);
  await app.locator('.tab.active').click({ button: 'right' });
  const [detached] = await Promise.all([
    remoteClient.desktop.app.waitForEvent('window', { timeout: 15_000 }),
    app.getByRole('menuitem', { name: 'Move to New Window' }).click(),
  ]);
  detached.on('pageerror', (err) => pageErrors.push(err));
  await expect(canvasIn(detached, board.id).locator('canvas.interactive')).toBeVisible({ timeout: 25_000 });
  await app.getByRole('tab', { name: /Shared sketch/ }).click();
  await expect(canvasIn(app, board.id).locator('canvas.interactive')).toBeVisible({ timeout: 25_000 });

  // Typed in the main window, then drawn at once in the detached one: the text is kept whole,
  // and the main window follows live.
  await app.locator('.pane:not(.kept) .whiteboard-excalidraw label:has([data-testid="toolbar-text"])').click();
  const area = (await canvasIn(app, board.id).locator('canvas.interactive').boundingBox())!;
  await canvasIn(app, board.id)
    .locator('canvas.interactive')
    .click({ position: { x: area.width * 0.75, y: area.height * 0.2 } });
  await app.keyboard.type('hello');
  const before = await ink(app, board.id);
  await drawRectangle(detached, 0.3);
  await expect.poll(async () => ofType(await shapes(instance, board.id), 'rectangle').length).toBe(1);
  await expect.poll(async () => ofType(await shapes(instance, board.id), 'text').map((e) => e.text)).toEqual(['hello']);
  await expect.poll(() => ink(app, board.id), { timeout: 15_000 }).toBeGreaterThan(before);

  // Drawn in the main window: it takes over, nothing asks.
  const detachedBefore = await ink(detached, board.id);
  await drawRectangle(app, 0.65);
  await expect.poll(async () => ofType(await shapes(instance, board.id), 'rectangle').length).toBe(2);
  await expect.poll(() => ink(detached, board.id), { timeout: 15_000 }).toBeGreaterThan(detachedBefore);
  await expect(app.locator('.modal-backdrop')).toHaveCount(0);
  await expect(app.locator('.pane-header .whiteboard-status')).toHaveCount(0);

  // Closing the detached window right after it drew asks nothing; the board keeps everything.
  await drawRectangle(detached, 0.45);
  const win = await remoteClient.desktop.app.browserWindow(detached);
  await win.evaluate((w) => w.close());
  await expect.poll(() => detached.isClosed(), { timeout: 15_000 }).toBe(true);
  await expect.poll(async () => ofType(await shapes(instance, board.id), 'rectangle').length).toBe(3);
  await expect(app.locator('.modal-backdrop')).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

test('two desktop clients: one draws while the other watches live, Draw Here hands over after the last stroke, and moving the focus away lets the other draw directly; closing the pane being drawn in keeps its strokes', async ({
  app,
  instance,
  remoteClient,
}, info) => {
  test.setTimeout(180_000);
  const why = desktopUnavailable();
  info.skip(!!why, why);
  const pageErrors: Error[] = [];
  app.on('pageerror', (err) => pageErrors.push(err));
  await newTerminalTab(app);
  const board = await instance.api<WhiteboardRecord>('POST', '/api/p/whiteboard/boards', { title: 'Two clients' });
  const clientB = await Desktop.launch();
  try {
    const { win: b } = await clientB.connectRemote(instance, { name: 'Shared Backend', deviceName: 'Desktop Client B' });
    b.on('pageerror', (err) => pageErrors.push(err));
    const devices = await instance.api<{ devices: Array<{ name: string; pubkey: string }> }>('GET', '/api/devices');
    const nameOfA = devices.devices.find((d) => d.pubkey === remoteClient.devicePubkey)!.name;

    // Both clients show the machine's one layout: the tab opened in A is in B too.
    await openFromPanel(app, board.id);
    await b.getByRole('tab', { name: /Two clients/ }).click();
    await expect(canvasIn(b, board.id).locator('canvas.interactive')).toBeVisible({ timeout: 25_000 });

    // A draws; B sees it live, names A and cannot draw.
    const bBefore = await ink(b, board.id);
    await drawRectangle(app, 0.3);
    await expect(b.locator('.pane-header .whiteboard-status')).toContainText(`${nameOfA} is drawing`, { timeout: 15_000 });
    await expect(canvasIn(b, board.id)).toHaveAttribute('data-view-only', 'true');
    await expect(b.locator('label:has([data-testid="toolbar-rectangle"])')).toHaveCount(0);
    await expect.poll(() => ink(b, board.id), { timeout: 15_000 }).toBeGreaterThan(bBefore);

    // B draws here: A's last stroke is on the board first, then B draws.
    await drawRectangle(app, 0.5);
    await b.locator('[data-action="whiteboard.drawHere"]').click();
    await expect(canvasIn(b, board.id)).not.toHaveAttribute('data-view-only', 'true', { timeout: 15_000 });
    expect(ofType(await shapes(instance, board.id), 'rectangle')).toHaveLength(2);
    await expect(app.locator('.pane-header .whiteboard-status')).toContainText('Desktop Client B is drawing', { timeout: 15_000 });
    await expect(canvasIn(app, board.id)).toHaveAttribute('data-view-only', 'true');
    await drawRectangle(b, 0.7);
    await expect.poll(async () => ofType(await shapes(instance, board.id), 'rectangle').length).toBe(3);

    // B moves its focus off the board: it lets go, and A draws directly.
    // Both clients show the machine's one layout, so the new tab hides the
    // board in A too; the focus stays away longer than a window waits for
    // it to come back from another of its panes.
    await newTerminalTab(b);
    await b.waitForTimeout(500);
    await app.getByRole('tab', { name: /Two clients/ }).click();
    await expect(canvasIn(app, board.id)).not.toHaveAttribute('data-view-only', 'true', { timeout: 15_000 });
    await expect(app.locator('.pane-header .whiteboard-status')).toHaveCount(0);
    await drawRectangle(app, 0.4);
    await expect.poll(async () => ofType(await shapes(instance, board.id), 'rectangle').length).toBe(4);

    // A draws and B closes that pane at once: A's strokes stay on the board.
    await drawRectangle(app, 0.8);
    await b
      .getByRole('tab', { name: /Two clients/ })
      .locator('button.tab-close')
      .click();
    await expect(app.getByRole('tab', { name: /Two clients/ })).toHaveCount(0, { timeout: 15_000 });
    await expect.poll(async () => ofType(await shapes(instance, board.id), 'rectangle').length, { timeout: 15_000 }).toBe(5);
    await expect(app.locator('.modal-backdrop')).toHaveCount(0);
    // Stored: the next window to open the board reads it from the hub's database.
    await expect
      .poll(async () => (await instance.api<WhiteboardRecord & { live?: unknown }>('GET', boardPath(board.id))).live, { timeout: 15_000 })
      .toBeUndefined();
    expect(ofType(await shapes(instance, board.id), 'rectangle')).toHaveLength(5);
    expect(pageErrors).toEqual([]);
  } finally {
    await clientB.close();
  }
});

test('taking over while the drawing window drags or types keeps what it had sent, and undo undoes only its own strokes', async ({
  app,
  instance,
}, info) => {
  test.setTimeout(180_000);
  const why = desktopUnavailable();
  info.skip(!!why, why);
  const pageErrors: Error[] = [];
  app.on('pageerror', (err) => pageErrors.push(err));
  await newTerminalTab(app);
  const board = await instance.api<WhiteboardRecord>('POST', '/api/p/whiteboard/boards', { title: 'Risky' });
  const clientB = await Desktop.launch();
  try {
    const { win: b } = await clientB.connectRemote(instance, { name: 'Shared Backend', deviceName: 'Desktop Client B' });
    b.on('pageerror', (err) => pageErrors.push(err));
    await openFromPanel(app, board.id);
    await b.getByRole('tab', { name: /Risky/ }).click();
    await expect(canvasIn(b, board.id).locator('canvas.interactive')).toBeVisible({ timeout: 25_000 });
    const drawHere = async (win: Page) => {
      await win.locator('[data-action="whiteboard.drawHere"]').click();
      await expect(canvasIn(win, board.id)).not.toHaveAttribute('data-view-only', 'true', { timeout: 15_000 });
    };
    const rect = async () => ofType(await shapes(instance, board.id), 'rectangle')[0];

    // A drags its rectangle; B takes over in the middle of the drag.
    await drawRectangle(app, 0.4);
    await expect.poll(async () => (await rect())?.x).toBeDefined();
    const x0 = Number((await rect()).x);
    const box = (await canvasIn(app, board.id).locator('canvas.interactive').boundingBox())!;
    const cx = box.x + box.width * 0.4 + 45;
    const cy = box.y + box.height * 0.55 + 31;
    await app.mouse.move(cx, cy);
    await app.mouse.down();
    await app.mouse.move(cx + 40, cy, { steps: 5 });
    await expect.poll(async () => Number((await rect()).x)).toBeGreaterThan(x0 + 20);
    await drawHere(b);
    const handedOver = Number((await rect()).x);
    await expect(canvasIn(app, board.id)).toHaveAttribute('data-view-only', 'true');
    // The drag goes on in A, view only: nothing more reaches the board.
    await app.mouse.move(cx + 120, cy, { steps: 5 });
    await app.mouse.up();
    await app.waitForTimeout(500);
    expect(Number((await rect()).x)).toBe(handedOver);

    // A takes the board back and moves everything: from where the hub has it, not where its drag ended.
    await drawHere(app);
    await canvasIn(app, board.id)
      .locator('canvas.interactive')
      .click({ position: { x: 5, y: 5 } });
    await app.keyboard.press(`${mod}+a`);
    await app.mouse.move(box.x + box.width * 0.4 + 45 + (handedOver - x0), cy);
    await app.mouse.down();
    await app.mouse.move(box.x + box.width * 0.4 + 45 + (handedOver - x0) + 30, cy, { steps: 5 });
    await app.mouse.up();
    await expect.poll(async () => Number((await rect()).x)).toBeGreaterThan(handedOver + 15);
    expect(Number((await rect()).x)).toBeLessThan(handedOver + 45);

    // A types; B takes over: what A typed before is committed and on the board.
    const canvasA = canvasIn(app, board.id).locator('canvas.interactive');
    await app.keyboard.press('Escape');
    await canvasA.dblclick({ position: { x: box.width * 0.75, y: box.height * 0.25 } });
    await app.keyboard.type('hello');
    await drawHere(b);
    await expect.poll(async () => ofType(await shapes(instance, board.id), 'text').map((e) => e.text)).toEqual(['hello']);
    await app.keyboard.type(' world');
    await app.keyboard.press('Escape');
    await app.waitForTimeout(500);
    expect(ofType(await shapes(instance, board.id), 'text').map((e) => e.text)).toEqual(['hello']);

    // B draws, A takes over and draws, then undoes: only A's own stroke goes.
    await drawRectangle(b, 0.7);
    await expect.poll(async () => ofType(await shapes(instance, board.id), 'rectangle').length).toBe(2);
    await drawHere(app);
    await drawRectangle(app, 0.55);
    await expect.poll(async () => ofType(await shapes(instance, board.id), 'rectangle').length).toBe(3);
    await app.keyboard.press(`${mod}+z`);
    await expect.poll(async () => ofType(await shapes(instance, board.id), 'rectangle').length).toBe(2);
    const left = ofType(await shapes(instance, board.id), 'rectangle').map((e) => Math.round(Number(e.x)));
    expect(left.length).toBe(2);
    expect(ofType(await shapes(instance, board.id), 'text').map((e) => e.text)).toEqual(['hello']);
    expect(pageErrors).toEqual([]);
  } finally {
    await clientB.close();
  }
});

test('a long freehand line goes to the hub at a bounded pace while it is drawn', async ({ app, instance }, info) => {
  test.setTimeout(90_000);
  await newTerminalTab(app);
  const board = await instance.api<WhiteboardRecord>('POST', '/api/p/whiteboard/boards', { title: 'Freehand' });
  await openFromPanel(app, board.id);
  // What this window sends: each whiteboard stroke message's size and time.
  // The window's /ws goes to the desktop shell over a MessagePort.
  await app.evaluate(() => {
    const log: Array<{ bytes: number; at: number }> = [];
    const post = MessagePort.prototype.postMessage;
    MessagePort.prototype.postMessage = function (this: MessagePort, ...args: Parameters<MessagePort['postMessage']>) {
      const data: unknown = args[0];
      if (typeof data === 'string' && data.includes('"t":"whiteboard.stroke"'))
        log.push({ bytes: new TextEncoder().encode(data).length, at: performance.now() });
      return post.apply(this, args);
    } as MessagePort['postMessage'];
    (window as unknown as { strokeLog: typeof log }).strokeLog = log;
  });
  await app.locator('.whiteboard-excalidraw label:has([data-testid="toolbar-freedraw"])').click();
  const box = (await canvasIn(app, board.id).locator('canvas.interactive').boundingBox())!;
  const x = box.x + box.width * 0.1;
  const y = box.y + box.height * 0.5;
  const points = 400;
  await app.mouse.move(x, y);
  await app.mouse.down();
  const started = Date.now();
  for (let i = 1; i <= points; i++) {
    await app.mouse.move(x + (i * box.width * 0.8) / points, y + Math.sin(i / 8) * box.height * 0.2);
    if (i % 4 === 0) await app.waitForTimeout(16);
  }
  const drawnMs = Date.now() - started;
  await app.mouse.up();
  await expect.poll(async () => ofType(await shapes(instance, board.id), 'freedraw').length).toBe(1);
  const line = ofType(await shapes(instance, board.id), 'freedraw')[0];
  const log = await app.evaluate(() => (window as unknown as { strokeLog: Array<{ bytes: number; at: number }> }).strokeLog);
  const total = log.reduce((n, m) => n + m.bytes, 0);
  const largest = Math.max(...log.map((m) => m.bytes));
  // Sent at every frame instead, each send would carry the line so far.
  const perFrame = Math.round(drawnMs / 16.7) * Math.round(largest / 2);
  const measured = {
    points: (line.points as unknown[]).length,
    drawnMs,
    messages: log.length,
    largestBytes: largest,
    totalBytes: total,
    bytesPerSecond: Math.round((total * 1000) / drawnMs),
    perFrameEstimateBytes: perFrame,
  };
  writeFileSync(info.outputPath('freehand-stroke-bytes.json'), JSON.stringify(measured, null, 2));
  await info.attach('freehand-stroke-bytes.json', { body: JSON.stringify(measured, null, 2), contentType: 'application/json' });
  info.annotations.push({ type: 'freehand', description: JSON.stringify(measured) });
  // At most one send per 100 ms while drawing, and one when the pointer lifts.
  expect(log.length).toBeLessThanOrEqual(Math.ceil(drawnMs / 100) + 3);
  expect(total).toBeLessThan(perFrame);
});

test('a scene file dropped on a board replaces what it had, there and on the hub, and undo brings it back everywhere', async ({
  app,
  instance,
}) => {
  test.setTimeout(90_000);
  await newTerminalTab(app);
  const board = await instance.api<WhiteboardRecord>('POST', '/api/p/whiteboard/boards', { title: 'Dropped' });
  await openFromPanel(app, board.id);
  // A second view of the board in this window, in another tab.
  await app.locator('[data-new-tab-kinds]').first().click();
  await app.getByRole('menuitem', { name: 'Whiteboard', exact: true }).click();
  await app.locator(`.whiteboard-landing [data-landing-item][data-board-id="${board.id}"]`).click();
  await expect(canvasIn(app, board.id).locator('canvas.interactive')).toBeVisible({ timeout: 25_000 });
  await drawRectangle(app, 0.3);
  await expect.poll(async () => ofType(await shapes(instance, board.id), 'rectangle').length).toBe(1);
  const ellipse = {
    id: 'dropped-ellipse',
    type: 'ellipse',
    x: 300,
    y: 200,
    width: 160,
    height: 100,
    angle: 0,
    strokeColor: '#1e1e1e',
    backgroundColor: 'transparent',
    fillStyle: 'solid',
    strokeWidth: 2,
    strokeStyle: 'solid',
    roughness: 1,
    opacity: 100,
    groupIds: [],
    frameId: null,
    roundness: null,
    seed: 7,
    version: 1,
    versionNonce: 7,
    isDeleted: false,
    boundElements: null,
    updated: 1,
    link: null,
    locked: false,
  };
  const file = JSON.stringify({ type: 'excalidraw', version: 2, source: 'e2e', elements: [ellipse], appState: {}, files: {} });
  await app.evaluate((json: string) => {
    const target = document.querySelector('.pane:not(.kept) .whiteboard-excalidraw .excalidraw')!;
    const dt = new DataTransfer();
    dt.items.add(new File([json], 'scene.excalidraw', { type: 'application/vnd.excalidraw+json' }));
    target.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true, clientX: 400, clientY: 300 }));
  }, file);
  await expect.poll(async () => (await shapes(instance, board.id)).map((e) => e.type)).toEqual(['ellipse']);

  // Undo brings back what the file replaced, on the canvas and on the hub.
  await app.keyboard.press('Escape');
  await app.locator('.pane:not(.kept) .whiteboard-excalidraw label:has([data-testid="toolbar-selection"])').click();
  await canvasIn(app, board.id)
    .locator('canvas.interactive')
    .click({ position: { x: 5, y: 5 } });
  await app.keyboard.press(`${mod}+z`);
  await expect.poll(async () => (await shapes(instance, board.id)).map((e) => e.type)).toEqual(['rectangle']);
  await expect.poll(() => ink(app, board.id)).toBeGreaterThan(0);
  // The other view of this window shows it too.
  await app
    .getByRole('tab', { name: /Dropped/ })
    .first()
    .click();
  await expect.poll(() => ink(app, board.id)).toBeGreaterThan(0);
});

test('quitting and starting the desktop app again keeps a board drawn just before', async ({ desktop }) => {
  test.setTimeout(150_000);
  await desktop.localReady();
  await newTerminalTab(desktop.win);
  const board = await desktop.api<WhiteboardRecord>('POST', '/api/p/whiteboard/boards', { title: 'Before quitting' });
  await openFromPanel(desktop.win, board.id);
  await drawRectangle(desktop.win, 0.3);
  await drawRectangle(desktop.win, 0.6);
  await expect.poll(async () => ofType(await shapes(desktop, board.id), 'rectangle').length).toBe(2);
  const home = desktop.home;
  await desktop.close({ keepHome: true });
  const again = await Desktop.launch({ home });
  try {
    await again.localReady();
    const stored = await again.api<WhiteboardRecord & { live?: unknown }>('GET', boardPath(board.id));
    expect(ofType(stored.data.elements, 'rectangle')).toHaveLength(2);
    await openFromPanel(again.win, board.id);
    await expect.poll(() => ink(again.win, board.id), { timeout: 15_000 }).toBeGreaterThan(0);
  } finally {
    await again.close();
  }
});

test('picking another board from Boards opens it in a new tab without touching the current pane or what was drawn there', async ({
  app,
  instance,
}) => {
  const pageErrors: Error[] = [];
  app.on('pageerror', (err) => pageErrors.push(err));

  await newTerminalTab(app);
  const boardA = await instance.api<WhiteboardRecord>('POST', '/api/p/whiteboard/boards', { title: 'Board Alpha' });
  const boardB = await instance.api<WhiteboardRecord>('POST', '/api/p/whiteboard/boards', { title: 'Board Beta' });
  await openFromPanel(app, boardA.id);
  const tabA = app.getByRole('tab', { name: /Board Alpha/ });
  await expect(tabA).toHaveAttribute('aria-selected', 'true');

  await drawRectangle(app);
  // Pick Board Beta from Board Alpha's header Boards dropdown.
  await app.locator('.pane-header [data-action="whiteboard.boards"] .picker-button').click();
  await app.locator('.picker [role="option"]', { hasText: 'Board Beta' }).click();

  // Board Beta opens in a new active tab without prompting; Board Alpha keeps its own tab and its stroke.
  const tabB = app.getByRole('tab', { name: /Board Beta/ });
  await expect(tabB).toHaveAttribute('aria-selected', 'true', { timeout: 15_000 });
  await expect(tabA).toHaveAttribute('aria-selected', 'false');
  await expect(canvasIn(app, boardB.id).locator('canvas.interactive')).toBeVisible({ timeout: 25_000 });
  await expect(app.locator('.modal-backdrop')).toHaveCount(0);
  await expect.poll(async () => ofType(await shapes(instance, boardA.id), 'rectangle').length).toBe(1);
  expect(await shapes(instance, boardB.id)).toEqual([]);

  // Back on Board Alpha: still Board Alpha, with its stroke.
  await tabA.click();
  await expect(canvasIn(app, boardA.id)).toBeVisible();
  await expect.poll(() => ink(app, boardA.id), { timeout: 15_000 }).toBeGreaterThan(0);

  // Picking Board Beta again from Boards activates its existing tab rather than opening a duplicate.
  await app.locator('.pane-header [data-action="whiteboard.boards"] .picker-button').click();
  await app.locator('.picker [role="option"]', { hasText: 'Board Beta' }).click();
  await expect(tabB).toHaveAttribute('aria-selected', 'true');
  await expect(app.getByRole('tab', { name: /Board Beta/ })).toHaveCount(1);
  expect(pageErrors).toEqual([]);
});
