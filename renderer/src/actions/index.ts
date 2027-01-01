// User-level commands shared by buttons, the keymap and the command palette.
// Workspaces, tabs and panes are edits of the shown machine's layout
// document plus terminal.run and terminal.kill on its terminal core
// (state/terms.ts); closing ends the programs the undo time later and asks
// first only before agents at work or several terminals end (the guards:
// actions/context.ts confirmBulkClose, docs/features/52-ui-components.md).
// VS Code and previews are panes too: they open as a tab or beside the pane
// they came from (docs/features/05-vscode-panes.md).
//
// Only workspace operations belong here. Built-in features own their actions
// and expose the operations used outside the feature through dedicated ports.

import { attentionList, focusAttentionWith, type AttentionItem } from './attention';
import { createNavigationActions } from './navigation';
export { usePaneNavHistory } from './navigation';
import { createPaneActions } from './panes';
import { createViewActions } from './views';
import { createWorkspaceActions } from './workspaces';

export {
  attentionList,
  attentionName,
  attentionTitle,
  dismissAllAttentionItems,
  dismissAttention,
  paneStatus,
  tabStatus,
  workspaceStatus,
  type AttentionItem,
} from './attention';

export {
  closeCount,
  confirmBulkClose,
  current,
  dirname,
  holdFor,
  holdForAll,
  lostText,
  tabsAt,
  tabsPanes,
  workspacesPanes,
  type CloseCount,
  type CloseOptions,
  followShown,
  paneDirectory,
  paneRects,
  paneTitle,
  placeOpen,
  quotedNames,
  showLayoutTab,
  slotIndex,
  tabCaption,
  tabCaptionParts,
  tabLabel,
  tabName,
  terminalPlace,
  workspaceTitle,
} from './context';

type ActionsObject = ReturnType<typeof createPaneActions> &
  ReturnType<typeof createWorkspaceActions> &
  ReturnType<typeof createNavigationActions> &
  ReturnType<typeof createViewActions> & {
    /** Jump to the agent that most needs attention (blocked first, then
     * done): a terminal's, a plugin's pane's, or an unopened chat. */
    openAttention(): void;
  };

/** Opens or focuses an item from the attention list, explicitly acknowledging
 * `done` alerts so already-focused panes, detached windows, and watch-stream
 * races never leave stale items stranded. */
export function focusAttention(item: AttentionItem) {
  focusAttentionWith((m, pane) => actions.focusPane(m, pane), item);
}

export const actions: ActionsObject = {} as ActionsObject;

Object.assign(
  actions,
  createPaneActions(actions),
  createWorkspaceActions(actions),
  createNavigationActions(actions),
  createViewActions(actions),
  {
    openAttention() {
      const best = attentionList()[0];
      if (best) focusAttention(best);
    },
  },
);
