// Collapsible tray above the composer listing active background tasks and
// running subagents (#10): draws from the host's authoritative `chat.tasks`
// snapshot merged with running background/subagent tool items from the
// timeline, with jump-to-item navigation and one-click termination.

import { useEffect, useState } from 'react';
import { Activity, Bot, ChevronRight, Cpu, SquareTerminal, Workflow, X } from 'lucide-react';
import { t } from '@workspace/session-i18n';
import { IconButton, IconButtonSize } from '@workspace/ui/IconButton';
import { Spinner } from '@workspace/ui/Spinner';
import { Tooltip } from '@workspace/ui/Tooltip';
import { commandOf, formatTokens, inputText } from './format';
import { isSubagent, subagentType } from './items';
import { inProgressToolItems, itemById, taskMeta, toolItemId, toolsStateToken, type Conversation } from '@workspace/conversation/model';
import { formatDuration, TaskStopButton } from './parts';
import type { BackgroundTask } from '@workspace/conversation/source';
import { usePersistentState } from '@workspace/ui/persistentState';
import { openMenu, type MenuEntry } from '@workspace/ui/contextMenu';
import { copyWithFeedback } from '@workspace/ui/toast';
import { conversationHost } from './host';

/** An active task shown in BackgroundTasksBar, enriched with timeline data. */
export interface ActiveTaskEntry extends BackgroundTask {
  lastTool?: string;
}

const KIND_ICON = {
  shell: SquareTerminal,
  subagent: Bot,
  monitor: Activity,
  workflow: Workflow,
  other: Cpu,
} as const;

const isActiveStatus = (s: BackgroundTask['status']) => s === 'running' || s === 'pending';

const EMPTY_ACTIVE_TASKS: ActiveTaskEntry[] = [];
const activeTasksCache = new WeakMap<object, Map<string, ActiveTaskEntry[]>>();

/** Collects running/pending background tasks and subagents from `conv.chat.tasks`
 * merged with running background/subagent tool items in `conv.items`.
 * Cached per structural tool/task state token so streaming text ticks return in O(1). */
export function activeBackgroundTasks(conv: Conversation, kind?: string): ActiveTaskEntry[] {
  const token = toolsStateToken(conv);
  const kindKey = kind ?? '';
  let byKind = activeTasksCache.get(token);
  const cached = byKind?.get(kindKey);
  if (cached !== undefined) return cached;

  const out: ActiveTaskEntry[] = [];
  const seenIds = new Set<string>();
  const seenTools = new Set<string>();

  for (const task of conv.chat?.tasks ?? []) {
    seenIds.add(task.id);
    if (task.toolCallId) seenTools.add(task.toolCallId);
    if (!isActiveStatus(task.status)) continue;
    let entry: ActiveTaskEntry = { ...task };
    if (task.toolCallId) {
      const it = itemById(conv, toolItemId(task.toolCallId));
      if (it?.kind === 'tool') {
        const tm = taskMeta(it);
        if (tm?.lastTool) entry.lastTool = tm.lastTool;
        if (!entry.description) {
          entry.description = inputText(it.rawInput, 'description') ?? tm?.description ?? it.title.trim();
        }
        if (!entry.command && entry.kind === 'shell') {
          entry.command = commandOf(it.rawInput);
        }
        if (!entry.agentType && entry.kind === 'subagent') {
          entry.agentType = subagentType(it);
        }
        if (entry.tokens === undefined && tm?.tokens) entry.tokens = tm.tokens;
        if (entry.toolUses === undefined && tm?.toolUses) entry.toolUses = tm.toolUses;
        if (entry.durationMs === undefined && tm?.durationMs) entry.durationMs = tm.durationMs;
      }
    }
    out.push(entry);
  }

  for (const it of inProgressToolItems(conv)) {
    const rawToolId = it.id.startsWith('tool:') ? it.id.slice(5) : it.id;
    const tm = taskMeta(it);
    const sub = isSubagent(it);
    // The adapter tracks these tasks even when their tool call stays open in the transcript.
    if (tm?.processId || kind === 'claude' || ((kind === 'codex' || kind === 'agy') && sub)) continue;
    const bg = tm?.backgrounded === true;
    if (!sub && !bg) continue;
    const id = tm?.taskId ?? rawToolId;
    if (seenIds.has(id) || seenTools.has(rawToolId)) continue;
    seenIds.add(id);
    seenTools.add(rawToolId);
    const cmd = !sub && it.toolKind === 'execute' ? commandOf(it.rawInput) : undefined;
    const desc = inputText(it.rawInput, 'description') ?? tm?.description ?? it.title.trim() ?? cmd ?? '';
    const entry: ActiveTaskEntry = {
      id,
      kind: sub ? 'subagent' : 'shell',
      status: 'running',
      description: desc,
      ...(cmd ? { command: cmd } : {}),
      ...(sub ? { agentType: subagentType(it) } : {}),
      toolCallId: rawToolId,
      backgrounded: bg || undefined,
      stoppable: !!tm?.taskId && tm.stoppable !== false,
      ...(tm?.tokens ? { tokens: tm.tokens } : {}),
      ...(tm?.toolUses ? { toolUses: tm.toolUses } : it.sub?.items.length ? { toolUses: it.sub.items.length } : {}),
      ...(tm?.durationMs ? { durationMs: tm.durationMs } : {}),
      ...(tm?.lastTool ? { lastTool: tm.lastTool } : {}),
    };
    out.push(entry);
  }

  const result = out.length ? out : EMPTY_ACTIVE_TASKS;
  if (!byKind) {
    byKind = new Map();
    activeTasksCache.set(token, byKind);
  }
  byKind.set(kindKey, result);
  return result;
}

export interface BackgroundTasksBarProps {
  tasks: readonly ActiveTaskEntry[];
  agent: string;
  viewOnly: boolean;
  /** Whether the agent supports terminating individual background tasks (capabilities.stopTask). */
  canStop: boolean;
  onStopTask?(taskId: string): Promise<void>;
  /** Scrolls to and focuses the timeline item for a task's toolCallId. */
  onJumpToItem?(itemId: string): void;
  /** Returns whether the timeline currently has the given item id. */
  hasItem?(itemId: string): boolean;
}

export function BackgroundTasksBar({
  tasks: listed,
  agent,
  viewOnly,
  canStop,
  onStopTask,
  onJumpToItem,
  hasItem,
}: BackgroundTasksBarProps) {
  // Folded or not as the user left it, in every chat and after a reload.
  const [open, setOpen] = usePersistentState('chat.tasksOpen', true);
  /** The last stop that failed: its task, and why. */
  const [failure, setFailure] = useState<{ task: string; message: string }>();
  /** Tasks the user removed from the list after their stop failed (one the
   * agent no longer runs, whose end it never said): this page lists them
   * no more, as long as the agent lists them. */
  const [removed, setRemoved] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    setRemoved((r) => {
      const kept = [...r].filter((id) => listed.some((x) => x.id === id));
      return kept.length === r.size ? r : new Set(kept);
    });
  }, [listed]);
  const tasks = listed.filter((x) => !removed.has(x.id));

  if (!tasks.length) return null;

  const heading = tasks.length === 1 ? t('conversation.tasks.one') : t('conversation.tasks.many', { n: tasks.length });

  return (
    <div className="conv-tasks" role="region" aria-label={t('conversation.tasks.label')}>
      <button type="button" className="conv-tasks-head" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <ChevronRight className="conv-chevron" aria-hidden />
        <Spinner className="conv-tasks-spin" />
        <span className="conv-tasks-count">{heading}</span>
        {!open && (
          <span className="conv-tasks-preview ellipsis">
            {tasks[0].description || tasks[0].command || tasks[0].agentType || tasks[0].id}
          </span>
        )}
      </button>
      {failure && (
        <div className="conv-tasks-error" role="alert">
          <span>{failure.message}</span>
          {tasks.some((x) => x.id === failure.task) && (
            <Tooltip content={t('conversation.task.forgetHint')}>
              <button
                type="button"
                className="btn sm"
                onClick={() => {
                  setRemoved((r) => new Set([...r, failure.task]));
                  setFailure(undefined);
                }}
              >
                {t('conversation.task.forget')}
              </button>
            </Tooltip>
          )}
          <IconButtonSize.Provider value="sm">
            <IconButton icon={X} label={t('conversation.dismiss')} onPress={() => setFailure(undefined)} />
          </IconButtonSize.Provider>
        </div>
      )}
      {open && (
        <ul className="conv-tasks-list">
          {tasks.map((task) => {
            const Icon = KIND_ICON[task.kind] ?? Cpu;
            const title = (task.description || task.command || task.agentType || task.id).split('\n')[0];
            const agentType = task.agentType === title ? undefined : task.agentType;
            const itemId = task.toolCallId ? toolItemId(task.toolCallId) : undefined;
            const canJump = !!itemId && !!onJumpToItem && (!hasItem || hasItem(itemId));
            const stoppable = !viewOnly && canStop && !!onStopTask && task.stoppable !== false;
            return (
              <li
                key={task.id}
                className="conv-task-row"
                data-task={task.id}
                data-kind={task.kind}
                onContextMenu={(e) => {
                  // Where the client draws menus of its own: what identifies it, copied.
                  if (!conversationHost.transcriptMenu) return;
                  const entries: MenuEntry[] = [];
                  if (task.command)
                    entries.push({ label: t('conversation.menu.copyCommand'), run: () => void copyWithFeedback(task.command!) });
                  if (task.pid !== undefined)
                    entries.push({ label: t('conversation.task.copyPid'), run: () => void copyWithFeedback(String(task.pid)) });
                  if (canJump) entries.push({ label: t('conversation.task.menuJump'), run: () => onJumpToItem!(itemId!) });
                  openMenu(e, entries);
                }}
              >
                <Icon className="conv-task-icon" aria-hidden />
                {canJump ? (
                  <Tooltip content={t('conversation.task.jumpHint')}>
                    <button type="button" className="conv-task-jump" onClick={() => onJumpToItem!(itemId!)}>
                      {agentType && <span className="conv-task-agent">{agentType}</span>}
                      <span className={task.kind === 'shell' ? 'conv-task-title mono ellipsis' : 'conv-task-title ellipsis'}>{title}</span>
                    </button>
                  </Tooltip>
                ) : (
                  <Tooltip content={task.command || task.description || task.id}>
                    <span className="conv-task-label">
                      {agentType && <span className="conv-task-agent">{agentType}</span>}
                      <span className={task.kind === 'shell' ? 'conv-task-title mono ellipsis' : 'conv-task-title ellipsis'}>{title}</span>
                    </span>
                  </Tooltip>
                )}
                <span className="conv-task-meta">
                  {task.lastTool && <span className="conv-task-live">{t('conversation.task.runningTool', { tool: task.lastTool })}</span>}
                  {task.pid !== undefined && <span className="conv-task-stat mono">{t('conversation.task.pid', { pid: task.pid })}</span>}
                  {task.toolUses !== undefined && task.toolUses > 0 && (
                    <span className="conv-task-stat">{t('conversation.subagent.steps', { n: task.toolUses })}</span>
                  )}
                  {task.tokens !== undefined && task.tokens > 0 && (
                    <span className="conv-task-stat">{t('conversation.task.tokens', { tokens: formatTokens(task.tokens) })}</span>
                  )}
                  {task.durationMs !== undefined && task.durationMs > 0 && (
                    <span className="conv-task-stat">{formatDuration(task.durationMs)}</span>
                  )}
                  {stoppable && (
                    <TaskStopButton
                      taskId={task.id}
                      name={title}
                      agent={agent}
                      stopTask={onStopTask!}
                      onError={(message) => setFailure(message === undefined ? undefined : { task: task.id, message })}
                    />
                  )}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
