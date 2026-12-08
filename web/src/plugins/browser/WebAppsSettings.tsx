// Settings › Browser › Web Apps & Profiles (`GET/PUT /api/web-apps`, desktop
// only): a master–detail list. On one side the Web Apps and the identity
// profiles (up to 64 each), filtered by a search; on the other the one
// selected, edited in place: a text field saves when it is left (Enter;
// Escape puts it back), a choice at once. Adding one fills a form first,
// since an app needs its name and address together. Removing an app runs at
// once with Undo (only its launcher goes); deleting a profile runs its 4-step
// flow (confirm -> reassign its
// apps -> deletePartition -> the deleted state on its open tabs). The one
// selected is selected again on the next visit; openSettings({page:
// 'webApps', row: webAppRow('app', id)}) (webApps.ts) opens one.

import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { ExternalLink, Pencil, Plus, Search, Trash2, X } from 'lucide-react';
import { openMenu, type MenuEntry } from '../../contextMenu';
import { anyString, useSettingsMemory } from '../../components/settings/memory';
import type { CorePageProps } from '../../components/settings/pages';
import { useStore } from '../../state/store';
import { host } from '../../host';
import { errorText } from '../../lib/api';
import { t } from '../../i18n';
import { EmptyState, ErrorState, List, ListRow, LoadingState, Section, Segmented, Select, Switch, type SelectItem } from '../../ui';
import { AppIcon, iconFromFile, WEB_APP_ICON_FILE_TYPES, WEB_APP_LUCIDE_ICONS } from './appIcons';
import {
  DEFAULT_WEB_APP_USER_AGENT,
  confirmAndClearProfileData,
  deleteProfileWithFlow,
  loadWebApps,
  makeWebAppId,
  MAX_WEB_APPS,
  MAX_WEB_PROFILES,
  openWebApp,
  PROFILE_COLORS,
  profileUserAgent,
  removeWebApp,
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
import { appMenuEntries } from './appMenu';
import './browser.css';

interface ProfileDraft {
  name: string;
  color: string;
}

interface AppDraft {
  name: string;
  url: string;
  /** '' is the Default profile. */
  profile: string;
  userAgent: WebAppUserAgent;
  /** Undefined: detected from the site (`auto`). */
  icon?: WebAppIcon;
  /** Listed in the tab bar's new-tab menu. */
  newTabMenu: boolean;
}

/** A new app's draft. */
const NEW_APP: AppDraft = { name: '', url: '', profile: '', userAgent: DEFAULT_WEB_APP_USER_AGENT, newTabMenu: true };

function selectionOf(row: string | undefined): string | undefined {
  return row && /^(app|profile):./.test(row) ? row : undefined;
}

function parseSelection(v: string | undefined): Selected | undefined {
  const m = v ? /^(app|profile):(.+)$/.exec(v) : null;
  return m ? { kind: m[1] as 'app' | 'profile', id: m[2]! } : undefined;
}

/** What the detail side shows. */
type Selected = { kind: 'app' | 'profile'; id: string } | { kind: 'newApp' | 'newProfile' };

const USER_AGENT_LABELS = {
  standard: 'browser.webApps.userAgentStandard',
  embedded: 'browser.webApps.userAgentEmbedded',
} as const satisfies Record<WebAppUserAgent, string>;

type IconChoice = 'auto' | WebAppIcon['kind'];

const draftOf = (app: WebApp): AppDraft => ({
  name: app.name,
  url: app.url,
  profile: app.profile ?? '',
  userAgent: app.userAgent ?? DEFAULT_WEB_APP_USER_AGENT,
  ...(app.icon ? { icon: app.icon } : {}),
  newTabMenu: app.newTabMenu !== false,
});

/** Whether every word of the query is in one of the texts. */
function matches(texts: readonly string[], query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const text = texts.join(' ').toLowerCase();
  return words.every((w) => text.includes(w));
}

/** Escape puts a field back, and goes no further (the settings' search keeps its query). */
function stopEscape(e: KeyboardEvent) {
  e.stopPropagation();
  e.nativeEvent.stopImmediatePropagation();
}

/** A text field edited in place: saved when left or on Enter if it parses
 * to a value other than the saved one; Escape puts the saved one back. */
function InlineText({
  value,
  parse,
  onCommit,
  disabled,
  label,
  placeholder,
  maxLength,
  className,
  testId,
}: {
  value: string;
  /** The value to save, or why the text is not one. */
  parse(text: string): { value: string } | { error: string };
  onCommit(value: string): void;
  disabled?: boolean;
  label: string;
  placeholder?: string;
  maxLength?: number;
  className?: string;
  testId?: string;
}) {
  const [text, setText] = useState(value);
  const [why, setWhy] = useState<string>();
  const focused = useRef(false);
  // The saved value replaces the text unless it is being edited.
  useEffect(() => {
    if (focused.current) return;
    setText(value);
    setWhy(undefined);
  }, [value]);
  const commit = () => {
    const r = parse(text);
    if ('error' in r) return setWhy(r.error);
    setWhy(undefined);
    if (r.value === value) setText(value);
    else onCommit(r.value);
  };
  return (
    <>
      <input
        type="text"
        className={className}
        value={text}
        disabled={disabled}
        aria-label={label}
        aria-invalid={why ? true : undefined}
        placeholder={placeholder}
        maxLength={maxLength}
        spellCheck={false}
        data-testid={testId}
        onFocus={() => (focused.current = true)}
        onChange={(e) => setText(e.target.value)}
        onBlur={() => {
          focused.current = false;
          commit();
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            commit();
          } else if (e.key === 'Escape' && (text !== value || why)) {
            stopEscape(e);
            setText(value);
            setWhy(undefined);
          }
        }}
      />
      {why && (
        <span className="error webapps-hint" role="alert">
          {why}
        </span>
      )}
    </>
  );
}

const nameOf = (text: string) => {
  const name = validateWebAppName(text);
  return name ? { value: name } : { error: t('browser.webApps.invalidName') };
};
const urlOf = (text: string) => {
  const url = validateWebAppUrl(text);
  return url ? { value: url } : { error: t('browser.webApps.invalidUrl') };
};
const colorOf = (text: string) => {
  const color = text.trim();
  return WEBAPPS_COLOR_RE.test(color) ? { value: color } : { error: t('browser.webApps.invalidColor') };
};

/** A profile's color dot (the Default profile's when none). */
function ProfileDot({ profile }: { profile?: WebProfile }) {
  return (
    <span
      className={`browser-profile-dot ${profile ? '' : 'is-default'}`}
      style={profile ? { backgroundColor: profile.color } : undefined}
      aria-hidden
    />
  );
}

/** An app's icon with its profile's color on its corner. */
function AppMark({ app, profile }: { app: WebApp; profile?: WebProfile }) {
  return (
    <span className="webapps-item-mark" aria-hidden>
      <AppIcon app={app} className="webapps-item-icon" />
      <span
        className={`browser-profile-dot webapps-item-profile ${profile ? '' : 'is-default'}`}
        style={profile ? { backgroundColor: profile.color } : undefined}
      />
    </span>
  );
}

/** An app's icon: detected, a curated symbol, or a picked image. */
function IconField({
  value,
  id,
  name,
  url,
  disabled,
  onChange,
  onError,
}: {
  value?: WebAppIcon;
  id: string;
  name: string;
  url: string;
  disabled?: boolean;
  onChange(icon: WebAppIcon | undefined): void;
  onError(msg: string): void;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const choice: IconChoice = value?.kind ?? 'auto';
  const preview: WebApp = { id, name, url, ...(value ? { icon: value } : {}) };
  const choose = (next: IconChoice) => {
    if (next === 'auto') onChange(undefined);
    else if (next === 'lucide') onChange({ kind: 'lucide', name: value?.kind === 'lucide' ? value.name : 'globe' });
    else fileRef.current?.click();
  };
  const picked = async (file: File | undefined) => {
    if (!file) return;
    const res = await iconFromFile(file);
    if ('error' in res) onError(t(res.error === 'tooLarge' ? 'browser.webApps.iconTooLarge' : 'browser.webApps.iconBadType'));
    else onChange({ kind: 'image', data: res.data });
  };
  return (
    <div className="webapps-field" data-testid="webapps-icon-field">
      <span>{t('browser.webApps.appIcon')}</span>
      <div className="webapps-icon-choice">
        <span className="webapps-icon-preview" aria-hidden>
          <AppIcon app={preview} className="webapps-item-icon" />
        </span>
        <Segmented<IconChoice>
          size="sm"
          value={choice}
          disabled={disabled}
          aria-label={t('browser.webApps.appIcon')}
          options={[
            { value: 'auto', label: t('browser.webApps.iconAuto') },
            { value: 'lucide', label: t('browser.webApps.iconLucide') },
            { value: 'image', label: t('browser.webApps.iconImage') },
          ]}
          onChange={choose}
        />
        {choice === 'image' && !disabled && (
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
      {value?.kind === 'lucide' && (
        <div className="webapps-icon-grid" role="listbox" aria-label={t('browser.webApps.iconLucide')}>
          {Object.entries(WEB_APP_LUCIDE_ICONS).map(([icon, Icon]) => (
            <button
              key={icon}
              type="button"
              role="option"
              aria-selected={value.name === icon}
              className={`icon sm ${value.name === icon ? 'selected' : ''}`}
              title={icon}
              aria-label={icon}
              disabled={disabled}
              data-testid={`webapps-icon-${icon}`}
              onClick={() => onChange({ kind: 'lucide', name: icon })}
            >
              <Icon />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** An app's fields: in place (inline, each saved on its own) or in the
 * form that adds one (draft, saved together). */
function AppFields({
  value,
  editingId,
  inline,
  apps,
  profiles,
  disabled,
  onChange,
  onError,
}: {
  value: AppDraft;
  editingId?: string;
  inline: boolean;
  apps: readonly WebApp[];
  profiles: readonly WebProfile[];
  disabled?: boolean;
  onChange(patch: Partial<AppDraft>): void;
  onError(msg: string): void;
}) {
  const profileItems: SelectItem[] = [
    { value: '', label: t('browser.profile.default'), icon: <ProfileDot /> },
    ...profiles.map((p) => ({ value: p.id, label: p.name, icon: <ProfileDot profile={p} /> })),
  ];
  const shared = value.profile ? apps.filter((a) => a.profile === value.profile && a.id !== editingId).map((a) => a.name) : [];
  const text = (field: 'name' | 'url') => {
    const label = t(field === 'name' ? 'browser.webApps.appName' : 'browser.webApps.appUrl');
    const placeholder = t(field === 'name' ? 'browser.webApps.appNamePlaceholder' : 'browser.webApps.appUrlPlaceholder');
    return inline ? (
      <InlineText
        value={value[field]}
        parse={field === 'name' ? nameOf : urlOf}
        onCommit={(v) => onChange({ [field]: v })}
        disabled={disabled}
        label={label}
        placeholder={placeholder}
        maxLength={field === 'name' ? 64 : undefined}
        testId={`webapps-app-${field}`}
      />
    ) : (
      <input
        type="text"
        autoFocus={field === 'name'}
        value={value[field]}
        aria-label={label}
        placeholder={placeholder}
        maxLength={field === 'name' ? 64 : undefined}
        spellCheck={false}
        data-testid={`webapps-app-${field}`}
        onChange={(e) => onChange({ [field]: e.target.value })}
      />
    );
  };
  return (
    <>
      <label className="webapps-field">
        <span>{t('browser.webApps.appName')}</span>
        {text('name')}
      </label>
      <label className="webapps-field">
        <span>{t('browser.webApps.appUrl')}</span>
        {text('url')}
      </label>
      <div className="webapps-field" data-testid="webapps-app-profile">
        <span>{t('browser.webApps.appProfile')}</span>
        <Select
          items={profileItems}
          value={value.profile}
          disabled={disabled}
          aria-label={t('browser.webApps.appProfile')}
          // An app joining a profile takes the user agent its other apps have.
          onChange={(profile) => onChange({ profile, userAgent: profileUserAgent(profile || undefined, apps, editingId) })}
        />
      </div>
      <div className="webapps-field" data-testid="webapps-user-agent">
        <span>{t('browser.webApps.appUserAgent')}</span>
        <Segmented<WebAppUserAgent>
          size="sm"
          value={value.profile ? value.userAgent : DEFAULT_WEB_APP_USER_AGENT}
          disabled={disabled || !value.profile}
          aria-label={t('browser.webApps.appUserAgent')}
          options={WEB_APP_USER_AGENTS.map((ua) => ({ value: ua, label: t(USER_AGENT_LABELS[ua]) }))}
          onChange={(userAgent) => onChange({ userAgent })}
        />
        <span className="muted webapps-hint">
          {!value.profile
            ? t('browser.webApps.userAgentDefaultHint')
            : shared.length
              ? t('browser.webApps.userAgentShared', { apps: shared.join(', ') })
              : t('browser.webApps.userAgentHint')}
        </span>
      </div>
      <IconField
        value={value.icon}
        id={editingId ?? ''}
        name={value.name}
        url={value.url}
        disabled={disabled}
        onChange={(icon) => onChange({ icon })}
        onError={onError}
      />
      <div className="webapps-field" data-testid="webapps-app-new-tab-menu">
        <span>{t('browser.webApps.appNewTabMenu')}</span>
        <Switch
          checked={value.newTabMenu}
          disabled={disabled}
          aria-label={t('browser.webApps.appNewTabMenu')}
          aria-describedby={`webapps-new-tab-menu-hint-${editingId ?? 'new'}`}
          onChange={(newTabMenu) => onChange({ newTabMenu })}
        />
        <span className="muted webapps-hint" id={`webapps-new-tab-menu-hint-${editingId ?? 'new'}`}>
          {t('browser.webApps.appNewTabMenuHint')}
        </span>
      </div>
    </>
  );
}

/** A profile's color: its swatches and the color as text. */
function ColorField({
  value,
  inline,
  disabled,
  onChange,
}: {
  value: string;
  inline: boolean;
  disabled?: boolean;
  onChange(color: string): void;
}) {
  return (
    <div className="webapps-field">
      <span>{t('browser.webApps.profileColor')}</span>
      <div className="webapps-swatches">
        {PROFILE_COLORS.map((c) => (
          <button
            key={c}
            type="button"
            className={`webapps-swatch ${value === c ? 'selected' : ''}`}
            style={{ backgroundColor: c }}
            aria-label={c}
            aria-pressed={value === c}
            disabled={disabled}
            onClick={() => onChange(c)}
          />
        ))}
        {inline ? (
          <InlineText
            value={value}
            parse={colorOf}
            onCommit={onChange}
            disabled={disabled}
            label={t('browser.webApps.profileColor')}
            className="webapps-color-input"
          />
        ) : (
          <input
            type="text"
            className="webapps-color-input"
            aria-label={t('browser.webApps.profileColor')}
            spellCheck={false}
            value={value}
            onChange={(e) => onChange(e.target.value)}
          />
        )}
      </div>
    </div>
  );
}

export function WebAppsSettings({ viewOnly }: CorePageProps) {
  const apps = useWebApps((s) => s.apps);
  const profiles = useWebApps((s) => s.profiles);
  const loaded = useWebApps((s) => s.loaded);

  const [failed, setFailed] = useState(false);
  const [query, setQuery] = useState('');
  // The app or profile selected last is selected again (settings/memory.ts),
  // unless one is asked for (openSettings({page: 'webApps', row: 'app:<id>'})).
  const asked = useStore((s) => selectionOf(s.settingsTab?.view.row));
  const [remembered, remember] = useSettingsMemory<string>('webApps.selected', '', anyString, asked);
  const [selected, setSelectedNow] = useState<Selected | undefined>(() => parseSelection(remembered));
  const setSelected = (next: Selected | undefined) => {
    setSelectedNow(next);
    if (!next || next.kind === 'app' || next.kind === 'profile') remember(next ? `${next.kind}:${next.id}` : '');
  };
  useEffect(() => {
    if (asked) setSelectedNow(parseSelection(asked));
  }, [asked]);
  const [appDraft, setAppDraft] = useState<AppDraft>(NEW_APP);
  const [profileDraft, setProfileDraft] = useState<ProfileDraft>({ name: '', color: PROFILE_COLORS[0]! });
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  const load = useCallback(() => {
    setFailed(false);
    void loadWebApps().then((ok) => {
      if (!ok && !useWebApps.getState().loaded) setFailed(true);
    });
  }, []);
  useEffect(() => {
    if (!loaded) load();
  }, [loaded, load]);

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

  /** An app's fields as saved: the Default profile has no user agent of its own. */
  const fieldsOf = (d: AppDraft): Omit<WebApp, 'id'> | undefined => {
    const name = validateWebAppName(d.name);
    if (!name) return void setError(t('browser.webApps.invalidName'));
    const url = validateWebAppUrl(d.url);
    if (!url) return void setError(t('browser.webApps.invalidUrl'));
    const profile = d.profile || undefined;
    return {
      name,
      url,
      ...(profile ? { profile } : {}),
      ...(profile && d.userAgent !== DEFAULT_WEB_APP_USER_AGENT ? { userAgent: d.userAgent as 'embedded' } : {}),
      ...(d.icon ? { icon: d.icon } : {}),
      ...(d.newTabMenu ? {} : { newTabMenu: false as const }),
    };
  };

  // The catalog as it is now: it may have changed while a save was under way.
  const latest = () => useWebApps.getState();

  /** Saves a change of an app (the other apps of its profile take its user agent). */
  const updateApp = async (app: WebApp, patch: Partial<AppDraft>) => {
    const fields = fieldsOf({ ...draftOf(app), ...patch });
    if (!fields) return;
    const { apps: now, profiles: nowProfiles } = latest();
    await persist(withAppSaved(now, { id: app.id, ...fields }), nowProfiles);
  };

  const addApp = async (ev: React.FormEvent) => {
    ev.preventDefault();
    setError('');
    const fields = fieldsOf(appDraft);
    if (!fields) return;
    const { apps: now, profiles: nowProfiles } = latest();
    if (now.length >= MAX_WEB_APPS) return setError(t('browser.webApps.limitReached', { max: MAX_WEB_APPS }));
    const id = makeWebAppId(
      'app',
      fields.name,
      now.map((a) => a.id),
    );
    if (await persist(withAppSaved(now, { id, ...fields }), nowProfiles)) setSelected({ kind: 'app', id });
  };

  // At once, with Undo (webApps.ts removeWebApp): only the launcher goes.
  const removeApp = async (app: WebApp) => {
    setError('');
    setSaving(true);
    try {
      await removeWebApp(app);
      setSelected(undefined);
    } catch (e) {
      setError(t('browser.webApps.saveFailed', { error: errorText(e) }));
    } finally {
      setSaving(false);
    }
  };

  const updateProfile = async (profile: WebProfile, patch: Partial<ProfileDraft>) => {
    const { apps: now, profiles: nowProfiles } = latest();
    await persist(
      now,
      nowProfiles.map((p) => (p.id === profile.id ? { ...p, ...patch } : p)),
    );
  };

  const addProfile = async (ev: React.FormEvent) => {
    ev.preventDefault();
    setError('');
    const name = validateWebAppName(profileDraft.name);
    if (!name) return setError(t('browser.webApps.invalidName'));
    const color = profileDraft.color.trim();
    if (!WEBAPPS_COLOR_RE.test(color)) return setError(t('browser.webApps.invalidColor'));
    const { apps: now, profiles: nowProfiles } = latest();
    if (nowProfiles.length >= MAX_WEB_PROFILES) return setError(t('browser.webApps.limitReached', { max: MAX_WEB_PROFILES }));
    const id = makeWebAppId(
      'profile',
      name,
      nowProfiles.map((p) => p.id),
    );
    if (await persist(now, [...nowProfiles, { id, name, color }])) setSelected({ kind: 'profile', id });
  };

  const removeProfile = async (profileId: string) => {
    setError('');
    setSaving(true);
    try {
      if (await deleteProfileWithFlow(profileId)) setSelected(undefined);
    } catch (e) {
      setError(t('browser.webApps.saveFailed', { error: errorText(e) }));
    } finally {
      setSaving(false);
    }
  };

  // A profile's cookies and storage, Default included: its sites' sign-ins
  // go, which cannot be undone, so it asks first, naming them.
  const canClear = host().profiles.canClearData && !viewOnly;
  const clearSiteData = async (profileId: string, name: string) => {
    setError('');
    await confirmAndClearProfileData(profileId, name, { onFailed: setError });
  };

  /** A profile's menu: edit it, clear its sites' data, delete it (the
   * Default profile: clear its data alone). */
  const profileMenu = (id: string, name: string): MenuEntry[] => {
    const out: MenuEntry[] = [];
    if (id) out.push({ label: t('browser.webApps.edit'), icon: <Pencil />, run: () => select({ kind: 'profile', id }) });
    if (canClear) out.push({ label: t('browser.webApps.clearData'), run: () => void clearSiteData(id, name) });
    if (id && !viewOnly)
      out.push('sep', { label: t('browser.webApps.deleteProfile'), icon: <Trash2 />, danger: true, run: () => void removeProfile(id) });
    return out;
  };

  const startApp = () => {
    setError('');
    setAppDraft(NEW_APP);
    setSelected({ kind: 'newApp' });
  };
  const startProfile = () => {
    setError('');
    setProfileDraft({ name: '', color: PROFILE_COLORS[profiles.length % PROFILE_COLORS.length]! });
    setSelected({ kind: 'newProfile' });
  };
  const select = (next: Selected) => {
    setError('');
    setSelected(next);
  };

  const q = query.trim();
  const profileName = (id?: string) => resolveProfile(id, profiles)?.name ?? t('browser.profile.default');
  const usersOf = (profile: string) => apps.filter((a) => a.profile === profile);
  const shownApps = apps.filter((a) => matches([a.name, a.url, profileName(a.profile)], q));
  const shownProfiles = profiles.filter((p) => matches([p.name, ...usersOf(p.id).map((a) => a.name)], q));
  const defaultShown = matches([t('browser.profile.default'), t('browser.webApps.defaultProfileDesc')], q);
  const selectedApp = selected?.kind === 'app' ? apps.find((a) => a.id === selected.id) : undefined;
  const selectedProfile = selected?.kind === 'profile' ? profiles.find((p) => p.id === selected.id) : undefined;
  const noMatch = <p className="muted webapps-no-match">{t('browser.webApps.noMatch', { query: q })}</p>;
  const count = (n: number, max: number) => <span className="muted webapps-count">{t('browser.webApps.limitCount', { n, max })}</span>;
  const savingNote = saving && (
    <span className="muted webapps-saving" role="status">
      {t('browser.webApps.saving')}
    </span>
  );

  const master = (
    <div className="webapps-master">
      <label className="webapps-search">
        <Search />
        <input
          value={query}
          placeholder={t('browser.webApps.search')}
          aria-label={t('browser.webApps.search')}
          spellCheck={false}
          data-testid="webapps-search"
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && query) {
              stopEscape(e);
              setQuery('');
            }
          }}
        />
        {query && (
          <button type="button" className="icon sm" title={t('browser.webApps.clearSearch')} onClick={() => setQuery('')}>
            <X />
          </button>
        )}
      </label>

      <Section
        title={
          <>
            {t('browser.webApps.appsHeading')} {count(apps.length, MAX_WEB_APPS)}
          </>
        }
        actions={
          !viewOnly && (
            <button
              type="button"
              className="sm"
              disabled={saving || apps.length >= MAX_WEB_APPS}
              data-testid="webapps-add-app"
              onClick={startApp}
            >
              <Plus /> {t('browser.webApps.addApp')}
            </button>
          )
        }
      >
        {apps.length === 0 ? (
          <EmptyState>{t('browser.webApps.empty')}</EmptyState>
        ) : shownApps.length === 0 ? (
          noMatch
        ) : (
          <List label={t('browser.webApps.appsHeading')}>
            {shownApps.map((app) => {
              const on = selected?.kind === 'app' && selected.id === app.id;
              return (
                <ListRow
                  key={app.id}
                  className="webapps-pickable"
                  data-testid={`webapps-app-row-${app.id}`}
                  data-selected={on ? '' : undefined}
                  selected={on}
                  onOpen={() => select({ kind: 'app', id: app.id })}
                  openProps={{ 'aria-pressed': on }}
                  onContextMenu={(e) =>
                    openMenu(e, appMenuEntries(app, profiles, { viewOnly, edit: () => select({ kind: 'app', id: app.id }) }))
                  }
                  icon={<AppMark app={app} profile={resolveProfile(app.profile, profiles)} />}
                  title={<span data-testid={`webapps-select-app-${app.id}`}>{app.name}</span>}
                  meta={`${app.url} · ${profileName(app.profile)}`}
                  actions={
                    <button
                      type="button"
                      className="icon sm"
                      title={t('browser.webApps.openApp')}
                      aria-label={t('browser.webApps.openApp')}
                      onClick={() => void openWebApp(app)}
                    >
                      <ExternalLink />
                    </button>
                  }
                />
              );
            })}
          </List>
        )}
      </Section>

      <Section
        title={
          <>
            {t('browser.webApps.profilesHeading')} {count(profiles.length, MAX_WEB_PROFILES)}
          </>
        }
        actions={
          !viewOnly && (
            <button
              type="button"
              className="sm"
              disabled={saving || profiles.length >= MAX_WEB_PROFILES}
              data-testid="webapps-add-profile"
              onClick={startProfile}
            >
              <Plus /> {t('browser.webApps.addProfile')}
            </button>
          )
        }
      >
        {!defaultShown && shownProfiles.length === 0 ? (
          noMatch
        ) : (
          <List label={t('browser.webApps.profilesHeading')}>
            {defaultShown && (
              <ListRow
                data-testid="webapps-profile-row-default"
                onContextMenu={(e) => canClear && openMenu(e, profileMenu('', t('browser.profile.default')))}
                icon={<ProfileDot />}
                title={t('browser.profile.default')}
                meta={t('browser.webApps.defaultProfileDesc')}
                actions={
                  canClear && (
                    <button
                      type="button"
                      className="sm"
                      data-testid="webapps-clear-data-default"
                      onClick={() => void clearSiteData('', t('browser.profile.default'))}
                    >
                      {t('browser.webApps.clearData')}
                    </button>
                  )
                }
              />
            )}
            {shownProfiles.map((p) => {
              const on = selected?.kind === 'profile' && selected.id === p.id;
              const users = usersOf(p.id);
              return (
                <ListRow
                  key={p.id}
                  className="webapps-pickable"
                  data-testid={`webapps-profile-row-${p.id}`}
                  data-selected={on ? '' : undefined}
                  selected={on}
                  onOpen={() => select({ kind: 'profile', id: p.id })}
                  openProps={{ 'aria-pressed': on }}
                  onContextMenu={(e) => openMenu(e, profileMenu(p.id, p.name))}
                  icon={<ProfileDot profile={p} />}
                  title={<span data-testid={`webapps-select-profile-${p.id}`}>{p.name}</span>}
                  meta={users.length ? users.map((a) => a.name).join(', ') : t('browser.webApps.profileUnused')}
                />
              );
            })}
          </List>
        )}
      </Section>
    </div>
  );

  let detail;
  if (selected?.kind === 'newApp') {
    detail = (
      <form className="webapps-form" onSubmit={(e) => void addApp(e)} data-testid="webapps-app-form">
        <div className="webapps-form-title">{t('browser.webApps.addApp')}</div>
        <AppFields
          value={appDraft}
          inline={false}
          apps={apps}
          profiles={profiles}
          onChange={(patch) => setAppDraft({ ...appDraft, ...patch })}
          onError={setError}
        />
        <div className="webapps-form-actions">
          <button type="submit" className="primary sm" disabled={saving}>
            {t('browser.webApps.addApp')}
          </button>
          <button type="button" className="sm" onClick={() => setSelected(undefined)}>
            {t('browser.webApps.cancel')}
          </button>
        </div>
      </form>
    );
  } else if (selected?.kind === 'newProfile') {
    detail = (
      <form className="webapps-form" onSubmit={(e) => void addProfile(e)} data-testid="webapps-profile-form">
        <div className="webapps-form-title">{t('browser.webApps.addProfile')}</div>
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
        <ColorField value={profileDraft.color} inline={false} onChange={(color) => setProfileDraft({ ...profileDraft, color })} />
        <div className="webapps-form-actions">
          <button type="submit" className="primary sm" disabled={saving}>
            {t('browser.webApps.addProfile')}
          </button>
          <button type="button" className="sm" onClick={() => setSelected(undefined)}>
            {t('browser.webApps.cancel')}
          </button>
        </div>
      </form>
    );
  } else if (selectedApp) {
    const app = selectedApp;
    detail = (
      <div className="webapps-detail-body" data-testid="webapps-app-detail" data-app={app.id}>
        <div className="webapps-detail-head">
          <AppMark app={app} profile={resolveProfile(app.profile, profiles)} />
          <h3 className="webapps-detail-title ellipsis">{app.name}</h3>
          {savingNote}
          <button type="button" className="sm" onClick={() => void openWebApp(app)}>
            <ExternalLink /> {t('browser.webApps.openApp')}
          </button>
          {!viewOnly && (
            <button
              type="button"
              className="sm danger"
              data-testid={`webapps-delete-app-${app.id}`}
              disabled={saving}
              onClick={() => void removeApp(app)}
            >
              <Trash2 /> {t('browser.webApps.remove')}
            </button>
          )}
        </div>
        <AppFields
          key={app.id}
          value={draftOf(app)}
          editingId={app.id}
          inline
          apps={apps}
          profiles={profiles}
          disabled={viewOnly}
          onChange={(patch) => void updateApp(app, patch)}
          onError={setError}
        />
      </div>
    );
  } else if (selectedProfile) {
    const p = selectedProfile;
    const users = usersOf(p.id);
    detail = (
      <div className="webapps-detail-body" data-testid="webapps-profile-detail" data-profile={p.id}>
        <div className="webapps-detail-head">
          <ProfileDot profile={p} />
          <h3 className="webapps-detail-title ellipsis">{p.name}</h3>
          {savingNote}
          {canClear && (
            <button
              type="button"
              className="sm"
              data-testid={`webapps-clear-data-${p.id}`}
              onClick={() => void clearSiteData(p.id, p.name)}
            >
              {t('browser.webApps.clearData')}
            </button>
          )}
          {!viewOnly && (
            <button
              type="button"
              className="sm danger"
              data-testid={`webapps-delete-profile-${p.id}`}
              disabled={saving}
              onClick={() => void removeProfile(p.id)}
            >
              <Trash2 /> {t('browser.webApps.deleteProfile')}
            </button>
          )}
        </div>
        <label className="webapps-field">
          <span>{t('browser.webApps.profileName')}</span>
          <InlineText
            key={p.id}
            value={p.name}
            parse={nameOf}
            onCommit={(name) => void updateProfile(p, { name })}
            disabled={viewOnly}
            label={t('browser.webApps.profileName')}
            maxLength={64}
            testId="webapps-profile-name"
          />
        </label>
        <ColorField
          key={`color:${p.id}`}
          value={p.color}
          inline
          disabled={viewOnly}
          onChange={(color) => void updateProfile(p, { color })}
        />
        <div className="webapps-field">
          <span>{t('browser.webApps.profileApps')}</span>
          {users.length ? (
            <div className="webapps-users">
              {users.map((a) => (
                <button key={a.id} type="button" className="link" onClick={() => select({ kind: 'app', id: a.id })}>
                  {a.name}
                </button>
              ))}
            </div>
          ) : (
            <span className="muted webapps-hint">{t('browser.webApps.profileUnused')}</span>
          )}
        </div>
      </div>
    );
  } else {
    detail = <EmptyState>{t('browser.webApps.selectHint')}</EmptyState>;
  }

  return (
    <div className="webapps-settings" data-testid="webapps-settings">
      <p className="muted webapps-settings-desc">{t('browser.webApps.settingsDesc')}</p>

      {error && (
        <div className="callout error" role="alert" data-testid="webapps-settings-error">
          {error}
        </div>
      )}

      {!loaded ? (
        failed ? (
          <ErrorState onRetry={load}>{t('browser.webApps.loadFailed')}</ErrorState>
        ) : (
          <LoadingState>{t('browser.webApps.loading')}</LoadingState>
        )
      ) : (
        <div className="webapps-md">
          {master}
          <div className="webapps-detail" data-testid="webapps-detail">
            {detail}
          </div>
        </div>
      )}
    </div>
  );
}
