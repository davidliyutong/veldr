import type { Desktop } from './desktop';
import { waitFor } from './wait';

export async function workbench(desktop: Desktop) {
  const isolatedCodeId = await waitFor(
    async () =>
      desktop.app.evaluate(({ webContents }) => {
        for (const wc of webContents.getAllWebContents()) {
          const u = wc.getURL();
          if (u.includes('.code.') && u.includes('/m/local/code/')) return wc.id;
        }
        return undefined;
      }),
    { what: 'isolated VS Code WebContentsView to load', timeout: 120_000 },
  );

  await waitFor(
    async () =>
      desktop.app.evaluate(async ({ webContents }, id) => {
        const wc = webContents.fromId(id);
        if (!wc) return false;
        return (await wc.executeJavaScript(`Boolean(document.querySelector('.monaco-workbench'))`).catch(() => false)) as boolean;
      }, isolatedCodeId),
    { what: 'isolated VS Code workbench to mount', timeout: 120_000 },
  );

  return isolatedCodeId;
}
