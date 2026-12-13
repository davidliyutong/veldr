// The header of a whiteboard's pane (PaneViewDef.header): its mark, the
// board's title, renamed there in place (a double click on it, F2 or Enter
// on the header, Rename in the pane's or the tab's menu); the pane's header
// draws what its body says after it (its save state, PaneHeaderSlot). The
// title is the hub's: a rename goes by its own route at once
// (renameWhiteboard), so it never waits on the scene's autosave and never
// moves the version.
import { PenTool } from 'lucide-react';
import { create } from 'zustand';
import { canOperateResource, useAccess } from '../../access';
import { t } from '../../i18n';
import { useStore } from '../../state/store';
import type { PluginView } from '../../workbench/layout';
import { InlineRename, renameClick, Tooltip } from '../../ui';
import type { PaneHeaderViewProps } from '../api';
import { normalizeTitle, WHITEBOARD_MAX_TITLE_CHARS, whiteboardApi, whiteboardErrorText } from './api';
import { noteBoardSummary, useWhiteboards } from './state';
import { boardIdOf, WHITEBOARD_PLUGIN } from './view';

/** The pane whose title is being renamed (machine and view id). */
export const useWhiteboardUi = create<{ renaming?: string }>(() => ({}));

const renameKey = (m: string, view: PluginView) => `${m}\n${view.id}`;

/** Whether this page may change boards: not view only, and allowed to
 * operate the plugin. */
export function useCanEditBoards(): boolean {
  const viewOnly = useStore((s) => s.viewOnly);
  const caps = useAccess((s) => s.capabilities);
  return !viewOnly && (caps === null || canOperateResource(caps, 'plugin', WHITEBOARD_PLUGIN));
}

/** Starts renaming the board a pane shows, in its header (when it shows
 * one the hub has). */
export function startRename(m: string, view: PluginView): void {
  const id = boardIdOf(view);
  const s = useWhiteboards.getState();
  if (!id || !s.boards[id] || s.deleted[id]) return;
  useWhiteboardUi.setState({ renaming: renameKey(m, view) });
}

/** Renames a board by the title route: what the hub kept, or the reason it
 * did not (kept in the field, InlineRename). */
async function rename(boardId: string, title: string): Promise<void> {
  try {
    noteBoardSummary(await whiteboardApi.rename(boardId, normalizeTitle(title)));
  } catch (e) {
    throw new Error(whiteboardErrorText(e));
  }
}

export function WhiteboardHeader({ m, view }: PaneHeaderViewProps) {
  const id = boardIdOf(view);
  const board = useWhiteboards((s) => (id ? s.boards[id] : undefined));
  const gone = useWhiteboards((s) => !!id && !!s.deleted[id]);
  const canEdit = useCanEditBoards();
  const key = renameKey(m, view);
  const renaming = useWhiteboardUi((s) => s.renaming === key);
  const title = !id ? t('whiteboard.title') : board?.title || t('whiteboard.untitled');
  const canRename = canEdit && !!board && !gone;
  const done = () => useWhiteboardUi.setState((s) => (s.renaming === key ? { renaming: undefined } : s));
  return (
    <>
      <PenTool className="pane-kind" aria-hidden />
      {renaming && canRename ? (
        <InlineRename
          className="pane-title-edit"
          value={board.title}
          label={t('whiteboard.renamePlaceholder')}
          placeholder={t('whiteboard.untitled')}
          maxLength={WHITEBOARD_MAX_TITLE_CHARS}
          unchanged="cancel"
          commit={(v) => rename(board.id, v)}
          onDone={done}
        />
      ) : (
        <Tooltip content={gone ? t('whiteboard.titleGone', { title }) : canRename ? t('whiteboard.renameHint', { title }) : title}>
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
