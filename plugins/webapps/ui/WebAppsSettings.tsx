// @state webapps-settings-work | Web Apps settings mutation flight state | access change or reload | keep in-flight catalog and profile writes completing across settings close | toast unhandled failures when settings are closed or hidden | Verified Web App catalog
// @state-input write-context | Window access changes retire active Web Apps settings writes
// Settings › Web Apps & Profiles (`GET/PUT /api/ui/web-apps`, desktop
// only): a master–detail list. On one side the Web Apps and the identity
// profiles (up to 64 each), filtered by a search; on the other the one
// selected, edited in place: a text field saves when it is left (Enter;
// Escape puts it back), a choice at once. Adding one fills a form first,
// since an app needs its name and address together. Removing an app runs at
// once with Undo (only its launcher goes); deleting a profile runs its 4-step
// flow (confirm -> reassign its
// apps -> deletePartition -> the deleted state on its open tabs). The one
// selected is selected again on the next visit; openSettings({page:
// 'webApps', row: webAppRow('app', id)}) (webApps.ts) opens one. The lists
// are the kit's (keys, each row's menu and "⋯", the one chosen marked as
// current); the chosen one's actions are an ActionBar that folds into "⋯"
// rather than wrap; buttons that cannot act say why. The one chosen, and
// the forms that add one, are setting rows (SettingItem): each field's name
// and what it does, its control at the row's end, what needs the width
// (the icons to pick from, the swatches) under it, why a text is no value
// as the row's note.

import { ColorDot } from '@workspace/ui/Badge';
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { ExternalLink, Pencil, Plus, Search, Trash2, X } from 'lucide-react';
import type { MenuEntry } from '@workspace/ui/contextMenu';
import { anyString, useSettingsMemory } from '@host/settingsMemory';
import { SettingItem } from '@host/settingItem';
import type { CorePageProps } from '@host/settingsPages';
import { useStore } from '@host/windowState';
import { host } from '@host/desktop';
import { errorText } from '@host/http';
import { t } from '@host/i18n';
import { createWorkVisibility, toastUnhandledErrors, useWork, useWorkVisibility, workOwner } from '@host/workOwner';
import { ActionBar, type ActionBarItem } from '@workspace/ui/ActionBar';
import { List } from '@workspace/ui/Collection';
import { disabledTriggerProps, type DisabledReason } from '@workspace/ui/disabled';
import { FileField } from '@workspace/ui/FileField';
import { IconButton } from '@workspace/ui/IconButton';
import { RowContent } from '@workspace/ui/ListRow';
import { Section } from '@workspace/ui/Section';
import { Segmented } from '@workspace/ui/Segmented';
import { Select, type SelectItem } from '@workspace/ui/Select';
import { EmptyState, ErrorState, LoadingState } from '@workspace/ui/States';
import { Switch } from '@workspace/ui/Switch';
import { Tooltip } from '@workspace/ui/Tooltip';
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
import './webapps.css';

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

/** A row of the profiles' list: the Default profile, or one of the user's. */
type ProfileRow = WebProfile | { default: true };
const DEFAULT_ROW: ProfileRow = { default: true };
const profileKey = (p: ProfileRow) => ('id' in p ? `profile:${p.id}` : 'default');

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
  standard: 'webapps.userAgentStandard',
  embedded: 'webapps.userAgentEmbedded',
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

/** A text field edited in place, as a setting row named label (what needs
 * the row's width under it): saved when left or on Enter if it parses to a
 * value other than the saved one; Escape puts the saved one back; why the
 * text is no value is the row's note. */
function InlineText({
  value,
  parse,
  onCommit,
  disabled,
  label,
  placeholder,
  maxLength,
  className = 'settings-input',
  testId,
  wide,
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
  wide?: ReactNode;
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
    <SettingItem
      title={label}
      wide={wide}
      control={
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
      }
    >
      {why && (
        <div className="error small" role="alert">
          {why}
        </div>
      )}
    </SettingItem>
  );
}

/** A text field of a form (saved with it), as a setting row named label. */
function DraftText({
  value,
  label,
  onChange,
  placeholder,
  maxLength,
  autoFocus,
  className = 'settings-input',
  testId,
  wide,
}: {
  value: string;
  label: string;
  onChange(text: string): void;
  placeholder?: string;
  maxLength?: number;
  autoFocus?: boolean;
  className?: string;
  testId?: string;
  wide?: ReactNode;
}) {
  return (
    <SettingItem
      title={label}
      wide={wide}
      control={
        <input
          type="text"
          className={className}
          autoFocus={autoFocus}
          value={value}
          aria-label={label}
          placeholder={placeholder}
          maxLength={maxLength}
          spellCheck={false}
          data-testid={testId}
          onChange={(e) => onChange(e.target.value)}
        />
      }
    />
  );
}

const nameOf = (text: string) => {
  const name = validateWebAppName(text);
  return name ? { value: name } : { error: t('webapps.invalidName') };
};
const urlOf = (text: string) => {
  const url = validateWebAppUrl(text);
  return url ? { value: url } : { error: t('webapps.invalidUrl') };
};
const colorOf = (text: string) => {
  const color = text.trim();
  return WEBAPPS_COLOR_RE.test(color) ? { value: color } : { error: t('webapps.invalidColor') };
};

/** A profile's color dot (the Default profile's when none). */

/** An app's icon with its profile's color on its corner. */
function AppMark({ app, profile }: { app: WebApp; profile?: WebProfile }) {
  return (
    <span className="webapps-item-mark" aria-hidden>
      <AppIcon app={app} className="webapps-item-icon" />
      <ColorDot className="webapps-item-profile" color={profile?.color} />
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
  // The kit's file field, hidden until an image is the choice: choosing
  // Image opens its chooser at once, as its button does after.
  const fileWrap = useRef<HTMLDivElement>(null);
  const [fileName, setFileName] = useState<string>();
  const choice: IconChoice = value?.kind ?? 'auto';
  const preview: WebApp = { id, name, url, ...(value ? { icon: value } : {}) };
  const choose = (next: IconChoice) => {
    if (next === 'auto') onChange(undefined);
    else if (next === 'lucide') onChange({ kind: 'lucide', name: value?.kind === 'lucide' ? value.name : 'globe' });
    else fileWrap.current?.querySelector<HTMLInputElement>('input[type="file"]')?.click();
  };
  const picked = async (file: File) => {
    const res = await iconFromFile(file);
    if ('error' in res) onError(t(res.error === 'tooLarge' ? 'webapps.iconTooLarge' : 'webapps.iconBadType'));
    else {
      setFileName(file.name);
      onChange({ kind: 'image', data: res.data });
    }
  };
  // The image's file field stays mounted (choosing Image clicks it), hidden
  // until an image is the choice; the symbols to pick from need the width.
  return (
    <SettingItem
      data-testid="webapps-icon-field"
      title={t('webapps.appIcon')}
      description={choice === 'image' ? t('webapps.iconImageHint') : undefined}
      control={
        <span className="webapps-icon-choice">
          <span className="webapps-icon-preview" aria-hidden>
            <AppIcon app={preview} className="webapps-item-icon" />
          </span>
          <Segmented<IconChoice>
            size="sm"
            value={choice}
            disabled={disabled}
            aria-label={t('webapps.appIcon')}
            options={[
              { value: 'auto', label: t('webapps.iconAuto') },
              { value: 'lucide', label: t('webapps.iconLucide') },
              { value: 'image', label: t('webapps.iconImage') },
            ]}
            onChange={choose}
          />
        </span>
      }
      wide={
        <>
          <div ref={fileWrap} hidden={choice !== 'image' || disabled}>
            <FileField
              label={t('webapps.iconImage')}
              buttonLabel={t('webapps.iconUpload')}
              accept={WEB_APP_ICON_FILE_TYPES.join(',')}
              data-testid="webapps-icon-file"
              value={fileName ? { name: fileName } : value?.kind === 'image' ? { name: t('webapps.iconImageCurrent') } : undefined}
              onChange={(file) => void picked(file)}
            />
          </div>
          {value?.kind === 'lucide' && (
            <div className="webapps-icon-grid" role="listbox" aria-label={t('webapps.iconLucide')}>
              {Object.entries(WEB_APP_LUCIDE_ICONS).map(([icon, Icon]) => (
                <Tooltip key={icon} content={icon}>
                  <button
                    type="button"
                    role="option"
                    aria-selected={value.name === icon}
                    className={`webapps-icon-option ${value.name === icon ? 'selected' : ''}`}
                    aria-label={icon}
                    disabled={disabled}
                    data-testid={`webapps-icon-${icon}`}
                    onClick={() => onChange({ kind: 'lucide', name: icon })}
                  >
                    <Icon />
                  </button>
                </Tooltip>
              ))}
            </div>
          )}
        </>
      }
    />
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
    { value: '', label: t('identity.defaultProfile'), icon: <ColorDot /> },
    ...profiles.map((p) => ({ value: p.id, label: p.name, icon: <ColorDot color={p.color} /> })),
  ];
  const shared = value.profile ? apps.filter((a) => a.profile === value.profile && a.id !== editingId).map((a) => a.name) : [];
  const text = (field: 'name' | 'url') => {
    const label = t(field === 'name' ? 'webapps.appName' : 'webapps.appUrl');
    const placeholder = t(field === 'name' ? 'webapps.appNamePlaceholder' : 'webapps.appUrlPlaceholder');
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
      <DraftText
        value={value[field]}
        label={label}
        placeholder={placeholder}
        maxLength={field === 'name' ? 64 : undefined}
        autoFocus={field === 'name'}
        testId={`webapps-app-${field}`}
        onChange={(v) => onChange({ [field]: v })}
      />
    );
  };
  const hintId = `webapps-new-tab-menu-hint-${editingId ?? 'new'}`;
  return (
    <>
      {text('name')}
      {text('url')}
      <SettingItem
        data-testid="webapps-app-profile"
        title={t('webapps.appProfile')}
        control={
          <Select
            items={profileItems}
            value={value.profile}
            disabled={disabled}
            aria-label={t('webapps.appProfile')}
            // An app joining a profile takes the user agent its other apps have.
            onChange={(profile) => onChange({ profile, userAgent: profileUserAgent(profile || undefined, apps, editingId) })}
          />
        }
      />
      <SettingItem
        data-testid="webapps-user-agent"
        title={t('webapps.appUserAgent')}
        description={
          !value.profile
            ? t('webapps.userAgentDefaultHint')
            : shared.length
              ? t('webapps.userAgentShared', { apps: shared.join(', ') })
              : t('webapps.userAgentHint')
        }
        control={
          <Segmented<WebAppUserAgent>
            size="sm"
            value={value.profile ? value.userAgent : DEFAULT_WEB_APP_USER_AGENT}
            disabled={disabled || !value.profile}
            aria-label={t('webapps.appUserAgent')}
            options={WEB_APP_USER_AGENTS.map((ua) => ({ value: ua, label: t(USER_AGENT_LABELS[ua]) }))}
            onChange={(userAgent) => onChange({ userAgent })}
          />
        }
      />
      <IconField
        value={value.icon}
        id={editingId ?? ''}
        name={value.name}
        url={value.url}
        disabled={disabled}
        onChange={(icon) => onChange({ icon })}
        onError={onError}
      />
      <SettingItem
        data-testid="webapps-app-new-tab-menu"
        title={t('webapps.appNewTabMenu')}
        description={t('webapps.appNewTabMenuHint')}
        descriptionId={hintId}
        control={
          <Switch
            checked={value.newTabMenu}
            disabled={disabled}
            aria-label={t('webapps.appNewTabMenu')}
            aria-describedby={hintId}
            onChange={(newTabMenu) => onChange({ newTabMenu })}
          />
        }
      />
    </>
  );
}

/** A profile's color: the color as text, its swatches under it. */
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
  const swatches = (
    <div className="ui-flow webapps-swatches">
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
    </div>
  );
  return inline ? (
    <InlineText
      value={value}
      parse={colorOf}
      onCommit={onChange}
      disabled={disabled}
      label={t('webapps.profileColor')}
      className="settings-input webapps-color-input"
      wide={swatches}
    />
  ) : (
    <DraftText
      value={value}
      label={t('webapps.profileColor')}
      className="settings-input webapps-color-input"
      wide={swatches}
      onChange={onChange}
    />
  );
}

const CATALOG_WORK = 'webapps:catalog';
const CLEAR_DATA_WORK = 'webapps:clearData';
const webAppsWork = workOwner<string, void, string>({
  formatError: (e) => (e instanceof Error ? e.message : String(e)),
  maxSettled: 0,
});
const webAppsVisibility = createWorkVisibility<string>();
const offWebAppsToast = toastUnhandledErrors(webAppsWork, webAppsVisibility);
if (import.meta.hot) import.meta.hot.dispose(offWebAppsToast);

export function WebAppsSettings(_props: CorePageProps) {
  const stale = useWebApps((s) => s.refreshFailed);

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
  const catalogWork = useWork(webAppsWork, CATALOG_WORK, { visibility: webAppsVisibility });
  useWorkVisibility(webAppsVisibility, CLEAR_DATA_WORK);
  const saving = catalogWork?.kind === 'running';
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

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
    const settled = await webAppsWork.run(
      CATALOG_WORK,
      async () => {
        try {
          await saveWebApps({ version: WEBAPPS_VERSION, apps: nextApps, profiles: nextProfiles });
        } catch (e) {
          throw new Error(t('webapps.saveFailed', { error: errorText(e) }));
        }
      },
      { retain: 'none' },
    );
    if (!settled) return false;
    if (settled.kind === 'failed') {
      if (mountedRef.current) setError(settled.error);
      return false;
    }
    return settled.kind === 'done';
  };

  /** An app's fields as saved: the Default profile has no user agent of its own. */
  const fieldsOf = (d: AppDraft): Omit<WebApp, 'id'> | undefined => {
    const name = validateWebAppName(d.name);
    if (!name) return void setError(t('webapps.invalidName'));
    const url = validateWebAppUrl(d.url);
    if (!url) return void setError(t('webapps.invalidUrl'));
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
    const current = latest().apps.find((a) => a.id === app.id);
    if (!current) return setError(t('webapps.conflict'));
    const fields = fieldsOf({ ...draftOf(current), ...patch });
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
    if (now.length >= MAX_WEB_APPS) return setError(t('webapps.limitReached', { max: MAX_WEB_APPS }));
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
    const settled = await webAppsWork.run(
      CATALOG_WORK,
      async () => {
        try {
          await removeWebApp(app);
        } catch (e) {
          throw new Error(t('webapps.saveFailed', { error: errorText(e) }));
        }
      },
      { retain: 'none' },
    );
    if (!mountedRef.current || !settled) return;
    if (settled.kind === 'done') setSelected(undefined);
    else if (settled.kind === 'failed') setError(settled.error);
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
    if (!name) return setError(t('webapps.invalidName'));
    const color = profileDraft.color.trim();
    if (!WEBAPPS_COLOR_RE.test(color)) return setError(t('webapps.invalidColor'));
    const { apps: now, profiles: nowProfiles } = latest();
    if (nowProfiles.length >= MAX_WEB_PROFILES) return setError(t('webapps.limitReached', { max: MAX_WEB_PROFILES }));
    const id = makeWebAppId(
      'profile',
      name,
      nowProfiles.map((p) => p.id),
    );
    if (await persist(now, [...nowProfiles, { id, name, color }])) setSelected({ kind: 'profile', id });
  };

  const removeProfile = async (profileId: string) => {
    setError('');
    let deleted = false;
    const settled = await webAppsWork.run(
      CATALOG_WORK,
      async () => {
        try {
          deleted = await deleteProfileWithFlow(profileId);
        } catch (e) {
          throw new Error(t('webapps.saveFailed', { error: errorText(e) }));
        }
      },
      { retain: 'none' },
    );
    if (!mountedRef.current || !settled) return;
    if (settled.kind === 'done' && deleted) setSelected(undefined);
    else if (settled.kind === 'failed') setError(settled.error);
  };

  // A profile's cookies and storage, Default included: its sites' sign-ins
  // go, which cannot be undone, so it asks first, naming them.
  const canClear = host().profiles.canClearData && !stale;
  const clearSiteData = async (profileId: string, name: string) => {
    setError('');
    const settled = await webAppsWork.run(
      CLEAR_DATA_WORK,
      async () => {
        let failure: string | undefined;
        await confirmAndClearProfileData(profileId, name, {
          onFailed: (msg) => {
            failure = msg;
          },
        });
        if (failure) throw new Error(failure);
      },
      { retain: 'none' },
    );
    if (mountedRef.current && settled?.kind === 'failed') setError(settled.error);
  };

  /** A profile's menu: edit it, clear its sites' data, delete it (the
   * Default profile: clear its data alone). */
  const profileMenu = (id: string, name: string): MenuEntry[] => {
    const out: MenuEntry[] = [];
    if (id) out.push({ label: t('webapps.edit'), icon: <Pencil />, run: () => select({ kind: 'profile', id }) });
    if (canClear) out.push({ label: t('identity.clearSiteData'), run: () => void clearSiteData(id, name) });
    if (id && !stale)
      out.push('sep', { label: t('webapps.deleteProfile'), icon: <Trash2 />, danger: true, run: () => void removeProfile(id) });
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
  const profileName = (id?: string) => resolveProfile(id, profiles)?.name ?? t('identity.defaultProfile');
  const usersOf = (profile: string) => apps.filter((a) => a.profile === profile);
  const shownApps = apps.filter((a) => matches([a.name, a.url, profileName(a.profile)], q));
  const shownProfiles = profiles.filter((p) => matches([p.name, ...usersOf(p.id).map((a) => a.name)], q));
  const defaultShown = matches([t('identity.defaultProfile'), t('webapps.defaultProfileDesc')], q);
  const selectedApp = selected?.kind === 'app' ? apps.find((a) => a.id === selected.id) : undefined;
  const selectedProfile = selected?.kind === 'profile' ? profiles.find((p) => p.id === selected.id) : undefined;
  const noMatch = <p className="muted webapps-no-match">{t('webapps.noMatch', { query: q })}</p>;
  const count = (n: number, max: number) => <span className="muted webapps-count">{t('webapps.limitCount', { n, max })}</span>;
  const savingNote = saving && (
    <span className="muted webapps-saving" role="status">
      {t('webapps.saving')}
    </span>
  );

  const addAppReason: DisabledReason | undefined = saving
    ? 'running'
    : apps.length >= MAX_WEB_APPS
      ? { text: t('webapps.limitReached', { max: MAX_WEB_APPS }) }
      : undefined;
  const addProfileReason: DisabledReason | undefined = saving
    ? 'running'
    : profiles.length >= MAX_WEB_PROFILES
      ? { text: t('webapps.limitReached', { max: MAX_WEB_PROFILES }) }
      : undefined;

  const master = (
    <div className="webapps-master">
      <label className="webapps-search">
        <Search />
        <input
          value={query}
          placeholder={t('webapps.search')}
          aria-label={t('webapps.search')}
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
        {query && <IconButton icon={X} label={t('webapps.clearSearch')} onPress={() => setQuery('')} />}
      </label>

      <Section
        title={
          <>
            {t('webapps.appsHeading')} {count(apps.length, MAX_WEB_APPS)}
          </>
        }
        actions={
          !stale && (
            <Tooltip disabledReason={addAppReason}>
              <button type="button" className="sm" data-testid="webapps-add-app" {...disabledTriggerProps(addAppReason)} onClick={startApp}>
                <Plus /> {t('webapps.addApp')}
              </button>
            </Tooltip>
          )
        }
      >
        {apps.length === 0 ? (
          <EmptyState>{t('webapps.empty')}</EmptyState>
        ) : shownApps.length === 0 ? (
          noMatch
        ) : (
          <List<WebApp>
            className="webapps-list"
            label={t('webapps.appsHeading')}
            items={shownApps}
            getKey={(app) => app.id}
            textValue={(app) => app.name}
            currentKey={selected?.kind === 'app' ? selected.id : undefined}
            onAction={(id) => select({ kind: 'app', id })}
            rowMenu={(targets) => {
              const app = targets.items[0]!;
              return appMenuEntries(app, profiles, { stale, edit: () => select({ kind: 'app', id: app.id }) });
            }}
            rowActions={(app) => <IconButton icon={ExternalLink} label={t('webapps.openApp')} onPress={() => void openWebApp(app)} />}
            renderRow={(app, state) => (
              <span className="webapps-row" data-testid={`webapps-app-row-${app.id}`} data-selected={state.current ? '' : undefined}>
                <RowContent
                  icon={<AppMark app={app} profile={resolveProfile(app.profile, profiles)} />}
                  title={<span data-testid={`webapps-select-app-${app.id}`}>{app.name}</span>}
                  meta={`${app.url} · ${profileName(app.profile)}`}
                />
              </span>
            )}
          />
        )}
      </Section>

      <Section
        title={
          <>
            {t('identity.profilesHeading')} {count(profiles.length, MAX_WEB_PROFILES)}
          </>
        }
        actions={
          !stale && (
            <Tooltip disabledReason={addProfileReason}>
              <button
                type="button"
                className="sm"
                data-testid="webapps-add-profile"
                {...disabledTriggerProps(addProfileReason)}
                onClick={startProfile}
              >
                <Plus /> {t('webapps.addProfile')}
              </button>
            </Tooltip>
          )
        }
      >
        {!defaultShown && shownProfiles.length === 0 ? (
          noMatch
        ) : (
          <List<ProfileRow>
            className="webapps-list"
            label={t('identity.profilesHeading')}
            items={[...(defaultShown ? [DEFAULT_ROW] : []), ...shownProfiles]}
            getKey={profileKey}
            textValue={(p) => ('id' in p ? p.name : t('identity.defaultProfile'))}
            currentKey={selected?.kind === 'profile' ? `profile:${selected.id}` : undefined}
            onAction={(_, p) => 'id' in p && select({ kind: 'profile', id: p.id })}
            rowMenu={(targets) => {
              const p = targets.items[0]!;
              return 'id' in p ? profileMenu(p.id, p.name) : profileMenu('', t('identity.defaultProfile'));
            }}
            rowActions={(p) =>
              !('id' in p) &&
              canClear && (
                <button
                  type="button"
                  className="sm"
                  data-testid="webapps-clear-data-default"
                  onClick={() => void clearSiteData('', t('identity.defaultProfile'))}
                >
                  {t('identity.clearSiteData')}
                </button>
              )
            }
            renderRow={(p, state) =>
              'id' in p ? (
                <span className="webapps-row" data-testid={`webapps-profile-row-${p.id}`} data-selected={state.current ? '' : undefined}>
                  <RowContent
                    icon={<ColorDot color={p.color} />}
                    title={<span data-testid={`webapps-select-profile-${p.id}`}>{p.name}</span>}
                    meta={
                      usersOf(p.id).length
                        ? usersOf(p.id)
                            .map((a) => a.name)
                            .join(', ')
                        : t('webapps.profileUnused')
                    }
                  />
                </span>
              ) : (
                <span className="webapps-row" data-testid="webapps-profile-row-default">
                  <RowContent icon={<ColorDot />} title={t('identity.defaultProfile')} meta={t('webapps.defaultProfileDesc')} />
                </span>
              )
            }
          />
        )}
      </Section>
    </div>
  );

  let detail;
  if (selected?.kind === 'newApp') {
    detail = (
      <form className="webapps-form" onSubmit={(e) => void addApp(e)} data-testid="webapps-app-form">
        <div className="webapps-form-title">{t('webapps.addApp')}</div>
        <AppFields
          value={appDraft}
          inline={false}
          apps={apps}
          profiles={profiles}
          onChange={(patch) => setAppDraft({ ...appDraft, ...patch })}
          onError={setError}
        />
        <div className="webapps-form-actions">
          <button type="submit" className="primary sm" disabled={saving || stale}>
            {t('webapps.addApp')}
          </button>
          <button type="button" className="sm" onClick={() => setSelected(undefined)}>
            {t('webapps.cancel')}
          </button>
        </div>
      </form>
    );
  } else if (selected?.kind === 'newProfile') {
    detail = (
      <form className="webapps-form" onSubmit={(e) => void addProfile(e)} data-testid="webapps-profile-form">
        <div className="webapps-form-title">{t('webapps.addProfile')}</div>
        <DraftText
          autoFocus
          label={t('webapps.profileName')}
          maxLength={64}
          placeholder={t('webapps.profileNamePlaceholder')}
          value={profileDraft.name}
          onChange={(name) => setProfileDraft({ ...profileDraft, name })}
        />
        <ColorField value={profileDraft.color} inline={false} onChange={(color) => setProfileDraft({ ...profileDraft, color })} />
        <div className="webapps-form-actions">
          <button type="submit" className="primary sm" disabled={saving || stale}>
            {t('webapps.addProfile')}
          </button>
          <button type="button" className="sm" onClick={() => setSelected(undefined)}>
            {t('webapps.cancel')}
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
          <ActionBar
            className="webapps-detail-actions"
            label={t('webapps.appActions')}
            items={[
              {
                id: 'open',
                kind: 'text',
                label: t('webapps.openApp'),
                icon: ExternalLink,
                priority: 1,
                onPress: () => void openWebApp(app),
              },
              ...(stale
                ? []
                : [
                    {
                      id: 'remove',
                      kind: 'text',
                      label: t('webapps.remove'),
                      icon: Trash2,
                      danger: true,
                      disabledReason: saving ? 'running' : undefined,
                      onPress: () => void removeApp(app),
                    } satisfies ActionBarItem,
                  ]),
            ]}
          />
        </div>
        <AppFields
          key={app.id}
          value={draftOf(app)}
          editingId={app.id}
          inline
          apps={apps}
          profiles={profiles}
          disabled={stale}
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
          <ColorDot color={p.color} />
          <h3 className="webapps-detail-title ellipsis">{p.name}</h3>
          {savingNote}
          <ActionBar
            className="webapps-detail-actions"
            label={t('webapps.profileActions')}
            items={[
              ...(canClear
                ? [
                    {
                      id: 'clearData',
                      kind: 'text',
                      label: t('identity.clearSiteData'),
                      priority: 1,
                      onPress: () => void clearSiteData(p.id, p.name),
                    } satisfies ActionBarItem,
                  ]
                : []),
              ...(stale
                ? []
                : [
                    {
                      id: 'delete',
                      kind: 'text',
                      label: t('webapps.deleteProfile'),
                      icon: Trash2,
                      danger: true,
                      disabledReason: saving ? 'running' : undefined,
                      onPress: () => void removeProfile(p.id),
                    } satisfies ActionBarItem,
                  ]),
            ]}
          />
        </div>
        <InlineText
          key={p.id}
          value={p.name}
          parse={nameOf}
          onCommit={(name) => void updateProfile(p, { name })}
          disabled={stale}
          label={t('webapps.profileName')}
          maxLength={64}
          testId="webapps-profile-name"
        />
        <ColorField key={`color:${p.id}`} value={p.color} inline disabled={stale} onChange={(color) => void updateProfile(p, { color })} />
        <SettingItem
          title={t('webapps.profileApps')}
          description={users.length ? undefined : t('webapps.profileUnused')}
          wide={
            users.length > 0 && (
              <div className="ui-flow webapps-users">
                {users.map((a) => (
                  <button key={a.id} type="button" className="link" onClick={() => select({ kind: 'app', id: a.id })}>
                    {a.name}
                  </button>
                ))}
              </div>
            )
          }
        />
      </div>
    );
  } else {
    detail = <EmptyState>{t('webapps.selectHint')}</EmptyState>;
  }

  return (
    <div className="webapps-settings" data-testid="webapps-settings">
      <p className="muted webapps-settings-desc">{t('webapps.settingsDesc')}</p>

      {error && (
        <div className="callout error" role="alert" data-testid="webapps-settings-error">
          {error}
        </div>
      )}

      {loaded && stale && <ErrorState onRetry={load}>{t('webapps.refreshFailed')}</ErrorState>}
      {!loaded ? (
        failed ? (
          <ErrorState onRetry={load}>{t('webapps.loadFailed')}</ErrorState>
        ) : (
          <LoadingState>{t('webapps.loading')}</LoadingState>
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
