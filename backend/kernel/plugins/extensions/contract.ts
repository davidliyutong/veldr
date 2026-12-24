import type { PackageManifest } from '#shared/plugins/package.ts';
import type { VerifiedPluginNative } from '#shared/plugins/native.ts';
import type { BinaryPort, Method } from '../../../../packages/services/src/rpc.ts';
import type { ActivationId } from '../../../../packages/hub-contract/src/plugins.ts';
import type { Who, AuditFields } from '../../audit.ts';
import type { Vars } from '../../http/env.ts';
import type { Machine } from '../../machines/machine.ts';
import type { SettingValue } from '../../config/settings/index.ts';
import type { Inbound, Page } from '../../pages.ts';
import type { Retirement } from '../activation.ts';
import { Fail, failOf } from '../../fail.ts';
import { RpcError } from '../../../../packages/services/src/rpc.ts';

// Leave room for the envelope around the largest agent reply.
export const MAX_FRAME = 72 << 20;
export type ExtensionProcess = {
  port: BinaryPort;
  pid?: number;
  exited: Promise<void>;
  kill(): void;
};
export type SpawnExtensionHost = (log: (line: string) => void) => ExtensionProcess;
export interface ExtensionHostProvider {
  supports(key: string, id: string): boolean;
  spawn: SpawnExtensionHost;
}
type Settings = Record<string, SettingValue>;
type Instance = { seq: number };
type RequestId = Instance & { request: number };
export type RequestData = RequestId & {
  method: string;
  url: string;
  headers: [string, string][];
  vars: Pick<Vars, 'who' | 'client' | 'sameHost' | 'trustedOrigin' | 'deviceClass'>;
  machine?: { id: string; local: boolean; state: ReturnType<Machine['state']> };
};
export type ResponseData = {
  status: number;
  headers: [string, string][];
  audit: AuditFields;
  event?: string;
  unchanged?: boolean;
  failure?: Failure;
};
export type PageData = Omit<Page, 'send' | 'close'>;
export type Prepared = {
  routes: string[];
  pages: boolean;
  forget: boolean;
  forgotten: boolean;
};
export type ToExtension = {
  prepare: Method<
    {
      key: string;
      manifest?: PackageManifest;
      native?: VerifiedPluginNative;
      activation: ActivationId;
      hubId: string;
      offline: boolean;
      path: string;
      settings: Settings;
    },
    Prepared
  >;
  request: Method<RequestData, ResponseData>;
  forget: Method<Instance & { machine: string }>;
  retire: Method<Instance & { reason: Retirement }>;
  ping: Method<null>;
};
export type ToCore = {
  call: Method<RequestId & { action: string; params: unknown; taskTrace?: string; timeoutMs?: number }, unknown>;
  reserve: Method<RequestId & { machines: readonly string[] }>;
};
export type ExtensionEvent = Instance &
  (
    | { t: 'commit' }
    | { t: 'settings'; values: Settings }
    | { t: 'forgotten'; machine: string }
    | { t: 'open'; page: PageData }
    | { t: 'close'; page: string }
    | { t: 'message'; page: string; message: Inbound }
  );
export type CoreEvent = Instance &
  (
    | { t: 'log'; text: string }
    | { t: 'audit'; who: Who | null; event: string; fields?: AuditFields }
    | { t: 'broadcast'; data: unknown; machine: string }
    | { t: 'send'; page: string; message: object }
    | { t: 'close'; page: string }
    | { t: 'fault' }
  );

export function failure(error: unknown) {
  const e = failOf(error);
  return { status: e.status, body: e.body() };
}
type Failure = ReturnType<typeof failure>;
// A plugin can attach structured recovery data (for example the current
// row on an optimistic conflict). Preserve the full public response.
class ForwardedFailure extends Fail {
  readonly #payload: Failure['body'];
  constructor({ status, body }: Failure) {
    super(body.error, status, body.message, { detail: body.detail });
    this.#payload = body;
  }
  override body() {
    return this.#payload;
  }
}
export const fromFailure = (error: Failure) => new ForwardedFailure(error);

export async function reply<T>(work: () => Promise<T>) {
  try {
    return { value: await work() };
  } catch (error) {
    const info = failure(error);
    throw new RpcError(info.body.error, info);
  }
}

export function remoteError(error: unknown): never {
  if (error instanceof RpcError && error.detail) throw fromFailure(error.detail as Failure);
  if (error instanceof RpcError) throw new Fail('plugin_unavailable', 503);
  throw error;
}
