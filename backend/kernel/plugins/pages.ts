import { network } from '#shared/host/network.ts';
import type { z } from 'zod';
import type { Inbound, Page, Pages, PageRoutes } from '../pages.ts';
import type { Activation } from './activation.ts';
import type { Declarations } from './declarations.ts';
import { refusal, type HttpSlot } from './http.ts';

export interface Rejection {
  readonly request: z.ZodObject;
  readonly channel: 'plugin';
  readonly type: string;
  readonly fields: readonly string[];
  readonly response: z.ZodObject;
}
type Close = () => void | Promise<void>;
type Open = (page: Page) => Close | void;
type Handle = (page: Page, message: Inbound) => void | Promise<void>;
export interface PluginPages {
  on(type: string, handle: Handle): void;
  onOpen(open: Open): void;
  broadcast(message: object, to?: (page: Page) => boolean): void;
  soundPage(): Page | undefined;
}

export type PageSlot = Exclude<HttpSlot, { kind: 'active' }> | { kind: 'active'; pages: PageBindings };
export type Events = Pick<Declarations, 'wsEvents' | 'rejections' | 'owner'>;

function reject(id: string, target: Page, message: Inbound, mapping: Rejection, state: Exclude<HttpSlot, { kind: 'active' }>) {
  const request = mapping.request.safeParse(message);
  if (!request.success) return;
  const data = mapping.response.safeParse({
    ...Object.fromEntries(mapping.fields.map((key) => [key, request.data[key]])),
    t: mapping.type,
    code: refusal(state),
    transient: state.kind === 'activating' || state.kind === 'retiring',
  });
  if (data.success) target.send({ t: mapping.channel, plugin: id, m: '', data: data.data });
}

/** Reservations outlive individual activations, as does the underlying page. */
export function installPages(pages: PageRoutes, id: string, events: Events, current: () => PageSlot) {
  for (const [tag, rule] of Object.entries(events.rejections ?? {})) {
    if (
      !events.wsEvents?.some((e) => e.direction === 'in' && e.type === tag) ||
      rule.fields.some((key) => !Object.hasOwn(rule.request.shape, key) || !Object.hasOwn(rule.response.shape, key))
    )
      throw Error('invalid page rejection: ' + tag);
  }
  for (const event of events.wsEvents ?? []) {
    if (event.direction === 'out') pages.declareOutbound(event.type, event.owner);
    else
      pages.on(
        event.type,
        (page, message) => {
          const slot = current();
          if (slot.kind === 'active') slot.pages.receive(page, message);
          else {
            const rule = events.rejections?.[event.type];
            if (rule) reject(id, page, message, rule, slot);
          }
        },
        event.owner,
      );
  }
}

/** A Page handle belongs to one activation. Preserve equality within it
 * (e.g. soundPage) without exposing the transport to a late callback. */
export class PageBindings {
  readonly #owner: Activation;
  readonly #channel?: Pages;
  readonly #report: (error: unknown) => void;
  readonly #handlers = new Map<string, Handle>();
  readonly #openers: Open[] = [];
  readonly #connections = new Map<Page, { page: Page; cleanups: Close[] }>();
  readonly #in = new Set<string>();
  readonly #out = new Set<string>();
  readonly view: PluginPages;

  constructor(owner: Activation, events: Events, channel: Pages | undefined, check: () => void, report: (error: unknown) => void) {
    this.#owner = owner;
    this.#channel = channel;
    this.#report = report;
    for (const event of events.wsEvents ?? []) (event.direction === 'in' ? this.#in : this.#out).add(event.type);
    this.view = {
      on: (tag, handle) => {
        check();
        if (!this.#in.has(tag) || this.#handlers.has(tag)) throw Error('invalid page binding: ' + tag);
        this.#handlers.set(tag, handle);
      },
      onOpen: (open) => {
        check();
        this.#openers.push(open);
      },
      broadcast: (message, to) => {
        if (!this.#allow(message)) return;
        channel?.broadcast(
          message,
          to &&
            ((p) => {
              const view = this.#connections.get(p);
              return !!view && to(view.page);
            }),
        );
      },
      soundPage: () => {
        const p = channel?.soundPage();
        return p && this.#connections.get(p)?.page;
      },
    };
  }

  #allow(message: object) {
    if (this.#owner.signal.aborted) return false;
    this.#owner.assertActive();
    const { t, plugin } = message as Partial<Inbound>;
    if (t === 'plugin' && plugin === this.#owner.id.plugin) return true;
    if (!t || !this.#out.has(t)) throw Error('undeclared outbound event: ' + t);
    return true;
  }

  get observesPages() {
    return this.#openers.length > 0 || this.#handlers.size > 0;
  }

  validate() {
    if (this.#handlers.size !== this.#in.size) throw Error('unbound page event');
    this.#owner.stage(async () => {
      const results = await Promise.allSettled(
        [...this.#connections.values()].flatMap(({ cleanups }) => cleanups.map(async (close) => close())),
      );
      this.#connections.clear();
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    });
  }

  attach() {
    return this.#channel?.observe(this);
  }

  open(raw: Page) {
    if (this.#connections.has(raw) || !this.#owner.active) return;
    const page: Page = {
      id: raw.id,
      who: raw.who,
      client: raw.client,
      deviceClass: raw.deviceClass,
      deviceId: raw.deviceId,
      send: (message) => {
        if (this.#connections.has(raw) && this.#allow(message)) raw.send(message);
      },
      close: () => {
        if (this.#owner.active) raw.close();
      },
    };
    const cleanups: Close[] = [];
    this.#connections.set(raw, { page, cleanups });
    for (const open of this.#openers) {
      void this.#owner
        .run(() => {
          const close = open(page);
          if (close) {
            if (!this.#connections.has(raw)) return close();
            cleanups.push(close);
          }
        })
        .catch(this.#report);
    }
  }

  close(raw: Page) {
    const connection = this.#connections.get(raw);
    if (!connection) return;
    this.#connections.delete(raw);
    for (const close of connection.cleanups) void this.#owner.run(close).catch(this.#report);
  }

  receive(raw: Page, msg: Inbound) {
    const p = this.#connections.get(raw)?.page;
    if (p)
      void this.#owner
        .run(async () => {
          if (network) {
            await network.catalog({ op: 'dispatch', binding: this.#owner.id, endpoint: { kind: 'event', name: msg.t } });
            if (!this.#owner.active || this.#connections.get(raw)?.page !== p) return;
          }
          await this.#handlers.get(msg.t)!(p, msg);
        })
        .catch(this.#report);
  }
}
