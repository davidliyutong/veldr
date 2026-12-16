// The rows of the home list and the menu's chats not open: each a state's
// dot, the agent's mark (or a terminal's), its title, one muted line of where
// it is, and when it last changed at the end of its title line. A session
// muted in its layout (every pane of it in a muted tab or workspace) is
// marked with the desktop app's bell. Held (or its "⋯"), a row opens the
// sheet of its actions; while its list selects (app/selectMode.ts) it is a
// check mark that a tap or a hold sets or clears, and opens nothing.
import { BellOff, MoreHorizontal, SquareTerminal } from 'lucide-react';
import { AgentIcon } from '@workspace/session-views/components/AgentIcon';
import { StatusDot as DesktopStatusDot } from '@workspace/session-views/components/StatusDot';
import '@workspace/session-views/styles/status-dots.css';
import { IconButton } from '@workspace/ui/IconButton';
import { ListRow } from '@workspace/ui/ListRow';
import { since } from '@workspace/ui/time';
import { t } from '../i18n/index.ts';
import type { AgentStatus, WorkspaceAgentItem, WorkspaceTerminalItem } from '../model/workspaces.ts';
import { useLongPress } from './longPress.ts';
import { CheckMark } from './Selecting.tsx';

/** What an agent's state is called, beside its dot. */
export const agentStatusText = (s: AgentStatus): string => t(`agentStatus.${s}`);

/** An agent's state (a chat's or a terminal's) as the desktop app draws it
 * (packages/session-views/src/components/StatusDot.tsx): the accent for one waiting for the
 * user, working's and done's colors, idle's grey. */
export function AgentDot({ status }: { readonly status: AgentStatus }) {
  return <DesktopStatusDot status={status} title={agentStatusText(status)} labelled />;
}

/** The mark of a session muted in its layout. */
export function MutedMark() {
  return <BellOff className="m-muted" aria-label={t('row.muted')} role="img" />;
}

const join = (parts: readonly (string | null | undefined | false)[]): string => parts.filter(Boolean).join(' · ');

/** When something last changed, if it is known: never after now, though
 * the hub's or a machine's clock may be ahead of the phone's and now is
 * read again only from time to time (HomePage.tsx `useNow`). */
export function Time({ at, now }: { readonly at: number | undefined; readonly now: number }) {
  return at && at > 0 ? <span className="m-time">{since(at, now)}</span> : null;
}

/** A row while its list selects: whether it is checked, and the tap that
 * checks or unchecks it. */
export interface RowPick {
  readonly picked: boolean;
  readonly onToggle: () => void;
}

/** What a row takes of its list's selection: checked or not, a tap toggling. */
export const pickProps = (pick: RowPick | undefined) =>
  pick
    ? {
        picked: pick.picked,
        onPick: () => {
          pick.onToggle();
          return true;
        },
      }
    : {};

/** A row's "⋯": the sheet of its actions, which holding the row opens too
 * (a long press on the "⋯" itself shows its name, longPress.ts). */
export function RowMenuButton({ title, onMenu }: { readonly title: string; readonly onMenu: () => void }) {
  return <IconButton icon={<MoreHorizontal aria-hidden />} label={t('row.actions', { title })} onPress={onMenu} />;
}

/** A chat or an agent in a terminal. */
export function AgentRow({
  agent,
  showMachine,
  now,
  meta,
  onOpen,
  onMenu,
  pick,
}: {
  readonly agent: WorkspaceAgentItem;
  readonly showMachine: boolean;
  readonly now: number;
  /** Its line, in place of the agent's name and machine. */
  readonly meta?: string;
  readonly onOpen: () => void;
  /** Its actions (held, or its "⋯"). */
  readonly onMenu?: () => void;
  /** Its list selects: checked or not, a tap toggling. */
  readonly pick?: RowPick;
}) {
  const hold = useLongPress(pick ? pick.onToggle : onMenu);
  return (
    <ListRow
      {...hold}
      {...pickProps(pick)}
      actions={onMenu && !pick ? <RowMenuButton title={agent.title} onMenu={onMenu} /> : undefined}
      icon={
        <span className="m-lead">
          {pick && <CheckMark picked={pick.picked} />}
          <AgentDot status={agent.status} />
          <AgentIcon kind={agent.agent} />
        </span>
      }
      title={agent.title}
      badge={
        <>
          {agent.muted && <MutedMark />}
          <Time at={agent.updatedAt} now={now} />
        </>
      }
      meta={meta ?? join([agent.displayAgent, agent.source === 'terminal' && t('row.inTerminal'), showMachine && agent.machineLabel])}
      onOpen={onOpen}
      data-row={agent.key}
      data-muted={agent.muted ? 'true' : undefined}
    />
  );
}

/** A terminal with no agent in it. */
export function TerminalRow({
  term,
  showMachine,
  onOpen,
  onMenu,
  pick,
}: {
  readonly term: WorkspaceTerminalItem;
  readonly showMachine: boolean;
  readonly onOpen: () => void;
  /** Its actions, when held. */
  readonly onMenu?: () => void;
  /** Its list selects: checked or not, a tap toggling. */
  readonly pick?: RowPick;
}) {
  const hold = useLongPress(pick ? pick.onToggle : onMenu);
  return (
    <ListRow
      {...hold}
      {...pickProps(pick)}
      icon={
        <span className="m-lead">
          {pick && <CheckMark picked={pick.picked} />}
          <span className="m-dot-space" aria-hidden />
          <SquareTerminal />
        </span>
      }
      title={term.title}
      badge={term.muted ? <MutedMark /> : undefined}
      meta={join([term.displayCwd, showMachine && term.machineLabel])}
      onOpen={onOpen}
      data-row={term.key}
      data-muted={term.muted ? 'true' : undefined}
    />
  );
}
