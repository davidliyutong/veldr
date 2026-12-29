/** Maximum repositories per machine the page asks the hub to push-watch. */
export const MAX_PUSHED_REPOS = 32;

export const REMOTE_ACTIONS = ['fetch', 'pull', 'push', 'branchDelete', 'tagDelete'] as const;
export type RemoteAction = (typeof REMOTE_ACTIONS)[number];
export const REMOTE_PROMPT_KINDS = ['password', 'passphrase', 'hostkey', 'other'] as const;
export type RemotePromptKind = (typeof REMOTE_PROMPT_KINDS)[number];

export function isRemoteAction(action: string): action is RemoteAction {
  return REMOTE_ACTIONS.some((a) => a === action);
}

export function requiresRemoteName(action: RemoteAction): boolean {
  return action === 'branchDelete' || action === 'tagDelete';
}

export interface RemotePrompt {
  id: string;
  kind: RemotePromptKind;
  text: string;
  host?: string;
  fingerprint?: string;
}

export type RemoteStep =
  | { op: string; prompt: RemotePrompt | null }
  | { done: true; ok: true; output?: string }
  | { done: true; ok: false; code: string; message?: string; detail?: string };

export type RemoteStart = { action: RemoteAction; repo: string } & Record<string, unknown>;
export type RemoteReply =
  { op: string; id: string; value: string } | { op: string; id: string; acceptHostKey: string } | { op: string; id: string; decline: true };
