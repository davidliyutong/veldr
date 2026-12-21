import { commandWindow } from '@workspace/ui/window';
// @state forward-list | Hub and active browser plugin | forward events, reconnect or deactivation | request the current list | remember explicit stops until a new forward opens | Hub or desktop forwarding service
// The browser plugin's requests to the hub (plugins/browser): port
// forwards, and the machine's listening ports (with lazy protocol probing);
// and the rules for addresses: what the address field takes, and where a page
// is loaded from.
import { create } from 'zustand';
import { hasMessage, t } from '@host/i18n';
import { actions, current } from '@host/workspace';
import { useStore } from '@host/windowState';
import { settingValue } from '@host/settings';
import { host, hostCaps, type BrowserPopupOpen, type RemoteForwardsChangedEvent } from '@host/desktop';
import * as L from '@host/layout';
import { answer, apiErrorText, ApiError, request, errorText as appErrorText, failureOf, jsonInit, withDetail } from '@host/http';
import { listReader } from '@host/listReader';
import { onReconnect } from '@host/reconnect';
import { isLoopbackName, isOwnAddress } from '@workspace/client-core/webUrl';
import { BROWSER_PLUGIN, BROWSER_VIEW } from './view';
import {
  bindPopupView,
  forwardKey,
  frameKey,
  frameKeyOfNativeViewId,
  transitionForward,
  unloadForward,
  updateForwardLocal,
  useFrames,
} from './frames';

export type ForwardMode = 'auto' | 'manual';

export type PortProtocol = 'http' | 'https' | 'other' | 'unknown';

/** A port of a machine reachable on this computer's loopback: `port` on machine
 * `m` is on loopback port `local`. In remote Hub mode, `hubId` identifies which
 * paired Hub owns the forward and `suspended` flags tunnels awaiting reconnect. */
export interface Forward {
  hubId?: string;
  m: string;
  port: number;
  local: number;
  created: string;
  connections: number;
  mode?: ForwardMode;
  label?: string;
  suspended?: boolean;
}

/** A forward the hub (the desktop app, in remote Hub mode) keeps and could
 * not make again: why (`error`: port_in_use, listen, too_many,
 * unknown_machine, machine_changed, disconnected, upgrade_required, …), and
 * whether it is tried again by itself. `local` is the local port it had, the
 * only one it is made on again unless the user names another. */
export interface Unrestored {
  hubId?: string;
  m: string;
  port: number;
  local: number;
  created: string;
  mode?: ForwardMode;
  label?: string;
  error: string;
  attempts: number;
  retrying: boolean;
}

/** A forward the hub (the desktop app, in remote Hub mode) keeps and the
 * user disabled: listed, not made until enabled (set), on `local` then. */
export interface Disabled {
  hubId?: string;
  m: string;
  port: number;
  local: number;
  created: string;
  label?: string;
}

export interface ListeningPort {
  port: number;
  process?: string;
  /** The listening process, when the machine's node names it. */
  pid?: number;
  protocol?: PortProtocol;
}

export interface ForwardChangeInput {
  local?: number;
  label?: string | null;
  mode?: ForwardMode;
}

/** A failure with the code the hub gave (forward_local_only, offline,
 * too_many, local_machine, port_in_use, ...) or `network` when it did not answer. */
export class BrowserError extends ApiError {
  constructor(code: string, message: string) {
    super(code, message);
    this.name = 'BrowserError';
  }
}

const failure = failureOf((code, message) => new BrowserError(code, message));

async function send<T>(url: string, init?: RequestInit): Promise<T> {
  return answer<T>(await request(url, init, BrowserError), failure);
}

const forwardsUrl = (m: string) => `/api/m/${encodeURIComponent(m)}/p/browser/forwards`;

interface ForwardList {
  forwards: Forward[];
  unrestored?: Unrestored[];
  disabled?: Disabled[];
  available: boolean;
  rev?: number;
}

export const browserApi = {
  forwards: async (signal?: AbortSignal): Promise<ForwardList> => {
    if (hostCaps().forwards) {
      const r = await host().forwards.list();
      return {
        forwards: r.forwards ?? [],
        unrestored: r.unrestored ?? [],
        disabled: r.disabled ?? [],
        available: !!r.available,
        rev: r.rev,
      };
    }
    return send<ForwardList>('/api/p/browser/forwards', {
      signal,
      cache: 'no-store',
    });
  },
  /** Makes or finds the forward of a machine's port; it counts as a use. */
  ensure: async (m: string, port: number, opts?: ForwardChangeInput): Promise<Forward> => {
    if (hostCaps().forwards) {
      const res = await host().forwards.open({
        m,
        port,
        ...(opts?.local !== undefined ? { local: opts.local } : {}),
        ...(opts?.label ? { label: opts.label } : {}),
        ...(opts?.mode ? { mode: opts.mode } : {}),
      });
      if (!res.ok) throw new BrowserError(res.error, res.message ?? '');
      return res.forward;
    }
    return send<Forward>(forwardsUrl(m), jsonInit('POST', { port, ...opts }));
  },
  /** Creates or updates a forward (strict local port bind returns 409 port_in_use). */
  set: async (m: string, port: number, opts: ForwardChangeInput): Promise<Forward> => {
    if (hostCaps().forwards) {
      const res = await host().forwards.set({ m, port, ...opts });
      if (!res.ok) throw new BrowserError(res.error, res.message ?? '');
      return res.forward;
    }
    return send<Forward>(`${forwardsUrl(m)}/${port}`, jsonInit('PUT', opts));
  },
  stop: async (m: string, port: number): Promise<{ ok: boolean }> => {
    if (hostCaps().forwards) {
      const ok = await host().forwards.stop({ m, port });
      return { ok };
    }
    return send<{ ok: boolean }>(`${forwardsUrl(m)}/${port}`, { method: 'DELETE' });
  },
  /** Ends a forward and keeps it, disabled until `set` enables it. */
  disable: async (m: string, port: number): Promise<{ ok: boolean }> => {
    if (hostCaps().forwards) {
      const ok = await host().forwards.disable({ m, port });
      return { ok };
    }
    return send<{ ok: boolean }>(`${forwardsUrl(m)}/${port}/disable`, { method: 'POST' });
  },
  /** Ends the program (process `pid`) that listens on `port` of machine `m`. */
  stopProcess: (m: string, port: number, pid: number) =>
    send<{ ok: boolean; pid: number; process?: string }>(
      `/api/m/${encodeURIComponent(m)}/p/browser/listening/${port}/stop`,
      jsonInit('POST', { pid }),
    ),
  /** Lists TCP listening ports on machine `m`. Pass `probe = true` to include
   * detected protocol (`?probe=1`, lazily invoked when the Ports menu opens). */
  listening: (m: string, signal?: AbortSignal, probe = false) =>
    send<{ ports: ListeningPort[] }>(
      `/api/m/${encodeURIComponent(m)}/p/browser/listening${probe ? '?probe=1' : ''}`,
      signal ? { cache: 'no-store', signal } : { cache: 'no-store' },
    ).then((r) => r.ports ?? []),
};

/** The forwards the hub has, the kept ones it could not make again, the
 * disabled ones, and whether this client can use them (it is on the hub's
 * own computer); `available` is unknown until the hub answers. */
export const useForwards = create<{
  forwards: Forward[];
  unrestored: Unrestored[];
  disabled: Disabled[];
  available?: boolean;
  rev: number;
}>(() => ({
  forwards: [],
  unrestored: [],
  disabled: [],
  rev: 0,
}));

const listeningListeners = new Set<(m: string) => void>();

/** Subscribes to hub notifications that listening ports on machine m changed. */
export function onListeningChanged(fn: (m: string) => void): () => void {
  listeningListeners.add(fn);
  return () => {
    listeningListeners.delete(fn);
  };
}

function applyForwardList({ forwards = [], unrestored = [], disabled = [], available, rev }: ForwardList) {
  useForwards.setState((s) => ({ forwards, unrestored, disabled, available: !!available, rev: rev ?? s.rev }));
  for (const f of forwards) updateForwardLocal(f.m, f.port, f.local);
}

const forwardList = listReader(
  (signal) => browserApi.forwards(signal),
  applyForwardList,
  () => {}, // Keep the last display. Callers report unavailability.
);

export function bindForwardReads(signal: AbortSignal) {
  forwardList.bind(signal, () => {
    useFrames.setState({ forwardIntent: {} });
    useForwards.setState({ forwards: [], unrestored: [], disabled: [], available: undefined, rev: 0 });
  });
  return onReconnect(() => {
    if (forwardList.reset() || useForwards.getState().available !== undefined) void loadForwards({ fresh: true });
  });
}

export async function loadForwards(opts?: { fresh?: boolean }): Promise<boolean> {
  return !!(await forwardList.load(opts?.fresh).catch(() => undefined))?.available;
}

/** Whether forwards are available to this client: what the hub last said,
 * else it is asked. */
export async function forwardsAvailable(): Promise<boolean> {
  return useForwards.getState().available ?? (await loadForwards());
}

/** Records a forward made or updated. */
export function noteForward(f: Forward) {
  if (!forwardList.enabled()) return;
  const other = (x: { hubId?: string; m: string; port: number }) =>
    !(x.m === f.m && x.port === f.port && (x.hubId ?? '') === (f.hubId ?? ''));
  useForwards.setState((s) => ({
    forwards: [...s.forwards.filter((x) => !(x.m === f.m && x.port === f.port)), f],
    unrestored: s.unrestored.filter(other),
    disabled: s.disabled.filter(other),
  }));
  updateForwardLocal(f.m, f.port, f.local);
}

function applyForwardStops(stopped: unknown) {
  if (!Array.isArray(stopped)) return;
  for (const item of stopped) {
    if (typeof item?.m !== 'string' || typeof item.port !== 'number') continue;
    transitionForward(item.m, item.port, 'stopped');
    unloadForward(item.m, item.port);
  }
}

export function browserMessage(m: string, data: unknown): void {
  if (!data || typeof data !== 'object') return;
  const msg = data as { t?: unknown; kind?: unknown; rev?: unknown; stopped?: unknown };
  if (msg.t === 'changed') {
    if (m) for (const fn of [...listeningListeners]) fn(m);
    void loadForwards({ fresh: true });
    return;
  }
  if (msg.t !== 'forwards') return;
  applyForwardStops(msg.stopped);
  if (typeof msg.rev === 'number') {
    const rev = msg.rev;
    useForwards.setState((s) => (rev > s.rev ? { rev } : s));
  }
  void loadForwards({ fresh: true });
}

/** Applies a desktop-host `forwards.onChanged` event in remote Hub mode. */
export function applyRemoteForwardsEvent(ev: RemoteForwardsChangedEvent): void {
  if (!forwardList.enabled()) return;
  forwardList.reset();
  applyForwardStops(ev.stopped);
  applyForwardList({ ...ev, available: true, rev: Math.max(ev.rev, useForwards.getState().rev) });
}

// A layout, popup or document link can refer to a port without requesting a new listener.
export function requestForward(m: string, port: number) {
  transitionForward(m, port, 'requested');
}

export function forwardRequested(m: string, port: number): boolean {
  return useFrames.getState().forwardIntent[forwardKey(m, port)] === 'requested';
}

export async function attachForward(m: string, port: number): Promise<Forward | undefined> {
  const current = forwardList.capture();
  if (!current()) return;
  if (!forwardRequested(m, port)) {
    const r = await forwardList.load();
    if (!current() || !r) return;
    if (!r.available) throw new BrowserError('forward_local_only', '');
    const forwards = r.forwards ?? [];
    if (!forwards.some((f) => f.m === m && f.port === port)) return undefined;
  }
  const f = await browserApi.ensure(m, port);
  if (!current()) return;
  noteForward(f);
  return f;
}

/** The text of a failure for the user: the browser's text of its code
 * (naming the machine and the port), else that the port could not be
 * forwarded, by the code's common text; either with what the system said
 * (the failure's detail: a refused connection, a port it could not bind). */
export function errorText(e: unknown, machine = '', port?: number): string {
  if (e instanceof BrowserError) {
    const key = `browser.error.${e.code}`;
    if (hasMessage(key)) return withDetail(t(key, { machine, port: port ?? '' }), e.detail);
    return t('browser.error.failed', { error: apiErrorText(e) });
  }
  return t('browser.error.failed', { error: appErrorText(e) });
}

// Addresses.

/** The names of this computer's loopback a page may be on or ask for. */
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '0.0.0.0']);

export const isLoopbackHost = (host: string): boolean => LOOPBACK.has(host.toLowerCase());

/** A name below localhost (app.localhost), which browsers resolve to the
 * loopback of the computer they run on. */
const belowLocalhost = (host: string): boolean => host.toLowerCase().endsWith('.localhost');

/** What the address field made of what was typed. */
export type Parsed =
  | { kind: 'empty' }
  /** own: the address is the app's own (isOwnAddress), which a pane does
   * not show; else it is no http(s) address of a page. */
  | { kind: 'refused'; own?: true }
  /** url is complete; loopback: on this computer's loopback (the machine's
   * localhost, in a pane of a machine); port: its port (80 and 443 by
   * default). */
  | { kind: 'page'; url: string; loopback: boolean; port: number };

/** Schemes that are not addresses of pages, however typed. */
const REFUSED = /^(?:javascript|data|file|blob|about|vbscript|view-source|chrome|ftp|ws|wss|mailto|tel|sms):/i;

/**
 * Reads an address as typed: a bare port (`3000`), `localhost:3000/docs`,
 * a host without a scheme (http:// for loopback names and the names below
 * localhost, https:// for any other), or a full address; only http and
 * https are taken.
 */
export function parseAddress(input: string, theirs = false): Parsed {
  const s = input.trim();
  if (!s) return { kind: 'empty' };
  if (/^\d{1,5}$/.test(s)) {
    const port = Number(s);
    if (port < 1 || port > 65535) return { kind: 'refused' };
    const url = `http://localhost:${port}/`;
    return !theirs && isOwnAddress(new URL(url)) ? { kind: 'refused', own: true } : { kind: 'page', url, loopback: true, port };
  }
  if (REFUSED.test(s) || /\s/.test(s)) return { kind: 'refused' };
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(s);
  let u: URL;
  try {
    if (hasScheme) u = new URL(s);
    else {
      const host = /^(\[[^\]]*\]|[^/:?#]*)/.exec(s)?.[0] ?? '';
      u = new URL(`${isLoopbackHost(host) || belowLocalhost(host) ? 'http' : 'https'}://${s}`);
    }
  } catch {
    return { kind: 'refused' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { kind: 'refused' };
  if (!u.hostname) return { kind: 'refused' };
  const loopback = isLoopbackHost(u.hostname) || (theirs && belowLocalhost(u.hostname));
  const port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80);
  if (loopback && u.hostname !== 'localhost') u.hostname = 'localhost';
  if (!(theirs && loopback) && isOwnAddress(u)) return { kind: 'refused', own: true };
  return { kind: 'page', url: u.href, loopback, port };
}

/** The part of an address after its host and port. */
function rest(url: URL): string {
  return `${url.pathname}${url.search}${url.hash}`;
}

/** The address a native browser view loads for a page of a machine's port
 * shown through the forward on local port `local`. */
export function forwardedSrc(url: string, local: number): string | undefined {
  try {
    return `http://localhost:${local}${rest(new URL(url))}`;
  } catch {
    return undefined;
  }
}

/** The address a native browser view loads for a loopback page of this computer (no forward). */
export function loopbackSrc(url: string): string | undefined {
  try {
    const u = new URL(url);
    return `${u.protocol}//localhost${u.port ? `:${u.port}` : ''}${rest(u)}`;
  } catch {
    return undefined;
  }
}

/** The address as the user means it for a real one the frame is at: through
 * the forward of a machine's port (view.port on local), its own port;
 * undefined for a real address that is not on that forward. */
export function meantUrl(real: string, port: number, local: number): string | undefined {
  try {
    const u = new URL(real);
    if (!isLoopbackHost(u.hostname) || Number(u.port) !== local) return undefined;
    return `http://localhost:${port}${rest(u)}`;
  } catch {
    return undefined;
  }
}

/** The host and port of an address, for a title. */
export function hostPort(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** Whether m is a remote machine whose loopback requires a port forward:
 * SSH machines in local Hub mode, or any machine on a remote Hub. */
export function isRemote(m: string): boolean {
  return hostCaps().forwards || hostCaps().mode === 'remote' || useStore.getState().machines[m]?.kind === 'ssh';
}

/** The view fields of the page at an address in a pane of machine m. */
export function pageView(m: string, input: string): { url: string; m?: string; port?: number } | undefined {
  const remote = isRemote(m);
  const p = parseAddress(input, remote);
  if (p.kind !== 'page') return undefined;
  if (!p.loopback || !remote) return { url: p.url };
  return { url: `http://localhost:${p.port}${rest(new URL(p.url))}`, m, port: p.port };
}

/** browser.openLinks: loopback addresses in a pane (the default), every
 * address a pane can show, or every address outside the app. */
export type LinkMode = 'loopback' | 'all' | 'external';

/** The mode a setting's value names; any other value is the default. */
export const linkMode = (v: unknown): LinkMode => (v === 'all' || v === 'external' ? v : 'loopback');

/** Where a web address the user clicked in a text of machine m opens. */
export function linkPlace(m: string, url: string, mode: LinkMode): 'pane' | 'forward' | 'outside' {
  if (mode === 'external') return 'outside';
  const remote = isRemote(m);
  const p = parseAddress(url, remote);
  if (p.kind !== 'page') return 'outside';
  if (p.loopback) return remote ? 'forward' : 'pane';
  if (isLoopbackName(new URL(p.url).hostname)) return remote ? 'outside' : 'pane';
  return mode === 'all' ? 'pane' : 'outside';
}

/** Opens a safe web URL according to `browser.openLinks`: returns true when
 * handled in-app (or when an async forwards check was kicked off), or false
 * synchronously so core can call `window.open` inside the click gesture. */
export function openBrowserWebLink(url: string, m: string, opts: { ask?: boolean } = {}): boolean {
  const place = linkPlace(m, url, linkMode(settingValue('browser.openLinks')));
  if (place === 'outside') return false;
  if (place === 'pane') {
    void openBrowserTab(m, url, opts);
    return true;
  }
  const known = useForwards.getState().available;
  if (known === false) return false;
  if (known === true) {
    void openBrowserTab(m, url, opts);
    return true;
  }
  const current = forwardList.capture();
  void forwardsAvailable().then((available) => {
    if (!current()) return;
    if (available) void openBrowserTab(m, url, opts);
    else commandWindow().open(url, '_blank', 'noopener,noreferrer');
  });
  return true;
}

/** Opens a browser pane in a new tab of machine m: empty, or at an address. */
export async function openBrowserTab(
  m: string,
  input = '',
  opts: { ask?: boolean; profile?: string; id?: string; workspace?: string; select?: boolean } = {},
): Promise<string | undefined> {
  const fields = input ? pageView(m, input) : { url: '' };
  if (!fields) return undefined;
  if (fields.m && fields.port && !opts.ask) requestForward(fields.m, fields.port);
  const view: { plugin: string; kind: string } & Record<string, unknown> = {
    plugin: BROWSER_PLUGIN,
    kind: BROWSER_VIEW,
    ...fields,
    ...(opts.profile ? { profile: opts.profile } : {}),
  };
  return actions.openView(m, view, { tab: true, id: opts.id, workspace: opts.workspace, select: opts.select });
}

/** Opens a native `window.open` popup (pre-created by `desktop/src/browserHost.ts`
 * with `outlivesOpener: true`) as a Browser tab in the same window, inheriting
 * the opener's profile without opening a new listener. */
export async function openNativePopup(popup: BrowserPopupOpen): Promise<string | undefined> {
  const openerKey = frameKeyOfNativeViewId(popup.openerViewId);
  const openerFrame = useFrames.getState().frames[openerKey];
  const targetM = openerFrame?.m ?? current()?.m;
  if (!targetM) return undefined;

  // Only match an existing listener.
  for (const f of useForwards.getState().forwards) {
    const meant = meantUrl(popup.url, f.port, f.local);
    if (meant) {
      const id = L.newId();
      bindPopupView(frameKey(f.m, id), popup.viewId);
      return actions.openView(
        f.m,
        {
          plugin: BROWSER_PLUGIN,
          kind: BROWSER_VIEW,
          url: meant,
          m: f.m,
          port: f.port,
          ...(popup.profile ? { profile: popup.profile } : {}),
        },
        { tab: true, id },
      );
    }
  }

  const p = parseAddress(popup.url);
  if (p.kind !== 'page') return undefined;
  const id = L.newId();
  bindPopupView(frameKey(targetM, id), popup.viewId);
  return actions.openView(
    targetM,
    {
      plugin: BROWSER_PLUGIN,
      kind: BROWSER_VIEW,
      url: p.url,
      ...(popup.profile ? { profile: popup.profile } : {}),
    },
    { tab: true, id },
  );
}
