// The names Agent Collaboration's modules share: its id and routes, and
// the values of its settings, prompts and answers as the hub gives them
// (plugins/collab/shared/contract.ts). Light: no React, no store.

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

export { CONFIRMATION_REQUIRED, Decision, PENDING } from '../shared/contract.ts';

/** The approval actions of the browser's automation: browser_act:<action>. */
export const BROWSER_ACT = 'browser_act';
