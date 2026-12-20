import type { Desktop } from './desktop';
import { expect, type Page } from './fixtures';

interface WebApps {
  profiles: Array<{ id: string; name: string; color: string }>;
  apps: Array<{ id: string; name: string; url: string; profile?: string; newTabMenu?: boolean }>;
}

export function webApps(desktop: Desktop) {
  return desktop.api<WebApps & { digest: string; rev: number }>('GET', '/api/ui/web-apps?cleanup=explicit');
}

export async function saveWebApps(desktop: Desktop, catalog: WebApps & { deleteProfile?: string }) {
  const { digest, rev } = await webApps(desktop);
  return desktop.api<{ digest: string; rev: number }>('PUT', '/api/ui/web-apps', { ...catalog, version: 1, digest, rev });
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
