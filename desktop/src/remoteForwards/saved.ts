// @state desktop-remote-forwards | Desktop profile, paired Hub, device, machine and remote port | pairing, manual edits, disabling or external file changes | restore known enabled rows at their recorded local ports | forget on stop, automatic mode, revocation or unpair only from a complete unchanged file | Desktop manual port forwards
import { CONTRACT_LIMITS, SAFE_TAB_ID_RE } from '@workspace/desktop-contract/contract/schema';
import { privateRecords, type RecordStore } from '../privateRecords';
import { isValidHubId } from '../policy';
import { forwardKey, sanitizeForwardLabel, type ForwardKey } from './loopback';

export const REMOTE_FORWARDS_FILE = 'remote-forwards.json';
export const MAX_SAVED_REMOTE_FORWARDS = CONTRACT_LIMITS.maxForwards;

export interface SavedRemoteForward extends ForwardKey {
  /** The local port it had, the only one it is made on again. */
  local: number;
  label?: string;
  created: string;
  /** Disabled by the user: not made until enabled. */
  disabled?: true;
}

export type RemoteForwardStore = RecordStore<SavedRemoteForward>;

/** A device identity: the public key's hex. */
const DEVICE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const portIn = (v: unknown, min: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= 65535;

function forwards(value: unknown, limit: number = MAX_SAVED_REMOTE_FORWARDS): SavedRemoteForward[] {
  const doc = value as { version?: unknown; forwards?: unknown } | null;
  if (doc?.version !== 1 || !Array.isArray(doc.forwards)) return [];
  const out: SavedRemoteForward[] = [];
  const seen = new Set<string>();
  for (const item of doc.forwards as Array<Record<string, unknown> | null>) {
    if (out.length >= limit) break;
    if (!item || typeof item !== 'object') continue;
    const { hubId, deviceId, m, port, local, label, created, disabled } = item;
    if (!isValidHubId(hubId)) continue;
    if (typeof deviceId !== 'string' || !DEVICE_ID_RE.test(deviceId)) continue;
    if (typeof m !== 'string' || !SAFE_TAB_ID_RE.test(m)) continue;
    if (!portIn(port, 1) || !portIn(local, 1024)) continue;
    if (typeof created !== 'string' || created.length > 64) continue;
    const k = forwardKey({ hubId, deviceId, m, port });
    if (seen.has(k)) continue;
    seen.add(k);
    const clean = sanitizeForwardLabel(typeof label === 'string' ? label : undefined);
    out.push({ hubId, deviceId, m, port, local, ...(clean ? { label: clean } : {}), created, ...(disabled === true ? { disabled } : {}) });
  }
  return out;
}

export function fileRemoteForwardStore(file: string): RemoteForwardStore {
  return privateRecords(file, 256 << 10, forwards, (rows) => ({ version: 1, forwards: rows }));
}
