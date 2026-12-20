// The pages connected to /ws, the event channel of the clients (the
// browser UI, the desktop app's page and shell): machines, program windows,
// agents, settings, keybindings, VS Code's bridge, downloads. Terminals
// have their own channel (/api/v1/term). Messages are JSON objects with a
// type t; what arrives is dispatched by t to whoever handles it.
import type { Logger } from '#shared/lib/log.ts';
import type { DeviceClass } from './access/index.ts';
import type { Audit, Who } from './audit.ts';
import { CloseCode, parseJSON, type Channel, type ChannelHandlers } from './channel.ts';
import { normalizeMobilePushPolicy, PresenceArbitrator, type MobilePushPolicy } from './devices/presence.ts';
import type { Client } from './http/env.ts';
import type { EventChannel, Owner, WsEventOwnership } from './http/contract.ts';

/** A message from a page: its type and what else it carries. */
export type Inbound = { t: string } & Record<string, unknown>;

export interface Page {
  readonly id: string;
  readonly client: Client;
  readonly who: Who;
  readonly deviceClass?: DeviceClass;
  readonly deviceId?: string;
  send(msg: object): void;
  close(): void;
}

/** What a page's request tells of it. */
export interface PageInfo {
  client: Client;
  who: Who;
  deviceClass?: DeviceClass;
  deviceId?: string;
}

export interface PagesOptions {
  logger: Logger;
  audit: Audit;
  /** A page whose channel holds more than this many unsent bytes has missed
   * events: it is disconnected and reconnects to start from the current
   * state. */
  maxBuffered?: number;
  /** Bounds the idle time a page reports. */
  maxIdleMs?: number;
  /** Whether to handle client "active" reports (true on /ws for
   * notification sound selection and desktop presence; false on /api/ui/ws). */
  trackActive?: boolean;
  /** Shared presence arbitrator; created internally when omitted and trackActive is true. */
  presence?: PresenceArbitrator;
  /** Default owner ('backend' for /ws, 'ui' for /api/ui/ws) of events on this channel. */
  defaultOwner?: Owner;
}

export interface ActiveReportOptions {
  readonly focused?: boolean;
  readonly screenLocked?: boolean;
  readonly mobilePolicy?: MobilePushPolicy;
}

class PageImpl implements Page {
  readonly id: string;
  readonly client: Client;
  readonly who: Who;
  readonly deviceClass?: DeviceClass;
  readonly deviceId?: string;
  /** When the user last used this page (ms); 0 before it reported. */
  active = 0;
  activeSeq = 0;
  private readonly ch: Channel;
  private readonly pages: Pages;
  private closed = false;

  constructor(id: string, ch: Channel, info: PageInfo, pages: Pages) {
    this.id = id;
    this.ch = ch;
    this.client = info.client;
    this.who = info.who;
    this.deviceClass = info.deviceClass;
    this.deviceId = info.deviceId;
    this.pages = pages;
  }

  send(msg: object): void {
    this.sendText(JSON.stringify(msg));
  }

  sendText(text: string): void {
    if (this.closed) return;
    if (this.ch.buffered > this.pages.maxBuffered) {
      this.pages.options.logger('ws: client send queue overflow, disconnecting');
      this.close(CloseCode.Overflow);
      return;
    }
    this.ch.send(text);
  }

  close(code: number = CloseCode.Normal): void {
    if (this.closed) return;
    this.closed = true;
    this.ch.close(code);
  }
}

type Handler = (page: Page, message: Inbound) => void;

export class PageRoutes {
  readonly inbound = new Map<string, { receive: Handler; owner: Owner }>();
  readonly outbound = new Map<string, Owner>();
  readonly #owner: Owner;

  constructor(owner: Owner) {
    this.#owner = owner;
  }

  on(type: string, receive: Handler, owner = this.#owner) {
    if (this.inbound.has(type)) throw Error('pages: ' + type + ' is handled already');
    this.inbound.set(type, { receive, owner });
  }

  declareOutbound(type: string, owner = this.#owner) {
    if (this.outbound.has(type)) throw Error('duplicate outbound event: ' + type);
    this.outbound.set(type, owner);
  }
}

interface PageObserver {
  open(page: Page): void;
  close(page: Page): void;
}

export class Pages {
  readonly options: PagesOptions;
  readonly maxBuffered: number;
  private readonly pages = new Set<PageImpl>();
  private readonly pagesById = new Map<string, PageImpl>();
  readonly #host: PageRoutes;
  #plugins: PageRoutes;
  readonly #observers = new Set<PageObserver>();
  private readonly defaultOwner: Owner;
  private readonly openers: Array<(p: Page) => (() => void) | void> = [];
  private readonly presence?: PresenceArbitrator;
  private nextId = 0;
  private seq = 0;

  constructor(o: PagesOptions) {
    this.options = o;
    this.maxBuffered = o.maxBuffered ?? 8 << 20;
    this.defaultOwner = o.defaultOwner ?? 'backend';
    this.#host = new PageRoutes(this.defaultOwner);
    this.#plugins = new PageRoutes(this.defaultOwner);
    if (o.trackActive !== false) {
      this.presence = o.presence ?? new PresenceArbitrator({ ...(o.maxIdleMs !== undefined ? { maxIdleMs: o.maxIdleMs } : {}) });
    }
    this.on('ping', (p, m) => p.send({ t: 'pong', rid: m.rid }));
    this.declareOutbound('pong', this.defaultOwner);
    if (o.trackActive !== false) {
      this.on('active', (p, m) => {
        const idle = typeof m.idle === 'number' && Number.isFinite(m.idle) ? m.idle : 0;
        const focused = typeof m.focused === 'boolean' ? m.focused : true;
        const screenLocked = m.screenLocked === true;
        const mobilePolicy = normalizeMobilePushPolicy(m.mobilePolicy);
        this.markActive(p, idle, {
          focused,
          screenLocked,
          ...(mobilePolicy !== undefined ? { mobilePolicy } : {}),
        });
      });
      this.declareOutbound('access', 'backend');
      this.declareOutbound('device.sessions', 'backend');
    }
  }

  /** Check both directions against the permanent channel before swapping
   * the plugin reservations. Existing connections dispatch through this table. */
  prepareRoutes(install: (routes: PageRoutes) => void) {
    const next = new PageRoutes(this.defaultOwner);
    install(next);
    for (const [type, { owner }] of next.inbound)
      if (owner !== this.defaultOwner || this.#host.inbound.has(type)) throw Error('conflicting inbound event: ' + type);
    for (const [type, owner] of next.outbound)
      if (owner !== this.defaultOwner || this.#host.outbound.has(type)) throw Error('conflicting outbound event: ' + type);
    return () => {
      this.#plugins = next;
    };
  }

  handledTypes(): readonly string[] {
    return [...this.#host.inbound.keys(), ...this.#plugins.inbound.keys()].sort();
  }

  declareOutbound(type: string, owner: Owner = this.defaultOwner): void {
    if (this.#plugins.outbound.has(type)) throw Error('conflicting outbound event: ' + type);
    if (this.#host.outbound.get(type) !== owner) this.#host.declareOutbound(type, owner);
  }

  declaredEvents(channel: EventChannel): WsEventOwnership[] {
    const out: WsEventOwnership[] = [];
    for (const type of this.handledTypes()) {
      const { owner } = this.#host.inbound.get(type) ?? this.#plugins.inbound.get(type)!;
      out.push({ type, direction: 'in', owner, channel });
    }
    for (const [type, owner] of [...this.#host.outbound, ...this.#plugins.outbound].sort(([a], [b]) => (a < b ? -1 : 1)))
      out.push({ type, direction: 'out', owner, channel });
    return out;
  }

  on(t: string, fn: Handler, owner: Owner = this.defaultOwner): void {
    if (this.#plugins.inbound.has(t)) throw Error('conflicting inbound event: ' + t);
    this.#host.on(t, fn, owner);
  }

  /** Activations may begin or end while a page stays connected. */
  observe(observer: PageObserver) {
    this.#observers.add(observer);
    this.each((page) => observer.open(page));
    return () => this.#observers.delete(observer);
  }

  /** Runs fn for each page that connects, after it is listed: it sends the
   * page what it starts from and may subscribe it to updates; what it
   * returns runs when the page goes. */
  onOpen(fn: (p: Page) => (() => void) | void): void {
    this.openers.push(fn);
  }

  #stopping = false;

  shutdown() {
    this.#stopping = true;
    for (const page of [...this.pages]) page.close(CloseCode.GoingAway);
  }

  /** Adopts a /ws channel. */
  connect(ch: Channel, info: PageInfo): ChannelHandlers {
    if (this.#stopping) {
      ch.close(CloseCode.GoingAway);
      return { message() {} };
    }
    const id = `page-${++this.nextId}`;
    const p = new PageImpl(id, ch, info, this);
    this.options.audit.log(p.who, 'ws.connect');
    this.pages.add(p);
    this.pagesById.set(id, p);
    if (p.deviceClass !== 'mobile') {
      this.presence?.registerDesktopSession(id, {
        client: p.client,
        user: p.who.user,
        deviceClass: p.deviceClass,
        deviceId: p.deviceId,
        isPage: true,
      });
    }
    const cleanups: Array<() => void> = [];
    for (const open of this.openers) {
      const c = open(p);
      if (c) cleanups.push(c);
    }
    for (const observer of this.#observers) observer.open(p);
    return {
      message: (data) => {
        const m = parseJSON(data);
        if (typeof m !== 'object' || m === null || typeof (m as Inbound).t !== 'string') return;
        const { t } = m as Inbound;
        const fn = this.#host.inbound.get(t) ?? this.#plugins.inbound.get(t);
        try {
          fn?.receive(p, m as Inbound);
        } catch (e) {
          this.options.logger(`ws: ${(m as Inbound).t}: ${(e as Error).message}`);
        }
      },
      close: () => {
        this.pages.delete(p);
        this.pagesById.delete(id);
        this.presence?.removeDesktopSession(id);
        for (const observer of this.#observers) observer.close(p);
        for (const c of cleanups) c();
        this.options.audit.log(p.who, 'ws.disconnect');
      },
    };
  }

  /** Sends msg to every page that to takes (all without to). */
  broadcast(msg: object, to?: (p: Page) => boolean): void {
    const text = JSON.stringify(msg);
    for (const p of this.pages) if (!to || to(p)) p.sendText(text);
  }

  each(fn: (p: Page) => void): void {
    for (const p of [...this.pages]) fn(p);
  }

  deviceSessionsChanged(): void {
    this.broadcast({ t: 'device.sessions' });
  }

  /** Records that the user used page p idleMs ago. Pages report durations
   * rather than times, so their clocks do not matter. */
  markActive(p: Page, idleMs: number, opts?: ActiveReportOptions): void {
    const idle = Math.min(Math.max(idleMs, 0), this.options.maxIdleMs ?? 30 * 24 * 3600_000);
    const page = p as PageImpl;
    page.active = Date.now() - idle;
    page.activeSeq = ++this.seq;
    if (page.deviceClass !== 'mobile') {
      this.presence?.reportDesktop({
        sessionId: page.id,
        client: page.client,
        user: page.who.user,
        deviceClass: page.deviceClass,
        deviceId: page.deviceId,
        idleMs: idle,
        focused: opts?.focused ?? true,
        ...(opts?.screenLocked !== undefined ? { screenLocked: opts.screenLocked } : {}),
        ...(opts?.mobilePolicy !== undefined ? { mobilePolicy: opts.mobilePolicy } : {}),
      });
    }
  }

  /** The page that plays notification sounds: the one used most recently,
   * delegated to PresenceArbitrator so notification sound and mobile push
   * suppression share one source of truth. */
  soundPage(): Page | undefined {
    if (this.presence) {
      const id = this.presence.activeSoundPageId();
      if (id !== undefined) return this.pagesById.get(id);
    }
    let best: PageImpl | undefined;
    for (const p of this.pages) if (!best || p.active > best.active || (p.active === best.active && p.activeSeq > best.activeSeq)) best = p;
    return best;
  }

  get size(): number {
    return this.pages.size;
  }
}
