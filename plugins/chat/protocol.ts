// The chat feature's action on a machine (docs/features/37-agent-chats.md),
// as the machine side serves it (features/chat/machine): open gives a
// stream to the machine's chat host (a hidden terminal of the machine's
// terminal core, which the machine side starts, replaces when it is of
// another build, and never lets the hub name). After the reply the stream
// carries the chat host's protocol (#shared/proto/chatproto) as it is, the
// host's Hello first.
import { z } from '../../backend/shared/vendor/zod.ts';
import { MODES as chatModes } from '../../backend/shared/contracts/chatproto.ts';
import { defineProtocol } from '../../backend/shared/contracts/protocol.ts';
export { compileHarnessPreview } from './shared/harness/index.ts';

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

const jsRuntimePinSchema = z.object({
  version: z.string().max(64),
  platform: z.string().max(32),
  file: z.string().max(128),
  sha256: z.string().max(64),
  sizeBytes: z.number().int().positive().optional(),
  entry: z.string().max(64).optional(),
});

export type JsRuntimeProtocolPin = z.infer<typeof jsRuntimePinSchema>;

export const chatProtocol = defineProtocol('chat', {
  /** A connection to the machine's chat host. Without start (false), only
   * to a host that serves already (else not_running); with it the machine
   * starts one when none does, within 30 s (start_failed), or answers
   * upgrading while a host of another build makes way. needsRuntime: the
   * host it started is the built-in one because the machine has no runtime
   * for the standalone one (runtime below); told once per start. */
  open: { params: z.object({ start: z.boolean().optional() }), result: z.object({ needsRuntime: z.boolean().optional() }), stream: true },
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
  /** Checks whether the machine has a qualifying external JS runtime (Tier 1:
   * node >= 22.13.0 or bun >= 1.4.0) or verified managed js-runtime (Tier 2); when
   * neither is present and url is given, downloads and installs the pinned
   * archive into <base>/deps/js-runtime/<version>/. */
  runtime: {
    params: z.object({ url: z.string().max(2048).optional(), pin: jsRuntimePinSchema.optional() }),
    result: z.object({
      ready: z.boolean(),
      tier: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
      kind: z.enum(['node', 'bun', 'managed', 'builtin']).optional(),
      version: z.string().max(64).optional(),
      platform: z.string().max(32).optional(),
      fetched: z.boolean().optional(),
      error: z.string().optional(),
    }),
    timeoutMs: 10 * 60_000,
  },
  /** The hub's offline upload of a pinned js-runtime archive: after the reply,
   * archive bytes in chunks (agentproto's ChunkWriter), then a second line
   * `{ok}` once verified and installed, else `{ok: false, error}`. */
  runtimeUpload: { params: z.object({ pin: jsRuntimePinSchema.optional() }), result: z.unknown(), stream: true },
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
