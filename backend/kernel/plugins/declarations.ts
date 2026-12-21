import type { ContributionPoint } from '../../../packages/services/src/index.ts';
import type { Protocol } from '#shared/proto/protocol.ts';
import type { Rejection } from './pages.ts';
import type { StoreModule } from '../config/modules.ts';
import type { Owner, WsEventOwnership } from '../http/contract.ts';
import type { DeclaredRoute } from '../http/app.ts';
import type { HubManifest } from '#shared/plugins/manifest.ts';
import type { Operation } from '#shared/plugins/operations.ts';

export interface Route extends DeclaredRoute {
  readonly events?: readonly string[];
  // A path can name a machine without looking it up (e.g. proxy traffic).
  readonly guard?: true;
  /** Explicit grants for a machine's isolated workbench partition. */
  readonly workbench?: 'proxy' | 'status' | 'start';
  /** Removing a machine waits for all other writers of this identity. */
  readonly retiresMachine?: true;
}

export type WireProtocol = Readonly<Record<string, string | readonly string[] | Readonly<Record<string, number>>>>;

export interface Declarations extends StoreModule {
  readonly capabilities?: readonly string[];
  readonly protocols?: Readonly<Record<string, WireProtocol>>;
  readonly owner?: Owner;
  readonly uiCapabilities?: Readonly<Record<string, string>>;
  readonly operation?: Operation;
  readonly audit?: string;
  readonly wsEvents?: readonly (Pick<WsEventOwnership, 'direction' | 'type'> & { owner?: Owner })[];
  readonly errorCodes?: readonly string[];
  readonly routes: readonly Route[];
  readonly catalog?: readonly CatalogValues[];
  readonly rejections?: Readonly<Record<string, Rejection>>;
  readonly machineProtocol?: Protocol;
  readonly agentOps?: readonly string[];
  readonly forward?: true;
}

interface CatalogValues {
  readonly point: ContributionPoint<unknown>;
  readonly values: readonly { readonly id: string }[];
}

export function declareValues<T extends { readonly id: string }>(
  point: ContributionPoint<T>,
  values: readonly NoInfer<T>[],
): CatalogValues {
  return { point, values };
}

type RouteInput = Pick<Route, 'method' | 'path'> & Partial<Route>;
type Input = Omit<Declarations, 'routes' | 'id' | 'operation' | 'toggle' | 'defaultOff'> & { readonly routes: readonly RouteInput[] };

export function declareHub<const T extends Input>(
  { id, operation, hub }: { id: string; operation: Operation; hub: HubManifest },
  input: T,
) {
  if (typeof hub.toggle === 'string') {
    const setting = input.settings?.settings?.[hub.toggle];
    if (setting?.type !== 'bool' || setting.scope !== 'app' || setting.owner !== 'backend') throw Error('invalid hub toggle: ' + id);
  }
  const { routes, ...rest } = input;
  return {
    id,
    operation,
    owner: hub.owner,
    toggle: hub.toggle,
    defaultOff: hub.defaultOff,
    uiCapabilities: hub.uiCapabilities,
    ...rest,
    routes: routes.map((route): Route => ({
      kind: 'http',
      owner: input.owner ?? hub.owner ?? 'backend',
      operation,
      ...(route.guard ? { machineParam: 'id' } : {}),
      ...route,
    })),
  } satisfies Declarations;
}
