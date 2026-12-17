import { afterEach, describe, expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { posix } from 'node:path';
import { SLUG } from '../../../../../backend/shared/lib/brand.ts';
import * as chat from '../../../../../backend/shared/proto/chatproto/index.ts';
import { tempDir } from '../../../../../backend/shared/testdata/tempdir.ts';
import {
  AgySubagentTracker,
  agyDataDirs,
  beginSubagentCompletion,
  createParentReceiptState,
  createSubagentTaskState,
  decodeTranscriptArgs,
  finishSubagentCompletion,
  hasParentReceipt,
  isAgySubagentCall,
  isSubagentActive,
  loadAgySubagentHistory,
  mapTranscriptToolCall,
  markSubagentFinalResponse,
  normalizeAgySubagentCall,
  parseChildMessage,
  parseSubagentCreated,
  recordChildReceiptSent,
  recordParentReceiptReceived,
  settleSubagentTask,
  subagentStatus,
  transcriptPath,
} from '../../acp/agysubagents.ts';

const PARENT_SID = '11111111-1111-4111-8111-111111111111';
const CHILD_SID = '22222222-2222-4222-8222-222222222222';
const OLD_CHILD_SID = '33333333-3333-4333-8333-333333333333';

type UpdateRecord = Record<string, unknown>;

const updateOf = (ev: chat.Event): UpdateRecord => ev.update as UpdateRecord;
const ownMetaOf = (update: UpdateRecord): Record<string, unknown> => (update._meta as Record<string, Record<string, unknown>>)[SLUG]!;
const ownSectionOf = (update: UpdateRecord, key: string): Record<string, unknown> => ownMetaOf(update)[key] as Record<string, unknown>;

const activeTrackers: AgySubagentTracker[] = [];
afterEach(() => {
  for (const t of activeTrackers.splice(0)) t.stop();
});

function makeTempAgyDir(): { root: string; agyDir: string } {
  const root = tempDir(`${SLUG}-agy-sub-`);
  const agyDir = posix.join(root, '.gemini', 'antigravity-cli');
  mkdirSync(agyDir, { recursive: true, mode: 0o700 });
  return { root, agyDir };
}

function writeJsonl(filePath: string, entries: readonly Record<string, unknown>[], append = false): void {
  mkdirSync(posix.dirname(filePath), { recursive: true, mode: 0o700 });
  const body = entries.map((e) => JSON.stringify(e)).join('\n') + '\n';
  if (append) appendFileSync(filePath, body);
  else writeFileSync(filePath, body);
}

function subagentCall(
  toolCallId: string,
  opts: {
    role?: string;
    typeName?: string;
    prompt?: string;
    model?: string;
    status?: string;
    sessionUpdate?: string;
    kind?: string;
    title?: string;
  } = {},
): Record<string, unknown> {
  const rawInput: Record<string, unknown> = {};
  if (opts.typeName !== undefined) rawInput.TypeName = opts.typeName;
  if (opts.role !== undefined) rawInput.Role = opts.role;
  if (opts.prompt !== undefined) rawInput.Prompt = opts.prompt;
  if (opts.model !== undefined) rawInput.Model = opts.model;
  return {
    sessionUpdate: opts.sessionUpdate ?? 'tool_call',
    toolCallId,
    name: 'invoke_subagent',
    ...(opts.kind ? { kind: opts.kind } : {}),
    ...(opts.title ? { title: opts.title } : {}),
    status: opts.status ?? 'in_progress',
    ...(Object.keys(rawInput).length > 0 ? { rawInput } : {}),
  };
}

function spawnEntry(stepIndex: number, childId: string, logPath?: string): Record<string, unknown> {
  const payload = logPath ? { conversationId: childId, logAbsoluteUri: `file://${logPath}` } : { conversationId: childId };
  return {
    step_index: stepIndex,
    type: 'GENERIC',
    status: 'DONE',
    content: `Created the following subagent:\n${JSON.stringify(payload, null, 2)}`,
  };
}

function childMessageEntry(stepIndex: number, sender: string, content: string, wrapped = false): Record<string, unknown> {
  const body = wrapped
    ? `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-27T11:36:47Z sender=${sender} priority=MESSAGE_PRIORITY_HIGH content=${content}\n</SYSTEM_MESSAGE>`
    : `[Message] sender=${sender} content=${content}`;
  return { step_index: stepIndex, type: 'SYSTEM_MESSAGE', status: 'DONE', content: body };
}

function makeTracker(opts: { dirs?: string[]; session?: string | null } = {}) {
  const events: chat.Event[] = [];
  const taskSnapshots: chat.BackgroundTask[][] = [];
  const tracker = new AgySubagentTracker(
    {
      emit: (ev) => events.push(ev),
      updateTasks: (tasks) => taskSnapshots.push(tasks),
      logf: () => {},
    },
    { dirs: opts.dirs ?? [], pollMs: 0 },
  );
  activeTrackers.push(tracker);
  if (opts.session !== null) tracker.setSession(opts.session ?? PARENT_SID);
  return { tracker, events, taskSnapshots };
}

function replayHistory(opts: {
  toolCallId: string;
  rawInput: Record<string, unknown>;
  parentEntries: readonly Record<string, unknown>[];
  childEntries: readonly Record<string, unknown>[];
}): chat.Event[] {
  const { agyDir } = makeTempAgyDir();
  writeJsonl(transcriptPath(agyDir, PARENT_SID), opts.parentEntries);
  writeJsonl(transcriptPath(agyDir, CHILD_SID), opts.childEntries);
  const emitted: chat.Event[] = [];
  loadAgySubagentHistory(
    PARENT_SID,
    [{ toolCallId: opts.toolCallId, raw: { toolCallId: opts.toolCallId, name: 'invoke_subagent', rawInput: opts.rawInput } }],
    [agyDir],
    (ev) => emitted.push(ev),
  );
  return emitted;
}

describe('agysubagents helpers', () => {
  test('isAgySubagentCall and normalizeAgySubagentCall recognize and normalize invoke_subagent', () => {
    const raw = subagentCall('call_1', {
      kind: 'other',
      title: 'Run invoke_subagent',
      typeName: 'self',
      role: 'Shell Command Runner',
      prompt: 'Run ls and return output',
      model: 'inherit',
    });
    expect(isAgySubagentCall(raw)).toBe(true);
    expect(isAgySubagentCall({ toolCallId: 'c2', name: 'run_command', title: 'ls', rawInput: { CommandLine: 'ls' } })).toBe(false);

    const norm = normalizeAgySubagentCall(raw, {
      status: 'in_progress',
      childId: CHILD_SID,
      role: 'Shell Command Runner',
      typeName: 'self',
      toolUses: 2,
      tokens: 1500,
      lastTool: 'run_command',
    });
    expect(norm.kind).toBe('think');
    expect(norm.title).toBe('Shell Command Runner');
    expect(norm.status).toBe('in_progress');
    expect((norm.rawInput as Record<string, unknown>).agent_type).toBe('self');
    expect((norm.rawInput as Record<string, unknown>).description).toBe('Shell Command Runner');
    expect((norm.rawInput as Record<string, unknown>).prompt).toBe('Run ls and return output');
    expect((norm.rawInput as Record<string, unknown>).model).toBeUndefined();
    const own = ownMetaOf(norm);
    expect(own.subagent).toEqual({
      tool: 'invoke_subagent',
      status: 'in_progress',
      agentPath: 'Shell Command Runner',
      threadId: CHILD_SID,
    });
    expect(own.task).toMatchObject({
      type: 'subagent',
      taskId: CHILD_SID,
      description: 'Shell Command Runner',
      subagentType: 'self',
      backgrounded: true,
      stoppable: false,
      toolUses: 2,
      tokens: 1500,
      lastTool: 'run_command',
    });
  });

  test('decodeTranscriptArgs unwraps JSON-encoded transcript arguments', () => {
    expect(decodeTranscriptArgs({ CommandLine: '"ls -la"', WaitMsBeforeAsync: '5000', toolSummary: '"List files"' })).toEqual({
      CommandLine: 'ls -la',
      WaitMsBeforeAsync: 5000,
      toolSummary: 'List files',
    });
  });

  test.each<{
    id: string;
    name: string;
    args: Record<string, unknown>;
    kind: string;
    title?: string;
    rawInputMatch?: Record<string, unknown>;
    locations?: Array<{ path: string; line?: number }>;
  }>([
    {
      id: 'c1',
      name: 'run_command',
      args: { CommandLine: '"ls"', toolSummary: '"List dir"' },
      kind: 'execute',
      title: 'List dir',
      rawInputMatch: { command: 'ls' },
    },
    {
      id: 'c2',
      name: 'read_file',
      args: { Path: '"/work/a.ts"', StartLine: '10' },
      kind: 'read',
      locations: [{ path: '/work/a.ts', line: 10 }],
    },
    {
      id: 'c3',
      name: 'edit_file',
      args: { Path: '"/work/b.ts"' },
      kind: 'edit',
      locations: [{ path: '/work/b.ts' }],
    },
    {
      id: 'c4',
      name: 'grep_search',
      args: { Query: '"subagent"' },
      kind: 'search',
      rawInputMatch: { query: 'subagent' },
    },
  ])('mapTranscriptToolCall maps $name to ACP kind $kind', ({ id, name, args, kind, title, rawInputMatch, locations }) => {
    const mapped = mapTranscriptToolCall(id, name, args);
    expect(mapped.kind).toBe(kind);
    if (title !== undefined) expect(mapped.title).toBe(title);
    if (rawInputMatch !== undefined) expect(mapped.rawInput).toMatchObject(rawInputMatch);
    if (locations !== undefined) expect(mapped.locations).toEqual(locations);
  });

  test.each([
    {
      label: 'standard subagent creation payload',
      input: `Created At: 2026-11-27T19:36:35+08:00\nCreated the following subagent:\n{\n  "conversationId": "${CHILD_SID}",\n  "logAbsoluteUri": "file:///tmp/brain/${CHILD_SID}/.system_generated/logs/transcript.jsonl"\n}`,
      expected: { conversationId: CHILD_SID, logPath: `/tmp/brain/${CHILD_SID}/.system_generated/logs/transcript.jsonl` },
    },
    {
      label: 'nested braces and } inside JSON strings',
      input: `Created the following subagent:\n{"note":"a } b { c","conversationId":"${CHILD_SID}","meta":{"nested":true},"logAbsoluteUri":"file:///tmp/t.jsonl"}`,
      expected: { conversationId: CHILD_SID, logPath: '/tmp/t.jsonl' },
    },
    {
      label: 'invalid non-UUID conversationId',
      input: 'Created the following subagent: {"conversationId":"not-a-uuid"}',
      expected: null,
    },
  ])('parseSubagentCreated handles $label', ({ input, expected }) => {
    expect(parseSubagentCreated(input)).toEqual(expected);
  });

  test('parseChildMessage extracts sender UUID and content', () => {
    const msg = parseChildMessage(
      `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-27T11:36:47Z sender=${CHILD_SID} priority=MESSAGE_PRIORITY_HIGH content=ls output:\nAGENTS.md\n</SYSTEM_MESSAGE>`,
    );
    expect(msg).toEqual({ sender: CHILD_SID, content: 'ls output:\nAGENTS.md' });
  });

  test('agyDataDirs resolves default and flag-overridden data directories', () => {
    expect(agyDataDirs(['/bin/agy', 'acp', '--stdio'], { HOME: '/home/u' }, '/work')).toEqual([
      '/home/u/.gemini/antigravity-cli',
      '/home/u/.gemini/antigravity',
      '/home/u/.gemini/antigravity-ide',
    ]);
    expect(agyDataDirs(['/bin/agy', 'acp', '--app-data-dir', 'custom-agy'], { HOME: '/home/u' }, '/work')[0]).toBe(
      '/home/u/.gemini/custom-agy',
    );
  });
});

describe('AgySubagentTracker', () => {
  test('session stop settles an open subagent and clears its live task', () => {
    const { tracker, events, taskSnapshots } = makeTracker({ session: null });
    tracker.onToolUpdate({ toolCallId: 'open', name: 'invoke_subagent', status: 'in_progress' });
    expect(taskSnapshots.at(-1)).toMatchObject([{ id: 'open', status: 'running' }]);
    tracker.stop();
    expect(events.at(-1)).toMatchObject({ item: 'open', update: { status: 'cancelled' } });
    expect(taskSnapshots.at(-1)).toEqual([]);
  });

  test('streams child thoughts, commands, outputs and completion under parent toolCallId and updates Chat.tasks', () => {
    const { agyDir } = makeTempAgyDir();
    const { tracker, events, taskSnapshots } = makeTracker({ dirs: [agyDir] });

    // 1. ACP emits tool_call (in_progress), then quickly tool_call_update (completed) once spawned.
    const callRaw = subagentCall('call_sub_1', {
      kind: 'other',
      title: 'Run invoke_subagent',
      typeName: 'self',
      role: 'Shell Command Runner',
      prompt: 'Run ls',
    });
    const first = tracker.onToolUpdate(callRaw)!;
    expect(first.kind).toBe('think');
    expect(first.status).toBe('in_progress');
    expect(taskSnapshots.at(-1)).toHaveLength(1);
    expect(taskSnapshots.at(-1)![0]).toMatchObject({
      kind: chat.TaskKind.Subagent,
      status: chat.TaskStatus.Running,
      toolCallId: 'call_sub_1',
      agentType: 'self',
      description: 'Shell Command Runner',
      stoppable: false,
    });

    // ACP immediate completion of the spawn tool keeps the subagent in_progress.
    const afterSpawn = tracker.onToolUpdate({ ...callRaw, sessionUpdate: 'tool_call_update', status: 'completed' })!;
    expect(afterSpawn.status).toBe('in_progress');

    // 2. Parent transcript records the spawned child conversationId.
    const parentFile = transcriptPath(agyDir, PARENT_SID);
    const childFile = transcriptPath(agyDir, CHILD_SID);
    writeJsonl(parentFile, [spawnEntry(2, CHILD_SID, childFile)]);
    // Child transcript begins running `ls`.
    writeJsonl(childFile, [
      { step_index: 0, type: 'SYSTEM_MESSAGE', content: 'Run ls' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        thinking: 'Running ls in workspace.',
        input_tokens: 1000,
        output_tokens: 120,
        tool_calls: [{ name: 'run_command', args: { CommandLine: '"ls"', toolSummary: '"List directory contents"' } }],
      },
    ]);

    tracker.poll();

    // Nested thought + nested execute tool_call emitted with parent = 'call_sub_1'.
    const childEvents = events.filter((e) => e.parent === 'call_sub_1');
    expect(childEvents.some((e) => updateOf(e).sessionUpdate === 'agent_thought_chunk')).toBe(true);
    const runEv = childEvents.find((e) => updateOf(e).kind === 'execute');
    expect(runEv).toBeDefined();
    expect(updateOf(runEv!).status).toBe('in_progress');
    expect((updateOf(runEv!).rawInput as Record<string, unknown>).command).toBe('ls');
    expect(taskSnapshots.at(-1)![0]).toMatchObject({ id: CHILD_SID, toolUses: 1, tokens: 1120 });

    // 3. Child command finishes and sends reply to parent; parent receives SYSTEM_MESSAGE.
    writeJsonl(
      childFile,
      [
        {
          step_index: 2,
          type: 'GENERIC',
          status: 'DONE',
          content:
            'Created At: 2026-11-27T19:36:40+08:00\nCompleted At: 2026-11-27T19:36:40+08:00\nCommand exited with code 0.\n\nCommand output:\nAGENTS.md\nREADME.md\n',
        },
        { step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Finished running ls.' },
      ],
      true,
    );
    writeJsonl(parentFile, [childMessageEntry(4, CHILD_SID, 'AGENTS.md\nREADME.md', true)], true);

    tracker.poll();

    const completedRun = updateOf(events.filter((e) => e.parent === 'call_sub_1' && e.item === runEv!.item).at(-1)!);
    expect(completedRun.status).toBe('completed');
    expect(ownMetaOf(completedRun).exitCode).toBe(0);
    expect(JSON.stringify(completedRun.content)).toContain('AGENTS.md');

    // Child final agent_message_chunk was drained before completion.
    expect(events.some((e) => e.parent === 'call_sub_1' && updateOf(e).sessionUpdate === 'agent_message_chunk')).toBe(true);

    // Parent tool_call updated to completed with summary, and Chat.tasks cleared.
    const finalParent = updateOf(events.filter((e) => !e.parent && e.item === 'call_sub_1').at(-1)!);
    expect(finalParent.status).toBe('completed');
    expect(ownSectionOf(finalParent, 'task').summary).toContain('AGENTS.md');
    expect(taskSnapshots.at(-1)).toEqual([]);
  });

  test('settles cleanly on turn end when no transcript exists on disk', () => {
    const { agyDir } = makeTempAgyDir();
    const { tracker, events, taskSnapshots } = makeTracker({ dirs: [agyDir] });
    tracker.onToolUpdate(subagentCall('call_no_disk', { typeName: 'research', role: 'Code Reader', prompt: 'Inspect docs' }));
    tracker.onToolUpdate(subagentCall('call_no_disk', { sessionUpdate: 'tool_call_update', status: 'completed' }));
    tracker.onTurnEnd();
    const settled = updateOf(events.filter((e) => e.item === 'call_no_disk').at(-1)!);
    expect(settled.status).toBe('completed');
    expect(taskSnapshots.at(-1)).toEqual([]);
  });

  test('resumed session ignores earlier spawns already in parent transcript and refuses symlinked child transcripts', () => {
    const { root, agyDir } = makeTempAgyDir();
    const parentFile = transcriptPath(agyDir, PARENT_SID);
    writeJsonl(parentFile, [spawnEntry(1, OLD_CHILD_SID)]);

    // Seek to end of existing parent transcript (resumed session).
    const { tracker, events } = makeTracker({ dirs: [agyDir] });
    tracker.onToolUpdate(subagentCall('call_new', { typeName: 'self', role: 'New Runner', prompt: 'Do new work' }));

    // Create a symlinked child transcript outside agyDir: must be refused.
    const outside = posix.join(root, 'outside.jsonl');
    writeFileSync(outside, JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'secret' }) + '\n');
    const symlinkChildFile = transcriptPath(agyDir, CHILD_SID);
    mkdirSync(posix.dirname(symlinkChildFile), { recursive: true, mode: 0o700 });
    symlinkSync(outside, symlinkChildFile);

    writeJsonl(parentFile, [spawnEntry(2, CHILD_SID)], true);

    tracker.poll();
    // Must NOT link OLD_CHILD_SID and must NOT read symlinked CHILD_SID transcript.
    const parentEv = updateOf(events.find((e) => e.item === 'call_new')!);
    expect(ownSectionOf(parentEv, 'subagent').threadId).toBe(CHILD_SID);
    expect(events.filter((e) => e.parent === 'call_new')).toHaveLength(0);
  });

  test('loadAgySubagentHistory replays child transcript steps under parent toolCallId', () => {
    const emitted = replayHistory({
      toolCallId: 'call_hist_1',
      rawInput: { TypeName: 'self', Role: 'Verifier', Prompt: 'Check build' },
      parentEntries: [spawnEntry(2, CHILD_SID), childMessageEntry(4, CHILD_SID, 'All done')],
      childEntries: [
        { step_index: 1, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: '"false"' } }] },
        { step_index: 2, type: 'GENERIC', content: 'Command exited with code 1.\n' },
      ],
    });
    const failedCmd = updateOf(emitted.filter((e) => e.parent === 'call_hist_1' && updateOf(e).kind === 'execute').at(-1)!);
    expect(failedCmd.status).toBe('failed');
    expect(ownMetaOf(failedCmd).exitCode).toBe(1);
    const finalParent = updateOf(emitted.filter((e) => !e.parent && e.item === 'call_hist_1').at(-1)!);
    expect(finalParent.status).toBe('completed');
    expect(ownSectionOf(finalParent, 'task').summary).toBe('All done');
  });

  test('refuses parent-dir symlink escape, drains >1 MiB multi-chunk transcripts, guards re-entrant completion, and enforces caps', () => {
    const { root, agyDir } = makeTempAgyDir();
    const parentFile = transcriptPath(agyDir, PARENT_SID);
    const childSid2 = '44444444-4444-4444-8444-444444444444';
    const escapedSid = '55555555-5555-4555-8555-555555555555';

    // Create an outside directory symlinked into brain/<escapedSid> (parent-dir escape!).
    const outside = posix.join(root, 'outside-brain');
    mkdirSync(posix.join(outside, '.system_generated', 'logs'), { recursive: true, mode: 0o700 });
    writeJsonl(posix.join(outside, '.system_generated', 'logs', 'transcript.jsonl'), [
      { step_index: 1, type: 'PLANNER_RESPONSE', content: 'SHOULD_NOT_BE_READ' },
    ]);
    mkdirSync(posix.join(agyDir, 'brain'), { recursive: true, mode: 0o700 });
    symlinkSync(outside, posix.join(agyDir, 'brain', escapedSid));

    const { tracker, events } = makeTracker({ dirs: [agyDir] });

    // Concurrent subagent calls (1 normal >1 MiB + 1 parent-dir symlink escape + early report matching).
    tracker.onToolUpdate(subagentCall('call_big', { typeName: 'self', role: 'Big Worker', prompt: 'Emit > 1 MiB' }));
    tracker.onToolUpdate(subagentCall('call_escape', { typeName: 'self', role: 'Escaped', prompt: 'Attempt symlink escape' }));

    // Write > 1.1 MiB child transcript with multi-byte UTF-8 and final message at the tail.
    const bigChildFile = transcriptPath(agyDir, childSid2);
    const pad = '你好🚀'.repeat(400); // ~4 KiB per entry
    const bigEntries: Record<string, unknown>[] = [];
    for (let i = 1; i <= 300; i++) {
      bigEntries.push({ step_index: i, type: 'PLANNER_RESPONSE', thinking: `chunk-${i} ${pad}` });
    }
    bigEntries.push({ step_index: 301, type: 'PLANNER_RESPONSE', content: 'FINAL_TAIL_MARKER' });
    writeJsonl(bigChildFile, bigEntries);

    // Write parent spawns and completion report.
    writeJsonl(parentFile, [spawnEntry(1, childSid2), spawnEntry(2, escapedSid), childMessageEntry(3, childSid2, 'Finished big run')]);

    tracker.poll();
    // Calling onTurnEnd after already completed must NOT emit a duplicate parent completion!
    tracker.onTurnEnd();

    // Parent-dir symlink escape produced ZERO child events.
    expect(events.filter((e) => e.parent === 'call_escape')).toHaveLength(0);

    // Big child drained across >1 MiB boundary and emitted FINAL_TAIL_MARKER without U+FFFD corruption.
    const bigChildEvents = events.filter((e) => e.parent === 'call_big');
    expect(bigChildEvents.length).toBeGreaterThan(0);
    expect(bigChildEvents.some((e) => JSON.stringify(e.update).includes('FINAL_TAIL_MARKER'))).toBe(true);
    expect(bigChildEvents.some((e) => JSON.stringify(e.update).includes('\ufffd'))).toBe(false);

    // Parent completion for call_big was emitted exactly ONCE.
    const bigParentCompletions = events.filter((e) => !e.parent && e.item === 'call_big' && updateOf(e).status === 'completed');
    expect(bigParentCompletions).toHaveLength(1);

    // Verify MAX_SUBAGENTS (64) eviction keeps memory bounded.
    for (let i = 0; i < 70; i++) {
      tracker.onToolUpdate(subagentCall(`call_cap_${i}`, { typeName: 'self', role: `R${i}`, prompt: `P${i}` }));
    }
    expect(tracker.tracks('call_cap_69')).toBe(true);
    expect(tracker.tracks('call_cap_0')).toBe(false);
  });

  test('SubagentTaskState and ParentReceiptState enforce explicit, independent transitions', () => {
    let task = createSubagentTaskState();
    expect(isSubagentActive(task)).toBe(true);
    expect(subagentStatus(task)).toBe('in_progress');

    task = markSubagentFinalResponse(task);
    expect(task).toEqual({ phase: 'running', finalResponse: true });

    const begun = beginSubagentCompletion(task);
    expect(begun.started).toBe(true);
    expect(begun.state).toEqual({ phase: 'completing' });
    // Re-entrant completion and settling while completing are refused.
    expect(beginSubagentCompletion(begun.state)).toEqual({ state: begun.state, started: false });
    expect(settleSubagentTask(begun.state, 'cancelled')).toEqual({ state: begun.state, changed: false });

    const completed = finishSubagentCompletion(begun.state);
    expect(completed).toEqual({ phase: 'settled', status: 'completed' });
    expect(isSubagentActive(completed)).toBe(false);
    expect(subagentStatus(completed)).toBe('completed');
    // Terminal state never changes.
    expect(settleSubagentTask(completed, 'failed')).toEqual({ state: completed, changed: false });
    expect(markSubagentFinalResponse(completed)).toBe(completed);

    const receipt = createParentReceiptState();
    expect(hasParentReceipt(receipt)).toBe(false);

    const sent = recordChildReceiptSent(receipt, 'child reply');
    expect(sent.changed).toBe(true);
    expect(sent.state).toEqual({ status: 'sent', message: 'child reply' });
    expect(hasParentReceipt(sent.state)).toBe(true);

    // Parent receipt upgrades sent -> received and is idempotent thereafter.
    const received = recordParentReceiptReceived(sent.state, 'parent copy');
    expect(received.changed).toBe(true);
    expect(received.state).toEqual({ status: 'received', message: 'parent copy' });
    expect(recordParentReceiptReceived(received.state, 'duplicate')).toEqual({ state: received.state, changed: false });
    // Child send never regresses received -> sent.
    expect(recordChildReceiptSent(received.state, 'late')).toEqual({ state: received.state, changed: false });

    // Empty parent receipt preserves previously sent child payload.
    const preserved = recordParentReceiptReceived(sent.state, '');
    expect(preserved.state).toEqual({ status: 'received', message: 'child reply' });
  });

  test('tracks child send_message receipt separately from completion, completes once on final response, and ignores late parent receipt or ACP cancel', () => {
    const { agyDir } = makeTempAgyDir();
    const { tracker, events } = makeTracker({ dirs: [agyDir] });
    tracker.onToolUpdate(subagentCall('call_receipt', { typeName: 'self', role: 'Reporter', prompt: 'Report back' }));

    const parentFile = transcriptPath(agyDir, PARENT_SID);
    const childFile = transcriptPath(agyDir, CHILD_SID);
    writeJsonl(parentFile, [spawnEntry(1, CHILD_SID)]);
    writeJsonl(childFile, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'send_message', args: { Recipient: JSON.stringify(PARENT_SID), Message: '"Result payload"' } }],
      },
      { step_index: 2, type: 'GENERIC', status: 'DONE', content: 'Message sent.' },
    ]);

    const completions = () => events.filter((e) => !e.parent && e.item === 'call_receipt' && updateOf(e).status === 'completed');

    // Child sent receipt, but has not emitted final response yet -> still in_progress.
    tracker.poll();
    expect(completions()).toHaveLength(0);

    // Final response with no tool calls completes the task once.
    writeJsonl(childFile, [{ step_index: 3, type: 'PLANNER_RESPONSE', content: 'Done.' }], true);
    tracker.poll();
    expect(completions()).toHaveLength(1);
    expect(ownSectionOf(updateOf(completions()[0]!), 'task').summary).toBe('Result payload');

    // Subsequent parent SYSTEM_MESSAGE receipt does not emit a second completion.
    writeJsonl(parentFile, [childMessageEntry(2, CHILD_SID, 'Result payload')], true);
    tracker.poll();
    expect(completions()).toHaveLength(1);

    // Late ACP cancelled update cannot overwrite settled completed status.
    const late = tracker.onToolUpdate(subagentCall('call_receipt', { sessionUpdate: 'tool_call_update', status: 'cancelled' }))!;
    expect(late.status).toBe('completed');
  });

  test('loadAgySubagentHistory maps ERROR/Encountered error steps to failed status with parity to live tracker', () => {
    const emitted = replayHistory({
      toolCallId: 'call_err',
      rawInput: { Role: 'Reader' },
      parentEntries: [spawnEntry(1, CHILD_SID), childMessageEntry(2, CHILD_SID, 'Done')],
      childEntries: [
        { step_index: 1, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file', args: { Path: '"/missing"' } }] },
        { step_index: 2, type: 'GENERIC', status: 'ERROR', content: 'Encountered error: ENOENT' },
      ],
    });
    const failedRead = updateOf(emitted.filter((e) => e.parent === 'call_err' && updateOf(e).kind === 'read').at(-1)!);
    expect(failedRead.status).toBe('failed');
  });
});
