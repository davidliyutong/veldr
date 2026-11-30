// Wire protocol between hub and node for Agent Collaboration managed config
// distribution and session-only injection (backend/features/collab/machine.ts).
import { z } from 'zod';
import { defineProtocol } from '#shared/proto/protocol.ts';

const configFileSchema = z.object({
  path: z.string().min(1).max(512),
  content: z.string().max(256 * 1024),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

export const collabProtocol = defineProtocol('collab', {
  activateConfig: {
    params: z.object({
      version: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
      commitSha: z.string().regex(/^[0-9a-f]{7,64}$/),
      bundleDigest: z.string().regex(/^[0-9a-f]{64}$/),
      files: z.array(configFileSchema).max(256),
    }),
    result: z.object({
      activeVersion: z.string(),
      activePath: z.string(),
      retainedVersions: z.array(z.string()),
    }),
    timeoutMs: 30_000,
  },
  configStatus: {
    params: z.object({}),
    result: z.object({
      activeVersion: z.string().nullable(),
      activePath: z.string().nullable(),
      retainedVersions: z.array(z.string()),
    }),
    timeoutMs: 10_000,
  },
  sessionConfigEnv: {
    params: z.object({
      workspaceId: z.string().min(1).max(128),
      agentKind: z.string().min(1).max(32),
      sessionId: z.string().max(128).optional(),
      enabled: z.boolean(),
    }),
    result: z.object({
      env: z.record(z.string(), z.string()),
      configDir: z.string().nullable(),
      version: z.string().nullable(),
    }),
    timeoutMs: 10_000,
  },
});
