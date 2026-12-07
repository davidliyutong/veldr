// The UI kit: one control, state and layout for each need, shared by the
// core and every plugin (docs/features/52-ui-components.md). Its styles are
// global (ui.css), so a component never renders unstyled for want of a
// chunk.
export { Badge, StatusBadge, StatusDot } from './Badge';
export { Card } from './Card';
export { CopyButton } from './CopyButton';
export { Dialog } from './Dialog';
export { HOLD_MS, HoldButton } from './HoldButton';
export { InlineRename, renameClick, stemEnd, type InlineRenameProps } from './InlineRename';
export { List, ListRow } from './ListRow';
export { PanelActions, PanelActionsSlot } from './PanelActions';
export { RefreshButton } from './RefreshButton';
export { runBatch, type BatchOptions, type BatchResult } from './runBatch';
export { Section } from './Section';
export { Segmented, TabPanel, Tabs, type SegmentOption, type TabOption } from './Segmented';
export { Select, type SelectItem } from './Select';
export { SelectionBar } from './SelectionBar';
export { Spinner } from './Spinner';
export { EmptyState, ErrorState, LoadingState } from './States';
export { isProblem, toneOf, type Status, type Tone } from './status';
export { Switch } from './Switch';
export { ago, since } from './time';
export {
  copyWithFeedback,
  setToastSink,
  showToast,
  undoToast,
  UNDO_TTL,
  type KitToastAction,
  type KitToastKind,
  type ToastSink,
} from './toast';
export { readPersistent, usePersistentState, writePersistent, type PersistentOptions } from '../lib/persistentState';
export { useAsyncAction, type ActionState } from './useAsyncAction';
export { Marquee, bandRows, useMarquee, type MarqueeRect } from './useMarquee';
export { SEL_ID, useSelection, type ListSelection, type RowSelection, type SelectionOptions, type SelectionStore } from './useSelection';
