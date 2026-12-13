// Shared types, context interface, and validation helpers for CollabService submodules.
import type { McpLinks } from './mcplink.ts';
import { sleep } from '#shared/lib/wait.ts';
import type { Level, Operation } from '#kernel/access/types.ts';
import { Fail } from '#kernel/fail.ts';
import type { Client } from '#kernel/http/env.ts';
import type { ManagedConfigRepo } from '../managedConfig.ts';
import type { QuestionManager, SensitiveActionGate } from '../policy.ts';
import type { CollabStore } from '../store.ts';
import {
  MAX_WAIT_SECONDS,
  type BrowserCdpBridge,
  type BrowserExtractorBridge,
  type ChatBridge,
  type CollabSession,
  type ObjectKind,
  type SupersedeSessionInput,
  type SupersedeSessionResult,
  type TerminalBridge,
  type TrackedObject,
  type WorkspaceState,
} from '../types.ts';
import type { DeliveryQueue } from '../delivery.ts';
import type { MessageWaiters } from './messages.ts';
import type { Openings } from './openings.ts';

export interface NodeSummary {
  id: string;
  label: string;
  status: string;
  local: boolean;
  platform?: string;
}

export interface CollabServiceOptions {
  store: CollabStore;
  configRepo?: ManagedConfigRepo;
  terminals?: TerminalBridge;
  chats?: ChatBridge;
  browser?: BrowserExtractorBridge;
  browserCdp?: BrowserCdpBridge;
  /** Additional Hub origins refused for browser navigation/automation. */
  forbiddenBrowserOrigins?: readonly string[];
  listNodes?: () => NodeSummary[];
  /** How long an agent that runs has to ask for its collaboration
   * server's tools before it is told without it (tests). */
  mcpAttachGraceMs?: number;
  /** Pushes an activated config bundle to a node via collabProtocol.activateConfig. */
  pushConfigToNode?: (
    nodeId: string,
    bundle: {
      version: string;
      commitSha: string;
      bundleDigest: string;
      files: Array<{ path: string; content: string; sha256: string }>;
    },
    signal?: AbortSignal,
  ) => Promise<{ activeVersion: string; activePath: string; retainedVersions: string[] }>;
  /** Stops a node injecting its active config version via
   * collabProtocol.deactivateConfig. */
  deactivateOnNode?: (
    nodeId: string,
    signal?: AbortSignal,
  ) => Promise<{ activeVersion: string | null; activePath: string | null; retainedVersions: string[] }>;
  /** Resolves session-only config env from a node via collabProtocol.sessionConfigEnv. */
  fetchSessionConfigEnv?: (
    nodeId: string,
    params: { workspaceId: string; agentKind: string; sessionId?: string; enabled: boolean },
    signal?: AbortSignal,
  ) => Promise<{ env: Record<string, string>; configDir: string | null; version: string | null }>;
  isPluginEnabled?: () => boolean;
  defaultMcpEnabled?: () => boolean;
  defaultManagedConfigEnabled?: () => boolean;
  approvalTimeoutMs?: () => number;
  defaultWaitSeconds?: () => number;
  pollIntervalMs?: number;
  now?: () => number;
  broadcast?: (data: Record<string, unknown>, machine?: string, ownerUser?: string) => void;
  /** Checks whether session's ownerUser is authorized to perform operation
   * (with optional plugin tags) at requiredLevel on targetNodeId. */
  authorizeNode?: (
    session: CollabSession,
    targetNodeId: string,
    operation: Operation,
    plugin: string | undefined,
    requiredLevel: Level,
  ) => boolean;
  /** Checks whether session's ownerUser holds hub-wide (all-machines)
   * authorization for operation (with optional plugin tags) at requiredLevel. */
  authorizeAllNodes?: (session: CollabSession, operation: Operation, plugin: string | undefined, requiredLevel: Level) => boolean;
}

export interface ToolCallContext {
  client: Client;
  /** Who calls (CollabPrincipal), as the authenticated transport names it:
   * only the principal a session is bound to may call tools as it. */
  principal: string;
  /** For a call a node relayed over its own agent connection: that node's id
   * (the hub's machine of the connection), never a request's claim. */
  verifiedNodeId?: string;
  signal?: AbortSignal;
}

export interface EnforcePolicyInput {
  session: CollabSession;
  targetNodeId: string;
  targetWorkspaceId: string;
  objectId: string;
  objectKind: ObjectKind;
  action: string;
  /** Operation category for per-user machine authorization (access/target.ts). */
  operation: Operation;
  /** Plugin whose tags participate in Caller.machineLevel (if any). */
  plugin?: string;
  /** Minimum access level required on targetNodeId. */
  requiredLevel: Level;
  targetObject?: TrackedObject;
  /** When targeting another agent session, verified to share session.ownerUser. */
  targetSession?: CollabSession;
  changesFocus?: boolean;
  closingTerminal?: boolean;
  endingAgent?: boolean;
  browserAutomation?: boolean;
  approvalId?: string;
  detail?: Record<string, unknown>;
  signal?: AbortSignal;
}

/** Internal runtime context passed from CollabService to tool & policy submodules. */
export interface ServiceContext {
  readonly store: CollabStore;
  readonly approvals: SensitiveActionGate;
  readonly questions: QuestionManager;
  readonly delivery: DeliveryQueue;
  readonly terminals?: TerminalBridge;
  readonly chats?: ChatBridge;
  readonly browser: BrowserExtractorBridge;
  readonly browserCdp: BrowserCdpBridge;
  readonly forbiddenBrowserOrigins: readonly string[];
  readonly pollIntervalMs: number;
  readonly listNodes: () => NodeSummary[];
  readonly now: () => number;
  readonly approvalTimeoutMs: () => number;
  readonly defaultWaitSeconds: () => number;
  readonly hubId: () => string;
  readonly getWorkspace: (nodeId: string, workspaceId: string) => WorkspaceState;
  readonly isWorkspaceMcpEnabled: (nodeId: string, workspaceId: string) => boolean;
  readonly emit: (data: Record<string, unknown>, machine?: string, ownerUser?: string) => void;
  readonly authorizeNode: (
    session: CollabSession,
    targetNodeId: string,
    operation: Operation,
    plugin: string | undefined,
    requiredLevel: Level,
  ) => boolean;
  readonly authorizeAllNodes: (session: CollabSession, operation: Operation, plugin: string | undefined, requiredLevel: Level) => boolean;
  readonly enforcePolicy: (input: EnforcePolicyInput) => Promise<void>;
  readonly resolveActiveSessionId: (sessionId: string) => { targetId: string; redirectedFrom?: string };
  readonly supersedeSession: (input: SupersedeSessionInput) => SupersedeSessionResult;
  /** The agents' calls that wait for messages (a reply, check_messages). */
  readonly waiters: MessageWaiters;
  /** What agents made that the pages put in tabs. */
  readonly openings: Openings;
  /** The sessions stop_agent is stopping now. */
  readonly stopping: Set<string>;
  /** Ends an agent session: its deliveries and approvals cancelled, the pages told. */
  readonly endSession: (sessionId: string) => boolean;
  /** Whether each chat's agent has its collaboration server. */
  readonly mcp: McpLinks;
}

const KEY_SEQUENCES: Readonly<Record<string, string>> = {
  enter: '\r',
  return: '\r',
  tab: '\t',
  escape: '\x1b',
  esc: '\x1b',
  backspace: '\x7f',
  delete: '\x1b[3~',
  space: ' ',
  up: '\x1b[A',
  down: '\x1b[B',
  right: '\x1b[C',
  left: '\x1b[D',
  home: '\x1b[H',
  end: '\x1b[F',
  pageup: '\x1b[5~',
  pagedown: '\x1b[6~',
};

/** Encodes symbolic terminal key tokens (e.g. Enter, Ctrl+C, Up) to bytes. */
export function encodeTerminalKeys(keys: readonly string[]): string {
  const out: string[] = [];
  for (const raw of keys) {
    const low = raw.toLowerCase();
    if (low in KEY_SEQUENCES) {
      out.push(KEY_SEQUENCES[low]!);
      continue;
    }
    const ctrl = /^ctrl\+([a-z[\]\\^_])$/i.exec(raw);
    if (ctrl) {
      const ch = ctrl[1]!.toUpperCase().charCodeAt(0);
      out.push(String.fromCharCode(ch & 0x1f));
      continue;
    }
    if (raw.length === 1) {
      out.push(raw);
      continue;
    }
    throw new Fail('invalid_key', 400, `unsupported key token: ${raw}`);
  }
  return out.join('');
}

export function validCleanPosixPath(p: string): boolean {
  if (!p || !p.startsWith('/') || p.includes('\0') || /[\x00-\x1f\x7f]/.test(p) || Buffer.byteLength(p, 'utf8') > 4096) {
    return false;
  }
  if (p === '/') return true;
  const segs = p.slice(1).split('/');
  return segs.every((s) => s !== '' && s !== '.' && s !== '..');
}

export function clampWaitMs(timeoutSec: number | undefined, defaultSec: number, maxSec = MAX_WAIT_SECONDS): number {
  const sec = timeoutSec === undefined ? defaultSec : timeoutSec;
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec <= 0) {
    throw new Fail('invalid_timeout', 400, 'timeoutSec must be a positive number');
  }
  const bounded = Math.min(maxSec, sec);
  return Math.round(bounded * 1000);
}

export async function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (!(await sleep(ms, signal, { unref: true }))) {
    throw new Fail('collab_mcp_disabled', 403, 'cancelled');
  }
}
