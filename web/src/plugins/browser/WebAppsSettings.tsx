// Settings Tab core page: "Web Apps & Profiles" (`GET/PUT /api/web-apps`).
// Manages up to 64 identity profiles and 64 local Web Apps, plus the 4-step
// delete-profile flow (confirm -> reassign Apps -> deletePartition -> show
// deleted state on affected open tabs).

import { useEffect, useRef, useState } from 'react';
import { ExternalLink, Pencil, Plus, Trash2 } from 'lucide-react';
import type { CorePageProps } from '../../components/settings/pages';
import { confirmDialog } from '../../dialog';
import { errorText } from '../../lib/api';
import { t } from '../../i18n';
import { AppIcon, iconFromFile, WEB_APP_ICON_FILE_TYPES, WEB_APP_LUCIDE_ICONS } from './appIcons';
import {
  DEFAULT_WEB_APP_USER_AGENT,
  deleteProfileWithFlow,
  loadWebApps,
  makeWebAppId,
  MAX_WEB_APPS,
  MAX_WEB_PROFILES,
  openWebApp,
  PROFILE_COLORS,
  profileUserAgent,
  resolveProfile,
  saveWebApps,
  useWebApps,
  validateWebAppName,
  validateWebAppUrl,
  WEB_APP_USER_AGENTS,
  WEBAPPS_COLOR_RE,
  WEBAPPS_VERSION,
  withAppSaved,
  type WebApp,
  type WebAppIcon,
  type WebAppUserAgent,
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
  userAgent: WebAppUserAgent;
  /** Undefined: detected from the site (`auto`). */
  icon?: WebAppIcon;
}

const USER_AGENT_LABELS = {
  standard: 'browser.webApps.userAgentStandard',
  embedded: 'browser.webApps.userAgentEmbedded',
} as const satisfies Record<WebAppUserAgent, string>;

type IconChoice = 'auto' | WebAppIcon['kind'];

/** The draft's icon editor: detected, a curated symbol, or a picked image. */
function IconField({ draft, setDraft, onError }: { draft: AppDraft; setDraft: (d: AppDraft) => void; onError: (msg: string) => void }) {
  const fileRef = useRef<HTMLInputElement>(null);
  const choice: IconChoice = draft.icon?.kind ?? 'auto';
  const preview: WebApp = { id: draft.editingId ?? '', name: draft.name, url: draft.url, ...(draft.icon ? { icon: draft.icon } : {}) };
  const choose = (next: IconChoice) => {
    if (next === 'auto') setDraft({ ...draft, icon: undefined });
    else if (next === 'lucide')
      setDraft({ ...draft, icon: { kind: 'lucide', name: draft.icon?.kind === 'lucide' ? draft.icon.name : 'globe' } });
    else fileRef.current?.click();
  };
  const picked = async (file: File | undefined) => {
    if (!file) return;
    const res = await iconFromFile(file);
    if ('error' in res) onError(t(res.error === 'tooLarge' ? 'browser.webApps.iconTooLarge' : 'browser.webApps.iconBadType'));
    else setDraft({ ...draft, icon: { kind: 'image', data: res.data } });
  };
  return (
    <div className="webapps-field" data-testid="webapps-icon-field">
      <span>{t('browser.webApps.appIcon')}</span>
      <div className="webapps-icon-choice">
        <span className="webapps-icon-preview" aria-hidden>
          <AppIcon app={preview} className="webapps-item-icon" />
        </span>
        <select value={choice} aria-label={t('browser.webApps.appIcon')} onChange={(e) => choose(e.target.value as IconChoice)}>
          <option value="auto">{t('browser.webApps.iconAuto')}</option>
          <option value="lucide">{t('browser.webApps.iconLucide')}</option>
          <option value="image">{t('browser.webApps.iconImage')}</option>
        </select>
        {choice === 'image' && (
          <button type="button" className="sm" onClick={() => fileRef.current?.click()}>
            {t('browser.webApps.iconUpload')}
          </button>
        )}
        <input
          ref={fileRef}
          type="file"
          hidden
          accept={WEB_APP_ICON_FILE_TYPES.join(',')}
          data-testid="webapps-icon-file"
          onChange={(e) => {
            void picked(e.target.files?.[0]);
            e.target.value = '';
          }}
        />
      </div>
      {choice === 'image' && <span className="muted webapps-hint">{t('browser.webApps.iconImageHint')}</span>}
      {draft.icon?.kind === 'lucide' && (
        <div className="webapps-icon-grid" role="listbox" aria-label={t('browser.webApps.iconLucide')}>
          {Object.entries(WEB_APP_LUCIDE_ICONS).map(([name, Icon]) => (
            <button
              key={name}
              type="button"
              role="option"
              aria-selected={draft.icon?.kind === 'lucide' && draft.icon.name === name}
              className={`icon sm ${draft.icon?.kind === 'lucide' && draft.icon.name === name ? 'selected' : ''}`}
              title={name}
              aria-label={name}
              data-testid={`webapps-icon-${name}`}
              onClick={() => setDraft({ ...draft, icon: { kind: 'lucide', name } })}
            >
              <Icon />
            </button>
          ))}
        </div>
      )}
    </div>
  );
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
      setError(t('browser.webApps.saveFailed', { error: errorText(e) }));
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
      setError(t('browser.webApps.saveFailed', { error: errorText(e) }));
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
    const fields = {
      name,
      url,
      ...(profile ? { profile } : {}),
      ...(profile && appDraft.userAgent !== DEFAULT_WEB_APP_USER_AGENT ? { userAgent: appDraft.userAgent as 'embedded' } : {}),
      ...(appDraft.icon ? { icon: appDraft.icon } : {}),
    };
    let nextApps: WebApp[];
    if (appDraft.editingId) {
      // The other apps of its profile take its user agent: a profile has one.
      nextApps = withAppSaved(apps, { id: appDraft.editingId, ...fields });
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
      nextApps = withAppSaved(apps, { id, ...fields });
    }
    if (await persist(nextApps, profiles)) setAppDraft(undefined);
  };

  // Asked first, as the sidebar's Remove does.
  const removeApp = async (app: WebApp) => {
    const ok = await confirmDialog({
      title: t('browser.webApps.removeConfirmTitle'),
      message: t('browser.webApps.removeConfirm', { name: app.name }),
      confirm: t('browser.webApps.remove'),
      danger: true,
    });
    if (!ok) return;
    // The catalog as it is once answered: it may have changed meanwhile.
    const latest = useWebApps.getState();
    await persist(
      latest.apps.filter((a) => a.id !== app.id),
      latest.profiles,
    );
  };

  return (
    <div className="webapps-settings" data-testid="webapps-settings">
      <p className="muted webapps-settings-desc">{t('browser.webApps.settingsDesc')}</p>

      {error && (
        <div className="callout error" role="alert" data-testid="webapps-settings-error">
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
              onClick={() => setAppDraft({ name: '', url: '', profile: '', userAgent: DEFAULT_WEB_APP_USER_AGENT })}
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
                  <span className="webapps-item-mark" aria-hidden>
                    <AppIcon app={app} className="webapps-item-icon" />
                    <span
                      className={`browser-profile-dot webapps-item-profile ${profile ? '' : 'is-default'}`}
                      style={profile ? { backgroundColor: profile.color } : undefined}
                    />
                  </span>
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
                      <ExternalLink />
                    </button>
                    {!viewOnly && (
                      <>
                        <button
                          type="button"
                          className="icon sm"
                          title={t('browser.webApps.editApp')}
                          aria-label={t('browser.webApps.editApp')}
                          disabled={saving}
                          onClick={() =>
                            setAppDraft({
                              editingId: app.id,
                              name: app.name,
                              url: app.url,
                              profile: app.profile ?? '',
                              userAgent: app.userAgent ?? DEFAULT_WEB_APP_USER_AGENT,
                              ...(app.icon ? { icon: app.icon } : {}),
                            })
                          }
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
                          onClick={() => void removeApp(app)}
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
              <select
                value={appDraft.profile}
                onChange={(e) =>
                  // An app joining a profile takes the user agent its other apps have.
                  setAppDraft({
                    ...appDraft,
                    profile: e.target.value,
                    userAgent: profileUserAgent(e.target.value || undefined, apps, appDraft.editingId),
                  })
                }
              >
                <option value="">{t('browser.profile.default')}</option>
                {profiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="webapps-field">
              <span>{t('browser.webApps.appUserAgent')}</span>
              <select
                value={appDraft.profile ? appDraft.userAgent : DEFAULT_WEB_APP_USER_AGENT}
                disabled={!appDraft.profile}
                data-testid="webapps-user-agent"
                onChange={(e) => setAppDraft({ ...appDraft, userAgent: e.target.value as WebAppUserAgent })}
              >
                {WEB_APP_USER_AGENTS.map((ua) => (
                  <option key={ua} value={ua}>
                    {t(USER_AGENT_LABELS[ua])}
                  </option>
                ))}
              </select>
              <span className="muted webapps-hint">
                {appDraft.profile
                  ? (() => {
                      const shared = apps.filter((a) => a.profile === appDraft.profile && a.id !== appDraft.editingId).map((a) => a.name);
                      return shared.length
                        ? t('browser.webApps.userAgentShared', { apps: shared.join(', ') })
                        : t('browser.webApps.userAgentHint');
                    })()
                  : t('browser.webApps.userAgentDefaultHint')}
              </span>
            </label>
            <IconField draft={appDraft} setDraft={setAppDraft} onError={setError} />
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
