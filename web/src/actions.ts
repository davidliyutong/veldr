// User-level commands shared by buttons, the keymap and the command palette.
// Workspaces, tabs and panes are edits of the shown machine's layout
// document plus terminal.run and terminal.kill on its terminal core
// (state/terms.ts); closing ends the programs the undo time later and asks
// first only before agents at work or several terminals end (the guards:
// actions/context.ts confirmBulkClose, docs/features/52-ui-components.md).
// VS Code and previews are panes too: they open as a tab or beside the pane
// they came from (docs/features/05-vscode-panes.md).
//
// Action groups live under ./actions/ and are assembled into a single `actions`
// object here so cross-group calls and test spies stay orthogonal and cycle-free.

import { attentionList, focusAttentionWith, type AttentionItem } from './actions/attention';
import { createMachineActions } from './actions/machines';
import { createNavigationActions } from './actions/navigation';
import { createPaneActions } from './actions/panes';
import { createViewActions } from './actions/views';
import { createWorkspaceActions } from './actions/workspaces';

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
} from './actions/attention';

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
  focusPaneInLayout,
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
} from './actions/context';

type ActionsObject = ReturnType<typeof createPaneActions> &
  ReturnType<typeof createWorkspaceActions> &
  ReturnType<typeof createMachineActions> &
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
  createMachineActions(actions),
  createNavigationActions(actions),
  createViewActions(actions),
  {
    openAttention() {
      const best = attentionList()[0];
      if (best) focusAttention(best);
    },
  },
);
