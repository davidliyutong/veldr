// The pages connected to /ws, the event channel of the clients (the
// browser UI, the desktop app's page and shell): machines, program windows,
// agents, settings, keybindings, VS Code's bridge, downloads. Terminals
// have their own channel (/api/v1/term). Messages are JSON objects with a
// type t; what arrives is dispatched by t to whoever handles it. A message
// about a machine or a plugin reaches only the pages whose caller may read
// it as a request would (docs/features/08-web-access-and-security.md): each
// sender asks the page's caller.
import type { Logger } from '#shared/lib/log.ts';
import type { Access, AccessChangeEvent, DeviceClass, Level } from './access/index.ts';
import type { Caller } from './access/caller.ts';
import type { Audit, Who } from './audit.ts';
import { CloseCode, parseJSON, type Channel, type ChannelHandlers } from './channel.ts';
import { normalizeMobilePushPolicy, PresenceArbitrator, type MobilePushPolicy } from './devices/presence.ts';
import type { Client } from './http/env.ts';
import type { EventChannel, Owner, WsEventOwnership } from './ownership.ts';

/** A message from a page: its type and what else it carries. */
export type Inbound = { t: string } & Record<string, unknown>;

export interface Page {
  readonly id: string;
  readonly client: Client;
  /** The user's level (access/): below operate a page only watches: no
   * reconnects, no theme changes. */
  readonly level: Level;
  readonly who: Who;
  readonly deviceClass?: DeviceClass;
  readonly deviceId?: string;
  /** Its level on each machine now, as a request to the machine's routes
   * gets it (access/caller.ts): what a message naming a machine may do.
   * Without it, no such message is served. */
  readonly caller?: Caller;
  /** Live untagged hub-level authorization for this page's user/client
   * (undefined for tag-only or disabled users). */
  readonly hubLevel?: () => Level | undefined;
  send(msg: object): void;
  close(): void;
}

/** What a page's request tells of it. */
export interface PageInfo {
  client: Client;
  level: Level;
  who: Who;
  deviceClass?: DeviceClass;
  deviceId?: string;
  caller?: Caller;
  hubLevel?: () => Level | undefined;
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
  private _level: Level;
  readonly who: Who;
  readonly deviceClass?: DeviceClass;
  readonly deviceId?: string;
  readonly caller?: Caller;
  readonly hubLevel?: () => Level | undefined;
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
    this._level = info.level;
    this.who = info.who;
    this.deviceClass = info.deviceClass;
    this.deviceId = info.deviceId;
    this.caller = info.caller;
    this.hubLevel = info.hubLevel;
    this.pages = pages;
  }

  get level(): Level {
    return this._level;
  }

  setLevel(level: Level): void {
    this._level = level;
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

export class Pages {
  readonly options: PagesOptions;
  readonly maxBuffered: number;
  private readonly pages = new Set<PageImpl>();
  private readonly pagesById = new Map<string, PageImpl>();
  private readonly handlers = new Map<string, (p: Page, m: Inbound) => void>();
  private readonly inboundOwners = new Map<string, Owner>();
  private readonly outboundOwners = new Map<string, Owner>();
  private readonly defaultOwner: Owner;
  private readonly openers: Array<(p: Page) => (() => void) | void> = [];
  private readonly presence?: PresenceArbitrator;
  private nextId = 0;
  private seq = 0;

  constructor(o: PagesOptions) {
    this.options = o;
    this.maxBuffered = o.maxBuffered ?? 8 << 20;
    this.defaultOwner = o.defaultOwner ?? 'backend';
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
    }
  }

  /** Inbound message types currently registered via on(), sorted. */
  handledTypes(): readonly string[] {
    return [...this.handlers.keys()].sort();
  }

  /** Declares an outbound event tag emitted on this channel (used to generate
   * `WS_EVENTS` in `kernel/ownership.ts` and `spec/hub-api/snapshot.json`). */
  declareOutbound(type: string, owner: Owner = this.defaultOwner): void {
    const existing = this.outboundOwners.get(type);
    if (existing && existing !== owner) {
      throw new Error(`pages: outbound event '${type}' declared with conflicting owners (${existing} vs ${owner})`);
    }
    this.outboundOwners.set(type, owner);
  }

  /** All inbound and outbound events registered on this channel. */
  declaredEvents(channel: EventChannel): WsEventOwnership[] {
    const out: WsEventOwnership[] = [];
    for (const type of [...this.handlers.keys()].sort()) {
      out.push({ type, direction: 'in', owner: this.inboundOwners.get(type) ?? this.defaultOwner, channel });
    }
    for (const type of [...this.outboundOwners.keys()].sort()) {
      out.push({ type, direction: 'out', owner: this.outboundOwners.get(type)!, channel });
    }
    return out;
  }

  /** Handles the messages of type t. */
  on(t: string, fn: (p: Page, m: Inbound) => void, owner: Owner = this.defaultOwner): void {
    if (this.handlers.has(t)) throw new Error(`pages: ${t} is handled already`);
    this.handlers.set(t, fn);
    this.inboundOwners.set(t, owner);
  }

  /** Runs fn for each page that connects, after it is listed: it sends the
   * page what it starts from and may subscribe it to updates; what it
   * returns runs when the page goes. */
  onOpen(fn: (p: Page) => (() => void) | void): void {
    this.openers.push(fn);
  }

  /** Adopts a /ws channel. */
  connect(ch: Channel, info: PageInfo): ChannelHandlers {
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
    return {
      message: (data) => {
        const m = parseJSON(data);
        if (typeof m !== 'object' || m === null || typeof (m as Inbound).t !== 'string') return;
        const fn = this.handlers.get((m as Inbound).t);
        try {
          fn?.(p, m as Inbound);
        } catch (e) {
          this.options.logger(`ws: ${(m as Inbound).t}: ${(e as Error).message}`);
        }
      },
      close: () => {
        this.pages.delete(p);
        this.pagesById.delete(id);
        this.presence?.removeDesktopSession(id);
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

  /** Runs fn for every connected page: what differs by its caller's grants
   * (the machines it may know of). */
  each(fn: (p: Page) => void): void {
    for (const p of [...this.pages]) fn(p);
  }

  /** Re-evaluates live authorization for every connected page immediately
   * after an access mutation: revoked or disabled users are closed at once,
   * while remaining pages receive an updated live level and {t: 'access'} push. */
  reconcileAccess(access: Access, ev: AccessChangeEvent): void {
    for (const p of [...this.pages]) {
      if (!access.hasAnyGrant(p.who, p.client)) {
        p.close(CloseCode.PolicyViolation);
        continue;
      }
      const next = access.levelOf(p.who, p.client, []);
      p.setLevel(next ?? 'view');
      p.send({ t: 'access', rev: ev.rev, kind: ev.kind, level: next ?? null });
    }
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
