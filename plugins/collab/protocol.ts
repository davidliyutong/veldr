import { z } from '../../backend/shared/vendor/zod.ts';
import { defineProtocol } from '../../backend/shared/contracts/protocol.ts';
import { MANAGED_CONFIG_VERSION_RE } from '../../backend/shared/contracts/managedMcp.ts';

/** The mark a hub puts on its answer (the result's _meta) to a relayed
 * request that names an agent session without acting as it (tools/list):
 * whether the session is its own, so that a node of several hubs asks the
 * session's hub (machine/relay.ts relayToHubs), which learns from it that
 * the agent has its server. */
export const KNOWN_SESSION = 'knownSession';

const configFileSchema = z.object({
  path: z.string().min(1).max(512),
  content: z.string().max(256 * 1024),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

export const collabProtocol = defineProtocol('collab', {
  activateConfig: {
    params: z.object({
      version: z.string().regex(MANAGED_CONFIG_VERSION_RE),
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
  /** Stops injecting the active version (a node of an earlier build has no
   * such action: the hub says the node is outdated). */
  deactivateConfig: {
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

/** Public HTTP/protocol error codes emitted by the agent collaboration feature. */
export const ERROR_CODES = [
  'already_resolved',
  'already_superseded',
  'approval_already_used',
  'approval_expired',
  'approval_mismatch',
  'approval_not_found',
  'approval_not_granted',
  'bad_regex',
  'bad_request',
  'cannot_end_self',
  'chat_unavailable',
  'checksum_mismatch',
  'collab_mcp_disabled',
  'config_bundle_too_large',
  'config_file_exists',
  'config_file_too_large',
  'config_not_found',
  'config_repo_unavailable',
  'config_too_many_files',
  'credentials_forbidden',
  'duplicate_config_path',
  'executable_mcp_confirmation_required',
  'failed',
  'forbidden',
  'git_missing',
  'invalid_config_encoding',
  'invalid_config_path',
  'invalid_key',
  'invalid_mcp_json',
  'invalid_node',
  'invalid_opening',
  'invalid_params',
  'invalid_path',
  'invalid_session',
  'invalid_session_id',
  'invalid_terminal',
  'invalid_timeout',
  'invalid_url',
  'invalid_version',
  'invalid_view',
  'invalid_workspace',
  'machine_offline',
  'message_not_found',
  'message_too_large',
  'node_identity_refused',
  'node_push_unavailable',
  'non_transferable_data',
  'not_found',
  'not_stopped',
  'not_withdrawable',
  'notification_too_large',
  'outdated',
  'question_cancelled',
  'question_too_large',
  'recipient_not_found',
  'release_in_use',
  'reserved_mcp_name',
  'session_exists',
  'session_node_mismatch',
  'session_not_found',
  'session_principal_mismatch',
  'supersession_cycle',
  'terminal_node_mismatch',
  'terminals_unavailable',
  'text_too_large',
  'timeout',
  'too_many_approvals',
  'too_many_questions',
  'unauthenticated',
  'unavailable',
  'unknown_tool',
  'unsupported',
  'unsupported_agent_kind',
  'upgrade_required',
  'user_takeover',
  'workspace_busy',
  'workspace_disabled',
  'workspace_hub_mismatch',
  'workspace_unreachable',
] as const;
