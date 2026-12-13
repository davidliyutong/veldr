// Commands & shortcuts domain package: key parsing, user keybindings, chord
// matching & command dispatch, context menus, command palette items, key hints,
// and trackpad/wheel swipe navigation.
export {
  acceleratorKey,
  gestureOf,
  isMac,
  keyName,
  modifierOfKey,
  normalizeKeys,
  parseKeys,
  strokeOf,
  strokeString,
  tryNormalize,
  type Gesture,
  type Modifier,
  type Stroke,
} from './keys';
export { useKeys, type Binding } from './keybindings';
export {
  applies,
  bindingLabel,
  commandDef,
  commandDisabledReason,
  commandEnabled,
  commandLabel,
  commandShown,
  defineCommands,
  handleDialogKey,
  handleEditorKey,
  handleFieldChord,
  handleForwardedShortcut,
  handleKey,
  installPageKeys,
  isCommandKey,
  keyContext,
  keyHint,
  keysRecording,
  pendingChord,
  recordKeys,
  runCommand,
  shellKeyContext,
  withKey,
  type KeyContext,
} from './keymap';
export { commandItem, commandsFor, type CommandItemOptions } from './commandItem';
export { commands, cyclePanel } from './commands';
export { machinesMenu, openPaneMenu, surfaceMenu, tabMenu, workspaceMenu } from './menus';
export {
  agentStartItems,
  notePaletteRun,
  paletteItems,
  paletteTargets,
  targetedItems,
  type PaletteEntry,
  type PaletteMode,
} from './paletteItems';
export { endSwipe, followSwipe, onSwipeWheel, useSwipe, type SwipePick, type SwipeTarget } from './swipe';
