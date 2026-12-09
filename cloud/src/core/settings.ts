// Runtime settings stored as JSON rows in D1 `settings` table.
import { DEFAULT_SITE_NAME } from '../brand';
import type { SqlDatabase } from '../db/adapter';
import type { CloudSettings, OidcSettings } from '../types';

export const DEFAULT_SETTINGS: CloudSettings = {
  site: {
    name: DEFAULT_SITE_NAME,
  },
  oidc: {
    enabled: false,
    issuer: '',
    client_id: '',
    client_secret: '',
    scopes: 'openid profile email',
    button_label: 'SSO',
    admin_group: '',
    auto_register: true,
    allow_email_link: true,
  },
};

export function oidcReady(o: OidcSettings): boolean {
  return Boolean(o.enabled && o.issuer && o.client_id);
}

export async function getSettings(db: SqlDatabase): Promise<CloudSettings> {
  const rows = await db.all<{ key: string; value: string }>('SELECT key, value FROM settings');
  const settings: CloudSettings = {
    site: { ...DEFAULT_SETTINGS.site },
    oidc: { ...DEFAULT_SETTINGS.oidc },
  };
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.value) as Record<string, unknown>;
      if (row.key === 'site' && parsed && typeof parsed === 'object') {
        settings.site = { ...settings.site, ...(parsed as Partial<CloudSettings['site']>) };
      } else if (row.key === 'oidc' && parsed && typeof parsed === 'object') {
        settings.oidc = { ...settings.oidc, ...(parsed as Partial<CloudSettings['oidc']>) };
      }
    } catch {
      // Ignore malformed stored rows and keep defaults.
    }
  }
  return settings;
}

export async function putSetting<K extends keyof CloudSettings>(
  db: SqlDatabase,
  key: K,
  value: CloudSettings[K],
  now: number,
): Promise<void> {
  await db.run(
    `INSERT INTO settings (key, value, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [key, JSON.stringify(value), now],
  );
}
