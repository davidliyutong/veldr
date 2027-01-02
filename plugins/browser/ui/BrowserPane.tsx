import { ColorDot } from '@workspace/ui';
import { commandWindow, useWindow } from '@workspace/ui/window';
// The browser pane ({view: {plugin: 'browser', kind: 'page', ...}}):
//   - Dev page: { plugin: 'browser', kind: 'page', id, url, m?, port?, profile? }
//   - Web App:  { plugin: 'browser', kind: 'page', id, app, profile? }
//     (App tabs NEVER persist `url` or `title` into the layout.)
//
// Two rows (docs/features/32-browser-and-ports.md; 52, "Panes"): the pane's
// header, where the page's actions go (Ports and Open Outside, each with its
// priority against the pane's own, folding into the header's "⋯", which
// holds the page's other items: paneMenu.tsx), and the address row: back,
// forward, reload, where the page is (its machine and port, a dropdown of
// the machine's ports), the address, and the profile (a dropdown). Under
// them a notice each at most: an agent driving the page (Agent
// Collaboration's), an address refused, a load that failed. The body is the
// native view's slot, or a cover that says what keeps the page from showing
// with the next step.
//
// Blank tabs focus the address field and read no ports; the Ports popover
// reads the machine's listening ports (probed) when it opens, the origin's
// list when the pointer or the keyboard comes to it.

import { useCallback, useEffect, useMemo, useRef, useState, type ComponentType, type RefObject } from 'react';
import { ArrowLeft, ArrowRight, ChevronDown, ChevronRight, ExternalLink, Globe, Network, RotateCw, Server, X } from 'lucide-react';
import { useStore } from '@host/windowState';
import { terms } from '@host/terminals';
import * as L from '@host/layout';
import { t } from '@host/i18n';
import { hostCaps } from '@host/desktop';
import { CollabLinkService, useService, useServiceValue } from '@host/services';
import {
  Dropdown,
  EmptyState,
  ErrorState,
  IconButton,
  LoadingState,
  NoticeBar,
  PaneHeaderActions,
  Popover,
  type ActionBarItem,
  type DropdownItem,
} from '@workspace/ui';
import { isLoopbackName, safeWebUrl } from '@workspace/client-core/webUrl';
import { startVisiblePolling } from '@workspace/ui/scheduler';
import type { PaneViewProps } from '@host/contributions';
import {
  attachForward,
  BrowserError,
  errorText,
  forwardedSrc,
  requestForward,
  isRemote,
  loopbackSrc,
  pageView,
  parseAddress,
  useForwards,
  type ListeningPort,
} from './api';
import {
  clearPage,
  forwardKey,
  frameKey,
  nativeViewId,
  registerAddressFocus,
  reloadPage,
  showPage,
  stepPage,
  stopPage,
  useFrames,
  type LoadFailure,
} from './frames';
import { BrowserSlot } from './BrowserLayer';
import { enableProxyRule, proxyHost, proxyNode, proxyRuleOf, useProxyRules, type ProxyRule } from './proxyRules';
import { listeningFresh, readListening, useListening } from './listening';
import { WebAppsService, type WebProfile } from '@host/contracts';

const noDeletedProfiles: Readonly<Record<string, true>> = {};
import { BrowserCommand, FORWARDS_PANEL } from './view';
import { ClientCode } from '@host/http';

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
  /** The page's port refused it and no program listens there. */
  | { s: 'notListening' }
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

/** The header's items of the page, and how long each stays as the header
 * narrows against the pane's own (split 20, maximize 30, move 40): Ports
 * after Maximize (it is how another port of the machine is reached), Open
 * Outside first (the pane's menu has it too, folded or not). */
const PORTS = 'browser.ports';
const OUTSIDE = 'action.openOutside';
export const BROWSER_PRIORITY = { ports: 35, outside: 15 } as const;

/** How often a pane whose port nothing listens on reads the machine's ports
 * again, while it is on screen: the page opens once a program listens. */
export const LISTEN_POLL_MS = 10_000;

/** Chromium's errors of a connection that nothing answered on a port
 * (net/base/net_error_list.h: closed, reset, refused, failed, empty
 * response), which a forward or a loopback address gives when no program
 * listens there. */
const REFUSED = new Set([-100, -101, -102, -104, -324]);

/** Chromium's errors of a proxy that could not connect: itself, or the host. */
const PROXY_ERRORS = new Set([-120, -121, -130]);

/** The value of the Default profile among the profiles (no profile's id). */
const DEFAULT_PROFILE = ':default';

/** Fields of a dev page view that say where its page is. */
type DevFields = { url?: string; m?: string; port?: number; title?: string; profile?: string; app?: string };

const outside = (url: string) => void commandWindow().open(url, '_blank', 'noopener,noreferrer');

/** The port of a loopback address, else undefined. */
function loopbackPort(url: string): number | undefined {
  const p = parseAddress(url, false);
  return p.kind === 'page' && p.loopback ? p.port : undefined;
}

export function BrowserPane({ m, pane, view, shown }: PaneViewProps) {
  const document = useWindow()?.document;

  const appId = typeof view.app === 'string' && view.app ? view.app : undefined;
  const appTab = !!appId;
  const viewUrl = typeof view.url === 'string' ? view.url : '';
  const vm = appTab ? undefined : typeof view.m === 'string' ? view.m : undefined;
  const port = appTab ? undefined : typeof view.port === 'number' ? view.port : undefined;
  const k = frameKey(m, view.id);
  const root = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLDivElement>(null);

  const label = useStore((s) => s.machines[vm ?? m]?.label ?? vm ?? m);

  const page = useFrames((s) => s.pages[k]);
  const nav = useFrames((s) => s.nav[k]);
  const retries = useFrames((s) => s.retries[k] ?? 0);
  const viewError = useFrames((s) => s.viewErrors[k]);
  const profileViewError = viewError === 'deleted_profile' || viewError === 'unknown_profile' ? viewError : undefined;
  const stoppedForward = useFrames((s) => (vm && port !== undefined ? s.forwardIntent[forwardKey(vm, port)] === 'stopped' : false));

  const catalog = useService(WebAppsService);
  const config = useServiceValue(catalog?.store, (state) => state);
  const profiles = config?.profiles ?? [];
  const webAppsLoaded = config?.loaded;
  const deletedProfiles = config?.deletedProfiles ?? noDeletedProfiles;
  const caps = hostCaps();
  const appDef = appId ? catalog?.app(appId) : undefined;
  const profileId = catalog ? catalog.profileId(view) : (typeof view.profile === 'string' && view.profile) || undefined;
  const profileDef = catalog?.profile(profileId);
  const url = appTab ? (appDef?.url ?? '') : viewUrl;
  // Where the page is: a machine's port (forwarded), or one of this
  // computer's when the machine is (no forward).
  const originPort = port ?? (!appTab && url && !isRemote(m) ? loopbackPort(url) : undefined);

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

  // A page of a port that refused it: when no program listens there, the
  // pane says so instead of the browser's error page, and opens it once
  // one does (read again while the pane is on screen).
  const failure = nav?.error;
  const refused = failure?.code !== undefined && REFUSED.has(failure.code);
  useEffect(() => {
    if (originPort === undefined || !refused) return;
    const ac = new AbortController();
    readListening(m, { signal: ac.signal }).then(
      (list) => {
        if (ac.signal.aborted || list.some((p) => p.port === originPort)) return;
        clearPage(k);
        setStatus({ s: 'notListening' });
      },
      () => {},
    );
    return () => ac.abort();
  }, [m, k, originPort, refused, failure?.url]);
  useEffect(() => {
    if (status.s !== 'notListening' || !shown || originPort === undefined) return;
    return startVisiblePolling(LISTEN_POLL_MS, () =>
      readListening(m).then((list) => {
        if (list.some((p) => p.port === originPort)) setAttempt((a) => a + 1);
      }),
    );
  }, [status.s, shown, m, originPort]);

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

  /** Navigates to what was typed (or chosen in Ports or the origin). */
  const go = useCallback(
    (input: string) => {
      setNote('');
      const p = parseAddress(input, isRemote(m));
      if (p.kind === 'empty') return;
      if (p.kind === 'refused') return setNote(t(p.own ? 'browser.refusedOwn' : 'browser.refused'));
      const f = pageView(m, input)!;
      if (f.m && f.port) requestForward(f.m, f.port);
      if (appTab) {
        // Navigate inside the live App tab without writing URL/title to layout.
        const effectiveProfile = caps.webApps ? profileId : undefined;
        const src = p.loopback ? (loopbackSrc(f.url) ?? f.url) : f.url;
        showPage(k, { src, url: f.url, profile: effectiveProfile, isApp: true, ...(appId ? { app: appId } : {}) });
        return;
      }
      const same = f.url === url && f.m === vm && f.port === port;
      // Asked again: reloaded, or tried again where it is not shown (a cover).
      if (same) return reloadPage(k);
      setDevFields({ ...f, title: undefined });
    },
    [m, k, url, vm, port, appTab, profileId, caps.webApps, setDevFields],
  );

  /** Switches this tab's identity profile and reloads the current URL in the target session. */
  const selectProfile = useCallback(
    (nextProfileId: string | undefined) => {
      const nextField = catalog?.profileField(view, nextProfileId);
      // App tabs: touch ONLY `profile` (never `url` or `title`).
      terms.mutate(m, (l) => L.setViewFields(l, pane, { profile: nextField }));
    },
    [m, pane, view, catalog],
  );

  /** Unknown Web App ID has no known URL: a clean Default-profile tab. */
  const openBlank = useCallback(() => {
    terms.mutate(m, (l) => L.setViewFields(l, pane, { app: undefined, profile: undefined, url: '' }));
  }, [m, pane]);

  // The Ports popover: under the header's button, under its "⋯" when the
  // button folded there, else under the address row.
  const portsAnchor = useRef<Element | null>(null);
  const [portsOpen, setPortsOpen] = useState(false);
  const openPorts = () => {
    if (portsOpen) return setPortsOpen(false);
    const header = [...document.querySelectorAll<HTMLElement>('.pane-header')].find((h) => h.dataset.m === m && h.dataset.pane === pane);
    portsAnchor.current =
      header?.querySelector(`[data-action="${PORTS}"]`) ??
      root.current?.querySelector(`[data-action="${PORTS}"]`) ??
      header?.querySelector('[data-action-more]') ??
      bar.current;
    setPortsOpen(true);
  };

  const realUrl = page?.src;
  const headerItems: ActionBarItem[] = [
    {
      id: PORTS,
      label: t('browser.ports'),
      icon: Network,
      priority: BROWSER_PRIORITY.ports,
      // It opens the Ports popover (a dialog), not a menu.
      popup: 'dialog',
      expanded: portsOpen,
      onPress: openPorts,
    },
    {
      id: OUTSIDE,
      label: t('action.openOutside'),
      icon: ExternalLink,
      priority: BROWSER_PRIORITY.outside,
      // Folded, the pane's menu offers it already.
      inMenu: true,
      disabledReason: realUrl ? undefined : { text: t('browser.noPage') },
      onPress: () => realUrl && outside(realUrl),
    },
  ];

  const proxyRules = useProxyRules((s) => s.rules);
  const proxied = page && !page.forward ? proxyRuleOf(proxyRules, nav?.url || url) : undefined;
  const failedRule = failure && PROXY_ERRORS.has(failure.code ?? 0) ? proxyRuleOf(proxyRules, failure.url ?? nav?.url) : undefined;

  const collab = useService(CollabLinkService);
  const AgentNotice = (collab as { BrowserAgentNotice?: ComponentType<{ viewId: string }> } | null)?.BrowserAgentNotice;

  return (
    <div className="browser-pane" ref={root}>
      <PaneHeaderActions config={{ actions: headerItems }} label={t('pane.actions')} />
      <AddressBar
        barRef={bar}
        m={m}
        k={k}
        url={nav?.url || url}
        machine={label}
        originPort={originPort}
        local={page?.forward?.local}
        proxied={proxied}
        canBack={!!nav?.back}
        canForward={!!nav?.forward}
        loading={!!nav?.loading}
        empty={!appTab && !url}
        profiles={caps.webApps ? profiles : undefined}
        activeProfileId={profileId}

        onSelectProfile={selectProfile}
        onGo={go}
        onStep={(step) => stepPage(k, step)}
        onReload={() => reloadPage(k)}
        onStop={() => stopPage(k)}
      />
      {AgentNotice && <AgentNotice viewId={nativeViewId(k)} />}
      {note ? (
        <NoticeBar tone="danger" text={note} onDismiss={() => setNote('')} data-notice="refused" />
      ) : (
        failure &&
        status.s === 'ready' &&
        (failedRule ? (
          <ProxyFailed rule={failedRule} host={proxyHost(failure.url ?? nav?.url) ?? ''} onRetry={() => reloadPage(k)} onError={setNote} />
        ) : (
          <LoadFailed failure={failure} />
        ))
      )}
      <BrowserSlot m={m} id={view.id} shown={shown}>
        <Cover
          machine={label}
          vm={vm}
          port={originPort}
          status={status}
          profiles={caps.webApps ? profiles : []}
          onRetry={() => setAttempt((a) => a + 1)}
          onForward={() => {
            if (!vm || !port || vm !== m) return;
            requestForward(vm, port);
            setAttempt((a) => a + 1);
          }}
          onShowPorts={openPorts}
          onOpenProfile={selectProfile}
          onOpenBlank={openBlank}
        />
      </BrowserSlot>
      <Popover
        open={portsOpen}
        anchor={portsAnchor}
        trigger={portsAnchor}
        onClose={() => setPortsOpen(false)}
        placement="bottom end"
        label={t('browser.ports')}
        className="browser-popover"
        data-ports=""
      >
        <PortsList
          m={m}
          current={originPort}
          onOpen={(p) => {
            setPortsOpen(false);
            go(String(p));
          }}
          onForwards={() => {
            setPortsOpen(false);
            useStore.getState().setPanel(FORWARDS_PANEL);
          }}
        />
      </Popover>
    </div>
  );
}

/** What keeps the page from showing, and the next step; nothing while it shows. */
function Cover({
  machine,
  vm,
  port,
  status,
  profiles,
  onRetry,
  onForward,
  onShowPorts,
  onOpenProfile,
  onOpenBlank,
}: {
  machine: string;
  /** The machine whose port it is, by id. */
  vm?: string;
  port?: number;
  status: Status;
  profiles: readonly WebProfile[];
  onRetry(): void;
  onForward(): void;
  onShowPorts(): void;
  onOpenProfile(profileId: string | undefined): void;
  onOpenBlank(): void;
}) {
  const where = { machine, port: port ?? 0 };
  switch (status.s) {
    case 'ready':
      return null;
    case 'start':
      return (
        <div className="browser-cover" data-testid="browser-blank">
          <EmptyState icon={<Globe aria-hidden />}>{t('browser.blankHint')}</EmptyState>
        </div>
      );
    case 'loading':
      return (
        <div className="browser-cover" data-cover="loading">
          <LoadingState>{port ? t('browser.starting', where) : undefined}</LoadingState>
        </div>
      );
    case 'refused':
      return (
        <div className="browser-cover" data-cover="refused">
          <EmptyState>{t(status.own ? 'browser.refusedOwn' : 'browser.refused')}</EmptyState>
        </div>
      );
    case 'ask':
      return (
        <div className="browser-cover" data-testid="browser-ask">
          <EmptyState
            title={t('browser.askTitle', where)}
            action={{ label: t('browser.askForward'), onPress: onForward, 'data-action': 'forward' }}
          >
            {t('browser.ask', where)}
          </EmptyState>
        </div>
      );
    case 'stopped':
      return (
        <div className="browser-cover" data-testid="browser-stopped">
          <EmptyState
            title={t('browser.stoppedTitle', where)}
            action={{ label: t('browser.reforward'), onPress: onForward, 'data-testid': 'browser-reforward' }}
          >
            {t('browser.stopped', where)}
          </EmptyState>
        </div>
      );
    case 'notListening':
      return (
        <div className="browser-cover" data-testid="browser-not-listening">
          <EmptyState
            title={t('browser.notListeningTitle', where)}
            action={{ label: t('browser.retry'), onPress: onRetry, 'data-action': 'retry' }}
            secondary={{ label: t('browser.showPorts'), onPress: onShowPorts, 'data-action': 'ports' }}
          >
            {t('browser.notListening')}
          </EmptyState>
        </div>
      );
    case 'unknownApp':
      return (
        <div className="browser-cover" data-testid="browser-unknown-app">
          <EmptyState
            action={{ label: t('browser.profile.openDefault'), onPress: onOpenBlank, 'data-testid': 'browser-open-default-profile' }}
          >
            {t('browser.unknownApp', { id: status.appId })}
          </EmptyState>
        </div>
      );
    case 'deletedProfile':
    case 'unknownProfile':
      return <ProfileCover status={status} profiles={profiles} onOpen={onOpenProfile} />;
    case 'error':
      return (
        <div className="browser-cover" data-cover="error">
          <ErrorState
            onRetry={status.code !== OTHER_MACHINE ? onRetry : undefined}
            retryLabel={t('browser.retry')}
            action={
              // Where the failure is fixed: the forwards to stop, the machine to reconnect.
              status.code === 'too_many'
                ? {
                    label: t('browser.openForwards'),
                    onPress: () => useStore.getState().setPanel(FORWARDS_PANEL),
                    'data-testid': 'browser-open-forwards',
                  }
                : status.code === 'offline' && vm
                  ? {
                      label: t('browser.machineSettings'),
                      onPress: () => useStore.getState().openSettings({ machine: vm }),
                      'data-testid': 'browser-machine-settings',
                    }
                  : undefined
            }
          >
            <span className="browser-failure">{status.text}</span>
          </ErrorState>
        </div>
      );
  }
}

/** A page whose profile is gone (deleted here, or unknown to this
 * computer): open it with another, chosen here (Default first). */
function ProfileCover({
  status,
  profiles,
  onOpen,
}: {
  status: Extract<Status, { s: 'deletedProfile' | 'unknownProfile' }>;
  profiles: readonly WebProfile[];
  onOpen(profileId: string | undefined): void;
}) {
  const [choice, setChoice] = useState<string | undefined>(undefined);
  const deleted = status.s === 'deletedProfile';
  return (
    <div className="browser-cover" data-testid={deleted ? 'browser-deleted-profile' : 'browser-unknown-profile'}>
      <EmptyState
        title={deleted ? t('browser.profile.deleted') : t('browser.profile.unknown', { id: status.profileId })}
        action={
          <div className="browser-cover-choice">
            <ProfileSelect profiles={profiles} value={choice} onChange={setChoice} />
            <button type="button" className="primary" data-testid="browser-open-profile" onClick={() => onOpen(choice)}>
              {t('browser.profile.openWith')}
            </button>
          </div>
        }
      >
        {deleted ? t('browser.profile.deletedDesc') : t('browser.profile.unknownDesc')}
      </EmptyState>
    </div>
  );
}

/** DNS errors of Chromium (net/base/net_error_list.h): the name did not
 * resolve (-105, -137), and the resolver's own (-800 to -899). */
const nameError = (code?: number) => code === -105 || code === -137 || (code !== undefined && code <= -800 && code > -900);

/** A page its node could not reach. It is never loaded around the node: that
 * would show this computer's address, or another network's host. */
function ProxyFailed({ rule, host, onRetry, onError }: { rule: ProxyRule; host: string; onRetry(): void; onError(text: string): void }) {
  useStore((s) => s.machines[rule.machine]?.status);
  const node = proxyNode(rule);
  return (
    <NoticeBar
      tone="danger"
      text={t(node.here && !node.ready ? 'browser.proxy.failedOffline' : 'browser.proxy.failed', { machine: node.label, host })}
      actions={[
        { label: t('browser.retry'), onPress: onRetry, 'data-action': 'retry' },
        {
          label: t('browser.proxy.turnOff'),
          onPress: () => void enableProxyRule(rule.pattern, false).catch((e: Error) => onError(e.message)),
          'data-action': 'proxy-off',
        },
      ]}
      data-notice="proxy-failed"
    />
  );
}

/** That the page comes through a node; a press shows the rules. */
function ProxiedBy({ rule }: { rule: ProxyRule }) {
  useStore((s) => s.machines[rule.machine]?.label);
  return (
    <button
      type="button"
      className="browser-via ellipsis"
      data-testid="browser-via"
      onClick={() => useStore.getState().setPanel(FORWARDS_PANEL)}
    >
      {t('browser.proxy.via', { machine: proxyNode(rule).label })}
    </button>
  );
}

function LoadFailed({ failure }: { failure: LoadFailure }) {
  const url = failure.url ? safeWebUrl(failure.url) : undefined;
  let name = '';
  try {
    name = url ? new URL(url).hostname : '';
  } catch {
    /* no address */
  }
  const unresolved = nameError(failure.code) && !!name;
  return (
    <NoticeBar
      tone="danger"
      text={unresolved ? t('browser.notResolved', { host: name }) : t('browser.loadFailed', { error: failure.text })}
      actions={
        unresolved && url && !isLoopbackName(name)
          ? [{ label: t('browser.openSystem'), onPress: () => outside(url), 'data-action': 'open-system' }]
          : []
      }
      data-notice="load-failed"
    />
  );
}

/** The dot of a profile: its color, the Default's muted. */

/** The profiles a page opens under, Default first: a dropdown, since
 * profiles are added (52, "Choosing a control"). */
function ProfileSelect({
  profiles,
  value,
  onChange,
}: {
  profiles: readonly WebProfile[];
  value: string | undefined;
  onChange(profileId: string | undefined): void;
}) {
  const items = useMemo<DropdownItem[]>(
    () => [
      { value: DEFAULT_PROFILE, label: t('identity.defaultProfile'), icon: <ColorDot /> },
      ...profiles.map((p) => ({ value: p.id, label: p.name, icon: <ColorDot color={p.color} /> })),
    ],
    [profiles],
  );
  const current = value ? profiles.find((p) => p.id === value) : undefined;
  const name = value ? (current?.name ?? value) : t('identity.defaultProfile');
  return (
    <Dropdown<string>
      className="browser-profile"
      items={items}
      keepOrder
      value={value ?? DEFAULT_PROFILE}
      onChange={(v) => onChange(v === DEFAULT_PROFILE ? undefined : v)}
      label={t('identity.profilesHeading')}
      aria-label={t('browser.profile.selector', { name })}
      display={{ label: name, icon: <ColorDot color={current?.color} /> }}
    />
  );
}

/** Where the page is, as a scope (52): its machine and port, a dropdown of
 * the machine's ports (those read, forwarded, and its own), the wheel
 * stepping through them; choosing one opens it. */
function OriginSelect({
  m,
  machine,
  port,
  local,
  onOpen,
}: {
  m: string;
  machine: string;
  port: number;
  local?: number;
  onOpen(port: number): void;
}) {
  const read = useListening((s) => s[m]?.ports);
  const forwards = useForwards((s) => s.forwards);
  const remapped = local !== undefined && local !== port;
  const items = useMemo<DropdownItem[]>(() => {
    const byPort = new Map<number, DropdownItem>();
    const add = (p: number, what?: string) => {
      const had = byPort.get(p);
      if (!had) byPort.set(p, { value: String(p), label: String(p), ...(what ? { description: what } : {}) });
      else if (what && !had.description) had.description = what;
    };
    add(port);
    for (const f of forwards) if (f.m === m) add(f.port, f.label);
    for (const p of read ?? []) add(p.port, p.process);
    const list = [...byPort.values()].sort((a, b) => Number(a.value) - Number(b.value));
    // The page's own port says where it answers here when not on its number.
    return list.map((i) => (remapped && i.value === String(port) ? { ...i, title: t('browser.portNotice', { local: local!, port }) } : i));
  }, [m, port, local, remapped, forwards, read]);
  const readSoon = () => {
    if (!listeningFresh(m)) void readListening(m).catch(() => {});
  };
  return (
    <span className="browser-origin-wrap" onPointerEnter={readSoon} onFocus={readSoon}>
      <Dropdown<string>
        className="browser-origin"
        items={items}
        keepOrder
        value={String(port)}
        onChange={(v) => onOpen(Number(v))}
        label={t('browser.originList', { machine })}
        aria-label={t('browser.originLabel', { machine, port })}
        display={{
          label: remapped ? t('browser.originLocal', { machine, port, local: local! }) : t('browser.origin', { machine, port }),
          icon: <Server aria-hidden />,
        }}
      />
    </span>
  );
}

function AddressBar(props: {
  barRef: RefObject<HTMLDivElement | null>;
  m: string;
  k: string;
  url: string;
  machine: string;
  originPort?: number;
  local?: number;
  /** The rule that reaches the page through a node. */
  proxied?: ProxyRule;
  canBack: boolean;
  canForward: boolean;
  loading: boolean;
  empty: boolean;
  /** The profiles, where pages have them (the desktop app). */
  profiles?: readonly WebProfile[];
  activeProfileId?: string;

  onSelectProfile(profileId: string | undefined): void;
  onGo(input: string): void;
  onStep(step: -1 | 1): void;
  onReload(): void;
  onStop(): void;
}) {
  const { url, k, empty } = props;
  const [draft, setDraft] = useState(url);
  useEffect(() => setDraft(url), [url]);
  const addressRef = useRef<HTMLInputElement>(null);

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
    if (empty) addressRef.current?.focus();
  }, [empty]);

  return (
    <div className="browser-bar" ref={props.barRef} role="group" aria-label={t('browser.addressBar')}>
      <IconButton
        icon={ArrowLeft}
        label={t('browser.back')}
        disabledReason={props.canBack ? undefined : { text: t('browser.noBack') }}
        onPress={() => props.onStep(-1)}
        data-nav="back"
      />
      <IconButton
        icon={ArrowRight}
        label={t('browser.forward')}
        disabledReason={props.canForward ? undefined : { text: t('browser.noForward') }}
        onPress={() => props.onStep(1)}
        data-nav="forward"
      />
      {props.loading ? (
        <IconButton icon={X} label={t('browser.stopLoading')} onPress={props.onStop} data-nav="stop" />
      ) : (
        <IconButton
          icon={RotateCw}
          label={t('browser.reload')}
          command={BrowserCommand.Reload}
          onPress={props.onReload}
          data-nav="reload"
        />
      )}
      {props.originPort !== undefined && (
        <OriginSelect
          m={props.m}
          machine={props.machine}
          port={props.originPort}
          local={props.local}
          onOpen={(p) => props.onGo(String(p))}
        />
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
      {props.proxied && <ProxiedBy rule={props.proxied} />}
      {props.profiles && <ProfileSelect profiles={props.profiles} value={props.activeProfileId} onChange={props.onSelectProfile} />}
    </div>
  );
}

const isHttpPort = (p: ListeningPort) => p.protocol === 'http' || p.protocol === 'https';

/** The Ports popover's content: the machine's listening ports (read with
 * their protocols as it opens), web ports first and the others folded,
 * each saying what pressing it does (shown here, open, forward and open);
 * its last item shows the Port Forwards panel, wherever it is placed. */
function PortsList({ m, current, onOpen, onForwards }: { m: string; current?: number; onOpen(port: number): void; onForwards(): void }) {
  const machine = useStore((s) => s.machines[m]?.label ?? m);
  const forwards = useForwards((s) => s.forwards);
  const [ports, setPorts] = useState<ListeningPort[] | 'loading' | 'failed'>('loading');
  const [otherOpen, setOtherOpen] = useState(false);

  useEffect(() => {
    const ac = new AbortController();
    setPorts('loading');
    readListening(m, { probe: true, signal: ac.signal }).then(
      (list) => !ac.signal.aborted && setPorts(list),
      () => !ac.signal.aborted && setPorts('failed'),
    );
    return () => ac.abort();
  }, [m]);

  const remote = isRemote(m);
  const httpPorts = Array.isArray(ports) ? ports.filter(isHttpPort) : [];
  const otherPorts = Array.isArray(ports) ? ports.filter((p) => !isHttpPort(p)) : [];
  const row = (p: ListeningPort) => {
    const forwarded = forwards.some((f) => f.m === m && f.port === p.port);
    const state = p.port === current ? 'current' : !remote || forwarded ? 'open' : 'forward';
    return (
      <button key={p.port} type="button" className="browser-port" data-port={p.port} data-state={state} onClick={() => onOpen(p.port)}>
        <span className="browser-port-n">{p.port}</span>
        <span className="browser-port-name ellipsis">{p.process ?? ''}</span>
        {p.protocol && <span className={`browser-proto proto-${p.protocol}`}>{t(`browser.proto.${p.protocol}`)}</span>}
        <span className="browser-port-action">
          {t(state === 'current' ? 'browser.portsCurrent' : state === 'open' ? 'browser.portsOpenAction' : 'browser.askForward')}
        </span>
      </button>
    );
  };
  const note = (text: string) => <div className="browser-ports-note">{text}</div>;

  return (
    <>
      <div className="browser-ports" data-testid="browser-listening">
        <div className="browser-ports-head">{t('browser.portsListening', { machine })}</div>
        {ports === 'loading' ? (
          note(t('browser.portsLoading'))
        ) : ports === 'failed' ? (
          note(t('browser.portsFailed'))
        ) : ports.length === 0 ? (
          note(t('browser.portsNone'))
        ) : (
          <>
            {httpPorts.map(row)}
            {otherPorts.length > 0 && (
              <div className="browser-ports-other">
                <button
                  className="browser-ports-toggle"
                  type="button"
                  aria-expanded={otherOpen}
                  data-testid="browser-ports-other-toggle"
                  onClick={() => setOtherOpen((v) => !v)}
                >
                  {otherOpen ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}
                  <span>{t('browser.portsOther', { n: otherPorts.length })}</span>
                </button>
                {otherOpen && otherPorts.map(row)}
              </div>
            )}
          </>
        )}
      </div>
      <div className="browser-popover-foot">
        <button type="button" className="browser-menu-item" data-testid="browser-manage-forwards" onClick={onForwards}>
          <Network aria-hidden />
          <span>{t('browser.openForwards')}</span>
        </button>
      </div>
    </>
  );
}

/** The pane's title: for App tabs, the App's configured name (never reading
 * `url` or `title` from layout); for dev pages, its title else its URL host. */
export { pageTitle } from './manifest';
