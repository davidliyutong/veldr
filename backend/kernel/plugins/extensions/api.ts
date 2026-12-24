import type { openPluginStorage } from '#shared/plugins/storage.ts';
import type { hubWorker } from '#shared/lib/hub-worker.ts';
import type { SettingValue } from '../../config/settings/index.ts';
import type { MachineCall } from '../../agent.ts';
import type { MachineView, Ctx } from '../../http/env.ts';
import type { HttpBindings } from '../bindings.ts';
import type { Metadata } from '../catalog.ts';
import type { Declarations } from '../declarations.ts';
import type { Context } from '../runtime.ts';
import type { MachinesListener } from '../../machines/manager.ts';

export type ExtensionCtx = Ctx<MachineView>;

/** APIs with a counterpart in the core. The HTTP handler never receives a
 * machine connection, only the identity and state of the admitted request. */
export type ExtensionContext = Pick<
  Context,
  'activation' | 'id' | 'hubId' | 'logger' | 'audit' | 'dispose' | 'start' | 'signal' | 'broadcast'
> & {
  worker: typeof hubWorker;
  /** An in-memory hub has no disk storage. */
  storage?: Omit<ReturnType<typeof openPluginStorage>, 'close'>;
  call: MachineCall<MachineView>;
  /** An action on the machine of the current request. */
  callMachine(action: string, params: unknown, signal?: AbortSignal): Promise<unknown>;
  http: HttpBindings<MachineView>;
  host: Pick<Context['host'], 'offline'>;
  /** Global values from this plugin's settings declarations. */
  settings: Pick<Context['settings'], 'path' | 'onChange'> & {
    get(key: string): SettingValue;
    bool(key: string): boolean;
    number(key: string): number;
    string(key: string): string;
  };
  machines: Pick<Context['machines'], 'onForget' | 'captureWrites'> & {
    subscribe(listener: Pick<MachinesListener, 'forgotten'>): () => void;
  };
  pages: Pick<Context['pages'], 'on' | 'onOpen'>;
  /** Loads this plugin's SHA-256 verified native N-API addon for the current host platform. */
  loadNativeAddon<T = Record<string, unknown>>(): T;
};

type Activate = (context: ExtensionContext) => void | Promise<void>;
export interface ExtensionPlugin extends Metadata {
  readonly activate: Activate;
}

export type ExtensionModules = ReadonlyMap<string, { readonly id: string; load(): Promise<ExtensionPlugin> }>;

export function defineExtensionPlugin(
  manifest: Metadata['manifest'] & { hub: { host: 'extension' } },
  declarations: Declarations,
  activate: Activate,
): ExtensionPlugin {
  if (declarations.id !== manifest.id) throw Error('inconsistent plugin declaration');
  return { manifest, declarations: () => declarations, activate };
}
