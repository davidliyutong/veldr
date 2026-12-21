import type { PairedDevicesSnapshot, RevokeDeviceResult } from '@workspace/hub-contract/remote';
export type { PairedDevice as PairedDeviceInfo, PairedDevicesSnapshot } from '@workspace/hub-contract/remote';
import { apiResult, type ApiResult } from './accessApi';

export function fetchPairedDevices(signal?: AbortSignal): Promise<ApiResult<PairedDevicesSnapshot>> {
  return apiResult('/api/devices', { signal });
}

export function revokePairedDevice(deviceId: string): Promise<ApiResult<RevokeDeviceResult>> {
  return apiResult(`/api/devices/${encodeURIComponent(deviceId)}`, { method: 'DELETE' });
}
