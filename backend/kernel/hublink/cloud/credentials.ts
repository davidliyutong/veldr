// @state cloud-credentials | Hub and Cloud URL | login, logout, URL change or linked-device revocation | reload only regular files and check origin before reuse | disconnect removes persisted credentials | Cloud account binding and linked device keys
import { lstatSync, unlinkSync } from 'node:fs';
import { readPrivateJson, write } from '#shared/host/userfile.ts';
import { normalizeX25519Pubkey } from '../../devices/index.ts';
import { cloudUrlRefusal, normalizeCloudUrl } from '../listen.ts';
import { z } from 'zod';
import type { CloudCredentials } from './types.ts';

const persistedCloudFile = z.object({
  version: z.literal(1).optional(),
  url: z
    .string()
    .trim()
    .min(1)
    .refine((url) => !cloudUrlRefusal(url)),
  token: z.string().refine((token) => !!token.trim()),
  user: z.object({
    id: z.string().min(1),
    username: z.string().min(1),
    email: z.string().nullable().catch(null),
    displayName: z.string().nullable().catch(null),
  }),
  savedAt: z.number().catch(() => Date.now()),
  cloudDevices: z.record(z.string(), z.unknown()).catch({}).default({}),
});

/** Loads persisted Cloud credentials from `filePath` (refuses symlinks, enforces mode 0600). */
export function loadCloudCredentials(filePath: string): CloudCredentials | null {
  if (!filePath) return null;
  const parsed = readPrivateJson(filePath);
  if (parsed === undefined) return null;
  const result = persistedCloudFile.safeParse(parsed);
  if (!result.success) throw new Error(`${filePath}: invalid ${String(result.error.issues[0]?.path[0] ?? 'credentials')}`);
  const { url, token, user, savedAt, cloudDevices: devices } = result.data;
  const cloudDevices: Record<string, string> = {};
  for (const [key, value] of Object.entries(devices)) {
    const hex = normalizeX25519Pubkey(key);
    if (hex && typeof value === 'string' && value.trim()) cloudDevices[hex] = value.trim();
  }
  return {
    url: normalizeCloudUrl(url),
    token,
    user,
    savedAt,
    ...(Object.keys(cloudDevices).length ? { cloudDevices } : {}),
  };
}

/** Saves Cloud credentials atomically with mode 0600, refusing symlinks. */
export function saveCloudCredentials(filePath: string, creds: CloudCredentials): void {
  if (!filePath) return;
  const existing = lstatSync(filePath, { throwIfNoEntry: false });
  if (existing && !existing.isFile()) {
    throw new Error(`${filePath}: refusing to overwrite non-regular file`);
  }
  const payload: z.input<typeof persistedCloudFile> = {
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
  write(filePath, JSON.stringify(payload, null, 2) + '\n');
}

/** Removes persisted Cloud credentials file when present (refuses symlinks). */
export function removeCloudCredentials(filePath: string): void {
  if (!filePath) return;
  const st = lstatSync(filePath, { throwIfNoEntry: false });
  if (!st) return;
  if (!st.isFile()) throw new Error(`${filePath}: refusing to remove non-regular file`);
  unlinkSync(filePath);
}
