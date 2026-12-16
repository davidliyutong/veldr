// A row of a tree or list, as VS Code's explorer draws one: indent guides
// down to its depth, a twisty for a branch, an icon, the label (with the
// characters a filter matched marked), a description, actions shown while
// the row is pointed at or has the keyboard, and a decoration (a letter in
// its color, as version control marks files). The state classes
// (selected, cursor, drop target, dimmed) are styled in styles/tree.css (.tree-row).
// In a list's selection mode (docs/features/52-ui-components.md#selection)
// a check box before the icon says whether the row is checked (checked).
// Every other attribute is the caller's: role, data-*, the handlers of
// clicks, the context menu and drags (draggable, onDragStart, onDragOver,
// onDrop), the style that places a windowed row.

import { memo, type HTMLAttributes, type ReactNode, type RefObject } from 'react';
import { Check, ChevronDown, ChevronRight } from 'lucide-react';
import { TooltipTargets } from '@workspace/ui/Tooltip';
import { isTruncated } from '@workspace/ui/Truncate';
import { Highlight } from '@workspace/ui/Highlight';
import type { MatchRange } from '@workspace/ui/match';

/** What another part of the app says about a row (version control): a
 * letter or two at its end, their and the label's color, a tooltip. */
export interface RowDecoration {
  badge?: string;
  /** A CSS color (a variable such as var(--ds-git-modified)). */
  color?: string;
  tooltip?: string;
}

export interface TreeRowProps extends Omit<HTMLAttributes<HTMLDivElement>, 'children'> {
  /** 0 for the top level; one indent guide per level above. */
  depth: number;
  /** A branch's state; undefined for a leaf, which has no twisty. */
  expanded?: boolean;
  /** A press on the twisty (not passed to the row's own onClick); without
   * it a press there is the row's. */
  onToggle?(): void;
  icon?: ReactNode;
  label: string;
  /** Full path for clipped labels and descriptions. */
  fullPath?: string;
  /** Information absent from the label, such as a rename or line number. */
  detail?: string;
  /** The characters of the label a filter matched. */
  highlight?: readonly MatchRange[];
  /** Muted text after the label (a folder of a path, a count). */
  description?: ReactNode;
  decoration?: RowDecoration;
  /** Buttons shown while the row is pointed at or has the keyboard. */
  actions?: ReactNode;
  /** Replaces the label: an inline rename. */
  editor?: ReactNode;
  selected?: boolean;
  /** The keyboard's row. */
  cursor?: boolean;
  /** Dragged rows would land in it. */
  dropTarget?: boolean;
  /** Drawn faint (cut to the clipboard). */
  dimmed?: boolean;
  /** In the selection mode: its check box, checked or not; none
   * otherwise. */
  checked?: boolean;
  /** Indent guides (on by default). */
  guides?: boolean;
}

// Virtualized trees share one listener. Measure only the hovered row, after
// its actions have appeared and taken their share of the available width.
export function TreeRowHints({ container }: { container: RefObject<HTMLElement | null> }) {
  return (
    <TooltipTargets
      container={container}
      selector=".tree-text[data-full-path], .tree-text[data-detail], .tree-badge[data-detail]"
      longPress={false}
      placement="bottom"
      content={(el) => {
        if (el.dataset.detail) return el.dataset.detail;
        if (Array.from(el.querySelectorAll<HTMLElement>('.ellipsis')).some(isTruncated)) return el.dataset.fullPath;
      }}
    />
  );
}

export const TreeRow = memo(function TreeRow({
  depth,
  expanded,
  onToggle,
  icon,
  label,
  fullPath,
  detail,
  highlight,
  description,
  decoration,
  actions,
  editor,
  selected,
  cursor,
  dropTarget,
  dimmed,
  checked,
  guides = true,
  className,
  ...rest
}: TreeRowProps) {
  const classes = ['tree-row', selected && 'selected', cursor && 'cursor', dropTarget && 'drop', dimmed && 'dimmed', className];
  const color = decoration?.color ? { color: decoration.color } : undefined;
  return (
    <div
      role="treeitem"
      aria-description={decoration?.tooltip}
      aria-level={depth + 1}
      aria-expanded={expanded}
      aria-selected={selected ?? false}
      {...rest}
      className={classes.filter(Boolean).join(' ')}
    >
      {Array.from({ length: depth }, (_, i) => (
        <span key={i} className={guides ? 'tree-guide' : 'tree-indent'} aria-hidden />
      ))}
      <span
        className="tree-twisty"
        aria-hidden
        onClick={
          onToggle && expanded !== undefined
            ? (e) => {
                e.stopPropagation();
                onToggle();
              }
            : undefined
        }
      >
        {expanded !== undefined && (expanded ? <ChevronDown /> : <ChevronRight />)}
      </span>
      {checked !== undefined && (
        <span className="tree-check" data-check={checked ? 'on' : 'off'} aria-hidden>
          {checked && <Check />}
        </span>
      )}
      {icon}
      {editor ?? (
        <span className="tree-text" data-full-path={fullPath} data-detail={detail}>
          <span className="tree-label ellipsis" style={color}>
            <Highlight text={label} ranges={highlight} />
          </span>
          {description !== undefined && <span className="tree-description ellipsis">{description}</span>}
        </span>
      )}
      {actions && !editor && (
        <span className="tree-actions" onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
          {actions}
        </span>
      )}
      {decoration?.badge && (
        <span className="tree-badge" style={color} data-detail={decoration.tooltip}>
          {decoration.badge}
        </span>
      )}
    </div>
  );
});
