// HTTP client for the Hub's paired devices management endpoints (/api/devices).
import type { DeviceClass } from '../../access';
import type { ApiResult } from '../../accessApi';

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
}

async function request<T>(method: string, url: string): Promise<ApiResult<T>> {
  try {
    const r = await fetch(url, { method });
    const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
    if (!r.ok) {
      return {
        ok: false,
        error: typeof j.error === 'string' && j.error ? j.error : 'failed',
        message: typeof j.message === 'string' ? j.message : undefined,
      };
    }
    return { ok: true, data: j as T };
  } catch {
    return { ok: false, error: 'network' };
  }
}

export function fetchPairedDevices(): Promise<ApiResult<PairedDevicesSnapshot>> {
  return request<PairedDevicesSnapshot>('GET', '/api/devices');
}

export function revokePairedDevice(deviceId: string): Promise<ApiResult<{ rev: number; revoked: string; disconnected: number }>> {
  return request('DELETE', `/api/devices/${encodeURIComponent(deviceId)}`);
}
