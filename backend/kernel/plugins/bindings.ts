import type { Hono, MiddlewareHandler } from 'hono';
import type { Ctx, Env, MachineView } from '../http/env.ts';
import type { Machine } from '../machines/machine.ts';
import type { Route } from './declarations.ts';

export type Handler<M extends MachineView = Machine> = (ctx: Ctx<M>, signal: AbortSignal) => Response | Promise<Response>;
type Group<M extends MachineView> = Pick<Hono<Env<M>>, 'get' | 'post' | 'put' | 'patch' | 'delete' | 'all'>;
export interface HttpBindings<M extends MachineView = Machine> {
  handle(route: Route, handler: Handler<M>): void;
  group(prefix: string): Group<M>;
  readonly api: Group<M>;
  readonly machine: Group<M>;
}
export type Handlers<M extends MachineView = Machine> = ReadonlyMap<Route, readonly MiddlewareHandler<Env<M>>[]>;

/** Keep Hono's handler inference, including JSON validation, but bind a
 * whole chain at once so that duplicate registrations cannot be merged. */
export function stageHttp<M extends MachineView = Machine>(id: string, routes: readonly Route[], check: () => void) {
  const handlers = new Map<Route, readonly MiddlewareHandler<Env<M>>[]>();
  const bind = (route: Route | undefined, chain: MiddlewareHandler<Env<M>>[]) => {
    check();
    if (!route || !routes.includes(route) || !chain.length || handlers.has(route)) throw Error('invalid route binding');
    handlers.set(route, chain);
  };
  const group = (prefix: string): Group<M> => {
    const method =
      (verb: string) =>
      (path: string, ...chain: MiddlewareHandler<Env<M>>[]) => {
        const full = path === '/' ? prefix : prefix + path;
        bind(
          routes.find((r) => r.method === verb && r.path === full),
          chain,
        );
        return api;
      };
    const api = {
      get: method('GET'),
      post: method('POST'),
      put: method('PUT'),
      patch: method('PATCH'),
      delete: method('DELETE'),
      all: method('ALL'),
    } as Group<M>;
    return api;
  };
  const http: HttpBindings<M> = {
    handle: (route, handler) => bind(route, [async (c) => handler(c, c.req.raw.signal)]),
    group,
    api: group('/api/p/' + id),
    machine: group('/api/m/:id/p/' + id),
  };
  return { http, handlers };
}
