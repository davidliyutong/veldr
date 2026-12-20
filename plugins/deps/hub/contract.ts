import type { DepsResolver, CachedMachineSdkStatus } from '../../../backend/plugin-api/artifacts.ts';
import { service, contribution } from '../../../backend/plugin-api/plugin.ts';
import { manifest } from '../manifest.gen.ts';

export const resolver = service<DepsResolver>()(manifest, 'resolver');
export const sdkStatus = contribution<(machine: string) => CachedMachineSdkStatus>()(manifest, 'sdkStatus');
