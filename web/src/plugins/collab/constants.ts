// The names Agent Collaboration's modules share: its id and routes, and
// the values of its settings, prompts and answers as the hub gives them
// (backend/features/collab/types.ts). Light: no React, no store.

/** The plugin's id, which its panel has too. */
export const COLLAB_PLUGIN = 'collab';

/** The command that shows its panel (declared in
 * backend/kernel/config/keybindings). */
export const COLLAB_PANEL_COMMAND = `view.panel.${COLLAB_PLUGIN}`;

/** Its routes on the hub. */
export const COLLAB_API = `/api/p/${COLLAB_PLUGIN}`;

/** Where its failure codes have texts of their own (lib/api.ts
 * makeErrorText), before the common ones. */
export const COLLAB_ERRORS = 'collab.error';

/** The failure of a publication that runs MCP programs not confirmed yet:
 * its answer holds what to confirm. */
export const CONFIRMATION_REQUIRED = 'executable_mcp_confirmation_required';

/** How a session reaches another workspace. */
export const CrossWorkspace = {
  AlwaysAsk: 'always_ask',
  FullAccess: 'full_access',
} as const;
export type CrossWorkspaceMode = (typeof CrossWorkspace)[keyof typeof CrossWorkspace];

/** What a session may do. */
export const Tier = {
  Restricted: 'restricted',
  Standard: 'standard',
  FullAccess: 'full_access',
} as const;
export type PermissionTier = (typeof Tier)[keyof typeof Tier];

/** An answer to an approval. */
export const Decision = {
  Approve: 'approve',
  Deny: 'deny',
} as const;
export type Decision = (typeof Decision)[keyof typeof Decision];

/** The state of an approval or a question waiting for the user. */
export const PENDING = 'pending';

/** The approval actions of the browser's automation: browser_act:<action>. */
export const BROWSER_ACT = 'browser_act';
