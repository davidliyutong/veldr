import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Desktop } from '../harness/desktop';
import { test } from '../harness/fixtures';
import { paths } from '../harness/paths';
import { cdInTerminal, terminalOfPane } from '../harness/ui';
import { waitFor } from '../harness/wait';
import { wants } from './manifest';
import { capture, newTerminal, prepare, seedWorkspace } from './support';

test.use({
  instanceOptions: {
    settings: { 'plugins.vscode.enabled': true },
    codeServerSeed: process.env.E2E_CODE_SERVER_SEED,
  },
});

/** Finds the isolated VS Code WebContentsView for the local machine, waits for
 * Monaco workbench to mount, opens `train.py`, and verifies its source text. */
async function ensureVscodeShowsTrainPy(desktop: Desktop, expectedSnippet: string) {
  const codeId = await waitFor(
    async () =>
      desktop.app.evaluate(({ webContents }) => {
        for (const wc of webContents.getAllWebContents()) {
          const u = wc.getURL();
          if (u.includes('.code.') && u.includes('/m/local/code/')) return wc.id;
        }
        return undefined;
      }),
    { what: 'isolated VS Code WebContentsView to load', timeout: 180_000 },
  );

  await waitFor(
    async () =>
      desktop.app.evaluate(async ({ webContents }, id) => {
        const wc = webContents.fromId(id);
        if (!wc) return false;
        return (await wc.executeJavaScript(`Boolean(document.querySelector('.monaco-workbench'))`).catch(() => false)) as boolean;
      }, codeId),
    { what: 'isolated VS Code workbench to mount', timeout: 180_000 },
  );

  await waitFor(
    async () =>
      desktop.app.evaluate(
        async ({ webContents }, [id, snippet]) => {
          const wc = webContents.fromId(id);
          if (!wc) return false;
          const already = (await wc
            .executeJavaScript(
              `[...document.querySelectorAll('.view-lines')].some((el) => (el.textContent || '').includes(${JSON.stringify(snippet)}))`,
            )
            .catch(() => false)) as boolean;
          if (already) return true;
          await wc
            .executeJavaScript(
              `(() => {
                const items = [...document.querySelectorAll('.explorer-viewlet .monaco-list-row, .label-name')];
                const match = items.find((el) => el.textContent?.trim() === 'train.py');
                if (match) match.click();
              })()`,
            )
            .catch(() => {});
          return false;
        },
        [codeId, expectedSnippet] as const,
      ),
    { what: `VS Code editor to display ${expectedSnippet}`, timeout: 60_000, interval: 500 },
  );
}

(wants('vscode') ? test : test.skip)('VS Code pane screenshot', async ({ app, instance, remoteClient, term }) => {
  test.setTimeout(300_000);
  await prepare(app, instance);
  await seedWorkspace(instance);
  const hosts = join(instance.home, `.${paths.slug}-${instance.name}`, 'hosts');
  const host = readdirSync(hosts)[0];
  const user = join(hosts, host, 'cs-data', 'User');
  mkdirSync(user, { recursive: true });
  writeFileSync(join(user, 'settings.json'), JSON.stringify({ 'workbench.colorTheme': 'Default Dark Modern' }, null, 2));
  await newTerminal(app);
  const addr = await terminalOfPane(term, 1);
  await cdInTerminal(app, term, addr, instance.work);
  await app.getByRole('button', { name: 'Open in VS Code' }).first().click();
  await ensureVscodeShowsTrainPy(remoteClient.desktop, 'log_interval');
  await capture(app, remoteClient.desktop, 'vscode', async () => {
    await ensureVscodeShowsTrainPy(remoteClient.desktop, 'learning_rate');
  });
});
