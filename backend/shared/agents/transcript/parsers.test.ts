// Unit tests for all 5 new transcript parsers (Codex rollout, Antigravity main
// transcript, Kimi Code wire.jsonl, Grok updates.jsonl, OpenCode SQLite rows)
// plus paged JSONL reading (forward & backward) and zero-base64 image hygiene.
import { describe, expect, test } from 'bun:test';
import { SLUG } from '#shared/lib/brand.ts';
import { Notice, Transcript, Turn, seqOffset } from '#shared/proto/agentproto/index.ts';
import {
  AgyRun,
  CodexForm,
  CodexRun,
  agyFrame,
  codexEvidence,
  codexFrame,
  grokFrame,
  kimiFrame,
  parseOpenCodeSession,
  shellCommand,
  tailJsonlTranscript,
  type OpenCodeMessageInput,
  type ReadAt,
} from './index.ts';

function bufReader(text: string): { r: ReadAt; size: number } {
  const b = Buffer.from(text, 'utf8');
  return {
    size: b.length,
    r: {
      async read(dst, offset, length, position) {
        if (position >= b.length) return { bytesRead: 0 };
        const n = Math.min(length, b.length - position);
        b.copy(dst, offset, position, position + n);
        return { bytesRead: n };
      },
    },
  };
}

describe('Codex rollout parser', () => {
  test('parses new form (item_completed) and suppresses duplicate response_item lines', async () => {
    const lines =
      [
        JSON.stringify({ timestamp: '2026-11-01T10:00:00Z', type: 'turn_context', payload: { model: 'gpt-5-codex' } }),
        JSON.stringify({
          timestamp: '2026-11-01T10:00:01Z',
          type: 'event_msg',
          payload: { type: 'task_started', turn_attribution: { id: 't1' } },
        }),
        JSON.stringify({
          timestamp: '2026-11-01T10:00:02Z',
          type: 'event_msg',
          payload: {
            type: 'item_completed',
            item: {
              id: 'u1',
              type: 'UserMessage',
              content: [
                { type: 'text', text: 'Check tests' },
                { type: 'image', url: 'data:image/png;base64,LEAKED_CODEX_BASE64' },
              ],
            },
          },
        }),
        // Duplicate response_item should be ignored in formNew
        JSON.stringify({
          timestamp: '2026-11-01T10:00:03Z',
          type: 'response_item',
          payload: { id: 'dup', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'DUPLICATE_TEXT' }] },
        }),
        JSON.stringify({
          timestamp: '2026-11-01T10:00:04Z',
          type: 'event_msg',
          payload: {
            type: 'item_completed',
            item: { id: 'r1', type: 'Reasoning', summary_text: ['Step 1', 'Step 2'] },
          },
        }),
        JSON.stringify({
          timestamp: '2026-11-01T10:00:05Z',
          type: 'event_msg',
          payload: {
            type: 'item_completed',
            item: {
              id: 'cmd1',
              type: 'CommandExecution',
              command: ['/bin/zsh', '-lc', 'bun test'],
              cwd: 'file:///repo',
              exit_code: 0,
              aggregated_output: 'all green\n',
            },
          },
        }),
        JSON.stringify({
          timestamp: '2026-11-01T10:00:06Z',
          type: 'event_msg',
          payload: {
            type: 'item_completed',
            item: {
              id: 'fc1',
              type: 'FileChange',
              status: 'completed',
              changes: {
                'a.ts': { type: 'add', content: 'export const x = 1;\n' },
                'b.ts': { type: 'update', move_path: 'c.ts', unified_diff: '@@ -1 +1 @@\n-old\n+new\n' },
              },
            },
          },
        }),
        JSON.stringify({
          timestamp: '2026-11-01T10:00:07Z',
          type: 'event_msg',
          payload: {
            type: 'item_completed',
            item: { id: 'a1', type: 'AgentMessage', phase: 'final', content: [{ type: 'text', text: 'Tests passed!' }] },
          },
        }),
        JSON.stringify({ timestamp: '2026-11-01T10:00:08Z', type: 'turn_context', payload: { model: 'gpt-5.1-codex' } }),
        JSON.stringify({ timestamp: '2026-11-01T10:00:09Z', type: 'compacted', payload: {} }),
        JSON.stringify({ timestamp: '2026-11-01T10:00:10Z', type: 'event_msg', payload: { type: 'task_complete' } }),
      ].join('\n') + '\n';

    const { r, size } = bufReader(lines);
    const page = await tailJsonlTranscript('codex', r, size, 0, true);
    const json = JSON.stringify(page.events);
    expect(json).not.toContain('LEAKED_CODEX_BASE64');
    expect(json).not.toContain('DUPLICATE_TEXT');
    expect(json).toContain('Check tests');
    expect(json).toContain('"image":true');
    expect(json).toContain('bun test');
    expect(json).toContain('Tests passed!');
    expect(page.events.some((e) => e.t === Transcript.Notice && e.method === `_${SLUG}/${Notice.Model}`)).toBe(true);
    expect(page.events.some((e) => e.t === Transcript.Notice && e.method === `_${SLUG}/${Notice.Compacted}`)).toBe(true);
    expect(page.events.some((e) => e.t === Transcript.Turn && e.state === Turn.End)).toBe(true);
  });

  // Codex 0.172 writes its web searches as extension items (kind
  // web.search); other extension kinds stay unknown.
  test('web searches as extension items', () => {
    const item = (it: Record<string, unknown>) =>
      JSON.stringify({
        timestamp: '2026-12-01T13:51:00Z',
        type: 'event_msg',
        payload: { type: 'item_completed', thread_id: 't', turn_id: 'u', item: it },
      });
    const run = new CodexRun();
    const search = codexFrame(
      item({
        type: 'Extension',
        kind: 'web.search',
        id: 'ws1',
        query: '',
        action: { type: 'search', query: 'codex config reference', queries: null },
        results: [],
      }),
      run,
    );
    expect(search.unknown).toBe(0);
    expect(search.events.map((e) => e.update)).toEqual([
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'ws1',
        kind: 'fetch',
        title: 'codex config reference',
        status: 'completed',
        rawInput: { query: 'codex config reference' },
      },
    ]);
    const many = codexFrame(
      item({ type: 'Extension', kind: 'web.search', id: 'ws2', action: { type: 'search', queries: ['first query', 'second'] } }),
      run,
    );
    expect((many.events[0].update as { title: string }).title).toBe('first query');
    const find = codexFrame(
      item({
        type: 'Extension',
        kind: 'web.search',
        id: 'ws3',
        action: { type: 'findInPage', url: 'https://example.com/doc', pattern: 'sandbox' },
      }),
      run,
    );
    expect((find.events[0].update as { title: string }).title).toBe('sandbox · https://example.com/doc');
    expect(codexFrame(item({ type: 'Extension', kind: 'other.thing', id: 'x' }), run).unknown).toBe(1);
  });

  test('parses legacy form (response_item + apply_patch + function_call_output + token_count)', () => {
    const run = new CodexRun();
    const uLine = JSON.stringify({
      timestamp: '2026-11-01T10:00:00Z',
      type: 'event_msg',
      payload: { type: 'user_message', message: 'Patch main.go', images: ['data:image/png;base64,SECRET'] },
    });
    expect(codexEvidence(uLine)).toBe(CodexForm.Old);
    const f1 = codexFrame(uLine, run, 0);
    expect(f1.events.map((e) => e.t)).toEqual([Transcript.Turn, Transcript.User]);
    expect(JSON.stringify(f1.events)).not.toContain('SECRET');

    const patch =
      '*** Begin Patch\n*** Update File: foo.ts\n*** Move to: bar.ts\n@@ -1 +1 @@\n-a\n+b\n*** Add File: new.ts\n+hi\n*** End Patch';
    const f2 = codexFrame(
      JSON.stringify({
        type: 'response_item',
        payload: { type: 'custom_tool_call', call_id: 'call_p1', name: 'apply_patch', input: patch },
      }),
      run,
      100,
    );
    expect(f2.events.length).toBe(1);
    const upd = f2.events[0]!.update as Record<string, unknown>;
    expect(upd.kind).toBe('edit');
    expect(upd.title).toBe('bar.ts, new.ts');

    const f3 = codexFrame(
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'function_call_output',
          call_id: 'call_p1',
          output: JSON.stringify({ output: 'failed to apply', metadata: { exit_code: 1 } }),
        },
      }),
      run,
      200,
    );
    expect((f3.events[0]!.update as Record<string, unknown>).status).toBe('failed');

    const f4 = codexFrame(
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 4200 }, model_context_window: 200000 } },
      }),
      run,
      300,
    );
    expect(f4.events[0]!.update).toEqual({ sessionUpdate: 'usage_update', used: 4200, size: 200000 });
    expect(shellCommand(['/bin/bash', '-lc', 'echo hi'])).toBe('echo hi');
  });
});

describe('Antigravity (agy) main transcript parser', () => {
  test('parses USER_INPUT, PLANNER_RESPONSE, FIFO GENERIC tool results with exit codes, and image placeholders', () => {
    const run = new AgyRun();
    const u = agyFrame(
      JSON.stringify({
        type: 'USER_INPUT',
        content: 'Run build',
        images: [{ data: 'BASE64_AGY_SECRET' }],
        timestamp: '2026-11-01T11:00:00Z',
      }),
      run,
      0,
    );
    expect(u.events.map((e) => e.t)).toEqual([Transcript.Turn, Transcript.User]);
    expect(JSON.stringify(u.events)).toContain('"image":true');
    expect(JSON.stringify(u.events)).not.toContain('BASE64_AGY_SECRET');

    const p = agyFrame(
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        thinking: 'Need to run command',
        content: 'Running repository checks now.',
        tool_calls: [{ id: 'tc1', name: 'run_command', args: JSON.stringify({ CommandLine: 'make check' }) }],
        input_tokens: 1500,
        cache_read_tokens: 500,
      }),
      run,
      100,
    );
    expect(p.events.map((e) => (e.update as Record<string, unknown>)?.sessionUpdate)).toEqual([
      'agent_thought_chunk',
      'agent_message_chunk',
      'tool_call',
      'usage_update',
    ]);

    const g = agyFrame(
      JSON.stringify({
        type: 'GENERIC',
        content: 'Created At: 2026-11-01T11:00:05Z\nCompleted At: 2026-11-01T11:00:06Z\n\nCommand exited with code 2.\nError output',
      }),
      run,
      200,
    );
    expect(g.events.length).toBe(1);
    const upd = g.events[0]!.update as Record<string, unknown>;
    expect(upd.toolCallId).toBe('tc1');
    expect(upd.status).toBe('failed');
  });
});

describe('Kimi Code wire.jsonl parser', () => {
  test('parses wire envelopes and flat records without leaking images', () => {
    const e1 = kimiFrame(
      JSON.stringify({
        timestamp: 1_760_000_001,
        message: {
          type: 'TurnBegin',
          payload: {
            user_input: [
              { type: 'text', text: 'Explain code' },
              { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,KIMI_SECRET' } },
            ],
          },
        },
      }),
    );
    expect(e1.events.map((e) => e.t)).toEqual([Transcript.Turn, Transcript.User]);
    expect(JSON.stringify(e1.events)).not.toContain('KIMI_SECRET');
    expect(JSON.stringify(e1.events)).toContain('"image":true');

    const e2 = kimiFrame(
      JSON.stringify({
        timestamp: 1_760_000_002,
        message: { type: 'ToolCall', payload: { id: 'k1', function: { name: 'Shell', arguments: '{"command":"pwd"}' } } },
      }),
    );
    expect((e2.events[0]!.update as Record<string, unknown>).kind).toBe('execute');

    const e3 = kimiFrame(
      JSON.stringify({
        timestamp: 1_760_000_003,
        message: { type: 'ToolResult', payload: { tool_call_id: 'k1', return_value: { output: '/repo\n', is_error: false } } },
      }),
    );
    expect((e3.events[0]!.update as Record<string, unknown>).status).toBe('completed');

    const e4 = kimiFrame(
      JSON.stringify({
        timestamp: 1_760_000_004,
        message: { type: 'StatusUpdate', payload: { token_usage: { input_other: 800, input_cache_read: 200 }, context_tokens: 128000 } },
      }),
    );
    expect(e4.events[0]!.update).toEqual({ sessionUpdate: 'usage_update', used: 1000, size: 128000 });
  });
});

describe('Grok updates.jsonl parser', () => {
  test('parses ACP notifications, strips image base64, ignores control noise', () => {
    const e1 = grokFrame(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          update: {
            sessionUpdate: 'user_message_chunk',
            content: [
              { type: 'text', text: 'Summarize' },
              { type: 'image', data: 'GROK_SECRET_BASE64', mimeType: 'image/png' },
            ],
          },
          _meta: { agentTimestampMs: 1_760_000_001_000 },
        },
      }),
    );
    expect(e1.events.map((e) => e.t)).toEqual([Transcript.Turn, Transcript.User]);
    expect(JSON.stringify(e1.events)).not.toContain('GROK_SECRET_BASE64');
    expect(JSON.stringify(e1.events)).toContain('"image":true');

    const e2 = grokFrame(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          update: { sessionUpdate: 'turn_completed', stopReason: 'end_turn', usage: { inputTokens: 900, cachedReadTokens: 100 } },
        },
      }),
    );
    expect(e2.events.length).toBe(2);
    expect(e2.events[0]!.update).toEqual({ sessionUpdate: 'usage_update', used: 1000 });
    expect(e2.events[1]).toMatchObject({ t: Transcript.Turn, state: Turn.End, stopReason: 'end_turn' });

    const control = grokFrame(JSON.stringify({ jsonrpc: '2.0', method: '_x.ai/queue/changed', params: { size: 0 } }));
    expect(control.events).toEqual([]);
    expect(control.unknown).toBe(0);
  });

  test('plan entries use status only and ignore a completed boolean override', () => {
    const plan = grokFrame(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          update: {
            sessionUpdate: 'plan',
            entries: [
              { content: 'still pending', status: 'pending', completed: true },
              { content: 'working on it', status: 'in_progress', completed: true },
              { content: 'actually done', status: 'completed', completed: false },
            ],
          },
        },
      }),
    );
    expect(plan.events).toHaveLength(1);
    expect(plan.events[0]!.update).toEqual({
      sessionUpdate: 'plan',
      entries: [
        { content: 'still pending', status: 'pending', priority: 'medium' },
        { content: 'working on it', status: 'in_progress', priority: 'medium' },
        { content: 'actually done', status: 'completed', priority: 'medium' },
      ],
    });
  });
});

describe('OpenCode session mapper', () => {
  test('maps messages and parts with pagination and image placeholder blocks', () => {
    const msgs: OpenCodeMessageInput[] = [
      {
        id: 'm1',
        timeCreated: 1_760_000_001_000,
        timeUpdated: 1_760_000_001_000,
        data: { role: 'user' },
        parts: [
          { id: 'p1', timeCreated: 1, timeUpdated: 1, data: { type: 'text', text: 'First question' } },
          { id: 'p2', timeCreated: 2, timeUpdated: 2, data: { type: 'file', mime: 'image/webp', url: 'data:image/webp;base64,OC_SECRET' } },
        ],
      },
      {
        id: 'm2',
        timeCreated: 1_760_000_002_000,
        timeUpdated: 1_760_000_003_000,
        data: { role: 'assistant', modelID: 'o3', finish: 'stop', tokens: { input: 500, cache: { read: 50 } } },
        parts: [
          { id: 'p3', timeCreated: 3, timeUpdated: 3, data: { type: 'text', text: 'Answer one' } },
          { id: 'p4', timeCreated: 4, timeUpdated: 4, data: { type: 'patch', files: ['src/app.ts'] } },
        ],
      },
    ];
    const page = parseOpenCodeSession(msgs, 0, true, 64 << 10);
    expect(page.more).toBe(false);
    expect(page.next).toBe(0);
    const str = JSON.stringify(page.events);
    expect(str).toContain('First question');
    expect(str).toContain('Answer one');
    expect(str).toContain('"image":true');
    expect(str).not.toContain('OC_SECRET');
  });
});

describe('tailJsonlTranscript backward & partial-line cursor accuracy', () => {
  test('unterminated partial first line returns cursor 0 and is read cleanly once newline arrives', async () => {
    const partial = JSON.stringify({
      timestamp: 1_760_000_001,
      message: { type: 'TurnBegin', payload: { user_input: 'First line' } },
    });
    // No trailing '\n' yet!
    const { r: r1, size: s1 } = bufReader(partial);
    const p1 = await tailJsonlTranscript('kimi', r1, s1, 0, true);
    expect(p1).toEqual({ events: [], first: 0, next: 0, more: false, unknown: 0, title: '' });

    // Once '\n' finishes writing, polling forward from p1.next (0) delivers line 0 cleanly.
    const { r: r2, size: s2 } = bufReader(partial + '\n');
    const p2 = await tailJsonlTranscript('kimi', r2, s2, p1.next, false);
    expect(p2.first).toBe(0);
    expect(p2.next).toBe(s2);
    expect(p2.more).toBe(false);
    expect(p2.unknown).toBe(0);
    expect(JSON.stringify(p2.events)).toContain('First line');
  });

  test('newline-terminated lines produce exact offsets with no phantom 0-byte EOF line', async () => {
    const line1 = JSON.stringify({ timestamp: 1_760_000_001, message: { type: 'TurnBegin', payload: { user_input: 'One' } } }) + '\n';
    const line2 =
      JSON.stringify({ timestamp: 1_760_000_002, message: { type: 'ContentPart', payload: { type: 'text', text: 'Two' } } }) + '\n';
    const full = line1 + line2;
    const { r, size } = bufReader(full);

    const page = await tailJsonlTranscript('kimi', r, size, 0, true);
    expect(page.first).toBe(0);
    expect(page.next).toBe(size);
    expect(page.more).toBe(false);
    expect(page.unknown).toBe(0);
    // line1 -> Turn.Start + User (offset 0), line2 -> agent_message_chunk (offset Buffer.byteLength(line1)).
    expect(page.events.map((e) => seqOffset(e.seq!))).toEqual([0, 0, Buffer.byteLength(line1)]);
  });
});
