// The cards with which the user answers the agent, in the conversation at
// the place it asked: a permission (a command to run with its directory
// and reason, a change of files with its diff, another tool with its
// input), the approval of a plan (the plan as Markdown, approved to go on
// in a mode, or planning on), and questions (one or more, a choice of one
// or several options with their previews, the user's own words where
// allowed, hidden as typed where secret, optional or non-blocking async;
// or skipped). The first answer is the one that counts, and another window
// may give it: a card shows an answer as the user's own only when this page
// gave it (parts.tsx answeredOf, which outlives the view while the page
// lives); any other answer it shows as given, without saying where (after a
// reload, or attaching again, a card may come waiting and its answer after
// it, which the page cannot tell from another window's). Number keys choose
// a permission's options while the card has the keyboard, in the agent's
// order of them whatever order they are drawn in.
//
// Each is the kit's request card (ui/RequestCard.tsx), the one an agent's
// approval and question have in the notification area, in the record's
// flow (inline): the same look, the refusing answer first and the granting
// one last, and Escape never answers.

import { useContext, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { ClipboardList, MessageCircleQuestion, ShieldQuestion, type LucideIcon } from 'lucide-react';
import { Markdown } from '../markdown/Markdown';
import { hasMessage, t } from '@workspace/session-i18n';
import { Badge } from '@workspace/ui/Badge';
import { RequestCard, type RequestAnswer } from '@workspace/ui/RequestCard';
import { commandOf, inputText, jsonText } from './format';
import {
  asText,
  OPTION_ALLOW_ONCE,
  OPTION_ALLOW_SESSION,
  OPTION_REJECT_ONCE,
  PLAN_OPTION_PREFIX,
  type PermissionItem,
  type PermissionOption,
  type Question,
  type QuestionItem,
} from '@workspace/conversation/model';
import { ANSWERED, AnsweringContext, errorText, keepAnswer, SKIPPED, type ItemContext } from './parts';
import { changedPaths, ChangeView, isDiff, PathButton, readDiff, Section } from './ToolCall';

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** What an option says: the host's options and plan modes in the view's
 * words, an agent's own by its name, else by its kind. */
export function optionLabel(o: PermissionOption): string {
  if (o.optionId === OPTION_ALLOW_ONCE) return t('conversation.ask.allowOnce');
  if (o.optionId === OPTION_ALLOW_SESSION) return t('conversation.ask.allowSession');
  if (o.optionId === OPTION_REJECT_ONCE) return t('conversation.ask.reject');
  if (o.optionId.startsWith(PLAN_OPTION_PREFIX)) {
    const key = `conversation.plan.approve.${o.optionId.slice(PLAN_OPTION_PREFIX.length)}`;
    if (hasMessage(key)) return t(key);
  }
  return o.name.trim() || t(`conversation.ask.kind.${o.kind}`);
}

const allows = (o: PermissionOption) => o.kind === 'allow_once' || o.kind === 'allow_always';

/** Whether a command's refusal leaves its outcome unknown (the source's
 * error says unsure): the answer may have been taken. */
const unsureOf = (e: unknown): boolean => typeof e === 'object' && e !== null && (e as { unsure?: unknown }).unsure === true;

/** How a card that waits no longer does, in words; mine: the answer is
 * the one this page gave. */
function doneText(by: string | undefined, chosen: string | undefined, mine: boolean): string {
  if (chosen !== undefined)
    return mine ? t('conversation.ask.youChose', { option: chosen }) : t('conversation.ask.answered', { option: chosen });
  if (by === 'cancel') return t('conversation.ask.cancelled');
  if (by === 'ended') return t('conversation.ask.ended');
  if (by === 'superseded') return t('conversation.ask.superseded');
  return mine ? t('conversation.ask.youDismissed') : t('conversation.ask.dismissed');
}

/** A card's frame (the kit's request card, inline): its heading, body,
 * and what answers it, or how it was answered. */
function Card({
  item,
  kind,
  icon,
  heading,
  request,
  state,
  parent,
  badge,
  isAsync,
  children,
  field,
  deny,
  allow,
  more,
  busy,
  error,
  outcome,
  focusSelf,
  onKeyDown,
}: {
  /** The card's item id. */
  item: string;
  kind: string;
  icon: LucideIcon;
  heading: string;
  request: string;
  state: 'waiting' | 'done' | 'stale';
  parent?: string;
  badge?: ReactNode;
  isAsync?: boolean;
  children?: ReactNode;
  field?: ReactNode;
  deny?: RequestAnswer;
  allow?: RequestAnswer;
  more?: readonly RequestAnswer[];
  busy?: boolean;
  error?: string;
  /** How it was answered, or why it waits no more. */
  outcome?: string;
  /** Shown from elsewhere (Show what waits), the card takes the keyboard
   * itself rather than its first answer, which may refuse. */
  focusSelf?: boolean;
  onKeyDown?: (e: KeyboardEvent<HTMLDivElement>) => void;
}) {
  return (
    <div
      className="conv-item conv-ask"
      data-item={item}
      data-ask={kind}
      data-request={request}
      data-state={state}
      data-async={isAsync ? 'true' : undefined}
      onKeyDown={onKeyDown}
    >
      <RequestCard
        inline
        role="group"
        icon={icon}
        title={heading}
        head={badge}
        source={parent ? t('conversation.ask.fromSubagent') : undefined}
        field={field}
        deny={deny}
        allow={allow}
        more={more}
        busy={busy}
        error={error}
        outcome={outcome}
        data-reveal-focus={focusSelf ? '' : undefined}
      >
        {children}
      </RequestCard>
    </div>
  );
}

/** A tool's input in a few lines: its members, each on one line, cut
 * short; the whole on request. */
function InputSummary({ input }: { input: unknown }) {
  const [open, setOpen] = useState(false);
  if (input === undefined) return null;
  const rows = isObject(input)
    ? Object.entries(input)
        .slice(0, 6)
        .map(([k, v]) => {
          const s = typeof v === 'string' ? v : jsonText(v, 400).replace(/\s+/g, ' ');
          return [k, s.length > 160 ? `${s.slice(0, 160)}…` : s] as const;
        })
    : [];
  return (
    <div className="conv-ask-input">
      {rows.length > 0 && !open && (
        <dl className="conv-kv">
          {rows.map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      )}
      {open && <pre className="conv-pre">{jsonText(input)}</pre>}
      <button type="button" className="conv-link" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        {open ? t('conversation.ask.hideInput') : t('conversation.ask.showInput')}
      </button>
    </div>
  );
}

/** What a permission is asked for, by its kind. */
function PermissionBody({ item, ctx }: { item: PermissionItem; ctx: ItemContext }) {
  const call = item.call;
  const changes = useMemo(() => call.content.filter(isDiff).map(readDiff), [call.content]);
  switch (item.permission) {
    case 'command': {
      const command = commandOf(call.rawInput) ?? (call.title || undefined);
      const cwd = inputText(call.rawInput, 'cwd', 'workdir', 'directory');
      const title = call.title.trim();
      const reason = inputText(call.rawInput, 'reason', 'justification') ?? (title && title !== command ? title : undefined);
      return (
        <>
          {reason && <div className="conv-ask-reason">{reason}</div>}
          {command && <pre className="conv-pre conv-command conv-ask-command">{command}</pre>}
          {cwd && <div className="conv-note">{t('conversation.ask.inDirectory', { cwd })}</div>}
        </>
      );
    }
    case 'file': {
      const paths: { path: string; line?: number | null }[] = call.locations.length ? call.locations : changedPaths(changes);
      const reason = inputText(call.rawInput, 'reason', 'justification');
      return (
        <>
          {reason && <div className="conv-ask-reason">{reason}</div>}
          {paths.length > 0 && (
            <div className="ui-flow conv-ask-paths">
              {paths.slice(0, 8).map((p, i) => (
                <PathButton key={i} path={p.path} line={p.line} ctx={ctx} />
              ))}
              {paths.length > 8 && <span className="conv-more">+{paths.length - 8}</span>}
            </div>
          )}
          {changes.map((c, i) => (
            <ChangeView key={i} change={c} header={changes.length > 1} ctx={ctx} />
          ))}
        </>
      );
    }
    default:
      return (
        <>
          {call.title && <div className="conv-ask-tool mono">{call.title}</div>}
          <InputSummary input={call.rawInput} />
        </>
      );
  }
}

/** The heading of a permission, by its kind. */
function permissionHeading(item: PermissionItem, agent: string): string {
  switch (item.permission) {
    case 'command':
      return t('conversation.ask.command', { agent });
    case 'file':
      return t('conversation.ask.file', { agent });
    case 'mcp':
      return t('conversation.ask.mcp', { agent });
    default:
      return item.call.title.trim()
        ? t('conversation.ask.toolNamed', { agent, tool: item.call.title.trim() })
        : t('conversation.ask.tool', { agent });
  }
}

/** The answer this page gave to a card (Answering.answered), and how to
 * keep another: the card is drawn again when it changes. */
function useMine(item: string): [string | undefined, (answer: string | undefined) => void] {
  const { answered } = useContext(AnsweringContext);
  const [local, setLocal] = useState<{ store: Map<string, string>; item: string; value: string | undefined }>(() => ({
    store: answered,
    item,
    value: answered.get(item),
  }));
  const value = local.store === answered && local.item === item ? local.value : answered.get(item);
  const set = (answer: string | undefined) => {
    keepAnswer(answered, item, answer);
    setLocal({ store: answered, item, value: answer });
  };
  return [value, set];
}

/** The answers of a permission or a plan: its options while it waits and
 * may be answered, else how it was answered. */
function useAnswer(item: PermissionItem, agent: string) {
  const answering = useContext(AnsweringContext);
  /** The option this page chose ('' for none: dismissed), and whether it
   * is being sent. */
  const [mine, setMine] = useMine(item.id);
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState<string | undefined>(undefined);
  const done = !!item.outcome;
  const waiting = !done && answering.open && answering.waiting.has(item.id);
  const choose = (option: string | undefined) => {
    if (!waiting || sending) return;
    setSending(true);
    setFailed(undefined);
    setMine(option ?? '');
    answering.respond(item.request, option === undefined ? { cancelled: true } : { option }).then(
      () => setSending(false),
      (e: unknown) => {
        setSending(false);
        // Sent, and perhaps taken: still this page's answer if it comes.
        if (!unsureOf(e)) setMine(undefined);
        // Another window answered first: its answer comes as the card's.
        if ((e as { code?: unknown })?.code !== 'not_found') setFailed(errorText(e, agent, 'conversation.commandFailed'));
      },
    );
  };
  const chosen =
    item.outcome?.outcome === 'selected'
      ? (() => {
          const o = item.options.find((x) => x.optionId === item.outcome!.optionId);
          return o ? optionLabel(o) : item.outcome!.optionId;
        })()
      : undefined;
  const state: 'waiting' | 'done' | 'stale' = done ? 'done' : waiting ? 'waiting' : 'stale';
  const status = done
    ? doneText(item.by, chosen, mine !== undefined && (chosen === undefined ? mine === '' : item.outcome?.optionId === mine))
    : !waiting
      ? answering.viewOnly
        ? t('conversation.ask.viewOnly')
        : t('conversation.ask.stale')
      : undefined;
  /** Number keys choose the options, in their order. */
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!waiting || e.altKey || e.ctrlKey || e.metaKey || !/^[1-9]$/.test(e.key)) return;
    const target = e.target as HTMLElement;
    if (target.closest('input, textarea, select, [contenteditable="true"]')) return;
    const o = item.options[Number(e.key) - 1];
    if (!o) return;
    e.preventDefault();
    choose(o.optionId);
  };
  return { waiting, sending, failed: done ? undefined : failed, state, status, choose, onKeyDown };
}

/** A permission's options as a request's answers: the one that grants
 * (allowing once, else always) last, the one that refuses (once, else
 * always) first, the others between them in the agent's order; each
 * keeps its key, its place in the agent's order. labelOf names an option. */
function requestAnswers(
  options: readonly PermissionOption[],
  choose: (option: string) => void,
  o: { granting?: PermissionOption; refusing?: PermissionOption; labelOf?: (o: PermissionOption) => string } = {},
): { deny?: RequestAnswer; allow?: RequestAnswer; more: RequestAnswer[] } {
  const labelOf = o.labelOf ?? optionLabel;
  const answer = (opt: PermissionOption): RequestAnswer => {
    const i = options.indexOf(opt);
    return {
      label: labelOf(opt),
      onPress: () => choose(opt.optionId),
      'data-option': opt.optionId,
      'data-kind': opt.kind,
      keys: i >= 0 && i < 9 ? String(i + 1) : undefined,
    };
  };
  const granting = o.granting ?? options.find((x) => x.kind === 'allow_once') ?? options.find((x) => x.kind === 'allow_always');
  const refusing = o.refusing ?? options.find((x) => x.kind === 'reject_once') ?? options.find((x) => x.kind === 'reject_always');
  return {
    deny: refusing && answer(refusing),
    allow: granting && answer(granting),
    more: options.filter((x) => x !== granting && x !== refusing).map(answer),
  };
}

/** A permission the agent asks for. */
export function PermissionCard({ item, ctx }: { item: PermissionItem; ctx: ItemContext }) {
  const a = useAnswer(item, ctx.agent);
  const answers = requestAnswers(item.options, (option) => a.choose(option));
  // An agent that offers no option is answered by dismissing it.
  const dismiss: RequestAnswer | undefined = item.options.length
    ? undefined
    : { label: t('conversation.ask.dismiss'), onPress: () => a.choose(undefined) };
  return (
    <Card
      item={item.id}
      kind={item.permission}
      icon={ShieldQuestion}
      heading={permissionHeading(item, ctx.agent)}
      request={item.request}
      state={a.state}
      parent={item.parent}
      onKeyDown={a.onKeyDown}
      deny={a.waiting ? (answers.deny ?? dismiss) : undefined}
      allow={a.waiting ? answers.allow : undefined}
      more={a.waiting ? answers.more : undefined}
      busy={a.sending}
      error={a.failed}
      outcome={a.status}
      focusSelf={a.waiting}
    >
      <div className="conv-ask-body">
        <PermissionBody item={item} ctx={ctx} />
      </div>
    </Card>
  );
}

/** The plan of a plan's approval: the plan the agent wrote (Claude Code's
 * plan member), else the call's text. */
function planText(item: PermissionItem): string {
  const plan = inputText(item.call.rawInput, 'plan');
  if (plan) return plan;
  const text = item.call.content
    .flatMap((c) => (c.type === 'content' ? [c.content] : []))
    .map((b) => (b.type === 'text' ? (asText(b.text) ?? '') : ''))
    .join('\n');
  return text.trim() || item.call.title;
}

/** The approval of a plan: approved to go on in a mode, or planning on. */
export function PlanCard({ item, ctx }: { item: PermissionItem; ctx: ItemContext }) {
  const a = useAnswer(item, ctx.agent);
  const plan = planText(item);
  const approve = item.options.filter((o) => o.optionId.startsWith(PLAN_OPTION_PREFIX) || (allows(o) && !o.optionId.includes(':')));
  const keep = item.options.filter((o) => !approve.includes(o));
  // Approved in the first mode offered, last; Keep Planning first.
  const answers = requestAnswers(item.options, (option) => a.choose(option), {
    granting: approve[0],
    refusing: keep.find((o) => o.optionId === OPTION_REJECT_ONCE) ?? keep.find((o) => o.kind.startsWith('reject')),
    labelOf: (o) => (o.optionId === OPTION_REJECT_ONCE ? t('conversation.plan.keepPlanning') : optionLabel(o)),
  });
  return (
    <Card
      item={item.id}
      kind="plan"
      icon={ClipboardList}
      heading={t('conversation.plan.heading', { agent: ctx.agent })}
      request={item.request}
      state={a.state}
      parent={item.parent}
      onKeyDown={a.onKeyDown}
      deny={a.waiting ? answers.deny : undefined}
      allow={a.waiting ? answers.allow : undefined}
      more={a.waiting ? answers.more : undefined}
      busy={a.sending}
      error={a.failed}
      outcome={a.status}
      focusSelf={a.waiting}
    >
      {plan.trim() && (
        <div className="conv-ask-plan">
          <Markdown text={plan} variant="compact" base={ctx.base} onOpenPath={ctx.openFile} className="conv-tool-md" />
        </div>
      )}
    </Card>
  );
}

/** What the user gave a question so far. */
interface Draft {
  /** The options chosen, by label. */
  chosen: string[];
  /** "Other" is chosen (with its text). */
  other: boolean;
  text: string;
  /** The option whose preview shows. */
  preview?: string;
}

const emptyDraft = (): Draft => ({ chosen: [], other: false, text: '' });

/** A question's answers from its draft: the options chosen, and the user's
 * own words (a question without options takes only those). */
function answersOf(q: Question, d: Draft): string[] {
  const text = d.text.trim();
  if (!q.options?.length) return text ? [d.text] : [];
  const out = [...d.chosen];
  if (q.allowOther && d.other && text) out.push(d.text);
  return out;
}

function QuestionField({
  q,
  draft,
  disabled,
  ctx,
  onChange,
}: {
  q: Question;
  draft: Draft;
  disabled: boolean;
  ctx: ItemContext;
  onChange: (d: Draft) => void;
}) {
  const name = useId();
  const otherInputRef = useRef<HTMLInputElement>(null);
  const multi = !!q.multiSelect;
  const options = q.options ?? [];
  const pick = (label: string, on: boolean) => {
    if (multi) onChange({ ...draft, chosen: on ? [...draft.chosen, label] : draft.chosen.filter((x) => x !== label), preview: label });
    else onChange({ ...draft, chosen: on ? [label] : [], other: false, preview: label });
  };
  const preview = options.find((o) => o.label === (draft.preview ?? draft.chosen[draft.chosen.length - 1]))?.preview;
  const textType = q.secret ? 'password' : 'text';
  return (
    <fieldset className="conv-q" disabled={disabled}>
      <legend className="ui-flow">
        {q.header && <span className="conv-q-header">{q.header}</span>}
        <Markdown text={q.question} variant="compact" base={ctx.base} onOpenPath={ctx.openFile} className="conv-q-text" />
        {q.optional && <span className="conv-q-optional">{t('conversation.question.optional')}</span>}
      </legend>
      {options.length > 0 && (
        <div className="conv-q-options">
          {options.map((o) => {
            const selected = draft.chosen.includes(o.label);
            return (
              <label key={o.label} className={selected ? 'conv-q-option selected' : 'conv-q-option'}>
                <input
                  type={multi ? 'checkbox' : 'radio'}
                  name={name}
                  value={o.label}
                  checked={selected}
                  onChange={(e) => pick(o.label, e.target.checked)}
                  onFocus={() => o.preview && onChange({ ...draft, preview: o.label })}
                />
                <span>{o.label}</span>
                {o.description && <span className="conv-q-desc">{o.description}</span>}
              </label>
            );
          })}
          {q.allowOther && (
            <div className={draft.other ? 'conv-q-option conv-q-other selected' : 'conv-q-option conv-q-other'}>
              <label className="conv-q-other-toggle">
                <input
                  type={multi ? 'checkbox' : 'radio'}
                  name={name}
                  checked={draft.other}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    onChange({ ...draft, other: checked, chosen: multi ? draft.chosen : [] });
                    if (checked) queueMicrotask(() => otherInputRef.current?.focus());
                  }}
                />
                <span>{t('conversation.question.other')}</span>
              </label>
              <input
                ref={otherInputRef}
                type={textType}
                className="conv-q-input"
                value={draft.text}
                aria-label={t('conversation.question.otherLabel')}
                placeholder={t('conversation.question.otherPlaceholder')}
                autoComplete="off"
                onFocus={() => {
                  if (!draft.other) onChange({ ...draft, other: true, chosen: multi ? draft.chosen : [] });
                }}
                onChange={(e) => onChange({ ...draft, text: e.target.value, other: true, chosen: multi ? draft.chosen : [] })}
              />
            </div>
          )}
        </div>
      )}
      {!options.length && (
        <input
          type={textType}
          className="conv-q-input"
          value={draft.text}
          aria-label={q.header || q.question}
          autoComplete="off"
          onChange={(e) => onChange({ ...draft, text: e.target.value })}
        />
      )}
      {preview && (
        <div className="conv-q-preview">
          <Markdown text={preview} variant="compact" base={ctx.base} onOpenPath={ctx.openFile} className="conv-tool-md" />
        </div>
      )}
    </fieldset>
  );
}

/** Questions the agent asks the user: answered together, or skipped. */
export function QuestionCard({ item, ctx }: { item: QuestionItem; ctx: ItemContext }) {
  const answering = useContext(AnsweringContext);
  // By question id: a Map, as an id may be any text.
  const [drafts, setDrafts] = useState<ReadonlyMap<string, Draft>>(() => new Map());
  const [sending, setSending] = useState(false);
  /** How this page answered: ANSWERED or SKIPPED. */
  const [mine, setMine] = useMine(item.id);
  const [failed, setFailed] = useState<string | undefined>(undefined);
  const canAnswer = item.async ? answering.openAsync : answering.open;
  const waiting = !item.done && canAnswer && answering.waiting.has(item.id);
  const draftOf = (q: Question) => drafts.get(q.id) ?? emptyDraft();
  const required = item.questions.filter((q) => !q.optional);
  const ready =
    required.length > 0
      ? required.every((q) => answersOf(q, draftOf(q)).length > 0)
      : item.questions.some((q) => answersOf(q, draftOf(q)).length > 0);
  const reply = (cancelled: boolean) => {
    if (!waiting || sending) return;
    const answers: Record<string, string[]> = Object.create(null);
    for (const q of item.questions) {
      const a = answersOf(q, draftOf(q));
      if (a.length || !q.optional) answers[q.id] = a;
    }
    setSending(true);
    setFailed(undefined);
    setMine(cancelled ? SKIPPED : ANSWERED);
    answering.answer(item.request, cancelled ? { cancelled: true } : { answers }).then(
      () => setSending(false),
      (e: unknown) => {
        setSending(false);
        if (!unsureOf(e)) setMine(undefined);
        if ((e as { code?: unknown })?.code !== 'not_found') setFailed(errorText(e, ctx.agent, 'conversation.commandFailed'));
      },
    );
  };
  // Enter in the only question's field answers it (the card's form takes
  // Enter in any field too, once what is required is given).
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Enter' || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey || e.nativeEvent.isComposing) return;
    if (item.questions.length === 1 && ready && (e.target as HTMLElement)?.tagName === 'INPUT') {
      e.preventDefault();
      reply(false);
    }
  };
  const state: 'waiting' | 'done' | 'stale' = item.done ? 'done' : waiting ? 'waiting' : 'stale';
  const heading =
    item.questions.length > 1
      ? t('conversation.question.headingMany', { agent: ctx.agent, n: item.questions.length })
      : t('conversation.question.heading', { agent: ctx.agent });
  let status: string | undefined;
  if (item.done) {
    const answered = !!item.answers && Object.values(item.answers).some((a) => a.length);
    if (answered) status = mine === ANSWERED ? t('conversation.question.youAnswered') : t('conversation.question.answered');
    else if (item.by === 'cancel') status = t('conversation.ask.cancelled');
    else if (item.by === 'ended') status = t('conversation.ask.ended');
    else if (item.by === 'superseded') status = t('conversation.ask.superseded');
    else status = t('conversation.question.skipped');
  } else if (!waiting) status = answering.viewOnly ? t('conversation.ask.viewOnly') : t('conversation.ask.stale');
  return (
    <Card
      item={item.id}
      kind="question"
      icon={MessageCircleQuestion}
      heading={heading}
      request={item.request}
      state={state}
      parent={item.parent}
      isAsync={item.async}
      badge={
        item.async ? (
          <Badge tone={waiting ? 'accent' : 'neutral'} data-async-badge="" title={t('conversation.question.asyncHint')}>
            {t('conversation.question.async')}
          </Badge>
        ) : undefined
      }
      onKeyDown={waiting ? onKeyDown : undefined}
      field={
        waiting ? (
          <div className="conv-ask-body">
            {item.questions.map((q) => (
              <QuestionField
                key={q.id}
                q={q}
                draft={draftOf(q)}
                disabled={sending}
                ctx={ctx}
                onChange={(d) => setDrafts((x) => new Map(x).set(q.id, d))}
              />
            ))}
          </div>
        ) : undefined
      }
      deny={waiting ? { label: t('conversation.question.skip'), onPress: () => reply(true), 'data-answer': 'skip' } : undefined}
      allow={
        waiting
          ? { label: t('conversation.question.submit'), onPress: () => reply(false), disabled: !ready, 'data-answer': 'submit' }
          : undefined
      }
      busy={sending}
      error={item.done ? undefined : failed}
      outcome={status}
    >
      {!waiting && (
        <div className="conv-ask-body">
          {item.questions.map((q) => {
            const a = item.answers && Object.hasOwn(item.answers, q.id) ? item.answers[q.id] : undefined;
            return (
              <Section key={q.id} title={q.header || q.question}>
                {q.header && q.header !== q.question && (
                  <Markdown text={q.question} variant="compact" base={ctx.base} onOpenPath={ctx.openFile} className="conv-q-text" />
                )}
                {a?.length ? <div className="conv-q-answer">{q.secret ? t('conversation.question.secret') : a.join(', ')}</div> : null}
              </Section>
            );
          })}
        </div>
      )}
    </Card>
  );
}
