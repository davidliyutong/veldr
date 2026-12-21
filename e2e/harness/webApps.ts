import type { Desktop } from './desktop';
import { expect, type Page } from './fixtures';

interface WebApps {
  profiles: Array<{ id: string; name: string; color: string }>;
  apps: Array<{ id: string; name: string; url: string; profile?: string; newTabMenu?: boolean }>;
}

interface Catalog extends WebApps {
  digest: string;
  rev: number;
  removedProfile?: string;
  removalId?: string;
}

type Answer = { ok: boolean; catalog?: Catalog; error?: string };
type Shell = { desktopShell: { profiles: { catalog(): Promise<Answer>; saveCatalog(request: unknown): Promise<Answer> } } };

/** This computer's Web Apps catalog, which the desktop shell keeps whichever
 * hub the window shows. */
export async function webApps(desktop: Desktop): Promise<Catalog> {
  const r = await desktop.win.evaluate(() => (window as unknown as Shell).desktopShell.profiles.catalog());
  if (!r.ok || !r.catalog) throw new Error(`reading Web Apps: ${r.error}`);
  return r.catalog;
}

/** Saves catalog over the one the shell holds now. */
export async function saveWebApps(desktop: Desktop, catalog: WebApps & { deleteProfile?: string }): Promise<Catalog> {
  const { digest, rev } = await webApps(desktop);
  const request = { ...catalog, version: 1, digest, rev };
  const r = await desktop.win.evaluate((req) => (window as unknown as Shell).desktopShell.profiles.saveCatalog(req), request);
  if (!r.ok || !r.catalog) throw new Error(`saving Web Apps: ${r.error}`);
  return r.catalog;
}

export async function openWebAppSettings(app: Page) {
  await app.locator('.sidebar-head button').last().click();
  const settings = app.locator('[role=tabpanel] .settings-page');
  await expect(settings).toBeVisible();
  await settings
    .locator('.settings-nav button')
    .filter({ hasText: /^Web Apps & Profiles$/ })
    .click();
  await expect(settings.getByTestId('webapps-settings')).toBeVisible();
  return settings;
}
