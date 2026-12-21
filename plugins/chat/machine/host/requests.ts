// What the host takes from its clients, checked where it enters: a request
// (the one line after the hello) and an attached connection's commands. A
// member of another type than the protocol's refuses the line; members the
// protocol does not know are passed over, and null stands for left out.
import { z } from '../../../../backend/shared/vendor/zod.ts';
import type * as chat from '../../../../backend/shared/proto/chatproto/index.ts';

const str = z
  .string()
  .nullish()
  .transform((v) => v ?? undefined);
const bool = z
  .boolean()
  .nullish()
  .transform((v) => v ?? undefined);
/** A sequence number: a non-negative safe integer. */
const seq = z
  .number()
  .int()
  .nonnegative()
  .nullish()
  .transform((v) => v ?? undefined);
/** A number of the settings: an integer. */
const int = z
  .number()
  .int()
  .nullish()
  .transform((v) => v ?? undefined);
/** A finite number of the settings (e.g. autoCompactRatio). */
const num = z
  .number()
  .finite()
  .nullish()
  .transform((v) => v ?? undefined);

const managed = z
  .object({ enabled: z.boolean(), version: z.string() })
  .nullish()
  .transform((v) => v ?? undefined);

const settings = z.object({
  idleStopMinutes: int,
  maxLive: int,
  maxChats: int,
  retentionDays: int,
  maxTotalBytes: int,
  maxChatBytes: int,
  defaultMode: str,
  defaultModes: z
    .record(z.string(), z.string())
    .nullish()
    .transform((v) => v ?? undefined),
  allowFull: bool,
  contextWindowTokens: int,
  autoCompactRatio: num,
  globalInstructions: str,
});

const request = z.object({
  op: z.string(),
  kinds: z
    .array(z.string())
    .nullish()
    .transform((v) => v ?? undefined),
  kind: str,
  cwd: str,
  resume: str,
  import: bool,
  options: z
    .object({ model: str, effort: str, mode: str })
    .nullish()
    .transform((v) => v ?? undefined),
  env: z
    .record(z.string(), z.string())
    .nullish()
    .transform((v) => v ?? undefined),
  collab: bool,
  workspaceId: str,
  managed,
  chat: str,
  from: seq,
  tail: int,
  around: seq,
  before: seq,
  after: seq,
  limit: int,
  seq: seq,
  cursor: str,
  settings: settings.nullish().transform((v) => v ?? undefined),
  refresh: bool,
  upToSeq: seq,
  side: bool,
  title: str,
  targetKind: str,
  format: str,
  maxBytes: int,
});

const command = z.object({
  op: z
    .string()
    .nullish()
    .transform((v) => v ?? ''),
  id: z
    .string()
    .nullish()
    .transform((v) => v ?? ''),
  content: z
    .array(z.unknown())
    .nullish()
    .transform((v) => v ?? undefined),
  clientId: str,
  request: str,
  option: str,
  answers: z
    .record(z.string(), z.array(z.string()).nullable())
    .nullish()
    .transform((v) => (v ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, x ?? []])) : undefined)),
  cancelled: bool,
  config: str,
  value: str,
  message: str,
  delivery: str,
  title: str,
  task: str,
  seq: seq,
  restoreFiles: bool,
  instructions: str,
  managed,
});

export type Request = z.output<typeof request>;
export type Command = z.output<typeof command>;

function parsed<T>(schema: z.ZodType<T>, line: Buffer): T | null {
  let v: unknown;
  try {
    v = JSON.parse(line.toString('utf8'));
  } catch {
    return null;
  }
  const r = schema.safeParse(v);
  return r.success ? r.data : null;
}

/** The request of a line; null when it is no JSON object of the protocol. */
export const parseRequest = (line: Buffer): Request | null => parsed(request, line);

/** The command of a line; null when it is no JSON object of the protocol. */
export const parseCommand = (line: Buffer): (Command & chat.Command) | null => parsed(command, line) as (Command & chat.Command) | null;
