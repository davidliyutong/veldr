// The manual remote forwards as the desktop app keeps them (remoteForwards.ts):
// `remote-forwards.json` in the app's data directory (0600, in a 0700
// directory, replaced whole), `{version: 1, forwards: [...]}`, each for one
// Hub, one device identity, one machine and port, with the local port it had,
// its label and when it was made. At most `MAX_SAVED_REMOTE_FORWARDS`; what is
// read is checked, since any program of the user can write the file: an entry
// that is no forward is left out.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { HUB_ID_RE } from '../policy';
import { sanitizeForwardLabel } from './loopback';

export const REMOTE_FORWARDS_FILE = 'remote-forwards.json';
export const MAX_SAVED_REMOTE_FORWARDS = 32;

export interface SavedRemoteForward {
  hubId: string;
  /** The device identity the forward was made with. */
  deviceId: string;
  m: string;
  port: number;
  /** The local port it had, the only one it is made on again. */
  local: number;
  label?: string;
  created: string;
}

export interface RemoteForwardStore {
  load(): SavedRemoteForward[];
  save(all: SavedRemoteForward[]): void;
}

/** A device identity: the public key's hex. */
const DEVICE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
/** A machine's id, as the host contract takes it (`SAFE_TAB_ID_RE`). */
const MACHINE_ID_RE = /^[A-Za-z0-9._:@/-]{1,128}$/;
const portIn = (v: unknown, min: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= 65535;

/** The forwards of `text`, the file's content; none for what is no such file. */
export function parseSavedRemoteForwards(text: string): SavedRemoteForward[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return [];
  }
  const list = (raw as { version?: unknown; forwards?: unknown } | null)?.forwards;
  if ((raw as { version?: unknown } | null)?.version !== 1 || !Array.isArray(list)) return [];
  const out: SavedRemoteForward[] = [];
  const seen = new Set<string>();
  for (const item of list as Array<Record<string, unknown> | null>) {
    if (!item || typeof item !== 'object') continue;
    const { hubId, deviceId, m, port, local, label, created } = item;
    if (typeof hubId !== 'string' || !HUB_ID_RE.test(hubId)) continue;
    if (typeof deviceId !== 'string' || !DEVICE_ID_RE.test(deviceId)) continue;
    if (typeof m !== 'string' || !MACHINE_ID_RE.test(m)) continue;
    if (!portIn(port, 1) || !portIn(local, 1024)) continue;
    if (typeof created !== 'string' || created.length > 64) continue;
    const k = `${hubId}\0${deviceId}\0${m}\0${port}`;
    if (seen.has(k)) continue;
    seen.add(k);
    const clean = sanitizeForwardLabel(typeof label === 'string' ? label : undefined);
    out.push({ hubId, deviceId, m, port, local, ...(clean ? { label: clean } : {}), created });
    if (out.length >= MAX_SAVED_REMOTE_FORWARDS) break;
  }
  return out;
}

/** The store in `file`. */
export function fileRemoteForwardStore(file: string): RemoteForwardStore {
  return {
    load() {
      let text: string;
      try {
        text = readFileSync(file, 'utf8');
      } catch {
        return [];
      }
      return parseSavedRemoteForwards(text);
    },
    save(all) {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      const tmp = join(dirname(file), `.remote-forwards.${process.pid}.tmp`);
      writeFileSync(tmp, JSON.stringify({ version: 1, forwards: all.slice(0, MAX_SAVED_REMOTE_FORWARDS) }, null, 2) + '\n', {
        mode: 0o600,
      });
      renameSync(tmp, file);
    },
  };
}
