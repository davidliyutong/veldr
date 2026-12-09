// Controls around the conversation composer (Composer.tsx):
// - PlusMenu: `+` button inside the input pill merging workspace file picker,
//   image attachment picker, and Markdown preview toggle.
// - ModelEffortSelect: combined bottom-right trigger (`Opus 5.5 Medium`) whose
//   popover lists models for this session and opens an Effort flyout submenu.
// - ConfigSelect: permission mode (or standalone config) selector with
//   full-access gating and upward-preferred popover placement.
// - UsageLine: circular SVG context-window ring with hover/pinned details card
//   and manual compaction.
export {
  ConfigSelect,
  effortName,
  modeName,
  placeConfigMenu,
  PlusMenu,
  type ConfigMenuPlace,
  type FullBlocked,
} from './composer/ModeControls';
export { ModelEffortSelect } from './composer/ModelPicker';
export { inPopoverCorridor, UsageLine, type HoverPoint, type HoverRect, type UsageLineProps } from './composer/UsageLine';
