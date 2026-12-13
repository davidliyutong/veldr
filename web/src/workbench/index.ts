// Workbench domain package: generic split/tab layout model, pane lifecycle
// (kept panes, closed panes, focus history, unsaved guards, quit guard, restore),
// panel panes, drag-and-drop gestures, and detached tab windows.
//
// Note: low-level core modules (`state/terms`, `plugins/registry`, and sibling
// files inside `workbench/`) import leaf submodules directly (e.g.
// `workbench/layout`) to keep the dependency graph acyclic.
export * as layout from './layout';
export type {
  Axis,
  Closed,
  CodeLeaf,
  CodeView,
  Direction,
  DropZone,
  Layout,
  Leaf,
  Node,
  PluginLeaf,
  PluginView,
  PreviewLeaf,
  PreviewView,
  Rect,
  Split,
  Tab,
  TerminalLeaf,
  ViewPane,
  Workspace,
} from './layout';
export {
  closePane,
  codeKey,
  findLeaf,
  focusPane,
  focusedPane,
  isCodeLeaf,
  isLeaf,
  isPluginLeaf,
  isPreviewLeaf,
  isSplit,
  isTerminalLeaf,
  leafOf,
  leavesOf,
  locate,
  openPane,
  paneKey,
  panesOf,
  previewKey,
  selectedTab,
  selectedWorkspace,
  tabPanes,
  viewKey,
} from './layout';
export { DragClass } from './dragClass';
export { confirmUnsaved, dropEdit, keepEdit, keptEdit, takeEdit, useUnsaved, warnOnUnload, type KeptEdit } from './unsaved';
export { answerClose, followDesktopClose } from './quitGuard';
export { canGo, go, noteFocus, recentPanes, recentSpots, type Place, type Spot } from './paneHistory';
export { moveToSidebar, openPanelInPane, panelOfView, showPanel, startPanelDrag } from './panelPanes';
export { DETACHED_CORE_COMMANDS } from './detachedCommands';
export { detachedRecordForPane, isDetachedWindow, useDetachedTabs } from './detachedWindow';
