import type { Page } from '@playwright/test';

/** Draws a rectangle on the board of the pane on screen. */
export async function drawRectangle(app: Page, left = 0.58) {
  const canvas = app.locator('.pane:not(.kept) .whiteboard-excalidraw canvas.interactive');
  await app.locator('.pane:not(.kept) .whiteboard-excalidraw label:has([data-testid="toolbar-rectangle"])').click();
  const bounds = await canvas.boundingBox();
  if (!bounds) throw Error('missing drawing surface');
  const x = bounds.x + bounds.width * left,
    y = bounds.y + bounds.height * 0.55;
  await app.mouse.move(x, y);
  await app.mouse.down();
  await app.mouse.move(x + 90, y + 62, { steps: 6 });
  await app.mouse.up();
}
