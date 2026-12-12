// A notice about what a pane or panel shows: one line under its header or
// tab bar (docs/features/52-ui-components.md#panes), never more. Its tone
// says what it means (the kit's tones, ui/status.ts: neutral for a fact the
// user expected, such as being offline; warning for what waits for the user;
// danger for a failure); its text is cut to the line, whole in a Tooltip; its
// actions sit at the end, one line (the kit's ActionBar): those that do not
// fit fold into its "⋯", the last first and the suggested one never; it may
// be dismissed. Presets name the notices the panes share: another client
// changed what is edited here (ConflictNotice), the machine is offline
// (OfflineNotice), an agent operates the page (AgentNotice).
import { isValidElement, type ReactElement } from 'react';
import { Bot, CircleAlert, GitCompare, Info, TriangleAlert, WifiOff, X, type LucideIcon } from 'lucide-react';
import { t } from '../i18n/kit';
import { ActionBar, PINNED, type ActionBarItem } from './ActionBar';
import { disabledTriggerProps, type DisabledReason } from './disabled';
import { IconButton, IconButtonSize } from './IconButton';
import { toneOf, type Status, type Tone } from './status';
import { Tooltip } from './Tooltip';
import { Truncate } from './Truncate';

type Data = { [key: `data-${string}`]: string | number | boolean | undefined };

/** A button of a notice. */
export interface NoticeAction extends Data {
  label: string;
  onPress(): void;
  /** The one the notice suggests, drawn as the primary button; it never
   * folds into the "⋯". */
  primary?: boolean;
  /** It cannot act now, and why. */
  disabledReason?: DisabledReason;
}

export interface NoticeBarProps extends Data {
  /** What it means, as a tone… */
  tone?: Tone;
  /** …or as the state it reports (its tone, toneOf). */
  status?: Status;
  icon?: LucideIcon | ReactElement;
  text: string;
  actions?: readonly NoticeAction[];
  /** It can be dismissed: its button. */
  onDismiss?(): void;
  dismissLabel?: string;
}

const TONE_ICON: Record<Tone, LucideIcon> = {
  neutral: Info,
  accent: Info,
  success: Info,
  warning: TriangleAlert,
  danger: CircleAlert,
};

export function NoticeBar({ tone, status, icon, text, actions = [], onDismiss, dismissLabel, ...data }: NoticeBarProps) {
  const shown = tone ?? (status ? toneOf(status) : 'neutral');
  const Icon = (icon ?? TONE_ICON[shown]) as LucideIcon;
  // Its buttons as they are, folding from the last (never the suggested).
  const items: ActionBarItem[] = actions.map(({ label, onPress, primary, disabledReason, ...rest }, i) => ({
    id: `${i}:${label}`,
    kind: 'custom',
    label,
    priority: primary ? PINNED : actions.length - i,
    render: () => (
      <Tooltip disabledReason={disabledReason}>
        <button
          type="button"
          {...rest}
          className={primary ? 'sm primary' : 'sm'}
          onClick={onPress}
          {...disabledTriggerProps(disabledReason)}
        >
          {label}
        </button>
      </Tooltip>
    ),
  }));
  return (
    <IconButtonSize.Provider value="sm">
      <div {...data} className="ui-notice" data-tone={shown} role={shown === 'danger' ? 'alert' : 'status'}>
        {isValidElement(icon) ? icon : <Icon aria-hidden />}
        <Truncate text={text} className="ui-notice-text" />
        {actions.length > 0 && <ActionBar className="ui-notice-actions" label={t('ui.notice.actions')} items={items} />}
        {onDismiss && <IconButton icon={X} label={dismissLabel ?? t('toast.dismiss')} onPress={onDismiss} data-action="dismiss" />}
      </div>
    </IconButtonSize.Provider>
  );
}

/** Another client changed what is edited here: see how, keep this one's,
 * or take the other's. */
export function ConflictNotice({
  what,
  onDiff,
  onMine,
  onTheirs,
  onDismiss,
}: {
  /** What was changed ("the variable GITHUB_TOKEN"), when the pane does
   * not say it already. */
  what?: string;
  onDiff?(): void;
  onMine(): void;
  onTheirs(): void;
  onDismiss?(): void;
}) {
  const actions: NoticeAction[] = [];
  if (onDiff) actions.push({ label: t('ui.notice.conflict.diff'), onPress: onDiff, 'data-action': 'diff' });
  actions.push({ label: t('ui.notice.conflict.mine'), onPress: onMine, 'data-action': 'mine' });
  // Neither is suggested: either loses one side's change.
  actions.push({ label: t('ui.notice.conflict.theirs'), onPress: onTheirs, 'data-action': 'theirs' });
  return (
    <NoticeBar
      tone="warning"
      icon={GitCompare}
      text={what ? t('ui.notice.conflict.named', { what }) : t('ui.notice.conflict')}
      actions={actions}
      onDismiss={onDismiss}
      data-notice="conflict"
    />
  );
}

/** The machine (or the hub) this shows is not reachable: what is shown is
 * as it was last read. Neutral: the user expected it (52, what a state
 * means). */
export function OfflineNotice({ text, onRetry }: { text?: string; onRetry?(): void }) {
  return (
    <NoticeBar
      status="offline"
      icon={WifiOff}
      text={text ?? t('ui.notice.offline')}
      actions={onRetry ? [{ label: t('ui.retry'), onPress: onRetry, 'data-action': 'retry' }] : []}
      data-notice="offline"
    />
  );
}

/** An agent operates what this shows (a browser page it drives): take it
 * over to act here, or stop the agent (onStop asks first, in the caller's
 * confirmDialog: it ends an agent at work, the guards' third tier). text
 * says it in the caller's words (what is operated, what taking over does);
 * disabledReason says why neither can be done here (a view-only page). */
export function AgentNotice({
  agent,
  text,
  onTakeOver,
  onStop,
  disabledReason,
}: {
  agent: string;
  text?: string;
  onTakeOver(): void;
  onStop?(): void;
  disabledReason?: DisabledReason;
}) {
  const actions: NoticeAction[] = [
    { label: t('ui.notice.agent.takeOver'), onPress: onTakeOver, primary: true, disabledReason, 'data-action': 'take-over' },
  ];
  if (onStop) actions.push({ label: t('ui.notice.agent.stop'), onPress: onStop, disabledReason, 'data-action': 'stop' });
  return <NoticeBar tone="accent" icon={Bot} text={text ?? t('ui.notice.agent', { agent })} actions={actions} data-notice="agent" />;
}
