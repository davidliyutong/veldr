// @state window-access | Hub window | identity change | reload the connected hub identity | keep the current session only | Session identity
// @state-input hub-config | The transport identifies this window
import { create } from 'zustand';

import type { DeviceClass } from '@workspace/hub-contract/pairing';
export type { DeviceClass } from '@workspace/hub-contract/pairing';
export interface AccessStoreState {
  user: string | null;
  client: 'desktop' | 'remote';
  deviceClass: DeviceClass;
}

export const useAccess = create<AccessStoreState>(() => ({ user: null, client: 'desktop', deviceClass: 'desktop' }));

export function applySession(config: { user?: unknown; client?: unknown; device_class?: unknown }) {
  const user = typeof config.user === 'string' ? config.user : null;
  const client = config.client === 'remote' ? 'remote' : 'desktop';
  const deviceClass = config.device_class === 'mobile' ? 'mobile' : 'desktop';
  const current = useAccess.getState();
  if (current.user !== user || current.client !== client || current.deviceClass !== deviceClass) {
    useAccess.setState({ user, client, deviceClass });
  }
}

export interface AccessEvent {
  rev?: number;
  kind?: string;
}
const changes = new Set<(ev: AccessEvent) => void>();

export function subscribeAccessChanges(fn: (ev: AccessEvent) => void): () => void {
  changes.add(fn);
  return () => void changes.delete(fn);
}

export function notifyAccessChanged(event: AccessEvent): void {
  for (const fn of [...changes]) fn(event);
}
