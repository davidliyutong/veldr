import { useEffect, useRef, useState } from 'react';
import { InlineRename } from '@workspace/ui';
import { t } from '@host/i18n';
import { captureBoardWrite } from './access';
import { normalizeTitle, WHITEBOARD_MAX_TITLE_CHARS, whiteboardApi, whiteboardErrorText, type WhiteboardSummary } from './api';
import { boardSummaryWriter, useWhiteboards } from './state';

export function BoardRename({ board, className, onDone }: { board: WhiteboardSummary; className: string; onDone: () => void }) {
  // The input stays uncontrolled while the list receives remote changes.
  // Leaving an untouched field must not undo a remote rename. An explicit
  // edit still wins on the same board under the original authorization.
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [edit] = useState(() => ({ id: board.id, title: board.title, current: captureBoardWrite() }));
  async function commit(value: string) {
    const title = normalizeTitle(value);
    const state = useWhiteboards.getState();
    if (
      title === edit.title ||
      !edit.current() ||
      state.deleted[edit.id] ||
      !state.boards[edit.id] ||
      state.boards[edit.id].title === title
    )
      return;
    const publish = boardSummaryWriter();
    try {
      const saved = await whiteboardApi.rename(edit.id, title);
      if (edit.current()) publish(saved);
    } catch (e) {
      if (edit.current()) throw new Error(whiteboardErrorText(e));
    }
  }
  return (
    <InlineRename
      className={className}
      value={edit.title}
      label={t('whiteboard.renamePlaceholder')}
      placeholder={t('whiteboard.untitled')}
      maxLength={WHITEBOARD_MAX_TITLE_CHARS}
      unchanged="cancel"
      commit={commit}
      onDone={() => {
        if (mounted.current) onDone();
      }}
    />
  );
}
