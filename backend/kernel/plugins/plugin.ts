import type { ContributionPoint, ServiceToken } from '../../../packages/services/src/index.ts';
import type { CatalogEntry, CorePlugin } from './catalog.ts';
import type { Collection, Context, ServiceRef, ReleaseTarget, CatalogView } from './runtime.ts';
import type { Declarations } from './declarations.ts';

type Manifest = CatalogEntry['manifest'];
type Dependency<M extends Manifest, K extends 'requires' | 'uses' | 'provides'> = M['hub'][K] extends readonly (infer Id extends string)[]
  ? Id
  : never;
type From<Id extends string> = { readonly pluginId: Id };

export type PluginContext<M extends Manifest> = Omit<
  Context,
  'required' | 'optional' | 'releaser' | 'provide' | 'contribute' | 'contributions' | 'catalog'
> & {
  required<T>(token: ServiceToken<T> & From<Dependency<M, 'requires'>>): T;
  optional<T>(token: ServiceToken<T> & From<Dependency<M, 'uses'>>): ServiceRef<T>;
  releaser<A>(token: ServiceToken<ReleaseTarget<A>> & From<Dependency<M, 'uses'>>): (request: A) => Promise<void>;
  provide<T>(token: ServiceToken<T> & From<M['id']> & { id: `${M['id']}.${Dependency<M, 'provides'>}` }, value: NoInfer<T>): void;
  contribute<T>(point: ContributionPoint<T> & From<Dependency<M, 'uses'> | Dependency<M, 'requires'>>, value: NoInfer<T>): void;
  contributions<T>(point: ContributionPoint<T> & From<M['id']>): Collection<T>;
  catalog<T>(point: ContributionPoint<T> & From<M['id']>): CatalogView<T>;
};

export const service =
  <T>() =>
  <const M extends Manifest, const K extends Dependency<M, 'provides'>>(manifest: M, name: K) =>
    Object.freeze({ pluginId: manifest.id as M['id'], id: (manifest.id + '.' + name) as `${M['id']}.${K}` }) as ServiceToken<T> &
      From<M['id']> & { readonly id: `${M['id']}.${K}` };

export const contribution =
  <T>() =>
  <const M extends Manifest>(manifest: M, name: string) =>
    Object.freeze({ pluginId: manifest.id, id: manifest.id + '.' + name }) as ContributionPoint<T> & From<M['id']>;

export type HubPlugin = CorePlugin;

export function defineHubPlugin<const M extends Manifest>(
  manifest: M,
  declarations: Declarations,
  activate: (context: PluginContext<M>) => void | Promise<void>,
): HubPlugin {
  if (declarations.id !== manifest.id) throw Error('inconsistent plugin declaration');
  return {
    manifest,
    declarations: () => declarations,
    load: async () => ({ activate }),
  };
}
