import { hubModules } from '#kernel/config/registry.ts';
import type { WsEventOwnership } from '#kernel/http/contract.ts';
import { declarations } from './declarations.ts';
import { hostEvents, hostRoutes } from './host-declarations.ts';

export const modules = hubModules(declarations);
export const routes = [
  ...hostRoutes.map((route) => ({ route, plugin: undefined })),
  ...declarations.flatMap((plugin) => plugin.routes.map((route) => ({ route, plugin }))),
];
export const events: readonly WsEventOwnership[] = [
  ...hostEvents,
  ...declarations.flatMap((plugin) =>
    (plugin.wsEvents ?? []).map((event) => ({
      ...event,
      owner: event.owner ?? plugin.owner ?? 'backend',
      channel: plugin.owner === 'ui' ? ('/api/ui/ws' as const) : ('/ws' as const),
    })),
  ),
];
