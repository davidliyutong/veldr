// The UI kit: one control, state and layout for each need, shared by the
// core and every plugin (docs/features/52-ui-components.md). Its styles are
// global (ui.css), so a component never renders unstyled for want of a
// chunk.
export { ActionBar, actionMenuItem, fitActions, PINNED, type ActionBarItem, type ActionBarProps, type Fit, type Widths } from './ActionBar';
export { Badge, ColorDot, StatusBadge, StatusDot, StatusText } from './Badge';
export { Card } from './Card';
export { ColorField, hexColor, type ColorFieldProps } from './ColorField';
export { ContentHints, type ContentHintsProps } from './ContentHints';
export { CopyButton } from './CopyButton';
export { ConfirmDialog, Dialog, type ConfirmDialogProps } from './Dialog';
export { disabledReasonText, disabledTriggerProps, type DisabledReason, type DisabledTriggerProps } from './disabled';
export {
  DropOverlay,
  hideDropHint,
  pastedObjects,
  showDropHint,
  takePastedObjects,
  useDropTarget,
  type DropHint,
  type DropTargetOptions,
  type DropTargetState,
  type DropVerdict,
  type ObjectDrop,
} from './DropTarget';
export {
  clearCut,
  clipboardObjects,
  cutObjects,
  dragOffer,
  droppedObjects,
  endObjectDrag,
  isCut,
  objectClipboardData,
  objectText,
  pathRefs,
  startObjectDrag,
  useCut,
  type DragOffer,
  type PathRefs,
} from './objectTransfer';
export { FileField, type FileFieldProps } from './FileField';
export { FindBar, findCount, type FindBarProps, type FindKeyCommand, type FindReplaceProps } from './FindBar';
export { HOLD_MS, HoldButton } from './HoldButton';
export {
  HOVER_CLOSE_MS,
  HOVER_OPEN_MS,
  HOVER_MODIFIER_OPEN_MS,
  HOVER_SWITCH_MS,
  HoverCard,
  inCorridor,
  type HoverCardHandle,
  type HoverCardProps,
  type HoverCardState,
  type HoverTriggers,
} from './HoverCard';
export { IconButton, type IconButtonProps } from './IconButton';
export { InlineRename, renameClick, stemEnd, type InlineRenameProps } from './InlineRename';
export {
  InlineForm,
  InlineFormPopover,
  type InlineFieldControl,
  type InlineFormField,
  type InlineFormPopoverProps,
  type InlineFormProps,
} from './InlineForm';
export {
  List,
  PLACEHOLDER_ROWS,
  PlaceholderRows,
  SelectToggle,
  Table,
  Tree,
  useSelectionMode,
  type CollectionProps,
  type CollectionTargets,
  type ListCollectionProps,
  type ListProps,
  type RowState,
  type SelectionModeControl,
  type TableColumn,
  type TableProps,
  type TreeProps,
} from './Collection';
export type { SortDescriptor, TreeChildren } from './collectionRows';
export { ListRow, RowContent, type ListContainerProps } from './ListRow';
export { AgentNotice, ConflictNotice, NoticeBar, OfflineNotice, type NoticeAction, type NoticeBarProps } from './NoticeBar';
export { NotificationRegion, RequestStack, type NotificationRegionProps } from './notifications';
export { NotificationHistoryButton, NotificationHistoryList } from './NotificationHistory';
export {
  MAX_HISTORY,
  clearHistory,
  clearHistoryEntry,
  historyEntries,
  keepOutOfHistory,
  markHistorySeen,
  recordNotification,
  unseenOf,
  useNotificationHistory,
  type HistoryEntry,
  type HistoryKind,
} from './notifyHistory';
export { NumberField, type NumberFieldProps } from './NumberField';
export {
  closeTop,
  dismissedByPress,
  escapeTop,
  insideOverlay,
  notifyFloats,
  openOverlays,
  overlayZ,
  registerFloat,
  registeredFloats,
  setOverlayFocusFallback,
  useFloatSurface,
  useOverlay,
  watchFloats,
  watchOverlays,
  type CloseReason,
  type Overlay,
  type OverlayLayer,
  type OverlayOptions,
  type OverlayProps,
} from './overlay';
export {
  createPaneHeaderStore,
  PaneHeaderActions,
  PaneHeaderSlot,
  PaneHeaderStatus,
  registerPaneHeader,
  usePaneHeader,
  usePaneHeaderContent,
  usePaneHeaderStore,
  type PaneHeaderConfig,
  type PaneHeaderContent,
  type PaneHeaderStore,
} from './PaneHeaderSlot';
export { PanelActions, PanelActionsSlot } from './PanelActions';
export {
  createPanelHeaderStore,
  fitTabs,
  PanelHeader,
  PanelHeaderRows,
  PanelHeaderSlot,
  PanelShownContext,
  usePanelHeader,
  usePanelHeaderConfig,
  usePanelShown,
  useWhenShown,
  type PanelFilter,
  type SubscribableStore,
  type PanelHeaderConfig,
  type PanelHeaderProps,
  type PanelHeaderStore,
  type PanelPlaceButton,
  type PanelTab,
  type PanelTabsProps,
  type PanelTabsViews,
} from './PanelHeader';
export {
  arrangement,
  mergeViewHeader,
  moveView,
  PANEL_VIEW_STATE_KEY,
  PANEL_VIEWS_KEY,
  PanelViews,
  placeView,
  TAB_AREA,
  type PanelView,
  type PanelViewsProps,
} from './PanelViews';
export {
  Popover,
  usePopoverTrigger,
  type PopoverAnchor,
  type PopoverCloseReason,
  type PopoverFocus,
  type PopoverPlacement,
  type PopoverProps,
  type PopoverTrigger,
  type PopoverTriggerOptions,
} from './Popover';
export { exitDuration, Presence, PresenceContext, usePresence, type PresenceState } from './presence';
export { QUIET_ZONE, QrCode, qrPath, type QrCodeProps, type QrMatrix } from './QrCode';
export { QuickInput, quickInput, type QuickInputOptions, type QuickInputProps, type QuickInputSuggestions } from './QuickInput';
export { RefreshButton } from './RefreshButton';
export { RequestCard, type RequestAnswer, type RequestCardProps, type RequestTone } from './RequestCard';
export { runBatch, type BatchOptions, type BatchResult } from './runBatch';
export { Section } from './Section';
export { Segmented, TabPanel, Tabs, type SegmentOption, type TabOption } from './Segmented';
export { Select, type SelectItem } from './Select';
export {
  Dropdown,
  listWidth,
  pick,
  pickMany,
  type DropdownOptions,
  type DropdownProps,
  type MultiDropdownProps,
  type PickAnchor,
  type PickManyOptions,
  type PickOptions,
  type SingleDropdownProps,
} from './Dropdown';
export {
  drawnItems,
  dropdownRows,
  itemDisabled,
  SEARCH_AT,
  selectionSummary,
  type DropdownItem,
  type DropdownRow,
  type RowOptions,
} from './options';
export { OptionList, optionId, optionMetrics, type OptionListProps, type OptionMetrics } from './OptionList';
export { Combobox, type ComboboxProps } from './Combobox';
export { ContextMenu, MenuButton, type MenuButtonProps } from './Menu';
export { MenuSheet, type MenuSheetProps, type SheetItem } from './MenuSheet';
export { closeMenu, openMenu, openMenuAt, type MenuEntry, type MenuItem } from '../contextMenu';
export { FOLLOW, ScopeSelector, type ScopeSelectorProps } from './ScopeSelector';
export { SelectionBar } from './SelectionBar';
export { Spinner } from './Spinner';
export { deferredView, EmptyState, ErrorState, LoadingState, type StateAction } from './States';
export { isProblem, toneOf, type Status, type Tone } from './status';
export { Switch } from './Switch';
export { byteSize, TaskProgress, TaskSummary, taskDetail } from './TaskProgress';
export {
  moveTaskToBackground,
  registerTask,
  removeTask,
  summarize,
  tasks,
  useTask,
  useTasks,
  useTaskSummary,
  type Task,
  type TaskCancel,
  type TaskHandle,
  type TaskInit,
  type TaskState,
  type TaskSummaryInfo,
} from './tasks';
export { ago, formatRelative, since } from './time';
export {
  configureTooltips,
  ControlledTooltip,
  Tooltip,
  TOOLTIP_TIMING,
  TooltipTargets,
  type ControlledTooltipProps,
  type TooltipPlacement,
  type TooltipProps,
  type TooltipTargetsProps,
} from './Tooltip';
export { isTruncated, Truncate } from './Truncate';
export { configureWheelSteps, stepOption, useWheelStep, type WheelStepOptions } from './useWheelStep';
export {
  failureCode,
  fieldErrors,
  registerFieldErrors,
  validators,
  type FieldError,
  type FieldErrorContext,
  type FieldErrorMapper,
  type FieldFix,
  type Validator,
} from './validation';
export { UiProvider } from './UiProvider';
export {
  copyWithFeedback,
  setToastDismiss,
  setToastSink,
  showToast,
  undoToast,
  UNDO_TTL,
  type KitToast,
  type KitToastAction,
  type KitToastKind,
  type ToastSink,
} from './toast';
export {
  canUndo,
  MAX_UNDO_ENTRIES,
  recordUndo,
  undoEntries,
  undoEntry,
  undoEntryOfToast,
  undoLatest,
  undoStateText,
  useUndoHistory,
  watchUndoHistory,
  type UndoEntry,
  type UndoHandle,
  type UndoOffer,
  type UndoState,
} from './undoHistory';
export { readPersistent, usePersistentState, usePersistentChoice, writePersistent, type PersistentOptions } from '../lib/persistentState';
export { useAsyncAction, type ActionState } from './useAsyncAction';
export { useContextMenuTrigger, type ContextMenuTriggerOptions, type MenuRequest } from './useContextMenuTrigger';
export { Marquee, bandRows, useMarquee, type MarqueeRect } from './useMarquee';
export { isRegionKey, useRegion, type RegionOptions, type RegionProps, type RegionRole } from './useRegion';
export { SEL_ID, useSelection, type ListSelection, type RowSelection, type SelectionOptions, type SelectionStore } from './useSelection';
