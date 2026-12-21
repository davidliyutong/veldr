// The items of a conversation as the view draws them: the user's prompts
// (UserMessage.tsx), the agent's messages as Markdown (tables, formulas, code;
// while one streams, a block at a time; plus follow-up questions in history
// replay), its thoughts and tool calls as quiet rows that open, a subagent's
// call with the subagent's own items nested in it (closed at first, with its
// live progress and stop control), the turn's plan as a checklist, notices as
// thin separators (NoticeItem.tsx), and the cards that answer the agent
// (cards.tsx). An item is drawn again only when it changed (the reducer
// replaces only the items an event changes).

import { memo, useContext, useMemo } from 'react';
import { Bot, Brain, ChevronRight, Circle, CircleCheck, CircleDot, Languages, ListTodo, MessageCircleQuestion } from 'lucide-react';
import { t } from '@workspace/session-i18n';
import { Badge } from '@workspace/ui/Badge';
import { CopyButton } from '@workspace/ui/CopyButton';
import { Tooltip } from '@workspace/ui/Tooltip';
import type { MarkdownBase } from '../markdown/links';
import { Markdown } from '../markdown/Markdown';
import { StreamMarkdown as SharedStreamMarkdown } from '../markdown/StreamMarkdown';
import { useConversationAiHooks } from './aiHooks';
import { PermissionCard, PlanCard, QuestionCard } from './cards';
import { formatTokens, inputText } from './format';
import {
  blocksText,
  taskMeta,
  type AsyncFollowUpQuestion,
  type Item,
  type MessageItem,
  type PlanItem,
  type ThoughtItem,
  type ToolItem,
} from '@workspace/conversation/model';
import { Notice } from './NoticeItem';
import { Blocks, formatDuration, isShortened, Shortened, TaskStopButton, TimelineActionsContext, type ItemContext } from './parts';
import { Results, Section, StatusIcon, ToolCallView } from './ToolCall';
import { UserMessage } from './UserMessage';
import { useItemOpen } from './view/openItems';

/** Markdown that is still arriving: its blocks apart, so that an increment
 * draws only the last; whole once it no longer streams. Delegates to the
 * unified Markdown component in compact mode. */
export function StreamMarkdown({
  text,
  live,
  base,
  onOpenPath,
  className,
}: {
  text: string;
  live?: boolean;
  base?: MarkdownBase;
  onOpenPath?: (path: string, line?: number, col?: number) => void;
  className?: string;
}) {
  return (
    <SharedStreamMarkdown
      text={text}
      live={live}
      variant="compact"
      base={base}
      onOpenPath={onOpenPath}
      className={className}
      streamClassName="conv-stream"
    />
  );
}

/** Read-only follow-up questions attached to a Codex AgentMessage during
 * history replay; suppresses itself when an interactive QuestionCard already
 * correlates to this message (`questionSourceItems`). Kept in a separate child
 * so normal AgentMessage components never subscribe to TimelineActionsContext. */
function FollowUpQuestions({ itemId, questions, ctx }: { itemId: string; questions: readonly AsyncFollowUpQuestion[]; ctx: ItemContext }) {
  const { questionSourceItems } = useContext(TimelineActionsContext);
  if (questionSourceItems.has(itemId)) return null;
  return (
    <div className="conv-followup" role="region" aria-label={t('conversation.question.followUp')}>
      <div className="conv-followup-head">
        <MessageCircleQuestion aria-hidden />
        <span>{t('conversation.question.followUp')}</span>
      </div>
      <ul className="conv-followup-list">
        {questions.map((q, i) => (
          <li key={i} className="conv-followup-item">
            <Markdown text={q.title} variant="compact" base={ctx.base} onOpenPath={ctx.openFile} className="conv-q-text" />
            {q.options && q.options.length > 0 && (
              <div className="ui-flow conv-followup-options">
                {q.options.map((opt, j) => (
                  <Badge key={j}>{opt}</Badge>
                ))}
              </div>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

function AgentMessage({ item, ctx }: { item: MessageItem; ctx: ItemContext }) {
  const text = blocksText(item.content);
  const messageActions = useConversationAiHooks((s) => s.messageActions);
  return (
    <div className="conv-item conv-agent" data-item={item.id} aria-busy={item.live || undefined}>
      <span className="conv-sr">{ctx.agent}: </span>
      {text.trim() && <StreamMarkdown text={text} live={item.live} base={ctx.base} onOpenPath={ctx.openFile} />}
      <Blocks blocks={item.content} ctx={ctx} />
      {item.followUpQuestions && item.followUpQuestions.length > 0 && (
        <FollowUpQuestions itemId={item.id} questions={item.followUpQuestions} ctx={ctx} />
      )}
      {item.content.some(isShortened) && <Shortened />}
      {!item.live && text.trim() && (
        <div className="conv-agent-actions" role="toolbar" aria-label={ctx.agent}>
          <CopyButton text={text} label={t('conversation.copyMessage')} className="conv-user-action" />
          {messageActions.map((act) => (
            <Tooltip key={act.id} content={act.label()}>
              <button
                type="button"
                className="conv-user-action"
                data-act={`ai:${act.id}`}
                aria-label={act.label()}
                onClick={(e) => act.onSelect({ text, role: 'agent', itemId: item.id }, e.currentTarget)}
              >
                <Languages aria-hidden />
              </button>
            </Tooltip>
          ))}
        </div>
      )}
    </div>
  );
}

/** A thought: its text opens; one the agent keeps to itself says how many
 * tokens it took, when the agent estimates them. */
function Thought({ item, ctx }: { item: ThoughtItem; ctx: ItemContext }) {
  const text = blocksText(item.content).trim();
  const [open, setOpen] = useItemOpen(item.id);
  const label =
    !text && item.estimatedTokens
      ? t('conversation.thoughtTokens', { tokens: formatTokens(item.estimatedTokens) })
      : t('conversation.thought');
  const head = (
    <>
      <ChevronRight className="conv-chevron" aria-hidden />
      <Brain className="conv-kind-icon" aria-hidden />
      <span className="conv-tool-label">{label}</span>
    </>
  );
  return (
    <div className="conv-item conv-quiet" data-item={item.id} data-thought="">
      <div className="conv-row">
        {text ? (
          <button type="button" className="conv-toggle" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
            {head}
          </button>
        ) : (
          <div className="conv-toggle static">{head}</div>
        )}
      </div>
      {open && text && (
        <div className="conv-tool-body">
          <StreamMarkdown text={text} live={item.live} base={ctx.base} onOpenPath={ctx.openFile} className="conv-thought-text" />
        </div>
      )}
    </div>
  );
}

const PLAN_ICONS = { pending: Circle, in_progress: CircleDot, completed: CircleCheck } as const;

/** Formats a plan item as a clean Markdown task list for copying. */
export function planMarkdown(item: PlanItem): string {
  return item.entries.map((e) => `- [${e.status === 'completed' ? 'x' : ' '}] ${e.content}`).join('\n');
}

function Plan({ item }: { item: PlanItem }) {
  const done = item.entries.filter((e) => e.status === 'completed').length;
  return (
    <div className="conv-item conv-plan" data-item={item.id} role="group" aria-label={t('conversation.plan')}>
      <div className="conv-plan-head">
        <ListTodo aria-hidden />
        <span>{t('conversation.plan')}</span>
        <span className="conv-plan-count">{t('conversation.planProgress', { done, total: item.entries.length })}</span>
        {item.entries.length > 0 && (
          <CopyButton text={() => planMarkdown(item)} label={t('conversation.copyPlan')} className="conv-user-action conv-plan-copy" />
        )}
      </div>
      <ol>
        {item.entries.map((e, i) => {
          const Icon = PLAN_ICONS[e.status];
          return (
            <li key={i} data-status={e.status}>
              <Icon aria-hidden />
              <span>
                <span className="conv-sr">{t(`conversation.planStatus.${e.status}`)}: </span>
                {e.content}
              </span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

/** The kind of subagent a call runs (its type), when it says. */
export function subagentType(item: ToolItem): string | undefined {
  const fromInput = inputText(item.rawInput, 'subagent_type', 'agent_type', 'agentType', 'agent', 'agentPath');
  if (fromInput) return fromInput;
  const tm = taskMeta(item);
  if (tm?.subagentType) return tm.subagentType;
  if (inputText(item.rawInput, 'tool') === 'spawnAgent') return 'subagent';
  if (item.title.trim() === 'Run invoke_subagent' || (inputText(item.rawInput, 'TypeName') && inputText(item.rawInput, 'Prompt'))) {
    return inputText(item.rawInput, 'TypeName', 'Role') ?? 'subagent';
  }
  return undefined;
}

/** Whether a call runs a subagent: it has the subagent's items, names a
 * subagent's type/path/spawnAgent, or carries subagent task metadata. */
export function isSubagent(item: ToolItem): boolean {
  if (item.sub || subagentType(item) !== undefined) return true;
  const tm = taskMeta(item);
  return tm?.type === 'local_agent' || tm?.type === 'in_process_teammate' || tm?.type === 'subagent';
}

/** Live task badges, stats and inline stop button for a SubagentView row. */
function SubagentTaskMeta({
  item,
  status,
  steps,
  label,
  agent,
}: {
  item: ToolItem;
  status: NonNullable<ToolItem['status']>;
  steps: number;
  label: string;
  agent: string;
}) {
  const actions = useContext(TimelineActionsContext);
  const tm = useMemo(() => taskMeta(item), [item]);
  const rawToolCallId = item.id.startsWith('tool:') ? item.id.slice(5) : item.id;
  const liveTask = actions.tasksByToolCall.get(rawToolCallId);
  const isBg = liveTask?.backgrounded === true || tm?.backgrounded === true;
  const rawModel = inputText(item.rawInput, 'model', 'Model');
  const model = rawModel && rawModel !== 'inherit' ? rawModel : undefined;
  const stepCount = steps > 0 ? steps : (liveTask?.toolUses ?? tm?.toolUses ?? 0);
  const tokens = liveTask?.tokens ?? tm?.tokens;
  const durationMs = liveTask?.durationMs ?? tm?.durationMs;
  const stoppable =
    !!actions.stopTask && (liveTask?.status === 'running' || liveTask?.status === 'pending') && liveTask.stoppable !== false;
  const statusLabel = t(`conversation.toolStatus.${status}`);

  return (
    <span className="conv-meta">
      {isBg && (
        <Badge tone="accent" data-badge="background">
          {t('conversation.task.background')}
        </Badge>
      )}
      {model && (
        <Badge className="mono" data-badge="model">
          {model}
        </Badge>
      )}
      {status === 'in_progress' && tm?.lastTool && (
        <span className="conv-task-live">{t('conversation.task.runningTool', { tool: tm.lastTool })}</span>
      )}
      <span className="conv-subagent-count">{t('conversation.subagent.steps', { n: stepCount })}</span>
      {tokens !== undefined && tokens > 0 && (
        <span className="conv-task-stat">{t('conversation.task.tokens', { tokens: formatTokens(tokens) })}</span>
      )}
      {durationMs !== undefined && durationMs > 0 && <span className="conv-task-stat">{formatDuration(durationMs)}</span>}
      {(status === 'failed' || status === 'cancelled') && (
        <span className={status === 'failed' ? 'conv-bad' : undefined}>{statusLabel}</span>
      )}
      {stoppable && <TaskStopButton taskId={liveTask.id} name={label} agent={agent} stopTask={actions.stopTask!} />}
    </span>
  );
}

/** A subagent's call: its type and what it was asked to do, its status,
 * live progress, and how many items it has; opened, its prompt, its items as
 * the view draws the agent's own, and its result. */
function SubagentView({ item, ctx }: { item: ToolItem; ctx: ItemContext }) {
  const [open, setOpen] = useItemOpen(item.id);
  const status = item.status ?? 'pending';
  const tm = useMemo(() => taskMeta(item), [item]);
  const type = subagentType(item);
  const description = inputText(item.rawInput, 'description', 'Role') ?? tm?.description ?? (item.title.trim() || undefined);
  const prompt = inputText(item.rawInput, 'prompt', 'Prompt');
  const items = item.sub?.items ?? [];
  const results = item.content.filter((c) => c.type !== 'diff');
  const statusLabel = t(`conversation.toolStatus.${status}`);
  const rowLabel = type ?? t('conversation.subagent.label');
  return (
    <div
      className="conv-item conv-quiet conv-tool"
      data-subagent=""
      data-item={item.id}
      data-kind={item.toolKind ?? 'think'}
      data-status={status}
      tabIndex={-1}
    >
      <div className="conv-row">
        <button type="button" className="conv-toggle" aria-expanded={open} data-tip={description} onClick={() => setOpen((o) => !o)}>
          <ChevronRight className="conv-chevron" aria-hidden />
          {status === 'in_progress' || status === 'failed' || status === 'cancelled' ? (
            <StatusIcon kind="think" status={status} />
          ) : (
            <Bot className="conv-kind-icon" aria-hidden />
          )}
          <span className="conv-tool-label">{rowLabel}</span>
          {description && description !== rowLabel && (
            <span className="conv-tool-subject conv-subagent-desc">{description.split('\n')[0]}</span>
          )}
          <span className="conv-sr">, {statusLabel}</span>
        </button>
        <SubagentTaskMeta item={item} status={status} steps={items.length} label={description ?? rowLabel} agent={ctx.agent} />
      </div>
      {open && (
        <div className="conv-tool-body">
          {prompt && (
            <Section title={t('conversation.tool.task')}>
              <div className="conv-prompt">{prompt}</div>
            </Section>
          )}
          {items.length > 0 && (
            <div className="conv-subagent-items" role="list" aria-label={t('conversation.subagent.items', { type: rowLabel })}>
              {items.map((it) => (
                <div role="listitem" key={it.id}>
                  <ItemView item={it} ctx={ctx} />
                </div>
              ))}
            </div>
          )}
          {results.length > 0 && (
            <Section title={t('conversation.tool.result')}>
              <Results content={results} kind="think" ctx={ctx} />
            </Section>
          )}
          {results.length === 0 && tm?.summary && (
            <Section title={t('conversation.tool.result')}>
              <Markdown text={tm.summary} variant="compact" base={ctx.base} onOpenPath={ctx.openFile} className="conv-tool-md" />
            </Section>
          )}
          {tm?.error && <div className="conv-ask-error">{tm.error}</div>}
        </div>
      )}
    </div>
  );
}

/** An item as the view draws it. */
export const ItemView = memo(function ItemView({ item, ctx }: { item: Item; ctx: ItemContext }) {
  switch (item.kind) {
    case 'message':
      return item.role === 'user' ? <UserMessage item={item} ctx={ctx} /> : <AgentMessage item={item} ctx={ctx} />;
    case 'thought':
      return <Thought item={item} ctx={ctx} />;
    case 'tool':
      return isSubagent(item) ? <SubagentView item={item} ctx={ctx} /> : <ToolCallView item={item} ctx={ctx} />;
    case 'plan':
      return <Plan item={item} />;
    case 'notice':
      return <Notice item={item} ctx={ctx} />;
    case 'permission':
      return item.permission === 'plan' ? <PlanCard item={item} ctx={ctx} /> : <PermissionCard item={item} ctx={ctx} />;
    case 'question':
      return <QuestionCard item={item} ctx={ctx} />;
    default:
      return null;
  }
});
