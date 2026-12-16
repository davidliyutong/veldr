// The registry of the coding agents the terminals recognize: for each kind,
// its name, the AI usage plugin's provider of its subscription and whether
// that provider reads its rate limits, the command lines that start it,
// start it with a session chosen by the caller, continue a directory's
// latest conversation and resume a session by its id, the parser of its
// session transcripts, and how the chat host runs it headless (its chat
// spec: the adapter, the permission modes it offers, and how the hub's AI
// assistant runs it one-shot). It is data only and runs on every system the
// hub runs on.
//
// It is the one list of the agents: every feature's own list derives from
// it (docs/features/35-agent-native-view.md) — the chats, the AI provider
// registry's agent entries and their purposes and the agent collaboration's
// managed agents are the kinds with a chat spec; the AI assistant's one-shot
// subscriptions the chat specs with a oneShot; the AI usage plugin's
// providers, its status bar's choices and the sessions it prices the kinds'
// usageProvider, usageLimits and transcript.
//
// The ids are the detector's (features/agents/machine/detect/manifests), which the
// settings' list of agents names too; the registry's JSON
// (spec/generated/registry.json, key "agents") is what the web UI reads
// (packages/client-core/src/agents.ts). A kind's JSON carries only its chat's
// adapter, permission modes and one-shot isolation tier (which the UI says
// of an opt-in agent): the command, its environment, the session metadata
// and the one-shot's minimum version are a ChatSpec of their own
// (chatSpec), which stays on the machine's and the hub's side and is never
// part of a Kind.
//
// Adding a kind is a row here, a manifest and, for a native view of its
// conversations, a transcript parser; for chats, a chat spec whose adapter
// is one of ADAPTERS (the chat host's adapters); for the AI assistant, a
// oneShot its runner can keep to (an ephemeral home needs the ACP adapter's
// sandbox profile of the id); for AI usage, a reader of its provider.
import { Mode } from '#shared/proto/chatproto/chatproto.ts';

/** Stands for a session id in a command line's tokens. */
export const PLACEHOLDER = '{id}';

/** The adapters of the chat host, by the protocol they speak. */
export const Adapter = {
  /** Claude Code's SDK protocol (stream-json and control requests on stdin and stdout). */
  Claude: 'claude',
  /** Codex's app-server (JSON-RPC on stdio). */
  Codex: 'codex',
  /** The Agent Client Protocol on stdio. */
  ACP: 'acp',
  Pi: 'pi',
} as const;
export type AdapterName = (typeof Adapter)[keyof typeof Adapter];

/** The chat host's adapters. */
export const ADAPTERS: readonly AdapterName[] = Object.freeze(Object.values(Adapter));

/** One kind of coding agent, as the registry's JSON writes it. */
export interface Kind {
  /** The detector's id (the manifests' id), e.g. "claude". */
  id: string;
  /** The agent's name for people, e.g. "Claude Code". */
  title: string;
  /** The AI usage plugin's provider of the agent's subscription; absent
   * when it has none. The detector's "agy" is the provider "antigravity". */
  usageProvider?: string;
  /** The AI usage plugin reads the rate limits of the subscription of
   * usageProvider (its windows, which the status bar shows); absent when it
   * reads only the agent's spend (OpenCode, a client of many providers
   * without a quota of its own). */
  usageLimits?: boolean;
  /** The argv that starts the agent; absent for an agent the UIs do not
   * offer to start. */
  start?: string[];
  /** Appended to start to start the agent with a session id chosen by the
   * caller (PLACEHOLDER); absent when the agent takes none. */
  newSession?: string[];
  /** The command line, as tokens, that continues the directory's latest
   * conversation; absent when the agent has none. */
  continueLatest?: string[];
  /** The command line, as tokens, that resumes a session by its id
   * (PLACEHOLDER); absent when the agent has none. */
  resumeById?: string[];
  /** The format of the agent's session transcripts ("claude", "codex"),
   * which sessions are found and read in; absent for an agent whose
   * transcripts are not read. */
  transcript?: string;
  /** Present for an agent the chat host runs headless: its adapter, its
   * permission modes and, for an agent the hub's AI assistant runs one-shot,
   * the isolation tier of those runs (its chat spec's oneShot.isolation)
   * only; chatSpec has the rest, on the machine's and the hub's side. */
  chat?: { adapter: AdapterName; modes: Mode[]; isolation?: OneShotIsolation; privateSessions?: true };
}

/** How isolated the hub's AI assistant runs an agent for one-shot text
 * (features/ai/providers/subscription-runner.ts): strict, the program's own flags turn off
 * its tools, MCP, hooks, project configuration and persistence; an
 * ephemeral home, it runs in a temporary 0700 home with a verified copy of
 * its credentials and empty MCP and hooks configurations (the ACP adapter's
 * sandbox profile of its id); opt_in, it shares the user's home and sign-in,
 * run only once ai.allowOptInSubscriptions is on and never to probe. */
export type OneShotIsolation = 'strict' | 'ephemeral_home' | 'opt_in';

/** The isolation tiers, the strictest first. */
export const ONE_SHOT_ISOLATIONS: readonly OneShotIsolation[] = Object.freeze(['strict', 'ephemeral_home', 'opt_in'] as const);

/** How the hub's AI assistant runs an agent one-shot. */
export interface OneShot {
  /** Its isolation tier; opt_in is not verified until the user opts in. */
  isolation: OneShotIsolation;
  /** The oldest version of the agent's program that has every flag the
   * tier relies on; absent for any. */
  minVersion?: string;
}

/** How the chat host runs an agent headless. Only adapter, modes, session sharing and the
 * one-shot's isolation leave the machine's side (a Kind's chat): the
 * command, its environment, the session metadata and the one-shot's minimum
 * version are in no kind's JSON. */
export interface ChatSpec {
  /** The protocol the agent speaks (ADAPTERS). */
  adapter: AdapterName;
  /** Whether the runtime can attach the built-in collaboration server. */
  collaboration?: boolean;
  /** The host owns a separate namespace, so a terminal cannot open the session. */
  privateSessions?: true;
  /** The permission modes (chatproto MODES) a chat with the agent can start
   * in, as its adapter maps them to the agent's own: the choices of the
   * setting chat.permissionMode.<id>. */
  modes: Mode[];
  /** How the hub's AI assistant runs the agent for one-shot text; absent
   * for an agent it does not run. */
  oneShot?: OneShot;
  /** How the adapter runs: 'process' spawns argv[0] resolved via PATH (default);
   * 'embedded' runs in-process inside the chat host with no external binary. */
  runtime?: 'process' | 'embedded';
  /** The command the adapter adds its protocol's own arguments to; argv[0]
   * is looked up in the user's PATH and is the program start runs too. Empty
   * for an embedded runtime. */
  argv: string[];
  /** Added to the agent's environment; absent for nothing. */
  env?: Record<string, string>;
  /** The _meta of ACP's session/new (an ACP agent's settings that are not
   * in the protocol), a JSON object; absent for none. */
  newSessionMeta?: Record<string, unknown>;
}

/** A runtime without a safe fallback when full access is revoked. */
export const requiresFull = (spec: ChatSpec): boolean => spec.modes.length === 1 && spec.modes[0] === Mode.Full;

/** An agent's command line, as tokens. */
const argv = (s: string): string[] => s.split(/\s+/).filter((t) => t !== '');

interface Row {
  kind: Kind;
  chat?: ChatSpec;
}

/** A row, its kind's members in the registry JSON's order and only those
 * given. */
function row(k: Kind, chat?: ChatSpec): Row {
  const kind: Kind = { id: k.id, title: k.title };
  if (k.usageProvider !== undefined) kind.usageProvider = k.usageProvider;
  if (k.usageLimits) kind.usageLimits = true;
  if (k.start !== undefined) kind.start = k.start;
  if (k.newSession !== undefined) kind.newSession = k.newSession;
  if (k.continueLatest !== undefined) kind.continueLatest = k.continueLatest;
  if (k.resumeById !== undefined) kind.resumeById = k.resumeById;
  if (k.transcript !== undefined) kind.transcript = k.transcript;
  if (chat) {
    kind.chat = { adapter: chat.adapter, modes: [...chat.modes] };
    if (chat.oneShot) kind.chat.isolation = chat.oneShot.isolation;
    if (chat.privateSessions) kind.chat.privateSessions = true;
  }
  return chat ? { kind, chat } : { kind };
}

/** Every permission mode. */
const ALL_MODES: Mode[] = [Mode.Default, Mode.AcceptEdits, Mode.Plan, Mode.Full];

// The agents in the order the UIs offer them: those the command palette
// starts first, the others by id.
//
// The chats: Claude Code and Codex through their own protocols; Antigravity
// (`agy acp --stdio`), Kimi Code (`kimi acp`) and Grok (`grok agent
// --no-leader stdio`, its sessions told not to approve everything, which
// the user's always-approve setting would make them) through ACP. OpenCode
// has no chat: `opencode acp` listens on a TCP port without authentication.
// Kimi Code has no mode that edits without asking, Grok none that plans.
//
// The AI assistant's one-shots: Claude Code's flags (persistSession: false,
// tools: [], settingSources: [], strictMcpConfig, disableAllHooks,
// permissionMode: 'dontAsk') are there since 2.1.0 (verbatimPrompts is
// ignored before 2.1.248), Codex's since 0.172.0; Kimi Code and Grok keep
// their sign-in in files, copied into an ephemeral home; Antigravity's is
// in the macOS keychain and its home, which it shares.
const rows: readonly Row[] = [
  row(
    {
      id: 'claude',
      title: 'Claude Code',
      usageProvider: 'claude',
      usageLimits: true,
      start: argv('claude'),
      newSession: argv('--session-id ' + PLACEHOLDER),
      continueLatest: argv('claude --continue'),
      resumeById: argv('claude --resume ' + PLACEHOLDER),
      transcript: 'claude',
    },
    { adapter: Adapter.Claude, modes: ALL_MODES, argv: argv('claude'), oneShot: { isolation: 'strict', minVersion: '2.1.0' } },
  ),
  row(
    {
      id: 'codex',
      title: 'Codex',
      usageProvider: 'codex',
      usageLimits: true,
      start: argv('codex'),
      continueLatest: argv('codex resume --last'),
      resumeById: argv('codex resume ' + PLACEHOLDER),
      transcript: 'codex',
    },
    {
      adapter: Adapter.Codex,
      modes: ALL_MODES,
      argv: argv('codex app-server --listen stdio://'),
      oneShot: { isolation: 'strict', minVersion: '0.172.0' },
    },
  ),
  row(
    {
      id: 'agy',
      title: 'Antigravity',
      usageProvider: 'antigravity',
      usageLimits: true,
      start: argv('agy'),
      continueLatest: argv('agy --continue'),
      resumeById: argv('agy --resume ' + PLACEHOLDER),
      transcript: 'agy',
    },
    {
      adapter: Adapter.ACP,
      modes: [Mode.Default, Mode.AcceptEdits, Mode.Plan, Mode.Auto, Mode.Full],
      argv: argv('agy acp --stdio'),
      oneShot: { isolation: 'opt_in' },
    },
  ),
  row({ id: 'gemini', title: 'Gemini CLI', start: argv('gemini') }),
  row({
    id: 'opencode',
    title: 'OpenCode',
    usageProvider: 'opencode',
    start: argv('opencode'),
    continueLatest: argv('opencode --continue'),
    resumeById: argv('opencode --session ' + PLACEHOLDER),
    transcript: 'opencode',
  }),
  row(
    {
      id: 'kimi',
      title: 'Kimi Code',
      usageProvider: 'kimi',
      usageLimits: true,
      start: argv('kimi'),
      continueLatest: argv('kimi --continue'),
      resumeById: argv('kimi --session ' + PLACEHOLDER),
      transcript: 'kimi',
    },
    {
      adapter: Adapter.ACP,
      modes: [Mode.Default, Mode.Plan, Mode.Auto, Mode.Full],
      argv: argv('kimi acp'),
      oneShot: { isolation: 'ephemeral_home' },
    },
  ),
  row(
    {
      id: 'grok',
      title: 'Grok',
      usageProvider: 'grok',
      usageLimits: true,
      start: argv('grok'),
      continueLatest: argv('grok --continue'),
      resumeById: argv('grok --resume ' + PLACEHOLDER),
      transcript: 'grok',
    },
    {
      adapter: Adapter.ACP,
      modes: [Mode.Default, Mode.AcceptEdits, Mode.Full],
      argv: argv('grok agent --no-leader stdio'),
      newSessionMeta: { yoloMode: false },
      oneShot: { isolation: 'ephemeral_home' },
    },
  ),
  row({ id: 'cursor', title: 'Cursor', start: argv('cursor') }),
  row({ id: 'copilot', title: 'GitHub Copilot', start: argv('copilot') }),
  row({ id: 'qwen', title: 'Qwen Code', start: argv('qwen') }),
  row({ id: 'amp', title: 'Amp', start: argv('amp') }),
  row({ id: 'cline', title: 'Cline' }),
  row({ id: 'devin', title: 'Devin' }),
  row({ id: 'droid', title: 'Droid' }),
  row({ id: 'hermes', title: 'Hermes' }),
  row({ id: 'kilo', title: 'Kilo Code' }),
  row({ id: 'kiro', title: 'Kiro' }),
  row({ id: 'letta', title: 'Letta Code' }),
  row({ id: 'maki', title: 'Maki' }),
  row({ id: 'muse', title: 'Muse' }),
  row(
    {
      id: 'pi',
      transcript: 'pi',
      usageProvider: 'pi',
      title: 'Pi',
      start: argv('pi'),
      newSession: argv('--session-id ' + PLACEHOLDER),
      continueLatest: argv('pi --continue'),
      resumeById: argv('pi --session ' + PLACEHOLDER),
    },
    {
      adapter: Adapter.Pi,
      argv: argv('pi'),
      modes: [Mode.Full],
      collaboration: true,
      privateSessions: true,
      oneShot: { isolation: 'strict', minVersion: '1.0.4' },
    },
  ),
  row({ id: 'qodercli', title: 'Qoder CLI' }),
];

// Copies: the registry cannot be changed through what the functions return.
const copy = <T>(v: T): T => structuredClone(v);

/** Every kind, in the order the UIs offer them; copies. */
export function all(): Kind[] {
  return rows.map((r) => copy(r.kind));
}

/** The kind of a detector's id; a copy. */
export function byId(id: string): Kind | undefined {
  const r = rows.find((r) => r.kind.id === id);
  return r && copy(r.kind);
}

/** The kinds the chat host runs (a chat spec), in the order the UIs offer
 * them; copies, as all's. */
export function chatKinds(): Kind[] {
  return rows.filter((r) => r.chat).map((r) => copy(r.kind));
}

/** The ids of the kinds the chat host runs, in the order the UIs offer
 * them: the agents of the chats, of the AI provider registry and of the
 * agent collaboration. */
export function chatIds(): string[] {
  return rows.filter((r) => r.chat).map((r) => r.kind.id);
}

/** The kinds the hub's AI assistant runs one-shot, by id, in the order the
 * UIs offer them, with how; copies. */
export function oneShots(): [string, OneShot][] {
  return rows.flatMap((r) => (r.chat?.oneShot ? [[r.kind.id, copy(r.chat.oneShot)] as [string, OneShot]] : []));
}

/** How the chat host runs the agent of a detector's id, and the hub's AI
 * assistant one-shot; undefined for one it does not run. A copy; it stays
 * on the machine's and the hub's side. */
export function chatSpec(id: string): ChatSpec | undefined {
  const r = rows.find((r) => r.kind.id === id);
  return r?.chat && copy(r.chat);
}

const sessionId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** OpenCode's session identifiers in opencode.db (e.g. ses_abc123). */
export const OPENCODE_SESSION_ID = /^ses_[A-Za-z0-9_-]{4,128}$/;

/** Whether s is a session id as the agents write them: a UUID in
 * lower-case hexadecimal, nothing else. Only such an id is ever put into a
 * command line. */
export const validSessionId = (s: string): boolean => sessionId.test(s);

/** Whether s is a valid session id for agent kind: a lower-case UUID for all
 * agents, plus OpenCode's ses_* format for opencode. */
export const validSessionIdFor = (kind: string, s: string): boolean =>
  validSessionId(s) || (kind === 'opencode' && OPENCODE_SESSION_ID.test(s));
