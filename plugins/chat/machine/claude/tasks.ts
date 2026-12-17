// Live background tasks, foreground task lifecycle, subagent-to-tool-call
// parent tracking, and tool-call task metadata updates for a Claude session.
import * as chat from '../../../../backend/shared/proto/chatproto/index.ts';
import { EventType, type Event } from '../../../../backend/shared/proto/chatproto/index.ts';
import { MAX_TEXT, cut, firstOf } from './config.ts';
import { isObj, num, ownMeta, str, type Obj } from './items.ts';
import type { ReadonlyClaudeTurnLifecycle } from './lifecycle.ts';
import { MAX_TRACKED } from './run.ts';

/** A live task or subagent tracked by a Claude session. */
export interface TrackedTask {
  id: string;
  kind: chat.TaskKind;
  rawType: string;
  status: chat.TaskStatus;
  description: string;
  agentType?: string;
  toolCallId?: string;
  parentTaskId?: string;
  backgrounded: boolean;
  ambient: boolean;
  startedAt: string;
  tokens?: number;
  toolUses?: number;
  durationMs?: number;
}

/** Narrow session seam needed by TaskTracker. */
export interface TaskTrackerHost {
  readonly turn: ReadonlyClaudeTurnLifecycle;
  emit(ev: Event): void;
  update(fn: (c: chat.Chat) => void): void;
}

/** Tracks live foreground/background tasks, subagent tool-call parentage,
 * and stale task run IDs for a Claude session. */
export class TaskTracker {
  private readonly host: TaskTrackerHost;
  /** The program's tasks (a subagent's agent_id is its task id) and the tool
   * calls that started them; the subagent's tool call each tool call
   * belongs to ("" for the main agent). */
  private tasks = new Map<string, string>();
  private liveTasks = new Map<string, TrackedTask>();
  private taskRuns = new Map<string, string>();
  /** The tool calls whose result came, for the task_started that comes after
   * it (lateForeground). */
  private returnedTools = new Set<string>();
  private lastTasksJson = '';
  private toolParent = new Map<string, string>();

  constructor(host: TaskTrackerHost) {
    this.host = host;
  }

  /** Tool call id of the subagent that owns agentId, or "" for the main agent. */
  parentOfAgent(agentId: string): string {
    return this.tasks.get(agentId) ?? '';
  }

  /** Remembers the agent a tool call belongs to. */
  trackTool(id: string, parent: string): void {
    if (this.toolParent.size >= MAX_TRACKED) this.toolParent = new Map();
    this.toolParent.set(id, parent);
  }

  /** Clears recorded tool-call parent links (called on process restart). */
  clearToolParents(): void {
    this.toolParent.clear();
  }

  /** Publishes the current non-ambient live tasks list to the chat state. */
  tasksChanged(): void {
    const list: chat.BackgroundTask[] = [];
    for (const t of this.liveTasks.values()) {
      if (t.ambient) continue;
      const bt: chat.BackgroundTask = {
        id: t.id,
        kind: t.kind,
        status: t.status,
        description: t.description,
        backgrounded: t.backgrounded,
        stoppable: true,
        startedAt: t.startedAt,
      };
      if (t.agentType) bt.agentType = t.agentType;
      if (t.toolCallId) bt.toolCallId = t.toolCallId;
      if (t.parentTaskId) bt.parentTaskId = t.parentTaskId;
      if (t.tokens !== undefined) bt.tokens = t.tokens;
      if (t.toolUses !== undefined) bt.toolUses = t.toolUses;
      if (t.durationMs !== undefined) bt.durationMs = t.durationMs;
      list.push(bt);
      if (list.length >= 64) break;
    }
    const json = list.length > 0 ? JSON.stringify(list) : '';
    if (json === this.lastTasksJson) return;
    this.lastTasksJson = json;
    this.host.update((c) => {
      if (list.length > 0) c.tasks = list;
      else delete c.tasks;
    });
  }

  /** Cancels all live tasks' tool calls and resets task tracking maps. */
  clearTasks(): void {
    for (const task of this.liveTasks.values()) {
      if (task.toolCallId) this.emitTask(task.toolCallId, 'cancelled', { taskId: task.id });
    }
    this.tasks.clear();
    this.taskRuns.clear();
    this.liveTasks.clear();
    this.returnedTools.clear();
    this.tasksChanged();
  }

  /** The SDK orders a task's successive run IDs lexicographically. Keep
   * the last ID after it ends so older events cannot reopen the task. */
  staleTaskRun(task: string, run: string): boolean {
    if (!task || !run) return false;
    const last = this.taskRuns.get(task);
    if (last && run <= last) return run < last;
    if (!last && this.taskRuns.size >= MAX_TRACKED) this.taskRuns.delete(this.taskRuns.keys().next().value!);
    this.taskRuns.set(task, run);
    return false;
  }

  /** A tool call returned its result: the tasks it ran in the foreground
   * (the call blocked on them) are over, whether or not their
   * task_notification came: the program queues task events in a bounded
   * queue that drops bookends when full, and no level signal lists
   * foreground tasks. A task moved to the background returned at once and
   * stays; should its result come before the task_updated that says so,
   * background_tasks_changed (the level of background tasks) lists it again.
   * The task-to-call map stays for the frames still to come. */
  toolReturned(tool: string): void {
    if (this.returnedTools.size >= MAX_TRACKED) this.returnedTools = new Set();
    this.returnedTools.add(tool);
    let ended = false;
    for (const [id, t] of this.liveTasks) {
      if (t.toolCallId !== tool || t.backgrounded) continue;
      this.liveTasks.delete(id);
      ended = true;
    }
    if (ended) this.tasksChanged();
  }

  /** The turn ended: a foreground task blocks its tool call, and so the
   * turn, so none it ran is still running, whatever bookends came or did
   * not. A task in the background stays. */
  endForeground(): void {
    let ended = false;
    for (const [id, t] of this.liveTasks) {
      if (t.backgrounded || t.ambient) continue;
      this.liveTasks.delete(id);
      ended = true;
    }
    if (ended) this.tasksChanged();
  }

  /** Whether a task_started of a task in the foreground came after the task
   * had ended: its tool call already returned, or no turn runs. The program
   * registers a command as a task only once it has run a while (so that it
   * can be moved to the background) and sends task events from a queue of
   * their own, so a command that ends soon after can return first; taken
   * then, the task would be listed as running, and its call shown running
   * again, with nothing to end either. */
  lateForeground(tool: string, backgrounded: boolean): boolean {
    if (backgrounded) return false;
    return !this.host.turn.isActive || (tool !== '' && this.returnedTools.has(tool));
  }

  /** A task the program no longer runs leaves the tasks the chat lists. */
  taskEnded(taskId: string): void {
    if (this.liveTasks.delete(taskId)) this.tasksChanged();
  }

  /** Handles a system/task_started message. */
  taskStarted(m: Obj): void {
    const task = str(m.task_id);
    const prev = this.liveTasks.get(task);
    if (this.staleTaskRun(task, str(m.run_id))) return;
    const tool = str(m.tool_use_id);
    const type = str(m.task_type);
    const desc = cut(str(m.description), MAX_TEXT);
    const subagent = str(m.subagent_type);
    const parentTask = str(m.parent_task_id);
    const bg = m.is_backgrounded === true;
    const ambient = m.ambient === true || m.skip_transcript === true;
    if (task !== '') {
      if (tool !== '') {
        if (this.tasks.size >= MAX_TRACKED) this.tasks = new Map();
        this.tasks.set(task, tool);
      }
      if (this.lateForeground(tool, bg || (prev?.backgrounded ?? false))) return;
      if (this.liveTasks.size >= MAX_TRACKED && !prev) this.liveTasks = new Map();
      const entry: TrackedTask = {
        id: task,
        kind: taskKind(type || prev?.rawType || ''),
        rawType: type || prev?.rawType || '',
        status: chat.TaskStatus.Running,
        description: firstOf(desc, prev?.description ?? ''),
        ...(subagent ? { agentType: subagent } : prev?.agentType ? { agentType: prev.agentType } : {}),
        ...(tool ? { toolCallId: tool } : prev?.toolCallId ? { toolCallId: prev.toolCallId } : {}),
        ...(parentTask ? { parentTaskId: parentTask } : prev?.parentTaskId ? { parentTaskId: prev.parentTaskId } : {}),
        backgrounded: bg || (prev?.backgrounded ?? false),
        ambient: ambient || (prev?.ambient ?? false),
        startedAt: prev?.startedAt ?? new Date().toISOString(),
        ...(prev?.tokens !== undefined ? { tokens: prev.tokens } : {}),
        ...(prev?.toolUses !== undefined ? { toolUses: prev.toolUses } : {}),
        ...(prev?.durationMs !== undefined ? { durationMs: prev.durationMs } : {}),
      };
      this.liveTasks.set(task, entry);
      this.tasksChanged();
      if (tool !== '') {
        const meta: Obj = { taskId: task, type, description: desc };
        if (subagent) meta.subagentType = subagent;
        if (entry.backgrounded) meta.backgrounded = true;
        if (parentTask) meta.parentTaskId = parentTask;
        this.emitTask(tool, 'in_progress', meta);
      }
    }
  }

  /** Handles a system/task_progress message. */
  taskProgress(m: Obj, usage: Obj | null): void {
    const task = str(m.task_id);
    const entry = this.liveTasks.get(task);
    if (this.staleTaskRun(task, str(m.run_id))) return;
    const tool = firstOf(str(m.tool_use_id), task ? (this.tasks.get(task) ?? '') : '');
    const desc = cut(str(m.description), MAX_TEXT);
    const subagent = str(m.subagent_type);
    if (task !== '') {
      if (entry) {
        if (desc) entry.description = desc;
        if (subagent) entry.agentType = subagent;
        if (usage) {
          entry.tokens = num(usage.total_tokens);
          entry.toolUses = num(usage.tool_uses);
          entry.durationMs = num(usage.duration_ms);
        }
        this.tasksChanged();
      }
    }
    if (tool !== '' && usage) {
      const meta: Obj = {
        description: desc,
        lastTool: str(m.last_tool_name),
        tokens: num(usage.total_tokens),
        toolUses: num(usage.tool_uses),
        durationMs: num(usage.duration_ms),
      };
      if (task !== '') meta.taskId = task;
      this.emitTask(tool, '', meta);
    }
  }

  /** Handles a system/task_updated message. */
  taskUpdated(m: Obj): void {
    const task = str(m.task_id);
    if (task === '' || !isObj(m.patch)) return;
    const patch = m.patch;
    const tool = this.tasks.get(task) ?? '';
    const statusStr = str(patch.status);
    const toolStatus = taskStatus(statusStr);
    const entry = this.liveTasks.get(task);
    if (this.staleTaskRun(task, str(m.run_id))) return;
    if (entry) {
      if (typeof patch.description === 'string' && patch.description !== '') entry.description = cut(patch.description, MAX_TEXT);
      if (typeof patch.is_backgrounded === 'boolean') entry.backgrounded = patch.is_backgrounded;
      if (statusStr !== '') {
        const st = bgTaskStatus(statusStr);
        if (st) entry.status = st;
        if (
          statusStr === 'completed' ||
          statusStr === 'failed' ||
          statusStr === 'killed' ||
          statusStr === 'stopped' ||
          statusStr === 'error'
        )
          this.liveTasks.delete(task);
      }
      this.tasksChanged();
    }
    if (tool !== '') {
      const meta: Obj = {};
      if (typeof patch.is_backgrounded === 'boolean') meta.backgrounded = patch.is_backgrounded;
      if (typeof patch.description === 'string' && patch.description !== '') meta.description = cut(patch.description, MAX_TEXT);
      if (typeof patch.error === 'string' && patch.error !== '') meta.error = cut(patch.error, MAX_TEXT);
      const hasMeta = Object.keys(meta).length > 0;
      if (hasMeta) meta.taskId = task;
      if (toolStatus !== '' || hasMeta) this.emitTask(tool, toolStatus, hasMeta ? meta : null);
    }
  }

  /** Handles a system/task_notification message. */
  taskNotification(m: Obj, usage: Obj | null): void {
    const task = str(m.task_id);
    if (this.staleTaskRun(task, str(m.run_id))) return;
    const tool = firstOf(str(m.tool_use_id), task ? (this.tasks.get(task) ?? '') : '');
    if (task !== '') {
      this.tasks.delete(task);
      if (this.liveTasks.delete(task)) this.tasksChanged();
    }
    if (tool !== '') {
      const meta: Obj = { summary: cut(str(m.summary), MAX_TEXT) };
      if (task !== '') meta.taskId = task;
      if (usage) {
        meta.tokens = num(usage.total_tokens);
        meta.toolUses = num(usage.tool_uses);
        meta.durationMs = num(usage.duration_ms);
      }
      this.emitTask(tool, taskStatus(str(m.status)), meta);
    }
  }

  /** Handles a system/background_tasks_changed level snapshot. */
  backgroundTasksChanged(m: Obj): void {
    if (!Array.isArray(m.tasks)) return;
    const present = new Set<string>();
    for (const raw of m.tasks.slice(0, 128)) {
      if (!isObj(raw)) continue;
      const id = str(raw.task_id);
      if (id === '') continue;
      present.add(id);
      const prev = this.liveTasks.get(id);
      const type = str(raw.task_type);
      const desc = cut(str(raw.description), MAX_TEXT);
      const subagent = str(raw.subagent_type);
      const parentTask = str(raw.parent_task_id);
      if (this.staleTaskRun(id, str(raw.run_id))) continue;
      const tool = prev?.toolCallId ?? (this.tasks.get(id) || undefined);
      const entry: TrackedTask = {
        id,
        kind: taskKind(type || prev?.rawType || ''),
        rawType: type || prev?.rawType || '',
        status: chat.TaskStatus.Running,
        description: firstOf(desc, prev?.description ?? ''),
        ...(subagent ? { agentType: subagent } : prev?.agentType ? { agentType: prev.agentType } : {}),
        ...(tool ? { toolCallId: tool } : {}),
        ...(parentTask ? { parentTaskId: parentTask } : {}),
        backgrounded: true,
        ambient: raw.ambient === true,
        startedAt: prev?.startedAt ?? new Date().toISOString(),
        ...(prev?.tokens !== undefined ? { tokens: prev.tokens } : {}),
        ...(prev?.toolUses !== undefined ? { toolUses: prev.toolUses } : {}),
        ...(prev?.durationMs !== undefined ? { durationMs: prev.durationMs } : {}),
      };
      this.liveTasks.set(id, entry);
    }
    for (const [id, entry] of this.liveTasks) if (entry.backgrounded && !present.has(id)) this.liveTasks.delete(id);
    this.tasksChanged();
  }

  /** Updates the tool call of a task (a subagent's Agent call, a command's
   * Bash call): its status, and _meta.<slug>.task. */
  private emitTask(tool: string, status: string, meta: Obj | null): void {
    const u: Obj = { sessionUpdate: 'tool_call_update', toolCallId: tool };
    if (status !== '') u.status = status;
    if (meta) u._meta = ownMeta({ task: meta });
    const ev: Event = { t: EventType.Update, item: tool, update: u };
    const parent = this.toolParent.get(tool) ?? '';
    if (parent !== '') ev.parent = parent;
    this.host.emit(ev);
  }
}

/** The ACP status of a tool call of a task in status. */
export function taskStatus(status: string): string {
  switch (status) {
    case 'completed':
      return 'completed';
    case 'killed':
    case 'stopped':
      return 'cancelled';
    case 'failed':
    case 'error':
      return 'failed';
    case 'running':
    case 'pending':
      return 'in_progress';
  }
  return '';
}

/** Maps a Claude Code task_type string to chatproto.TaskKind. */
export function taskKind(t: string): chat.TaskKind {
  switch (t) {
    case 'local_bash':
    case 'bash':
    case 'shell':
      return chat.TaskKind.Shell;
    case 'local_agent':
    case 'remote_agent':
    case 'in_process_teammate':
    case 'agent':
      return chat.TaskKind.Subagent;
    case 'monitor':
      return chat.TaskKind.Monitor;
    case 'local_workflow':
    case 'workflow':
      return chat.TaskKind.Workflow;
    default:
      return chat.TaskKind.Other;
  }
}

/** Maps a Claude Code task_updated patch.status to chatproto.TaskStatus. */
export function bgTaskStatus(status: string): chat.TaskStatus | undefined {
  switch (status) {
    case 'running':
      return chat.TaskStatus.Running;
    case 'pending':
    case 'paused':
      return chat.TaskStatus.Pending;
    case 'completed':
      return chat.TaskStatus.Completed;
    case 'failed':
      return chat.TaskStatus.Failed;
    case 'killed':
    case 'stopped':
      return chat.TaskStatus.Stopped;
  }
  return undefined;
}
