// A request that waits for the user's answer, drawn in the window's
// notification area (a RequestStack of NotificationRegion, above the
// toasts): what asks (title and content), who asks and from where (source),
// the time it has left (its deadline, counted down), and its answers, Deny
// and Allow, with more between them when the request has them. A field of
// the answer (a passphrase, a reply) or a way to prove who answers (Touch
// ID, Windows Hello) goes in `field`, above the answers; Enter in a field
// of it gives the Allow answer, as the Allow button would. A card that only
// tells (an agent's notification) has no answers but a dismiss button.
//
// Keyboard: the card takes the keyboard (Tab reaches it, then its controls).
// A request is answered by its buttons only. Escape never answers it: it
// gives the keyboard back to what had it before (the notification area's
// rule, notifications.tsx), and the card stays until it is answered here or
// elsewhere, or its time is over (which the hub, not the card, decides).
// Denying by Escape was rejected: a key pressed to leave the card would
// refuse what an agent waits for, and Allow by Enter stays where it is
// typed in (a field of the card).
//
// The same card asks in the flow of a record (`inline`: a chat's
// conversation, on the desktop and the phone alike), where it stays once
// answered and says how (`outcome`, in place of its answers): it has no
// shadow and no entrance there (a windowed list mounts it again as it
// scrolls), and is no stop of Tab of its own (the record moves to it). An
// answer's label too long for the card is cut and whole in its hint.
import { isValidElement, useEffect, useId, type ReactElement, type ReactNode } from 'react';
import { X, type LucideIcon } from 'lucide-react';
import { t } from '../i18n/kit';
import { useSecondTick } from '../lib/scheduler';
import { IconButton, IconButtonSize } from './IconButton';
import { recordNotification } from './notifyHistory';
import { duration } from './time';
import { Tooltip } from './Tooltip';
import { Truncate } from './Truncate';

type Data = { [key: `data-${string}`]: string | number | boolean | undefined };

/** An answer of a request: its button. */
export interface RequestAnswer extends Data {
  label: string;
  onPress(): void;
  /** It cannot be given yet (a passphrase not typed). */
  disabled?: boolean;
  /** The key that gives it while the card has the keyboard (its
   * aria-keyshortcuts; the caller handles the key). */
  keys?: string;
}

/** The tone of a card's bar and icon: the accent (it asks), or a
 * notification's level. */
export type RequestTone = 'accent' | 'neutral' | 'warning' | 'danger';

export interface RequestCardProps extends Data {
  icon?: LucideIcon | ReactElement;
  title: string;
  /** More of the head, before the time left (a button that shows the
   * agent that asks). */
  head?: ReactNode;
  /** When it ends by itself (ms since the epoch: the hub's deadline, after
   * which it is denied): the time left is counted down in the head. */
  deadline?: number;
  /** What it asks or says. */
  children?: ReactNode;
  /** Who asks and from where (an agent, a machine, a terminal): dim lines
   * under the content. */
  source?: ReactNode;
  /** A field of the answer or a way to prove who answers, above the
   * answers (see the header). */
  field?: ReactNode;
  /** The answer that refuses, at the start. */
  deny?: RequestAnswer;
  /** The answer that grants, at the end; Enter in the field gives it. */
  allow?: RequestAnswer;
  /** More answers, between the two (Allow Always). */
  more?: readonly RequestAnswer[];
  /** This page cannot answer (it only views): why, in place of the field
   * and the answers. */
  noAnswer?: string;
  /** An answer is being sent: no other can be given meanwhile. */
  busy?: boolean;
  /** Why the last answer failed. */
  error?: string;
  /** A card that only tells: its dismiss button. */
  onDismiss?(): void;
  dismissLabel?: string;
  tone?: RequestTone;
  /** alertdialog (it asks: the default with answers), dialog (it asks for
   * a reply), status (it tells), or group (a card in a record, which stays
   * there answered). */
  role?: 'alertdialog' | 'dialog' | 'status' | 'group';
  /** Its accessible name, when not its title. */
  label?: string;
  /** In the flow of a record (a conversation) rather than the notification
   * area (see the header). */
  inline?: boolean;
  /** How it was answered, or why it waits no more: in place of the field
   * and the answers, and the card is drawn settled. */
  outcome?: ReactNode;
  /** The request it shows (key) and what the window's notification
   * history says of it once the last card that shows it goes (text, after
   * its title), with how it went: the answer given here, else answered
   * elsewhere or withdrawn, or past its deadline. Not for a card in a
   * record, which stays there answered. */
  history?: { key: string; text: string };
}

/** The time a request has left, counted down. */
function TimeLeft({ deadline }: { deadline: number }) {
  const now = useSecondTick(true);
  const s = Math.max(0, Math.round((deadline - now) / 1000));
  const left = duration(s * 1000);
  return (
    <Tooltip content={t('ui.request.left', { time: left })}>
      <span className="ui-request-left" data-countdown={s}>
        {left}
      </span>
    </Tooltip>
  );
}

/** A request kept for the notification history while a card shows it:
 * what it says there, its deadline, when it came, the answer given here,
 * and how many cards show it now (a card mounted again under a new
 * parent, or twice, is one request). */
interface KeptRequest {
  text: string;
  deadline?: number;
  at: number;
  answer?: string;
  cards: number;
}
const keptRequests = new Map<string, KeptRequest>();

/** Keeps a request in the notification history when the last card that
 * shows it goes (history.key names the request): with the answer last
 * given here, unless it failed since (error), else gone before or after
 * its deadline. Returns what notes an answer given. */
function useHistory(
  history: { key: string; text: string } | undefined,
  title: string,
  deadline: number | undefined,
  busy: boolean,
  error: string | undefined,
): (answer: string) => void {
  const key = history?.key;
  const text = history ? `${title}: ${history.text}` : undefined;
  const kept = () => (key === undefined ? undefined : keptRequests.get(key));
  useEffect(() => {
    if (key === undefined || text === undefined) return;
    let k = keptRequests.get(key);
    if (!k) keptRequests.set(key, (k = { text, deadline, at: Date.now(), cards: 0 }));
    const mine = k;
    mine.cards++;
    return () => {
      mine.cards--;
      // Gone, unless another card shows it at once.
      queueMicrotask(() => {
        if (mine.cards > 0 || keptRequests.get(key) !== mine) return;
        keptRequests.delete(key);
        const late = mine.deadline !== undefined && Number.isFinite(mine.deadline) && Date.now() >= mine.deadline - 1000;
        recordNotification({
          text: mine.text,
          kind: 'request',
          at: mine.at,
          how: mine.answer !== undefined ? 'answered' : late ? 'timedOut' : 'elsewhere',
          ...(mine.answer ? { answer: mine.answer } : {}),
        });
      });
    };
    // Its text and deadline are kept current below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  useEffect(() => {
    const k = kept();
    if (!k || text === undefined) return;
    k.text = text;
    k.deadline = deadline;
  });
  // An answer sent from the card's field (a question's option): answered
  // here, by no button of the card's.
  useEffect(() => {
    const k = kept();
    if (k && busy && k.answer === undefined) k.answer = '';
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [busy, key]);
  useEffect(() => {
    const k = kept();
    if (k && error) k.answer = undefined;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [error, key]);
  return (answer) => {
    const k = kept();
    if (k) k.answer = answer;
  };
}

function answerProps({ label: _label, onPress: _onPress, disabled: _disabled, keys, ...data }: RequestAnswer): Data & {
  'aria-keyshortcuts'?: string;
} {
  return keys ? { ...data, 'aria-keyshortcuts': keys } : data;
}

export function RequestCard({
  icon,
  title,
  head,
  deadline,
  children,
  source,
  field,
  deny,
  allow,
  more,
  noAnswer,
  busy = false,
  error,
  onDismiss,
  dismissLabel,
  tone = 'accent',
  role,
  label,
  inline = false,
  outcome,
  history,
  ...data
}: RequestCardProps) {
  const textId = useId();
  const answered = useHistory(inline ? undefined : history, title, deadline, busy, error);
  const press = (a: RequestAnswer) => () => {
    answered(a.label);
    a.onPress();
  };
  const Icon = icon as LucideIcon;
  const settled = outcome !== undefined && outcome !== null && outcome !== false;
  const answers = !settled && !!(deny || allow || more?.length);
  const asks = role ?? (answers ? 'alertdialog' : 'status');
  return (
    <IconButtonSize.Provider value="sm">
      <div
        {...data}
        className="ui-request"
        data-tone={tone}
        data-inline={inline || undefined}
        data-settled={settled || undefined}
        role={asks}
        aria-label={label ?? title}
        aria-describedby={children ? textId : undefined}
        tabIndex={inline ? -1 : 0}
      >
        <div className="ui-request-head">
          {icon && (isValidElement(icon) ? icon : <Icon aria-hidden />)}
          <strong className="ui-request-title" data-title="">
            {title}
          </strong>
          {head}
          {deadline !== undefined && Number.isFinite(deadline) && <TimeLeft deadline={deadline} />}
          {onDismiss && <IconButton icon={X} label={dismissLabel ?? t('toast.dismiss')} onPress={onDismiss} data-action="dismiss" />}
        </div>
        {children && (
          <div className="ui-request-text" id={textId}>
            {children}
          </div>
        )}
        {source && <div className="ui-request-source">{source}</div>}
        {settled ? (
          <div className="ui-request-outcome" role="status">
            {outcome}
          </div>
        ) : noAnswer !== undefined ? (
          <div className="ui-request-source" data-no-answer="">
            {noAnswer}
          </div>
        ) : (
          (answers || field) && (
            <form
              className="ui-request-answers"
              onSubmit={(e) => {
                e.preventDefault();
                if (allow && !busy && !allow.disabled) press(allow)();
              }}
            >
              {field}
              {answers && (
                <div className="ui-request-buttons">
                  {deny && (
                    <button type="button" className="ghost" disabled={busy || deny.disabled} onClick={press(deny)} {...answerProps(deny)}>
                      <Truncate text={deny.label} />
                    </button>
                  )}
                  <span className="spacer" />
                  {more?.map((a) => (
                    <button key={a.label} type="button" disabled={busy || a.disabled} onClick={press(a)} {...answerProps(a)}>
                      <Truncate text={a.label} />
                    </button>
                  ))}
                  {allow && (
                    <button type="submit" className="primary" disabled={busy || allow.disabled} {...answerProps(allow)}>
                      <Truncate text={allow.label} />
                    </button>
                  )}
                </div>
              )}
            </form>
          )
        )}
        {error && (
          <div className="callout error ui-request-error" role="alert">
            {error}
          </div>
        )}
      </div>
    </IconButtonSize.Provider>
  );
}
