import type { Ctx } from '../../../backend/plugin-api/http.ts';
import type * as chat from '../../../backend/plugin-api/chatproto.ts';
import { contribution, service } from '../../../backend/plugin-api/plugin.ts';
import { manifest } from '../manifest.gen.ts';

/** Summary of a chat's live state as tracked by the chat feature. */
export interface ChatAgentState {
  readonly id: string;
  /** chatproto State ('starting' | 'idle' | 'working' | 'waiting' | 'sleeping'
   * | 'failed' | 'closed'), or 'gone' when deleted or absent from a known machine. */
  readonly state: string;
  readonly title?: string;
  readonly archived?: boolean;
}

export interface CreateCollabChatOptions {
  readonly machine: string;
  readonly kind: string;
  readonly cwd: string;
  readonly workspaceId?: string;
  readonly title?: string;
  readonly signal?: AbortSignal;
}

export interface StopManagedChatsOptions {
  readonly machine: string;
  /** When set, stop only live managed chats belonging to this workspace. */
  readonly workspaceId?: string;
  /** When set (and workspaceId is omitted), skip live managed chats whose
   * workspaceId is in this list (e.g. explicitly-enabled workspaces when the
   * global default flips OFF). */
  readonly excludeWorkspaces?: readonly string[];
  readonly signal?: AbortSignal;
}

export interface PromptChatOptions {
  readonly machine: string;
  readonly chatId: string;
  readonly clientId: string;
  readonly text: string;
  readonly delivery?: 'queue' | 'steer' | 'interrupt';
  readonly until?: 'acked' | 'taken' | 'turnEnded';
  readonly onTaken?: () => void;
  readonly signal?: AbortSignal;
}

/** Programmatic chat operations owned by features/chat. */
export interface ChatControl {
  /** Creates a collaborating chat on machine, provisioning Claude's Agent SDK first when needed. */
  createCollabChat(opts: CreateCollabChatOptions): Promise<{ chatId: string }>;
  /** Sends a hub-originated prompt to chatId, waiting until acked, taken, or turnEnded. */
  prompt(opts: PromptChatOptions): Promise<void>;
  /** Ends the chat's running agent process while keeping the chat and its log. */
  close(machine: string, chatId: string, signal?: AbortSignal): Promise<void>;
  /** Deletes the chat and its log, stopping its agent first. */
  delete(machine: string, chatId: string, signal?: AbortSignal): Promise<void>;
  /** Stops running chat processes on machine that were started with Managed Config
   * (scoped to workspaceId when given, or all non-excluded workspaces otherwise),
   * so the next prompt re-compiles without stale managed MCP/rules/skills. */
  stopManagedChats(opts: StopManagedChatsOptions): Promise<string[]>;
  /** Last known state of chatId on machine; undefined when machine has no snapshot yet. */
  stateOf(machine: string, chatId: string): Omit<ChatAgentState, 'id'> | undefined;
  /** Subscribes to live chat state broadcasts projected to ChatAgentState. */
  onStates(fn: (machine: string, states: readonly ChatAgentState[], o: { full: boolean; stale: boolean }) => void): () => void;
}

export interface TransferResult {
  redirectedMessages: number;
  reparentedChildren: string[];
  activeWorkers: readonly unknown[];
}

export interface WorkspaceEnvLookup {
  (
    machine: string,
    workspace: string,
    signal: AbortSignal,
  ): Promise<{
    presets: string[];
    env: Record<string, string>;
    names: string[];
    missing: string[];
    locked: boolean;
    logFailed?: boolean;
    corrupt?: boolean;
  }>;
}

export interface LaunchEnvironment {
  workspace?: WorkspaceEnvLookup;
  pane?(machine: string, workspace: string): Record<string, string> | Promise<Record<string, string>> | undefined;
}

/** How chats collaborate (docs/features/47-agent-collab.md), a chat made in a workspace whose Collaboration
 * MCP is on collaborates (chatproto Request.collab), and is registered as
 * the agent session of its id once made. */
export interface CollabChats {
  /** Whether a chat made in the machine's workspace collaborates. */
  enabled(machine: string, workspace: string): boolean;
  /** Registers chat, which collaborates, made on the machine for the caller
   * of c: the agent session of its id, bound to the machine's node, its
   * chain started by the caller. */
  started(c: Ctx, chat: { machine: string; workspace: string; id: string; kind: string; cwd: string }): void;
  /** Ends the agent session of a chat of the machine that was deleted. */
  deleted(machine: string, chat: string): void;
  /** Verifies that caller `c` may supersede `fromChatId` on `machine`
   * (existing supersession & ownerUser check before mutating chats). */
  checkSupersede?(c: Ctx, machine: string, fromChatId: string): void;
  /** Transfers collaboration identity from fromChatId to toChat on explicit
   * switch+handover (SessionSupersession). */
  supersede?(
    machine: string,
    workspace: string,
    fromChatId: string,
    toChat: { id: string; kind: string; cwd: string },
  ): TransferResult | undefined;
  /** Successor chat id if chat was already handed over (read-only). */
  supersededBy?(machine: string, chat: string): string | undefined;
  /** Workspace id of an existing registered collaborating chat on machine, if any. */
  workspaceOf?(machine: string, chat: string): string | undefined;
}

export interface States {
  /** Calls fn with the states of machine m's chats each time the hub tells
   * them to the pages (those that changed, or all), until the returned
   * function is called (feature 47's agents). */
  onStates(fn: (m: string, states: readonly chat.ChatState[], o: { full: boolean; stale: boolean }) => void): () => void;
}

export const control = service<ChatControl & { release(machine: string, deadline: AbortSignal): Promise<void> }>()(manifest, 'control');
export const states = service<States>()(manifest, 'states');
export type Collaboration = CollabChats & { managedConfig(machine: string, workspace: string): chat.ManagedConfigState };
export const collaboration = contribution<Collaboration>()(manifest, 'collaboration');
export const launchEnv = contribution<LaunchEnvironment>()(manifest, 'launchEnv');
