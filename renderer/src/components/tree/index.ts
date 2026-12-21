// Trees and lists of panels (the file explorer, Git's changes): rows,
// their selection and keys, collapsible sections. Windowing is
// lib/windowed.ts, file icons fileIcons.tsx, match highlights
// ui/Highlight.tsx.
export { TreeRow, TreeRowHints, type TreeRowProps, type RowDecoration } from './TreeRow';
export { Section, useSectionOpen, type SectionProps } from './Section';
export {
  TypeAhead,
  clearKeepCursor,
  clickAdds,
  clickSelection,
  navigationKey,
  prune,
  rangeOf,
  selectAddRange,
  selectAll,
  selectBand,
  selectForMenu,
  selectOnly,
  selectRange,
  selectToggle,
  stepId,
  targetsOf,
  type KeyLike,
  type NavAction,
  type NavOptions,
  type NavRow,
  type Selection,
} from '@workspace/ui/selection';
