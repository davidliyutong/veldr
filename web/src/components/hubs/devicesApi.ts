// HTTP client for the Hub's paired devices management endpoints (/api/devices).
import type { DeviceClass } from '../../access';
import { apiResult, type ApiResult } from '../../accessApi';

export interface PairedDeviceInfo {
  id: string;
  pubkey: string;
  name: string;
  user: string;
  deviceClass: DeviceClass;
  createdAt: number;
  lastSeen: number;
}

export interface PairedDevicesSnapshot {
  hubId: string;
  pubkey: string;
  rev: number;
  readOnly: boolean;
  maxDevices: number;
  devices: PairedDeviceInfo[];
  /** The ids of the devices with an open session (absent from hubs that predate it). */
  online?: string[];
}

export function fetchPairedDevices(): Promise<ApiResult<PairedDevicesSnapshot>> {
  return apiResult<PairedDevicesSnapshot>('/api/devices');
}

export function revokePairedDevice(deviceId: string): Promise<ApiResult<{ rev: number; revoked: string; disconnected: number }>> {
  return apiResult(`/api/devices/${encodeURIComponent(deviceId)}`, { method: 'DELETE' });
}
