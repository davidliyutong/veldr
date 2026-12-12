// A whiteboard tab without a board (boardId ""), where the new-tab menu's
// Whiteboard and whiteboard.open start: a new board, or one of the hub's
// boards, the latest opened in this browser (recent.ts) or changed on the hub
// first, those of the pane's workspace apart. Picking one shows it in this
// pane in place of the landing. Arrow keys, Home and End move between the
// actions; Enter or Space picks one.
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { ExternalLink, History, PenTool, Plus, Trash2 } from 'lucide-react';
import { openMenu } from '../../contextMenu';
import { relativeTime } from '../../conversation/format';
import { locale, t } from '../../i18n';
import { ErrorState, LoadingState, Truncate } from '../../ui';
import { whiteboardErrorText, type WhiteboardSummary } from './api';
import {
  deleteWhiteboard,
  forgetBoardOpened,
  isBoundToWorkspace,
  loadWhiteboards,
  recentBoards,
  useWhiteboards,
  type RecentEntry,
} from './state';

/** How many boards each group lists at first, and how many more each "Show more" adds. */
export const LANDING_SHOWN = 12;

const ITEM = '[data-landing-item]';

export interface WhiteboardLandingProps {
  m: string;
  /** The pane's workspace ("" when it has none). */
  workspace: string;
  readOnly: boolean;
  /** Whether the pane has the focus: the landing takes it for its first action. */
  focused: boolean;
  onOpen(boardId: string): void;
  onCreate(): Promise<void> | void;
}

export function WhiteboardLanding({ m, workspace, readOnly, focused, onOpen, onCreate }: WhiteboardLandingProps) {
  const boardsMap = useWhiteboards((s) => s.boards);
  const order = useWhiteboards((s) => s.order);
  const loaded = useWhiteboards((s) => s.loaded);
  const opened = useWhiteboards((s) => s.opened);
  const [error, setError] = useState<string>();
  const [creating, setCreating] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  const load = useCallback(() => {
    setError(undefined);
    loadWhiteboards().catch((e: unknown) => setError(whiteboardErrorText(e)));
  }, []);
  useEffect(load, [load]);

  const entries = useMemo(
    () =>
      recentBoards(
        order.map((id) => boardsMap[id]).filter((b): b is WhiteboardSummary => !!b),
        opened,
      ),
    [order, boardsMap, opened],
  );
  const here = useMemo(
    () => (workspace ? entries.filter((e) => isBoundToWorkspace(e.board.workspaces, m, workspace)) : []),
    [entries, m, workspace],
  );
  const others = useMemo(
    () => (workspace ? entries.filter((e) => !isBoundToWorkspace(e.board.workspaces, m, workspace)) : entries),
    [entries, m, workspace],
  );

  // The first action takes the focus once there is one, while the pane has it.
  const took = useRef(false);
  useEffect(() => {
    if (!focused || took.current) return;
    const first = rootRef.current?.querySelector<HTMLElement>(ITEM);
    if (!first) return;
    took.current = true;
    first.focus({ preventScroll: true });
  }, [focused, loaded, readOnly]);

  const create = async () => {
    if (creating) return;
    setCreating(true);
    try {
      await onCreate();
    } finally {
      setCreating(false);
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const items = [...(rootRef.current?.querySelectorAll<HTMLElement>(ITEM) ?? [])];
    if (!items.length) return;
    const at = items.indexOf(document.activeElement as HTMLElement);
    let next: number;
    if (e.key === 'ArrowDown') next = at < 0 ? 0 : Math.min(items.length - 1, at + 1);
    else if (e.key === 'ArrowUp') next = at < 0 ? items.length - 1 : Math.max(0, at - 1);
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = items.length - 1;
    else return;
    e.preventDefault();
    items[next].focus();
  };

  const now = Date.now();
  return (
    <div ref={rootRef} className="whiteboard-landing" data-whiteboard-landing onKeyDown={onKeyDown}>
      <div className="whiteboard-landing-head">
        <PenTool className="whiteboard-landing-icon" aria-hidden />
        <div className="whiteboard-landing-title">{t('whiteboard.landing.title')}</div>
        <div className="whiteboard-landing-hint">{t(readOnly ? 'whiteboard.landing.hintReadOnly' : 'whiteboard.landing.hint')}</div>
      </div>
      {!readOnly && (
        <button type="button" className="whiteboard-landing-new" data-landing-item disabled={creating} onClick={() => void create()}>
          <Plus aria-hidden />
          <span>{t('whiteboard.newBoard')}</span>
        </button>
      )}
      {error ? (
        <ErrorState onRetry={load}>{error}</ErrorState>
      ) : !loaded ? (
        <LoadingState>{t('whiteboard.status.loading')}</LoadingState>
      ) : entries.length === 0 ? (
        <div className="whiteboard-landing-empty">{t('whiteboard.boardsEmpty')}</div>
      ) : (
        <>
          <LandingGroup label={t('whiteboard.boardsHere')} entries={here} now={now} readOnly={readOnly} onOpen={onOpen} />
          <LandingGroup label={t('whiteboard.boardsOther')} entries={others} now={now} readOnly={readOnly} onOpen={onOpen} />
        </>
      )}
    </div>
  );
}

function LandingGroup({
  label,
  entries,
  now,
  readOnly,
  onOpen,
}: {
  label: string;
  entries: readonly RecentEntry[];
  now: number;
  readOnly: boolean;
  onOpen(boardId: string): void;
}) {
  const [shown, setShown] = useState(LANDING_SHOWN);
  if (!entries.length) return null;
  return (
    <section className="whiteboard-landing-group" aria-label={label}>
      <div className="whiteboard-landing-section">{label}</div>
      <div className="whiteboard-landing-list" role="list">
        {entries.slice(0, shown).map(({ board, at, opened }) => {
          const title = board.title || t('whiteboard.untitled');
          const when = relativeTime(at / 1000, now, locale);
          return (
            <div key={board.id} role="listitem">
              <button
                type="button"
                className="whiteboard-landing-item"
                data-landing-item
                data-board-id={board.id}
                onClick={() => onOpen(board.id)}
                onContextMenu={(e) =>
                  openMenu(e, [
                    { label: t('whiteboard.panel.open'), icon: <ExternalLink />, run: () => onOpen(board.id) },
                    // Only what this browser opened is its own to forget.
                    ...(opened
                      ? [{ label: t('whiteboard.landing.forget'), icon: <History />, run: () => forgetBoardOpened(board.id) }]
                      : []),
                    ...(readOnly
                      ? []
                      : [
                          'sep' as const,
                          {
                            label: t('whiteboard.deleteBoard'),
                            icon: <Trash2 />,
                            danger: true,
                            run: () => void deleteWhiteboard(board.id, board.title),
                          },
                        ]),
                  ])
                }
              >
                <PenTool className="whiteboard-landing-item-icon" aria-hidden />
                {/* Cut where its place ends, then whole in its tooltip. */}
                <Truncate text={title} className="whiteboard-landing-item-title" />
                <span className="whiteboard-landing-item-meta">
                  {t(opened ? 'whiteboard.landing.opened' : 'whiteboard.landing.edited', { when })}
                </span>
              </button>
            </div>
          );
        })}
      </div>
      {entries.length > shown && (
        <button type="button" className="whiteboard-landing-more" data-landing-item onClick={() => setShown((n) => n + LANDING_SHOWN)}>
          {t('whiteboard.landing.more', { n: entries.length - shown })}
        </button>
      )}
    </section>
  );
}
