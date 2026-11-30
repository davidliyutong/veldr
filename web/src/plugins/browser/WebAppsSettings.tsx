// Settings Tab core page: "Web Apps & Profiles" (`GET/PUT /api/web-apps`).
// Manages up to 64 identity profiles and 64 local Web Apps, plus the 4-step
// delete-profile flow (confirm -> reassign Apps -> deletePartition -> show
// deleted state on affected open tabs).

import { useEffect, useState } from 'react';
import { Globe, Pencil, Plus, Trash2 } from 'lucide-react';
import type { CorePageProps } from '../../components/settings/pages';
import { t } from '../../i18n';
import {
  deleteProfileWithFlow,
  loadWebApps,
  makeWebAppId,
  MAX_WEB_APPS,
  MAX_WEB_PROFILES,
  openWebApp,
  PROFILE_COLORS,
  resolveProfile,
  saveWebApps,
  useWebApps,
  validateWebAppName,
  validateWebAppUrl,
  WEBAPPS_COLOR_RE,
  WEBAPPS_VERSION,
  type WebApp,
  type WebProfile,
} from './webApps';
import './browser.css';

interface ProfileDraft {
  editingId?: string;
  name: string;
  color: string;
}

interface AppDraft {
  editingId?: string;
  name: string;
  url: string;
  profile: string;
}

export function WebAppsSettings({ viewOnly }: CorePageProps) {
  const apps = useWebApps((s) => s.apps);
  const profiles = useWebApps((s) => s.profiles);
  const loaded = useWebApps((s) => s.loaded);

  const [profileDraft, setProfileDraft] = useState<ProfileDraft | undefined>();
  const [appDraft, setAppDraft] = useState<AppDraft | undefined>();
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!loaded) void loadWebApps();
  }, [loaded]);

  const persist = async (nextApps: WebApp[], nextProfiles: WebProfile[]) => {
    setError('');
    setSaving(true);
    try {
      await saveWebApps({ version: WEBAPPS_VERSION, apps: nextApps, profiles: nextProfiles });
      return true;
    } catch (e) {
      setError(t('browser.webApps.saveFailed', { error: e instanceof Error ? e.message : String(e) }));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const saveProfile = async (ev: React.FormEvent) => {
    ev.preventDefault();
    if (!profileDraft) return;
    setError('');
    const name = validateWebAppName(profileDraft.name);
    if (!name) {
      setError(t('browser.webApps.invalidName'));
      return;
    }
    const color = profileDraft.color.trim();
    if (!WEBAPPS_COLOR_RE.test(color)) {
      setError(t('browser.webApps.saveFailed', { error: 'invalid color' }));
      return;
    }
    let nextProfiles: WebProfile[];
    if (profileDraft.editingId) {
      nextProfiles = profiles.map((p) => (p.id === profileDraft.editingId ? { ...p, name, color } : p));
    } else {
      if (profiles.length >= MAX_WEB_PROFILES) {
        setError(t('browser.webApps.limitReached', { max: MAX_WEB_PROFILES }));
        return;
      }
      const id = makeWebAppId(
        'profile',
        name,
        profiles.map((p) => p.id),
      );
      nextProfiles = [...profiles, { id, name, color }];
    }
    if (await persist(apps, nextProfiles)) setProfileDraft(undefined);
  };

  const removeProfile = async (profileId: string) => {
    setError('');
    setSaving(true);
    try {
      await deleteProfileWithFlow(profileId);
    } catch (e) {
      setError(t('browser.webApps.saveFailed', { error: e instanceof Error ? e.message : String(e) }));
    } finally {
      setSaving(false);
    }
  };

  const saveApp = async (ev: React.FormEvent) => {
    ev.preventDefault();
    if (!appDraft) return;
    setError('');
    const name = validateWebAppName(appDraft.name);
    if (!name) {
      setError(t('browser.webApps.invalidName'));
      return;
    }
    const url = validateWebAppUrl(appDraft.url);
    if (!url) {
      setError(t('browser.webApps.invalidUrl'));
      return;
    }
    const profile = appDraft.profile || undefined;
    let nextApps: WebApp[];
    if (appDraft.editingId) {
      nextApps = apps.map((a) =>
        a.id === appDraft.editingId ? (profile ? { id: a.id, name, url, profile } : { id: a.id, name, url }) : a,
      );
    } else {
      if (apps.length >= MAX_WEB_APPS) {
        setError(t('browser.webApps.limitReached', { max: MAX_WEB_APPS }));
        return;
      }
      const id = makeWebAppId(
        'app',
        name,
        apps.map((a) => a.id),
      );
      nextApps = [...apps, profile ? { id, name, url, profile } : { id, name, url }];
    }
    if (await persist(nextApps, profiles)) setAppDraft(undefined);
  };

  const removeApp = async (appId: string) => {
    await persist(
      apps.filter((a) => a.id !== appId),
      profiles,
    );
  };

  return (
    <div className="webapps-settings" data-testid="webapps-settings">
      <p className="muted webapps-settings-desc">{t('browser.webApps.settingsDesc')}</p>

      {error && (
        <div className="forwards-error" role="alert" data-testid="webapps-settings-error">
          {error}
        </div>
      )}

      {/* Profiles section */}
      <section className="webapps-section">
        <div className="webapps-section-head">
          <h3>{t('browser.webApps.profilesHeading')}</h3>
          <span className="muted webapps-count">{t('browser.webApps.limitCount', { n: profiles.length, max: MAX_WEB_PROFILES })}</span>
          {!viewOnly && (
            <button
              type="button"
              className="sm"
              disabled={saving || profiles.length >= MAX_WEB_PROFILES}
              data-testid="webapps-add-profile"
              onClick={() =>
                setProfileDraft({
                  name: '',
                  color: PROFILE_COLORS[profiles.length % PROFILE_COLORS.length]!,
                })
              }
            >
              <Plus /> {t('browser.webApps.addProfile')}
            </button>
          )}
        </div>

        <div className="webapps-list">
          <div className="webapps-row">
            <span className="browser-profile-dot is-default" aria-hidden />
            <div className="webapps-row-main">
              <div className="webapps-row-title">{t('browser.profile.default')}</div>
              <div className="muted webapps-row-sub">{t('browser.webApps.defaultProfileDesc')}</div>
            </div>
          </div>

          {profiles.map((p) => (
            <div key={p.id} className="webapps-row" data-testid={`webapps-profile-row-${p.id}`}>
              <span className="browser-profile-dot" style={{ backgroundColor: p.color }} aria-hidden />
              <div className="webapps-row-main">
                <div className="webapps-row-title">{p.name}</div>
                <div className="muted webapps-row-sub">{p.id}</div>
              </div>
              {!viewOnly && (
                <div className="webapps-row-actions">
                  <button
                    type="button"
                    className="icon sm"
                    title={t('browser.webApps.editProfile')}
                    aria-label={t('browser.webApps.editProfile')}
                    disabled={saving}
                    onClick={() => setProfileDraft({ editingId: p.id, name: p.name, color: p.color })}
                  >
                    <Pencil />
                  </button>
                  <button
                    type="button"
                    className="icon sm danger"
                    title={t('browser.webApps.deleteProfile')}
                    aria-label={t('browser.webApps.deleteProfile')}
                    data-testid={`webapps-delete-profile-${p.id}`}
                    disabled={saving}
                    onClick={() => void removeProfile(p.id)}
                  >
                    <Trash2 />
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>

        {profileDraft && (
          <form className="webapps-form" onSubmit={(e) => void saveProfile(e)} data-testid="webapps-profile-form">
            <div className="webapps-form-title">
              {t(profileDraft.editingId ? 'browser.webApps.editProfile' : 'browser.webApps.addProfile')}
            </div>
            <label className="webapps-field">
              <span>{t('browser.webApps.profileName')}</span>
              <input
                autoFocus
                type="text"
                maxLength={64}
                placeholder={t('browser.webApps.profileNamePlaceholder')}
                value={profileDraft.name}
                onChange={(e) => setProfileDraft({ ...profileDraft, name: e.target.value })}
              />
            </label>
            <div className="webapps-field">
              <span>{t('browser.webApps.profileColor')}</span>
              <div className="webapps-swatches">
                {PROFILE_COLORS.map((c) => (
                  <button
                    key={c}
                    type="button"
                    className={`webapps-swatch ${profileDraft.color === c ? 'selected' : ''}`}
                    style={{ backgroundColor: c }}
                    aria-label={c}
                    onClick={() => setProfileDraft({ ...profileDraft, color: c })}
                  />
                ))}
                <input
                  type="text"
                  className="webapps-color-input"
                  aria-label={t('browser.webApps.profileColor')}
                  value={profileDraft.color}
                  onChange={(e) => setProfileDraft({ ...profileDraft, color: e.target.value })}
                />
              </div>
            </div>
            <div className="webapps-form-actions">
              <button type="submit" className="primary sm" disabled={saving}>
                {t('browser.webApps.save')}
              </button>
              <button type="button" className="sm" onClick={() => setProfileDraft(undefined)}>
                {t('browser.webApps.cancel')}
              </button>
            </div>
          </form>
        )}
      </section>

      {/* Web Apps section */}
      <section className="webapps-section">
        <div className="webapps-section-head">
          <h3>{t('browser.webApps.appsHeading')}</h3>
          <span className="muted webapps-count">{t('browser.webApps.limitCount', { n: apps.length, max: MAX_WEB_APPS })}</span>
          {!viewOnly && (
            <button
              type="button"
              className="sm"
              disabled={saving || apps.length >= MAX_WEB_APPS}
              data-testid="webapps-add-app"
              onClick={() => setAppDraft({ name: '', url: '', profile: '' })}
            >
              <Plus /> {t('browser.webApps.addApp')}
            </button>
          )}
        </div>

        <div className="webapps-list">
          {apps.length === 0 ? (
            <div className="muted webapps-empty-note">{t('browser.webApps.empty')}</div>
          ) : (
            apps.map((app) => {
              const profile = resolveProfile(app.profile, profiles);
              return (
                <div key={app.id} className="webapps-row" data-testid={`webapps-app-row-${app.id}`}>
                  <span
                    className={`browser-profile-dot ${profile ? '' : 'is-default'}`}
                    style={profile ? { backgroundColor: profile.color } : undefined}
                    aria-hidden
                  />
                  <div className="webapps-row-main">
                    <div className="webapps-row-title">{app.name}</div>
                    <div className="muted webapps-row-sub ellipsis">
                      {app.url} · {profile?.name ?? t('browser.profile.default')}
                    </div>
                  </div>
                  <div className="webapps-row-actions">
                    <button
                      type="button"
                      className="icon sm"
                      title={t('browser.webApps.openApp')}
                      aria-label={t('browser.webApps.openApp')}
                      onClick={() => void openWebApp(app)}
                    >
                      <Globe />
                    </button>
                    {!viewOnly && (
                      <>
                        <button
                          type="button"
                          className="icon sm"
                          title={t('browser.webApps.editApp')}
                          aria-label={t('browser.webApps.editApp')}
                          disabled={saving}
                          onClick={() => setAppDraft({ editingId: app.id, name: app.name, url: app.url, profile: app.profile ?? '' })}
                        >
                          <Pencil />
                        </button>
                        <button
                          type="button"
                          className="icon sm danger"
                          title={t('browser.webApps.remove')}
                          aria-label={t('browser.webApps.remove')}
                          data-testid={`webapps-delete-app-${app.id}`}
                          disabled={saving}
                          onClick={() => void removeApp(app.id)}
                        >
                          <Trash2 />
                        </button>
                      </>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>

        {appDraft && (
          <form className="webapps-form" onSubmit={(e) => void saveApp(e)} data-testid="webapps-app-form">
            <div className="webapps-form-title">{t(appDraft.editingId ? 'browser.webApps.editApp' : 'browser.webApps.addApp')}</div>
            <label className="webapps-field">
              <span>{t('browser.webApps.appName')}</span>
              <input
                autoFocus
                type="text"
                maxLength={64}
                placeholder={t('browser.webApps.appNamePlaceholder')}
                value={appDraft.name}
                onChange={(e) => setAppDraft({ ...appDraft, name: e.target.value })}
              />
            </label>
            <label className="webapps-field">
              <span>{t('browser.webApps.appUrl')}</span>
              <input
                type="text"
                placeholder={t('browser.webApps.appUrlPlaceholder')}
                value={appDraft.url}
                onChange={(e) => setAppDraft({ ...appDraft, url: e.target.value })}
              />
            </label>
            <label className="webapps-field">
              <span>{t('browser.webApps.appProfile')}</span>
              <select value={appDraft.profile} onChange={(e) => setAppDraft({ ...appDraft, profile: e.target.value })}>
                <option value="">{t('browser.profile.default')}</option>
                {profiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
            <div className="webapps-form-actions">
              <button type="submit" className="primary sm" disabled={saving}>
                {t('browser.webApps.save')}
              </button>
              <button type="button" className="sm" onClick={() => setAppDraft(undefined)}>
                {t('browser.webApps.cancel')}
              </button>
            </div>
          </form>
        )}
      </section>
    </div>
  );
}
