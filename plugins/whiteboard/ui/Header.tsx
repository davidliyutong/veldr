// The header of a whiteboard's pane (PaneViewDef.header): its mark, the
// board's title, renamed there in place (a double click on it, F2 or Enter
// on the header, Rename in the pane's or the tab's menu); the pane's header
// draws what its body says after it (its save state, PaneHeaderSlot). The
// title is the hub's: a rename goes by its own route at once
// (BoardRename), so it never waits on the scene's autosave and never
// moves the version.
import { PenTool } from 'lucide-react';
import { create } from 'zustand';
import { t } from '@host/i18n';
import type { PluginView } from '@host/layout';
import { renameClick, Tooltip } from '@workspace/ui';
import type { PaneHeaderViewProps } from '@host/contributions';
import { boardTitleOf, useWhiteboards } from './state';
import { canEditBoards } from './access';
import { BoardRename } from './BoardRename';
import { boardIdOf } from './view';

/** The pane whose title is being renamed (machine and view id). */
export const useWhiteboardUi = create<{ renaming?: string }>(() => ({}));

const renameKey = (m: string, view: PluginView) => JSON.stringify([m, view.id, boardIdOf(view)]);

/** Starts renaming the board a pane shows, in its header (when it shows
 * one the hub has). */
export function startRename(m: string, view: PluginView): void {
  const id = boardIdOf(view);
  const s = useWhiteboards.getState();
  if (!canEditBoards() || !id || !s.boards[id] || s.deleted[id]) return;
  useWhiteboardUi.setState({ renaming: renameKey(m, view) });
}

export function WhiteboardHeader({ m, view }: PaneHeaderViewProps) {
  const id = boardIdOf(view);
  const board = useWhiteboards((s) => (id ? s.boards[id] : undefined));
  const gone = useWhiteboards((s) => !!id && !!s.deleted[id]);
  const key = renameKey(m, view);
  const renaming = useWhiteboardUi((s) => s.renaming === key);
  const title = boardTitleOf(id);
  const canRename = !!board && !gone;
  const done = () => useWhiteboardUi.setState((s) => (s.renaming === key ? { renaming: undefined } : s));
  return (
    <>
      <PenTool className="pane-kind" aria-hidden />
      {renaming && canRename ? (
        <BoardRename key={id} board={board} className="pane-title-edit" onDone={done} />
      ) : (
        <Tooltip content={gone ? t('whiteboard.titleGone', { title }) : title}>
          <span
            className={`pane-title ${canRename ? 'editable' : ''} ${gone ? 'is-gone' : ''}`}
            data-whiteboard-title=""
            tabIndex={canRename ? -1 : undefined}
            onDoubleClick={(e) => {
              if (canRename && renameClick(e)) startRename(m, view);
            }}
          >
            {title}
          </span>
        </Tooltip>
      )}
    </>
  );
}
