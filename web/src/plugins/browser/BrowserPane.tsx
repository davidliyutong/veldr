// The browser pane ({view: {plugin: 'browser', kind: 'page', ...}}):
//   - Dev page: { plugin: 'browser', kind: 'page', id, url, m?, port?, profile? }
//   - Web App:  { plugin: 'browser', kind: 'page', id, app, profile? }
//     (App tabs NEVER persist `url` or `title` into the layout.)
//
// Blank tabs show a calm prompt and focus the address bar (no eager port scan).
// The Ports menu lazily probes `GET /listening?probe=1` only when opened,
// putting http(s) ports first, collapsing other ports, and offering
// "Manage forwards…" in its footer. The toolbar uses CSS container queries to
// collapse the machine:port chip and external-open button into "⋯" when narrow.

import { useCallback, useEffect, useRef, useState, type ComponentType, type RefObject } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  MoreHorizontal,
  Network,
  RotateCw,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import { useStore } from '../../state/store';
import { terms } from '../../state/terms';
import * as L from '../../term/layout';
import { t } from '../../i18n';
import { host, hostCaps } from '../../host';
import { CollabLinkService, useService } from '../platform';
import { useDismiss } from '../../components/useDismiss';
import { Badge } from '../../ui/Badge';
import { copyWithFeedback } from '../../ui/toast';
import { isLoopbackName, safeWebUrl } from '../../lib/webUrl';
import type { PaneViewProps } from '../api';
import {
  attachForward,
  browserApi,
  BrowserError,
  errorText,
  forwardedSrc,
  grantForward,
  hostPort,
  isRemote,
  loopbackSrc,
  pageView,
  parseAddress,
  type ListeningPort,
} from './api';
import {
  clearPage,
  forwardKey,
  frameKey,
  nativeViewId,
  openDevTools,
  registerAddressFocus,
  reloadPage,
  showPage,
  stepPage,
  stopPage,
  useFrames,
  type LoadFailure,
} from './frames';
import { BrowserSlot } from './BrowserLayer';
import {
  confirmAndClearProfileData,
  effectiveProfileId,
  isAppView,
  profileFieldForView,
  resolveApp,
  resolveProfile,
  useWebApps,
  WEBAPPS_PAGE,
  type WebProfile,
} from './webApps';
import { FORWARDS_PANEL } from './view';
import { ClientCode } from '../../lib/api';

type Status =
  | { s: 'start' }
  | { s: 'loading' }
  | { s: 'ready' }
  /** own: the app's own address, which a pane does not show. */
  | { s: 'refused'; own?: boolean }
  /** A machine's port that is not forwarded and that the user did not ask
   * for in this page: the pane asks before it makes the forward. */
  | { s: 'ask' }
  /** A machine's forward was explicitly stopped: show Re-forward button. */
  | { s: 'stopped' }
  /** Unknown Web App ID not defined on this host. */
  | { s: 'unknownApp'; appId: string }
  /** Profile was deleted and its session partition removed. */
  | { s: 'deletedProfile'; profileId: string }
  /** Profile ID not found in local definitions. */
  | { s: 'unknownProfile'; profileId: string }
  | { s: 'error'; code: string; text: string };

/** The code of the failure of a view that names another machine than its
 * layout's; nothing is retried for it. */
const OTHER_MACHINE = 'other_machine';

/** Fields of a dev page view that say where its page is. */
type DevFields = { url?: string; m?: string; port?: number; title?: string; profile?: string; app?: string };

const outside = (url: string) => void window.open(url, '_blank', 'noopener,noreferrer');

export function BrowserPane({ m, pane, view, shown }: PaneViewProps) {
  const appId = typeof view.app === 'string' && view.app ? view.app : undefined;
  const appTab = isAppView(view);
  const viewUrl = typeof view.url === 'string' ? view.url : '';
  const vm = appTab ? undefined : typeof view.m === 'string' ? view.m : undefined;
  const port = appTab ? undefined : typeof view.port === 'number' ? view.port : undefined;
  const k = frameKey(m, view.id);

  const label = useStore((s) => s.machines[vm ?? m]?.label ?? vm ?? m);
  const page = useFrames((s) => s.pages[k]);
  const nav = useFrames((s) => s.nav[k]);
  const retries = useFrames((s) => s.retries[k] ?? 0);
  const viewError = useFrames((s) => s.viewErrors[k]);
  const profileViewError = viewError === 'deleted_profile' || viewError === 'unknown_profile' ? viewError : undefined;
  const stoppedForward = useFrames((s) => (vm && port !== undefined ? !!s.stoppedForwards[forwardKey(vm, port)] : false));

  const apps = useWebApps((s) => s.apps);
  const profiles = useWebApps((s) => s.profiles);
  const webAppsLoaded = useWebApps((s) => s.loaded);
  const deletedProfiles = useWebApps((s) => s.deletedProfiles);

  const caps = hostCaps();
  const appDef = appId ? resolveApp(appId, apps) : undefined;
  const profileId = effectiveProfileId(view, apps);
  const profileDef = resolveProfile(profileId, profiles);
  const url = appTab ? (appDef?.url ?? '') : viewUrl;

  const [status, setStatus] = useState<Status>(() =>
    url ? (useFrames.getState().pages[k] ? { s: 'ready' } : { s: 'loading' }) : { s: 'start' },
  );
  const [attempt, setAttempt] = useState(0);
  const [note, setNote] = useState('');

  const setDevFields = useCallback(
    (f: DevFields) => terms.mutate(m, (l) => L.setViewFields(l, pane, { ...f, m: f.m, port: f.port })),
    [m, pane],
  );

  // Resolves App/profile state, obtains any required port forward, then loads the page.
  useEffect(() => {
    let dead = false;
    const fail = (s: Status) => {
      clearPage(k);
      setStatus(s);
    };

    // 1. Wait for Web Apps catalog before deciding unknown App/profile.
    if (caps.webApps && (appTab || profileId) && !webAppsLoaded) {
      setStatus({ s: 'loading' });
      return;
    }

    // 2. Deleted or unknown profile IDs.
    if (caps.webApps && profileId) {
      if ((!profileDef && deletedProfiles[profileId]) || profileViewError === 'deleted_profile') {
        return fail({ s: 'deletedProfile', profileId });
      }
      if (!profileDef || profileViewError === 'unknown_profile') {
        return fail({ s: 'unknownProfile', profileId });
      }
    }

    // 3. Unknown App ID.
    if (appTab && !appDef) {
      return fail({ s: 'unknownApp', appId: appId! });
    }

    if (!url) return fail({ s: 'start' });

    // A view with a machine's port names that machine's own loopback.
    const p = parseAddress(url, !!(vm && port));
    if (p.kind !== 'page') return fail({ s: 'refused', own: p.kind === 'refused' && p.own });

    const cur = useFrames.getState();
    const curPage = cur.pages[k];
    const effectiveProfile = caps.webApps ? profileId : undefined;
    // The frame already shows this address in the same profile (pane returned or
    // native view's own navigation moved the dev view): keep live session.
    const sameSession = !!curPage && curPage.profile === effectiveProfile && !!curPage.isApp === appTab;
    const shown = sameSession && (appTab || cur.nav[k]?.url === url || curPage.url === url);

    const load = (src: string, forward?: { m: string; port: number; local: number }) => {
      if (shown) return setStatus((prev) => (prev.s === 'ready' ? prev : { s: 'ready' }));
      // When switching profiles on a live page, reload the currently viewed URL
      // in the target session rather than jumping back to the initial App URL.
      const liveNavUrl = cur.nav[k]?.url;
      let targetUrl = url;
      let targetSrc = src;
      if (curPage && curPage.profile !== effectiveProfile && liveNavUrl) {
        if (forward) {
          const mapped = forwardedSrc(liveNavUrl, forward.local);
          if (mapped) {
            targetUrl = liveNavUrl;
            targetSrc = mapped;
          }
        } else {
          const parsedLive = parseAddress(liveNavUrl, false);
          if (parsedLive.kind === 'page') {
            targetUrl = parsedLive.url;
            targetSrc = parsedLive.loopback ? (loopbackSrc(parsedLive.url) ?? parsedLive.url) : parsedLive.url;
          }
        }
      }
      showPage(k, {
        src: targetSrc,
        url: targetUrl,
        forward,
        profile: effectiveProfile,
        isApp: appTab,
        ...(appTab && appId ? { app: appId } : {}),
      });
      setStatus({ s: 'ready' });
    };

    if (vm && port) {
      if (vm !== m) return fail({ s: 'error', code: OTHER_MACHINE, text: t('browser.error.other_machine') });
      if (!shown) setStatus({ s: 'loading' });
      attachForward(vm, port).then(
        (f) => {
          if (dead) return;
          if (!f) return fail(stoppedForward ? { s: 'stopped' } : { s: 'ask' });
          load(forwardedSrc(url, f.local)!, { m: vm, port, local: f.local });
        },
        (e) => {
          if (dead) return;
          const code = e instanceof BrowserError ? e.code : ClientCode.Network;
          fail({ s: 'error', code, text: errorText(e, label, port) });
        },
      );
    } else if (p.loopback) {
      load(loopbackSrc(url) ?? p.url);
    } else {
      load(p.url);
    }
    return () => {
      dead = true;
    };
  }, [
    m,
    k,
    url,
    vm,
    port,
    label,
    attempt,
    retries,
    appTab,
    appId,
    appDef,
    profileId,
    profileDef,
    webAppsLoaded,
    deletedProfiles,
    profileViewError,
    stoppedForward,
    caps.webApps,
  ]);

  // Native browser view navigation: sync URL & title to layout for DEV PAGES ONLY.
  // App tabs store IDs only and NEVER persist URL or title into the layout!
  const latest = useRef({ url, appTab, viewTitle: view.title });
  latest.current = { url, appTab, viewTitle: view.title };
  useEffect(() => {
    if (appTab || !nav?.url) return;
    const timer = setTimeout(() => {
      const cur = latest.current;
      if (cur.appTab) return;
      const title = nav.title && nav.title !== (cur.viewTitle ?? undefined) ? nav.title : undefined;
      if (nav.url === cur.url && !title) return;
      const f = nav.url === cur.url ? {} : nav.away ? { url: nav.url, m: undefined, port: undefined } : { url: nav.url };
      terms.mutate(m, (l) => L.setViewFields(l, pane, { ...f, ...(title ? { title } : {}) }));
    }, 400);
    return () => clearTimeout(timer);
  }, [appTab, m, pane, nav?.url, nav?.title, nav?.away]);

  /** Navigates to what was typed (or chosen in Ports). */
  const go = useCallback(
    (input: string) => {
      setNote('');
      const p = parseAddress(input, isRemote(m));
      if (p.kind === 'empty') return;
      if (p.kind === 'refused') return setNote(t(p.own ? 'browser.refusedOwn' : 'browser.refused'));
      const f = pageView(m, input)!;
      if (f.m && f.port) grantForward(f.m, f.port);
      if (appTab) {
        // Navigate inside the live App tab without writing URL/title to layout.
        const effectiveProfile = caps.webApps ? profileId : undefined;
        const src = p.loopback ? (loopbackSrc(f.url) ?? f.url) : f.url;
        showPage(k, { src, url: f.url, profile: effectiveProfile, isApp: true, ...(appId ? { app: appId } : {}) });
        return;
      }
      const same = f.url === url && f.m === vm && f.port === port;
      if (same) return reloadPage(k);
      setDevFields({ ...f, title: undefined });
    },
    [m, k, url, vm, port, appTab, profileId, caps.webApps, setDevFields],
  );

  /** Switches this tab's identity profile and reloads the current URL in the target session. */
  const selectProfile = useCallback(
    (nextProfileId: string | undefined) => {
      const nextField = profileFieldForView(view, nextProfileId, apps);
      // App tabs: touch ONLY `profile` (never `url` or `title`).
      terms.mutate(m, (l) => L.setViewFields(l, pane, { profile: nextField }));
    },
    [m, pane, view, apps],
  );

  /** Recovery action for unknown App / unknown profile / deleted profile placeholders. */
  const openWithDefaultProfile = useCallback(() => {
    if (status.s === 'unknownApp') {
      // Unknown App ID has no known URL: reset to a clean Default-profile tab.
      terms.mutate(m, (l) => L.setViewFields(l, pane, { app: undefined, profile: undefined, url: '' }));
      return;
    }
    selectProfile(undefined);
  }, [m, pane, status.s, selectProfile]);

  const back = (step: -1 | 1) => {
    stepPage(k, step);
  };

  const local = page?.forward?.local;
  const forwarded = !!vm && port !== undefined;
  const loadedSrc = page?.src;
  const realUrl = loadedSrc;
  const displayUrl = nav?.url || url;

  return (
    <div className="browser-pane">
      <Toolbar
        m={m}
        k={k}
        url={displayUrl}
        label={label}
        vm={vm}
        port={port}
        local={local}
        canBack={!!nav?.back}
        canForward={!!nav?.forward}
        loading={!!nav?.loading}
        empty={!appTab && !url}
        hasPage={!!page}
        profiles={profiles}
        activeProfile={profileDef}
        activeProfileId={profileId}
        onSelectProfile={selectProfile}
        onGo={go}
        onStep={back}
        onReload={() => reloadPage(k)}
        onStop={() => stopPage(k)}
        onOpenOutside={realUrl ? () => outside(realUrl) : undefined}
        onDevTools={page ? () => void openDevTools(k) : undefined}
        onClearData={
          host().profiles.canClearData && !useStore.getState().viewOnly
            ? () => {
                void confirmAndClearProfileData(profileId ?? '', profileDef?.name ?? t('browser.profile.default')).then((cleared) => {
                  if (cleared) reloadPage(k);
                });
              }
            : undefined
        }
      />
      {forwarded && local !== undefined && local !== port && (
        <div className="browser-note muted">{t('browser.portNotice', { local, port: port! })}</div>
      )}
      {note ? <div className="browser-note browser-error">{note}</div> : nav?.error && <LoadFailed failure={nav.error} />}
      <BrowserSlot m={m} id={view.id} shown={shown}>
        <Body
          label={label}
          port={port}
          vm={vm}
          status={status}
          onRetry={() => setAttempt((a) => a + 1)}
          onForward={() => {
            if (!vm || !port || vm !== m) return;
            grantForward(vm, port);
            setAttempt((a) => a + 1);
          }}
          onOpenDefaultProfile={openWithDefaultProfile}
        />
      </BrowserSlot>
    </div>
  );
}

function Body({
  label,
  vm,
  port,
  status,
  onRetry,
  onForward,
  onOpenDefaultProfile,
}: {
  label: string;
  vm?: string;
  port?: number;
  status: Status;
  onRetry(): void;
  onForward(): void;
  onOpenDefaultProfile(): void;
}) {
  if (status.s === 'ready') return null;
  if (status.s === 'start') {
    return (
      <div className="browser-cover" data-testid="browser-blank">
        <div className="browser-start muted">{t('browser.blankHint')}</div>
      </div>
    );
  }
  if (status.s === 'loading')
    return (
      <div className="browser-cover muted">{vm && port ? t('browser.starting', { machine: label, port }) : t('browser.portsLoading')}</div>
    );
  if (status.s === 'refused') return <div className="browser-cover muted">{t(status.own ? 'browser.refusedOwn' : 'browser.refused')}</div>;
  if (status.s === 'ask')
    return (
      <div className="browser-cover" data-testid="browser-ask">
        <div className="browser-start">
          <div className="muted">{t('browser.ask', { machine: label, port: port ?? 0 })}</div>
          <button className="primary" onClick={onForward}>
            {t('browser.askForward')}
          </button>
        </div>
      </div>
    );
  if (status.s === 'stopped')
    return (
      <div className="browser-cover" data-testid="browser-stopped">
        <div className="browser-start">
          <div className="muted">{t('browser.stopped', { machine: label, port: port ?? 0 })}</div>
          <button className="primary" data-testid="browser-reforward" onClick={onForward}>
            {t('browser.reforward')}
          </button>
        </div>
      </div>
    );
  if (status.s === 'unknownApp')
    return (
      <div className="browser-cover" data-testid="browser-unknown-app">
        <div className="browser-start">
          <div className="muted">{t('browser.webApps.unknownApp', { id: status.appId })}</div>
          <button className="primary" data-testid="browser-open-default-profile" onClick={onOpenDefaultProfile}>
            {t('browser.profile.openDefault')}
          </button>
        </div>
      </div>
    );
  if (status.s === 'deletedProfile')
    return (
      <div className="browser-cover" data-testid="browser-deleted-profile">
        <div className="browser-start">
          <div>{t('browser.profile.deleted')}</div>
          <div className="muted">{t('browser.profile.deletedDesc')}</div>
          <button className="primary" data-testid="browser-open-default-profile" onClick={onOpenDefaultProfile}>
            {t('browser.profile.openDefault')}
          </button>
        </div>
      </div>
    );
  if (status.s === 'unknownProfile')
    return (
      <div className="browser-cover" data-testid="browser-unknown-profile">
        <div className="browser-start">
          <div className="muted">{t('browser.profile.unknown', { id: status.profileId })}</div>
          <button className="primary" data-testid="browser-open-default-profile" onClick={onOpenDefaultProfile}>
            {t('browser.profile.openDefault')}
          </button>
        </div>
      </div>
    );
  return (
    <div className="browser-cover">
      <div className="browser-start">
        <div className="browser-failure">{status.text}</div>
        {status.code !== OTHER_MACHINE && <button onClick={onRetry}>{t('browser.retry')}</button>}
        {/* Where the failure is fixed: the forwards to stop, the machine to reconnect. */}
        {status.code === 'too_many' && (
          <button data-testid="browser-open-forwards" onClick={() => useStore.getState().setPanel(FORWARDS_PANEL)}>
            {t('browser.openForwards')}
          </button>
        )}
        {status.code === 'offline' && vm && (
          <button data-testid="browser-machine-settings" onClick={() => useStore.getState().openSettings({ machine: vm })}>
            {t('browser.machineSettings')}
          </button>
        )}
      </div>
    </div>
  );
}

/** DNS errors of Chromium (net/base/net_error_list.h): the name did not
 * resolve (-105, -137), and the resolver's own (-800 to -899). */
const nameError = (code?: number) => code === -105 || code === -137 || (code !== undefined && code <= -800 && code > -900);

function LoadFailed({ failure }: { failure: LoadFailure }) {
  const url = failure.url ? safeWebUrl(failure.url) : undefined;
  let host = '';
  try {
    host = url ? new URL(url).hostname : '';
  } catch {
    /* no address */
  }
  const unresolved = nameError(failure.code) && !!host;
  return (
    <div className="browser-note browser-error browser-failed" role="alert">
      <span className="ellipsis">{unresolved ? t('browser.notResolved', { host }) : t('browser.loadFailed', { error: failure.text })}</span>
      {unresolved && url && !isLoopbackName(host) && (
        <button className="sm" title={url} onClick={() => outside(url)}>
          {t('browser.openSystem')}
        </button>
      )}
    </div>
  );
}

function Toolbar(props: {
  m: string;
  k: string;
  url: string;
  label: string;
  vm?: string;
  port?: number;
  local?: number;
  canBack: boolean;
  canForward: boolean;
  loading: boolean;
  empty: boolean;
  hasPage: boolean;
  profiles: readonly WebProfile[];
  activeProfile?: WebProfile;
  activeProfileId?: string;
  onSelectProfile(profileId: string | undefined): void;
  onGo(input: string): void;
  onStep(step: -1 | 1): void;
  onReload(): void;
  onStop(): void;
  onOpenOutside?: () => void;
  onDevTools?: () => void;
  onClearData?: () => void;
}) {
  const { url, vm, port, local, k, empty } = props;
  const [draft, setDraft] = useState(url);
  useEffect(() => setDraft(url), [url]);

  const [portsOpen, setPortsOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);

  const addressRef = useRef<HTMLInputElement>(null);
  const portsBtnRef = useRef<HTMLButtonElement>(null);
  const profileBtnRef = useRef<HTMLButtonElement>(null);
  const moreBtnRef = useRef<HTMLButtonElement>(null);

  // Register address bar focus handler for `browser.focusAddress` (Cmd/Ctrl+L).
  useEffect(() => {
    return registerAddressFocus(k, () => {
      const el = addressRef.current;
      if (!el) return;
      el.focus();
      el.select();
    });
  }, [k]);

  // Opening a blank tab focuses the address bar immediately.
  useEffect(() => {
    if (empty) {
      addressRef.current?.focus();
    }
  }, [empty]);

  const caps = hostCaps();
  const collab = useService(CollabLinkService);
  const TakeoverButton = (collab as { BrowserTakeoverButton?: ComponentType<{ viewId: string }> } | null)?.BrowserTakeoverButton;
  const chip = vm && port !== undefined;
  const chipText =
    chip && local !== undefined && local !== port
      ? t('browser.chipLocal', { machine: props.label, port, local })
      : chip
        ? t('browser.chip', { machine: props.label, port })
        : '';
  const activeProfileName = props.activeProfile?.name ?? t('browser.profile.default');

  return (
    <div className="browser-bar toolbar">
      <button
        className="icon"
        title={t('browser.back')}
        aria-label={t('browser.back')}
        disabled={!props.canBack}
        onClick={() => props.onStep(-1)}
      >
        <ArrowLeft />
      </button>
      <button
        className="icon"
        title={t('browser.forward')}
        aria-label={t('browser.forward')}
        disabled={!props.canForward}
        onClick={() => props.onStep(1)}
      >
        <ArrowRight />
      </button>
      {props.loading ? (
        <button className="icon" title={t('browser.stopLoading')} aria-label={t('browser.stopLoading')} onClick={props.onStop}>
          <X />
        </button>
      ) : (
        <button className="icon" title={t('browser.reload')} aria-label={t('browser.reload')} onClick={props.onReload}>
          <RotateCw />
        </button>
      )}
      {caps.webApps && (
        <button
          ref={profileBtnRef}
          className={`browser-profile-btn ${profileOpen ? 'on' : ''}`}
          title={t('browser.profile.selector', { name: activeProfileName })}
          aria-label={t('browser.profile.selector', { name: activeProfileName })}
          aria-expanded={profileOpen}
          data-testid="browser-profile-btn"
          onClick={() => {
            setPortsOpen(false);
            setMoreOpen(false);
            setProfileOpen((v) => !v);
          }}
        >
          <span
            className={`browser-profile-dot ${props.activeProfile ? '' : 'is-default'}`}
            style={props.activeProfile ? { backgroundColor: props.activeProfile.color } : undefined}
            aria-hidden
          />
          <span className="browser-profile-name ellipsis">{activeProfileName}</span>
        </button>
      )}
      {chip && (
        <Badge
          className="browser-chip"
          title={local !== undefined && local !== port ? t('browser.portNotice', { local, port }) : undefined}
          data-testid="browser-chip"
        >
          <span className="ellipsis">{chipText}</span>
        </Badge>
      )}
      <input
        ref={addressRef}
        className="browser-address"
        value={draft}
        placeholder={t('browser.addressPlaceholder')}
        aria-label={t('browser.address')}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        data-autofocus={empty ? '' : undefined}
        onChange={(e) => setDraft(e.target.value)}
        onFocus={(e) => e.target.select()}
        onKeyDown={(e) => {
          if (e.key === 'Enter') props.onGo(draft);
          else if (e.key === 'Escape') setDraft(url);
        }}
      />
      {TakeoverButton && <TakeoverButton viewId={nativeViewId(props.k)} />}
      <button
        ref={portsBtnRef}
        className={`icon ${portsOpen ? 'on' : ''}`}
        title={t('browser.ports')}
        aria-label={t('browser.ports')}
        aria-expanded={portsOpen}
        onClick={() => {
          setProfileOpen(false);
          setMoreOpen(false);
          setPortsOpen((v) => !v);
        }}
      >
        <Network />
      </button>
      <button
        className="icon browser-outside-btn"
        title={t('browser.openOutside')}
        aria-label={t('browser.openOutside')}
        disabled={!props.onOpenOutside}
        onClick={props.onOpenOutside}
      >
        <ExternalLink />
      </button>
      <button
        ref={moreBtnRef}
        className={`icon browser-more-btn always ${moreOpen ? 'on' : ''}`}
        title={t('browser.more')}
        aria-label={t('browser.more')}
        aria-expanded={moreOpen}
        data-testid="browser-more"
        onClick={() => {
          setPortsOpen(false);
          setProfileOpen(false);
          setMoreOpen((v) => !v);
        }}
      >
        <MoreHorizontal />
      </button>
      {profileOpen && (
        <ProfilePopover
          owner={profileBtnRef}
          profiles={props.profiles}
          activeProfileId={props.activeProfileId}
          close={() => setProfileOpen(false)}
          onSelect={(pid) => {
            setProfileOpen(false);
            props.onSelectProfile(pid);
          }}
        />
      )}
      {portsOpen && (
        <PortsPopover
          m={props.m}
          owner={portsBtnRef}
          close={() => setPortsOpen(false)}
          onOpen={(p) => {
            setPortsOpen(false);
            props.onGo(String(p));
          }}
        />
      )}
      {moreOpen && (
        <MorePopover
          owner={moreBtnRef}
          chipText={chipText}
          url={props.url}
          onOpenOutside={props.onOpenOutside}
          onDevTools={props.onDevTools}
          onClearData={props.onClearData}
          close={() => setMoreOpen(false)}
        />
      )}
    </div>
  );
}

/** Profile selector popover (`data-float` so native views hide while open). */
function ProfilePopover({
  owner,
  profiles,
  activeProfileId,
  close,
  onSelect,
}: {
  owner: RefObject<HTMLElement | null>;
  profiles: readonly WebProfile[];
  activeProfileId?: string;
  close(): void;
  onSelect(profileId: string | undefined): void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useDismiss(true, ref, close, owner);
  return (
    <div
      className="browser-popover browser-profile-menu"
      ref={ref}
      role="menu"
      aria-label={t('browser.webApps.profilesHeading')}
      data-float=""
    >
      <button
        className={`browser-menu-item ${!activeProfileId ? 'active' : ''}`}
        role="menuitemradio"
        aria-checked={!activeProfileId}
        onClick={() => onSelect(undefined)}
      >
        <span className="browser-profile-dot is-default" aria-hidden />
        <span className="ellipsis">{t('browser.profile.default')}</span>
        {!activeProfileId && <Check className="browser-menu-check" />}
      </button>
      {profiles.map((p) => {
        const selected = activeProfileId === p.id;
        return (
          <button
            key={p.id}
            className={`browser-menu-item ${selected ? 'active' : ''}`}
            role="menuitemradio"
            aria-checked={selected}
            onClick={() => onSelect(p.id)}
          >
            <span className="browser-profile-dot" style={{ backgroundColor: p.color }} aria-hidden />
            <span className="ellipsis">{p.name}</span>
            {selected && <Check className="browser-menu-check" />}
          </button>
        );
      })}
      <div className="browser-popover-foot">
        <button
          className="browser-menu-item"
          role="menuitem"
          onClick={() => {
            close();
            useStore.getState().openSettings({ page: WEBAPPS_PAGE });
          }}
        >
          <span>{t('browser.profile.manage')}</span>
        </button>
      </div>
    </div>
  );
}

/** Overflow "⋯" menu: collapsed machine:port badge, Copy Address, Open
 * outside, and Developer Tools. */
function MorePopover({
  owner,
  chipText,
  url,
  onOpenOutside,
  onDevTools,
  onClearData,
  close,
}: {
  owner: RefObject<HTMLElement | null>;
  chipText: string;
  /** The address shown, which Copy Address copies. */
  url: string;
  onOpenOutside?: () => void;
  onDevTools?: () => void;
  onClearData?: () => void;
  close(): void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useDismiss(true, ref, close, owner);
  return (
    <div className="browser-popover browser-more-menu" ref={ref} role="menu" aria-label={t('browser.more')} data-float="">
      {chipText && <div className="browser-more-chip muted">{chipText}</div>}
      <button
        className="browser-menu-item"
        role="menuitem"
        data-testid="browser-copy-address"
        disabled={!url}
        onClick={() => {
          close();
          void copyWithFeedback(url);
        }}
      >
        <Copy />
        <span>{t('browser.copyAddress')}</span>
      </button>
      <button
        className="browser-menu-item"
        role="menuitem"
        disabled={!onOpenOutside}
        onClick={() => {
          close();
          onOpenOutside?.();
        }}
      >
        <ExternalLink />
        <span>{t('browser.openOutside')}</span>
      </button>
      <button
        className="browser-menu-item"
        role="menuitem"
        data-testid="browser-devtools"
        disabled={!onDevTools}
        onClick={() => {
          close();
          onDevTools?.();
        }}
      >
        <Terminal />
        <span>{t('browser.devtools')}</span>
      </button>
      {onClearData && (
        <button
          className="browser-menu-item"
          role="menuitem"
          data-testid="browser-clear-data"
          onClick={() => {
            close();
            onClearData();
          }}
        >
          <Trash2 />
          <span>{t('browser.webApps.clearData')}</span>
        </button>
      )}
    </div>
  );
}

/** A line of a list of ports that holds no row: loading, failed, empty. */
const PortsNote = ({ text }: { text: string }) => <div className="browser-ports-note">{text}</div>;

const isHttpPort = (p: ListeningPort) => p.protocol === 'http' || p.protocol === 'https';

/** Ports popover (`data-float`): lazily probes `GET /listening?probe=1` only
 * when opened, lists http(s) ports first, collapses other ports, and shows
 * only "Manage forwards…" in the footer. */
function PortsPopover({
  m,
  owner,
  close,
  onOpen,
}: {
  m: string;
  owner: RefObject<HTMLElement | null>;
  close(): void;
  onOpen(port: number): void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useDismiss(true, ref, close, owner);
  const label = useStore((s) => s.machines[m]?.label ?? m);
  const [ports, setPorts] = useState<ListeningPort[] | 'loading' | 'failed'>('loading');
  const [otherOpen, setOtherOpen] = useState(false);

  useEffect(() => {
    const ac = new AbortController();
    setPorts('loading');
    const mine = (p: ListeningPort) => !isRemote(m) && parseAddress(String(p.port)).kind !== 'page';
    browserApi.listening(m, ac.signal, true).then(
      (list) => !ac.signal.aborted && setPorts(list.filter((x) => !mine(x))),
      () => !ac.signal.aborted && setPorts('failed'),
    );
    return () => {
      ac.abort();
    };
  }, [m]);

  const httpPorts = Array.isArray(ports) ? ports.filter(isHttpPort) : [];
  const otherPorts = Array.isArray(ports) ? ports.filter((p) => !isHttpPort(p)) : [];

  const renderPortRow = (p: ListeningPort) => (
    <button key={p.port} className="browser-port" title={t('browser.portsOpen', { port: p.port })} onClick={() => onOpen(p.port)}>
      <span className="browser-port-n">{p.port}</span>
      <span className="browser-port-name ellipsis">{p.process ?? ''}</span>
      {p.protocol && <span className={`browser-proto proto-${p.protocol}`}>{t(`browser.proto.${p.protocol}`)}</span>}
    </button>
  );

  return (
    <div className="browser-popover" ref={ref} role="dialog" aria-label={t('browser.ports')} data-float="">
      <div className="browser-ports" data-testid="browser-listening">
        <div className="browser-ports-head">{t('browser.portsListening', { machine: label })}</div>
        {ports === 'loading' ? (
          <PortsNote text={t('browser.portsLoading')} />
        ) : ports === 'failed' ? (
          <PortsNote text={t('browser.portsFailed')} />
        ) : ports.length === 0 ? (
          <PortsNote text={t('browser.portsNone')} />
        ) : (
          <>
            {httpPorts.map(renderPortRow)}
            {otherPorts.length > 0 && (
              <div className="browser-ports-other">
                <button
                  className="browser-ports-toggle"
                  type="button"
                  aria-expanded={otherOpen}
                  data-testid="browser-ports-other-toggle"
                  onClick={() => setOtherOpen((v) => !v)}
                >
                  {otherOpen ? <ChevronDown /> : <ChevronRight />}
                  <span>{t('browser.portsOther', { n: otherPorts.length })}</span>
                </button>
                {otherOpen && otherPorts.map(renderPortRow)}
              </div>
            )}
          </>
        )}
      </div>
      <div className="browser-popover-foot">
        <button
          className="browser-menu-item"
          data-testid="browser-manage-forwards"
          onClick={() => {
            close();
            useStore.getState().setPanel(FORWARDS_PANEL);
          }}
        >
          <Network />
          <span>{t('browser.manageForwards')}</span>
        </button>
      </div>
    </div>
  );
}

/** The pane's title: for App tabs, the App's configured name (never reading
 * `url` or `title` from layout); for dev pages, its title else its URL host. */
export function pageTitle(view: L.PluginView): string {
  if (typeof view.app === 'string' && view.app) {
    return resolveApp(view.app)?.name ?? t('browser.webApps.unknownAppTitle');
  }
  if (typeof view.title === 'string' && view.title) return view.title;
  return typeof view.url === 'string' && view.url ? hostPort(view.url) : t('browser.title');
}
