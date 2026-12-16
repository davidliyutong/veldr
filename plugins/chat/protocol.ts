// The chat feature's action on a machine (docs/features/37-agent-chats.md),
// as the machine side serves it (features/chat/machine): open gives a
// stream to the machine's chat host (a hidden terminal of the machine's
// terminal core, which the machine side starts, replaces when it is of
// another build, and never lets the hub name). After the reply the stream
// carries the chat host's protocol (#shared/proto/chatproto) as it is, the
// host's Hello first.
import { z } from '../../backend/shared/vendor/zod.ts';
import { MODES as chatModes } from '../../backend/shared/proto/chatproto/index.ts';
import { defineProtocol } from '../../backend/shared/proto/protocol.ts';
export {
  compileHarnessPlan,
  compileHarnessPreview,
  coreHarnessConfigFromSettings,
  type CompiledHarnessPlan,
  type CoreHarnessConfig,
  type HarnessCompileInput,
  type HarnessSurface,
  type ManagedHarnessState,
} from './shared/harness/index.ts';

/** The machine side's answer to an open that may not start the chat host
 * (start false) when none serves. */
export const NOT_RUNNING = 'not_running';

const sdkPinSchema = z.object({
  name: z.string().max(128).optional(),
  version: z.string().max(64),
  file: z.string().max(128),
  integrity: z.string().max(128),
  entry: z.string().max(128),
  entrySha256: z.string().max(64),
  files: z.array(z.string().max(128)).min(1).max(32).optional(),
});

export type SdkWirePin = z.infer<typeof sdkPinSchema>;

export const chatProtocol = defineProtocol('chat', {
  /** A connection to the machine's chat host. Without start (false), only
   * to a host that serves already (else not_running); with it the machine
   * starts one when none does, within 15 s (start_failed), or answers
   * upgrading while a host of another build makes way. */
  open: { params: z.object({ start: z.boolean().optional() }), result: z.unknown(), stream: true },
  /** Only confirmed by a different, compatible host after the old one exited. */
  restart: {
    params: z.object({}),
    result: z.object({ version: z.string().min(1).max(128), modes: z.array(z.enum(chatModes)).optional() }),
    timeoutMs: 90000,
  },
  /** Anthropic's Agent SDK, which the chat host loads for Claude Code's
   * chats (claudesdk.ts): whether the pinned version is installed; given
   * url, a machine without it downloads the pinned tarball from there itself
   * (curl or wget), fetched saying it did, error saying why it could not.
   * Optional pin carries an active deps override/manifest pin (older nodes
   * ignore unknown fields). */
  sdk: {
    params: z.object({ url: z.string().max(2048).optional(), pin: sdkPinSchema.optional() }),
    result: z.object({
      installed: z.boolean(),
      fetched: z.boolean().optional(),
      version: z.string().max(64).optional(),
      error: z.string().optional(),
    }),
    timeoutMs: 6 * 60_000,
  },
  /** The hub's upload of the SDK's pinned tarball: after the reply, the
   * tarball in chunks (agentproto's ChunkWriter), then a second line,
   * {ok} once it is installed, else {ok: false, error}. */
  sdkUpload: { params: z.object({ pin: sdkPinSchema.optional() }), result: z.unknown(), stream: true },
});

/** Public HTTP/protocol error codes emitted by the chat feature. */
export const ERROR_CODES = [
  'already_superseded',
  'auth_required',
  'bad_request',
  'cancelled',
  'chat_host_outdated',
  'chat_unavailable',
  'collab_mcp_disabled',
  'handed_over',
  'isolation_failed',
  'not_found',
  'provider_error',
  'quota_exceeded',
  'rate_limited',
  'sdk_missing',
  'sdk_unavailable',
  'start_agent_failed',
  'start_failed',
  'timeout',
  'upgrade_required',
  'upgrading',
] as const;
