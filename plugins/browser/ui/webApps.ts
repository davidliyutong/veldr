// @state web-catalog | Built-in hub, window and configuration digest | replacement, missing digest or conflicting save | refresh from the hub before saving | never infer profile deletion from a missing entry | Verified Web App catalog
// @state-input web-profiles | Changes to the shared document retire stale whole-document writes
// Desktop Web Apps & Browser Identity Pools client store, helpers, and
// 4-step delete-profile flow (docs/features/45-web-apps.md).
//
// Definitions live on the built-in Hub (/api/web-apps, desktop-only) and
// layout views store ONLY IDs (`app`, `profile?`) — never URLs or titles for
// App tabs.

import { create } from 'zustand';
import { actions, current } from '@host/workspace';
import { captureView } from '@host/actionContext';
import { confirmDialog } from '@workspace/ui/dialogState';
import { host, hostCaps } from '@host/desktop';
import { t } from '@host/i18n';
import { answer, ApiError, failureOf, jsonInit, request } from '@host/http';
import { listReader } from '@host/listReader';
import { safeWebUrl } from '@workspace/client-core/webUrl';
import { useStore } from '@host/windowState';
import { terms, useTerms } from '@host/terminals';
import { undoToast } from '@workspace/ui/toast';
import * as L from '@host/layout';
import { followAppIcons, resetAppIcons, useAppIcons } from './appIcons';
import { frameKey, useFrames } from './frames';
import { BROWSER_PLUGIN, BROWSER_VIEW, isBrowserView } from './view';

import {
  ID_RE as WEBAPPS_ID_RE,
  WEBAPPS_VERSION,
  DEFAULT_WEB_APP_USER_AGENT,
  webAppName,
  type WebAppUserAgent,
} from '../shared/contract.ts';
export { WEBAPPS_ID_RE, WEBAPPS_VERSION, DEFAULT_WEB_APP_USER_AGENT, type WebAppUserAgent };
export {
  MAX_WEB_APPS,
  MAX_WEB_PROFILES,
  MAX_NAME_LEN as MAX_WEBAPP_NAME_LEN,
  COLOR_RE as WEBAPPS_COLOR_RE,
  WEB_APP_USER_AGENTS,
} from '../shared/contract.ts';

/** Settings core page id for "Web Apps & Profiles". */
export const WEBAPPS_PAGE = 'webApps';

/** Preset profile swatch colors offered in the profile editor. */
export const PROFILE_COLORS = ['#3b82f6', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6', '#ec4899', '#06b6d4', '#84cc16'] as const;

/** A Web App's icon; absent is `{kind: 'auto'}` (detected from its pages). */
export type WebAppIcon = { kind: 'lucide'; name: string } | { kind: 'image'; data: string };

export interface WebApp {
  id: string;
  name: string;
  url: string;
  profile?: string;
  userAgent?: Exclude<WebAppUserAgent, 'standard'>;
  icon?: WebAppIcon;
  /** false: the tab bar's new-tab menu does not list the app (absent: it does). */
  newTabMenu?: false;
}

/** An app with its fields as the hub stores them: the default user agent,
 * the `auto` icon and being in the new-tab menu are no fields, and a user
 * agent needs a profile. */
export function normalizeWebApp(app: WebApp): WebApp {
  const out: WebApp = { id: app.id, name: app.name, url: app.url };
  if (app.profile) out.profile = app.profile;
  if (app.profile && app.userAgent && app.userAgent !== DEFAULT_WEB_APP_USER_AGENT) out.userAgent = app.userAgent;
  if (app.icon) out.icon = app.icon;
  if (app.newTabMenu === false) out.newTabMenu = false;
  return out;
}

/** The user agent the apps of `profile` have (the first one's; the hub keeps them equal). */
export function profileUserAgent(profile: string | undefined, apps: readonly WebApp[], exceptApp?: string): WebAppUserAgent {
  if (!profile) return DEFAULT_WEB_APP_USER_AGENT;
  const other = apps.find((a) => a.profile === profile && a.id !== exceptApp);
  return other?.userAgent ?? DEFAULT_WEB_APP_USER_AGENT;
}

/** The apps with `app` saved and every other app of its profile given its
 * user agent, so that one profile's session keeps one user agent. */
export function withAppSaved(apps: readonly WebApp[], app: WebApp): WebApp[] {
  const saved = normalizeWebApp(app);
  const agent = saved.userAgent;
  const replaced = apps.some((a) => a.id === saved.id);
  const next = replaced ? apps.map((a) => (a.id === saved.id ? saved : a)) : [...apps, saved];
  if (!saved.profile) return next;
  return next.map((a) => (a.id === saved.id || a.profile !== saved.profile ? a : normalizeWebApp({ ...a, userAgent: agent })));
}

export interface WebProfile {
  id: string;
  name: string;
  color: string;
}

export interface WebAppsDoc {
  version: typeof WEBAPPS_VERSION;
  apps: WebApp[];
  profiles: WebProfile[];
}

export interface WebAppsState extends WebAppsDoc {
  removedProfile?: string;
  removalId?: string;
  digest?: string;
  rev: number;
}

export class WebAppsError extends ApiError {
  constructor(code: string, message: string) {
    super(code, message);
    this.name = 'WebAppsError';
  }
}

const failure = failureOf((code, message) => new WebAppsError(code, message));

interface StoreState {
  apps: WebApp[];
  profiles: WebProfile[];
  digest?: string;
  rev: number;
  loaded: boolean;
  refreshFailed: boolean;
  /** Profile IDs deleted during this session (or rejected as deleted_profile by main). */
  deletedProfiles: Record<string, true>;
}

export const useWebApps = create<StoreState>(() => ({
  apps: [],
  profiles: [],
  rev: 0,
  loaded: false,
  refreshFailed: false,
  deletedProfiles: {},
}));

let catalogEpoch = 0;

function pruneDeletedProfiles(prev: Record<string, true>, profiles: readonly WebProfile[]): Record<string, true> {
  if (!profiles.length) return prev;
  let next: Record<string, true> | undefined;
  for (const p of profiles) {
    if (prev[p.id]) {
      next ??= { ...prev };
      delete next[p.id];
    }
  }
  return next ?? prev;
}

/** The built-in Hub's route of Web Apps & Profiles (desktop-only). */
const WEBAPPS_URL = '/api/web-apps';

// Recreating an identical profile restores the digest, but advances the revision.
function sameCatalog(base: Pick<WebAppsState, 'digest' | 'rev'>) {
  const current = useWebApps.getState();
  return !!base.digest && base.digest === current.digest && base.rev === current.rev;
}

function publishCatalog(next: WebAppsState, removed?: string) {
  const nextProfiles = Array.isArray(next.profiles) ? next.profiles : [];
  useWebApps.setState((s) => ({
    apps: Array.isArray(next.apps) ? next.apps : [],
    profiles: nextProfiles,
    digest: next.digest,
    rev: typeof next.rev === 'number' ? next.rev : 0,
    loaded: true,
    refreshFailed: false,
    deletedProfiles: pruneDeletedProfiles(removed ? { ...s.deletedProfiles, [removed]: true } : s.deletedProfiles, nextProfiles),
  }));
}

function clearCatalog() {
  useWebApps.setState({ apps: [], profiles: [], rev: 0, digest: undefined, loaded: true, refreshFailed: false });
}

const catalog = listReader(
  async (signal) => {
    const r = await fetch(WEBAPPS_URL + '?cleanup=explicit', { cache: 'no-store', signal });
    return r.status === 404 ? null : answer<WebAppsState>(r, failure);
  },
  (data) => (data ? publishCatalog(data) : clearCatalog()),
  () => {
    // Preserve drafts and the last display, but withdraw permission to save.
    if (useWebApps.getState().loaded) useWebApps.setState({ refreshFailed: true, digest: undefined });
  },
);

export function bindCatalogReads(signal: AbortSignal) {
  catalog.bind(signal, () => {
    catalogEpoch++;
    resetAppIcons();
    useWebApps.setState({ loaded: false, digest: undefined });
  });
}

export async function loadWebApps(opts?: { fresh?: boolean }): Promise<boolean> {
  if (!catalog.enabled()) return false;
  if (!hostCaps().webApps) {
    catalogEpoch++;
    catalog.reset();
    resetAppIcons();
    clearCatalog();
    return false;
  }
  followAppIcons();
  return !!(await catalog.load(opts?.fresh).catch(() => undefined));
}

/** Saves the full Web Apps & Profiles document via PUT /api/web-apps and
 * synchronizes the main process's profile partition whitelist immediately. */
export async function saveWebApps(doc: WebAppsDoc, base = useWebApps.getState(), deleteProfile?: string): Promise<WebAppsState> {
  if (!sameCatalog(base)) throw new WebAppsError('web_apps_conflict', t('browser.webApps.conflict'));
  const epoch = catalogEpoch;
  const r = await request(
    WEBAPPS_URL,
    jsonInit('PUT', { ...doc, digest: base.digest, rev: deleteProfile ? base.rev : undefined, deleteProfile }),
  );
  if (r.status === 409) {
    await loadWebApps({ fresh: true });
    throw new WebAppsError('web_apps_conflict', t('browser.webApps.conflict'));
  }
  const next = await answer<WebAppsState>(r, failure);
  if (epoch !== catalogEpoch || (!sameCatalog(base) && !sameCatalog(next))) {
    throw new WebAppsError('web_apps_conflict', t('browser.webApps.conflict'));
  }
  catalogEpoch++;
  catalog.reset();
  publishCatalog(next, deleteProfile);
  const profilesPort = host().profiles;
  if (profilesPort.available) {
    try {
      await profilesPort.syncProfiles();
    } catch {
      // Main process will refresh on next event if sync failed transiently.
    }
  }
  return next;
}

/** A row of openSettings({page: WEBAPPS_PAGE, row}) that selects an app
 * or a profile in Settings › Web Apps & Profiles. */
export const webAppRow = (kind: 'app' | 'profile', id: string) => `${kind}:${id}`;

/** Removes a Web App's launcher at once, with Undo that puts it back where
 * it was (its tabs, sessions and profile are not touched). Resolves false
 * when saving failed (the reason is thrown). */
export async function removeWebApp(app: WebApp): Promise<void> {
  const before = useWebApps.getState();
  const at = before.apps.findIndex((a) => a.id === app.id);
  if (at < 0) return;
  await saveWebApps({ version: WEBAPPS_VERSION, apps: before.apps.filter((a) => a.id !== app.id), profiles: before.profiles });
  undoToast(t('browser.webApps.removed', { name: app.name }), async () => {
    const now = useWebApps.getState();
    if (now.apps.some((a) => a.id === app.id)) return;
    const apps = [...now.apps];
    apps.splice(Math.min(at, apps.length), 0, app);
    await saveWebApps({ version: WEBAPPS_VERSION, apps, profiles: now.profiles });
  });
}

/** Removes several launchers in one save, with one Undo that puts each
 * back where it was. */
export async function removeWebApps(list: readonly WebApp[]): Promise<void> {
  if (list.length === 1) return removeWebApp(list[0]!);
  const before = useWebApps.getState();
  const gone = new Set(list.map((a) => a.id));
  // Each one's place, to put it back there.
  const places = before.apps.flatMap((a, i) => (gone.has(a.id) ? [[i, a] as const] : []));
  if (!places.length) return;
  await saveWebApps({ version: WEBAPPS_VERSION, apps: before.apps.filter((a) => !gone.has(a.id)), profiles: before.profiles });
  undoToast(t('browser.webApps.removedN', { n: places.length }), async () => {
    const now = useWebApps.getState();
    const apps = [...now.apps];
    for (const [at, app] of places) if (!apps.some((a) => a.id === app.id)) apps.splice(Math.min(at, apps.length), 0, app);
    await saveWebApps({ version: WEBAPPS_VERSION, apps, profiles: now.profiles });
  });
}

/** Renames an app (a name validateWebAppName takes). */
export async function renameWebApp(app: WebApp, name: string): Promise<void> {
  const now = useWebApps.getState();
  const currentApp = now.apps.find((a) => a.id === app.id);
  if (!currentApp || currentApp.name !== app.name) throw new WebAppsError('web_apps_conflict', t('browser.webApps.conflict'));
  await saveWebApps({ version: WEBAPPS_VERSION, apps: withAppSaved(now.apps, { ...currentApp, name }), profiles: now.profiles });
}

/** Records that a profile ID was deleted so open tabs using it display
 * "This profile was deleted." immediately. */
export function markProfileDeleted(profileId: string): void {
  if (!profileId) return;
  useWebApps.setState((s) => (s.deletedProfiles[profileId] ? s : { deletedProfiles: { ...s.deletedProfiles, [profileId]: true } }));
}

/** Confirms and clears a browser profile's cookies, storage, and cache. */
export async function confirmAndClearProfileData(
  profileId: string,
  profileName: string,
  opts?: { onFailed?: (msg: string) => void },
): Promise<boolean> {
  const state = useWebApps.getState();
  const epoch = catalogEpoch;
  const ok = await confirmDialog({
    title: t('browser.webApps.clearDataTitle', { profile: profileName }),
    message: t('browser.webApps.clearDataConfirm', { profile: profileName }),
    confirm: t('browser.webApps.clearData'),
    danger: true,
  });
  if (!ok) return false;
  const target = !profileId
    ? ''
    : state.digest && sameCatalog(state) && resolveProfile(profileId)?.name === profileName
      ? { profileId, digest: state.digest, rev: state.rev }
      : undefined;
  const done = epoch === catalogEpoch && target !== undefined && (await host().profiles.clearData(target));
  if (done) {
    useStore.getState().toast(t('browser.webApps.clearDataDone', { profile: profileName }));
    return true;
  }
  const failed = t('browser.webApps.clearDataFailed', { profile: profileName });
  if (opts?.onFailed) opts.onFailed(failed);
  else useStore.getState().toast(failed, undefined, undefined, 'error');
  return false;
}

/** Generates a safe unique identifier for a new Web App or Profile. */
export function makeWebAppId(prefix: string, name: string, existing: readonly string[]): string {
  const taken = new Set(existing);
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  const base = slug && WEBAPPS_ID_RE.test(slug) ? slug : `${prefix}-${Date.now().toString(36)}`;
  if (!taken.has(base)) return base;
  for (let i = 2; i < 10_000; i++) {
    const candidate = `${base.slice(0, 56)}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

/** Validates a Web App or Profile display name (non-empty, <= 64 chars, no control chars). */
export function validateWebAppName(raw: string): string | undefined {
  return webAppName(raw).value;
}

/** Validates a Web App URL (http/https, no embedded credentials, not this hub's own address). */
export function validateWebAppUrl(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const normalized = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  return safeWebUrl(normalized);
}

export function resolveApp(appId: string, apps: readonly WebApp[] = useWebApps.getState().apps): WebApp | undefined {
  return apps.find((a) => a.id === appId);
}

/** Calls fn whenever the web apps change (a page's title is its app's
 * name: PaneViewDef.subscribe); returns an unsubscribe. */
export function onWebAppsChange(fn: () => void): () => void {
  const offApps = useWebApps.subscribe((s, prev) => {
    if (s.apps !== prev.apps) fn();
  });
  // An app's detected icon is its tab's icon too (PaneViewDef.iconFor).
  const offIcons = useAppIcons.subscribe((s, prev) => {
    if (s.icons !== prev.icons) fn();
  });
  return () => {
    offApps();
    offIcons();
  };
}

export function resolveProfile(
  profileId: string | undefined,
  profiles: readonly WebProfile[] = useWebApps.getState().profiles,
): WebProfile | undefined {
  if (!profileId) return undefined;
  return profiles.find((p) => p.id === profileId);
}

/** True when `view` is a Web App tab (`{ plugin: 'browser', kind: 'page', app }`). */
export function isAppView(view: L.PluginView): boolean {
  return isBrowserView(view) && typeof view.app === 'string' && view.app.length > 0;
}

/** Resolves the effective profile ID for a Browser view:
 *  - explicit non-empty `view.profile` -> that profile ID
 *  - explicit empty string `view.profile === ''` -> Default (undefined)
 *  - omitted `view.profile` on an App view -> the App's default profile (or undefined) */
export function effectiveProfileId(view: L.PluginView, apps: readonly WebApp[] = useWebApps.getState().apps): string | undefined {
  if (typeof view.profile === 'string') return view.profile || undefined;
  if (typeof view.app === 'string' && view.app) return resolveApp(view.app, apps)?.profile || undefined;
  return undefined;
}

/** Builds the layout `profile` field when setting an explicit profile on a view.
 *  For an App view whose App has a default profile, choosing Default stores `''`
 *  so the tab stays on Default instead of inheriting the App's default profile. */
export function profileFieldForView(view: L.PluginView, nextProfile: string | undefined, apps?: readonly WebApp[]): string | undefined {
  if (nextProfile) return nextProfile;
  if (typeof view.app === 'string' && view.app && resolveApp(view.app, apps)?.profile) return '';
  return undefined;
}

/** React hook returning the tab-bar color indicator for a Browser view's profile
 *  (undefined for Default or unknown/deleted profiles). */
export function useBrowserTabIndicator(_m: string, view: L.PluginView): { color: string; title?: string } | undefined {
  const apps = useWebApps((s) => s.apps);
  const profiles = useWebApps((s) => s.profiles);
  if (!hostCaps().webApps) return undefined;
  const pid = effectiveProfileId(view, apps);
  const profile = resolveProfile(pid, profiles);
  return profile ? { color: profile.color, title: profile.name } : undefined;
}

/** Opens a Web App in its default profile (or `profileOverride` when provided).
 *  If a tab matching the same App + same effective profile is already open,
 *  focuses it instead of opening a duplicate. Layout stores IDs only (never URL
 *  or title). */
export async function openWebApp(app: WebApp, profileOverride?: string | null, machine?: string): Promise<string | undefined> {
  const apps = useWebApps.getState().apps;
  const targetProfile = profileOverride === undefined ? app.profile || undefined : profileOverride || undefined;
  const currentM = machine ?? current()?.m ?? useStore.getState().machineId ?? useStore.getState().order[0];
  const machines = useTerms.getState().machines;

  // Prefer checking the active machine first, then any other loaded machine.
  const searchOrder = [...(currentM && machines[currentM] ? [currentM] : []), ...Object.keys(machines).filter((id) => id !== currentM)];

  for (const m of searchOrder) {
    const layout = machines[m]?.layout;
    if (!layout) continue;
    for (const ws of layout.workspaces) {
      for (const entry of L.pluginViews(ws, BROWSER_PLUGIN, BROWSER_VIEW)) {
        if (entry.view.app === app.id && effectiveProfileId(entry.view, apps) === targetProfile) {
          actions.focusPane(m, entry.key);
          return entry.key;
        }
      }
    }
  }

  if (!currentM) return undefined;
  const fields: { plugin: string; kind: string } & Record<string, unknown> = { plugin: BROWSER_PLUGIN, kind: BROWSER_VIEW, app: app.id };
  if (targetProfile) fields.profile = targetProfile;
  else if (app.profile) fields.profile = '';
  return actions.openView(currentM, fields, { tab: true });
}

export interface OpenProfileTab {
  m: string;
  pane: string;
  view: L.PluginView;
  title: string;
}

/** Finds all currently open Browser tabs across loaded layouts whose effective
 *  profile is `profileId`. */
export function findOpenTabsForProfile(profileId: string): OpenProfileTab[] {
  const { apps } = useWebApps.getState();
  const nav = useFrames.getState().nav;
  const machines = useTerms.getState().machines;
  const out: OpenProfileTab[] = [];
  for (const [m, mt] of Object.entries(machines)) {
    const layout = mt.layout;
    if (!layout) continue;
    for (const ws of layout.workspaces) {
      for (const entry of L.pluginViews(ws, BROWSER_PLUGIN, BROWSER_VIEW)) {
        if (effectiveProfileId(entry.view, apps) !== profileId) continue;
        const app = typeof entry.view.app === 'string' ? resolveApp(entry.view.app, apps) : undefined;
        const liveTitle = nav[frameKey(m, entry.view.id)]?.title;
        const title =
          app?.name ??
          (typeof entry.view.title === 'string' && entry.view.title
            ? entry.view.title
            : liveTitle || (typeof entry.view.url === 'string' && entry.view.url ? entry.view.url : t('browser.title')));
        out.push({ m, pane: entry.key, view: entry.view, title });
      }
    }
  }
  return out;
}

// Pin inherited views before reassigning their app. A replacement profile
// can arrive while the shell synchronizes the new catalog.
export async function deleteProfileWithFlow(profileId: string): Promise<boolean> {
  const state = useWebApps.getState();
  const profile = state.profiles.find((p) => p.id === profileId);
  if (!profile) return false;

  const affectedApps = state.apps.filter((a) => a.profile === profileId);
  const epoch = catalogEpoch;
  const affectedTabs = findOpenTabsForProfile(profileId).map((tab) => ({ ...tab, target: captureView(tab.m, tab.pane) }));

  const lines: string[] = [t('browser.webApps.deleteProfileBase')];
  if (affectedApps.length > 0) {
    lines.push(t('browser.webApps.deleteProfileApps', { apps: affectedApps.map((a) => a.name).join(', ') }));
  }
  if (affectedTabs.length > 0) {
    const names = affectedTabs.slice(0, 6).map((x) => x.title);
    const label = affectedTabs.length > 6 ? `${names.join(', ')}…` : names.join(', ');
    lines.push(t('browser.webApps.deleteProfileTabs', { n: affectedTabs.length, tabs: label }));
  }

  const confirmed = await confirmDialog({
    title: t('browser.webApps.deleteProfileTitle', { name: profile.name }),
    message: lines.join('\n\n'),
    confirm: t('browser.webApps.deleteProfileConfirm'),
    danger: true,
  });
  if (!confirmed) return false;
  // The catalog digest says nothing about tabs created or reused while the
  // dialog was open. Check the entire affected set before pinning any view.
  if (
    epoch !== catalogEpoch ||
    !sameCatalog(state) ||
    affectedTabs.length !== findOpenTabsForProfile(profileId).length ||
    !affectedTabs.every((tab) => tab.target.current())
  )
    throw new WebAppsError('web_apps_conflict', t('browser.webApps.conflict'));

  // Inherited tabs need to show the deleted profile instead of opening Default.
  for (const tab of affectedTabs) {
    if (tab.view.profile === undefined) {
      terms.mutate(tab.m, (l) => L.setViewFields(l, tab.pane, { profile: profileId }));
    }
  }

  const nextApps = state.apps.map((a) => (a.profile === profileId ? normalizeWebApp({ ...a, profile: undefined }) : a));
  const nextProfiles = state.profiles.filter((p) => p.id !== profileId);
  const saved = await saveWebApps({ version: WEBAPPS_VERSION, apps: nextApps, profiles: nextProfiles }, state, profileId);

  const profilesPort = host().profiles;
  if (profilesPort.canDeletePartition && saved.removedProfile === profileId && saved.removalId && sameCatalog(saved)) {
    try {
      await profilesPort.deletePartition(profileId, saved.removalId);
    } catch {
      // Retain site data if the committed removal cannot be verified.
    }
  }
  return true;
}

/** Resets Web Apps state (tests). */
export function resetWebApps(): void {
  catalogEpoch++;
  catalog.reset();
  resetAppIcons();
  useWebApps.setState({ apps: [], profiles: [], rev: 0, digest: undefined, loaded: false, refreshFailed: false, deletedProfiles: {} });
}
