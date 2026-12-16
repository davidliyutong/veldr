import type { Page } from '@playwright/test';

export function holdWhiteboardReceipt(app: Page, path: string, lose = false) {
  // Hold only the response. The real PUT still crosses hublink and commits
  // to the hub database. Independent reads below use a different client.
  return app.evaluateHandle(
    ({ path, lose }) => {
      const original = window.fetch;
      let release!: () => void;
      const lost = new Promise<void>((r) => {
        release = r;
      });
      let committed = false,
        writes = 0,
        reads = 0;
      window.fetch = async (input, init) => {
        const request = input instanceof Request ? input : undefined;
        const address = new URL(request?.url ?? String(input), location.href);
        const method = init?.method ?? request?.method ?? 'GET';
        const target = address.pathname === path;
        if (target && method === 'PUT') writes++;
        const response = await original.call(window, input, init);
        if (target && method === 'PUT' && writes === 1 && response.ok) {
          if (lose) await response.arrayBuffer();
          committed = true;
          await lost;
          if (lose) throw new TypeError('lost receipt');
        }
        if (target && method === 'GET' && committed && response.ok) reads++;
        return response;
      };
      return {
        report: () => ({ committed, writes, reads }),
        release,
        restore: () => {
          window.fetch = original;
          release();
        },
      };
    },
    { path, lose },
  );
}

export async function drawRectangle(app: Page, left = 0.58) {
  const canvas = app.locator('.whiteboard-excalidraw canvas.interactive');
  await app.locator('.whiteboard-excalidraw label:has([data-testid="toolbar-rectangle"])').click();
  const bounds = await canvas.boundingBox();
  if (!bounds) throw Error('missing drawing surface');
  const x = bounds.x + bounds.width * left,
    y = bounds.y + bounds.height * 0.55;
  await app.mouse.move(x, y);
  await app.mouse.down();
  await app.mouse.move(x + 90, y + 62, { steps: 6 });
  await app.mouse.up();
}
