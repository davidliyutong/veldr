// Atomic, symlink-safe 0600 persistence for Cloud credentials (`<data>/hub-cloud.json`).
import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { normalizeX25519Pubkey } from '../../devices/index.ts';
import { cloudUrlRefusal, normalizeCloudUrl } from '../listen.ts';
import { isRecord, type CloudCredentials } from './types.ts';

interface PersistedCloudFile {
  version?: 1;
  url: string;
  token: string;
  user: {
    id: string;
    username: string;
    email?: string | null;
    displayName?: string | null;
  };
  savedAt: number;
  cloudDevices?: Record<string, string>;
}

/** Loads persisted Cloud credentials from `filePath` (refuses symlinks, enforces mode 0600). */
export function loadCloudCredentials(filePath: string): CloudCredentials | null {
  if (!filePath) return null;
  const st = lstatSync(filePath, { throwIfNoEntry: false });
  if (!st) return null;
  if (!st.isFile()) throw new Error(`${filePath}: not a regular file`);
  if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
    chmodSync(filePath, 0o600);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (e) {
    throw new Error(`${filePath}: invalid JSON: ${(e as Error).message}`);
  }
  if (!isRecord(parsed)) throw new Error(`${filePath}: expected JSON object`);
  const d = parsed as Partial<PersistedCloudFile>;
  if (d.version !== undefined && d.version !== 1) throw new Error(`${filePath}: unsupported credentials version ${String(d.version)}`);
  if (typeof d.url !== 'string' || !d.url.trim() || cloudUrlRefusal(d.url.trim())) {
    throw new Error(`${filePath}: invalid cloud url`);
  }
  if (typeof d.token !== 'string' || !d.token.trim()) {
    throw new Error(`${filePath}: invalid token`);
  }
  if (!isRecord(d.user) || typeof d.user.id !== 'string' || !d.user.id || typeof d.user.username !== 'string' || !d.user.username) {
    throw new Error(`${filePath}: invalid user`);
  }
  const savedAt = typeof d.savedAt === 'number' && Number.isFinite(d.savedAt) ? d.savedAt : Date.now();
  const cloudDevices: Record<string, string> = {};
  if (isRecord(d.cloudDevices)) {
    for (const [k, v] of Object.entries(d.cloudDevices)) {
      const hex = normalizeX25519Pubkey(k);
      if (hex && typeof v === 'string' && v.trim()) {
        cloudDevices[hex] = v.trim();
      }
    }
  }
  return {
    url: normalizeCloudUrl(d.url),
    token: d.token,
    user: {
      id: d.user.id,
      username: d.user.username,
      email: typeof d.user.email === 'string' ? d.user.email : null,
      displayName: typeof d.user.displayName === 'string' ? d.user.displayName : null,
    },
    savedAt,
    ...(Object.keys(cloudDevices).length > 0 ? { cloudDevices } : {}),
  };
}

/** Saves Cloud credentials atomically with mode 0600, refusing symlinks. */
export function saveCloudCredentials(filePath: string, creds: CloudCredentials): void {
  if (!filePath) return;
  const existing = lstatSync(filePath, { throwIfNoEntry: false });
  if (existing && !existing.isFile()) {
    throw new Error(`${filePath}: refusing to overwrite non-regular file`);
  }
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.hub-cloud-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
  const payload: PersistedCloudFile = {
    version: 1,
    url: normalizeCloudUrl(creds.url),
    token: creds.token,
    user: {
      id: creds.user.id,
      username: creds.user.username,
      email: creds.user.email,
      displayName: creds.user.displayName,
    },
    savedAt: creds.savedAt,
    ...(creds.cloudDevices && Object.keys(creds.cloudDevices).length > 0 ? { cloudDevices: { ...creds.cloudDevices } } : {}),
  };
  let fd = -1;
  try {
    fd = openSync(tmp, 'wx', 0o600);
    writeSync(fd, JSON.stringify(payload, null, 2) + '\n', 0, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = -1;
    if (process.platform !== 'win32') chmodSync(tmp, 0o600);
    renameSync(tmp, filePath);
    if (process.platform !== 'win32') chmodSync(filePath, 0o600);
  } catch (err) {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error
      }
    }
    try {
      unlinkSync(tmp);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

/** Removes persisted Cloud credentials file when present (refuses symlinks). */
export function removeCloudCredentials(filePath: string): void {
  if (!filePath) return;
  const st = lstatSync(filePath, { throwIfNoEntry: false });
  if (!st) return;
  if (!st.isFile()) throw new Error(`${filePath}: refusing to remove non-regular file`);
  unlinkSync(filePath);
}
