// A branch, tag or stash at a commit: the kit's badge in its graph lane's
// color (History in the panel, the graph pane). Its lane color and its
// handlers are on a wrapper that draws no box of its own.
import type { CSSProperties, MouseEvent } from 'react';
import { Tag as TagIcon } from 'lucide-react';
import { Badge } from '@workspace/ui';
import type { Badge as Ref } from './shared';

export function RefBadge({
  b,
  color,
  label,
  onContextMenu,
  onDoubleClick,
  hint,
}: {
  /** The ref (or a stash, by its name). */
  b: { kind: Ref['kind'] | 'stash'; name: string; current?: boolean };
  color?: string;
  /** What it says, when not its name (a stash's stash@{n}). */
  label?: string;
  onContextMenu?: (e: MouseEvent<HTMLSpanElement>) => void;
  onDoubleClick?: (e: MouseEvent<HTMLSpanElement>) => void;
  /** What a gesture on it does (a double click checks a branch out), after its name in its tooltip. */
  hint?: string;
}) {
  return (
    <span
      style={{ display: 'contents', ...(color ? { '--ref': color } : {}) } as CSSProperties}
      onContextMenu={onContextMenu}
      onDoubleClick={onDoubleClick}
    >
      <Badge className={`git-ref ${b.kind}${b.current ? ' current' : ''}`} title={hint ? `${b.name}\n${hint}` : b.name}>
        {b.kind === 'tag' && <TagIcon />}
        <span className="ellipsis">{label ?? b.name}</span>
      </Badge>
    </span>
  );
}
