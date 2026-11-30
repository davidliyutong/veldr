// Antigravity (agy) main session transcript parser:
// <agyDir>/brain/<id>/.system_generated/logs/transcript.jsonl
//
// Each line is a step object:
// - { type: 'USER_INPUT', content / text / user_response / images, timestamp? }
// - { type: 'PLANNER_RESPONSE', thinking?, tool_calls?: [{ id, name, args }], content / response?,
//     input_tokens?, output_tokens?, cache_read_tokens?, timestamp? }
// - { type: 'GENERIC' | 'TOOL_RESULT', content / output / result, tool_call_id?, is_error?, timestamp? }
// - { type: 'SYSTEM_MESSAGE' | 'COMPACTION' | 'ERROR', ... }
//
// Tool results in GENERIC steps often appear in order immediately after a
// PLANNER_RESPONSE's tool_calls without repeating tool_call_id, prefixed with
// "Created At: ...\nCompleted At: ...\n" headers; AgyRun tracks pending tool
// calls in FIFO order so each GENERIC result pairs cleanly with its tool_call.
import { trimSpace } from '#shared/lib/gostrings.ts';
import { Notice, Turn } from '#shared/proto/agentproto/index.ts';
import { exitCode, plain } from './claude.ts';
import { LineOut, MAX_ITEMS, MAX_TITLE, bounds, cutMiddle, cutText, imageBlock, setMeta, type Limits, type Obj } from './events.ts';
import { valid } from './json.ts';

const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const asObj = (v: unknown): Obj | null => (isObj(v) ? v : null);
const sval = (v: unknown): string => (typeof v === 'string' ? v : '');

const AGY_TOOL_KINDS: Readonly<Record<string, string>> = {
  read_file: 'read',
  view_file: 'read',
  view_file_outline: 'read',
  view_code_item: 'read',
  write_file: 'edit',
  write_to_file: 'edit',
  edit_file: 'edit',
  replace_file_content: 'edit',
  multi_replace_file_content: 'edit',
  run_command: 'execute',
  send_command_input: 'execute',
  command_status: 'execute',
  grep_search: 'search',
  find_by_name: 'search',
  list_dir: 'search',
  search_web: 'fetch',
  read_url_content: 'fetch',
  browser_subagent: 'think',
  invoke_subagent: 'think',
};

const AGY_EXIT_RE = /Command exited with code (-?\d+)/i;

function agyExitCode(text: string): number | null {
  const m = AGY_EXIT_RE.exec(text);
  if (m) {
    const n = Number(m[1]);
    if (Number.isSafeInteger(n)) return n;
  }
  return exitCode(text);
}

/** Strips Antigravity's "Created At: ...\nCompleted At: ...\n" stamp prefix
 * from GENERIC step bodies and extracts the first timestamp if present. */
function stripAgyStamp(s: string): { body: string; at: string } {
  const lines = s.split('\n');
  let i = 0;
  let at = '';
  while (i < lines.length) {
    const l = lines[i]!;
    if (l.startsWith('Created At:') || l.startsWith('Completed At:')) {
      if (!at) at = trimSpace(l.slice(l.indexOf(':') + 1));
      i++;
    } else if (l.trim() === '' && i > 0 && i < 4) {
      i++;
      break;
    } else {
      break;
    }
  }
  return { body: lines.slice(i).join('\n'), at };
}

function agyToolTitle(name: string, args: Obj): string {
  for (const k of [
    'CommandLine',
    'command',
    'Path',
    'TargetFile',
    'AbsolutePath',
    'SearchPath',
    'Query',
    'query',
    'Url',
    'url',
    'Description',
  ]) {
    const v = trimSpace(sval(args[k]));
    if (v !== '') return cutText(v, MAX_TITLE)[0];
  }
  return cutText(name, MAX_TITLE)[0];
}

function agyToolPath(args: Obj): string {
  for (const k of ['Path', 'TargetFile', 'AbsolutePath', 'FilePath', 'path']) {
    const v = trimSpace(sval(args[k]));
    if (v !== '') return v;
  }
  return '';
}

function normalizeStepType(raw: string): string {
  return raw.replace(/^CORTEX_STEP_TYPE_/, '').toUpperCase();
}

/** State carried across lines of an Antigravity transcript. */
export class AgyRun {
  private readonly pendingCalls: string[] = [];
  private seq = 0;

  parse(line: string, off: number, o: LineOut): void {
    if (!valid(line)) {
      o.unknown++;
      return;
    }
    const { v, ok } = o.decode(line);
    const obj = asObj(v);
    if (!ok || !obj) {
      o.unknown++;
      return;
    }
    const ts = sval(obj.timestamp) || sval(obj.created_at) || sval(obj.createdAt);
    if (ts) o.setTime(ts);

    const typ = normalizeStepType(sval(obj.type) || sval(obj.step_type));
    if (!typ) {
      o.unknown++;
      return;
    }

    switch (typ) {
      case 'USER_INPUT':
      case 'USER': {
        this.pendingCalls.length = 0;
        const blocks: Obj[] = [];
        const rawText = sval(obj.content) || sval(obj.text) || sval(obj.user_response);
        if (trimSpace(rawText) !== '') blocks.push(o.textBlock(rawText));
        if (Array.isArray(obj.items)) {
          for (const item of obj.items.slice(0, MAX_ITEMS)) {
            const m = asObj(item);
            if (!m) continue;
            const t = sval(m.text);
            if (trimSpace(t) !== '') blocks.push(o.textBlock(t));
            if (m.image || m.media || sval(m.type) === 'image') blocks.push(imageBlock());
          }
        }
        if (Array.isArray(obj.images) || Array.isArray(obj.media)) {
          const imgs = (Array.isArray(obj.images) ? obj.images : obj.media) as unknown[];
          for (let i = 0; i < Math.min(imgs.length, MAX_ITEMS); i++) blocks.push(imageBlock());
        }
        if (blocks.length > 0) {
          o.turn(Turn.Start);
          o.user(blocks);
        }
        break;
      }

      case 'PLANNER_RESPONSE':
      case 'ASSISTANT': {
        const msgId = sval(obj.id) || `agy:${off}:${++this.seq}`;
        const thought = sval(obj.thinking) || sval(obj.thought);
        if (thought !== '') {
          const [t, cut] = o.text(thought);
          const u: Obj = { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: t }, messageId: msgId };
          if (cut) setMeta(u, 'truncated', true);
          o.update(u);
        }

        const calls = Array.isArray(obj.tool_calls) ? obj.tool_calls : Array.isArray(obj.toolCalls) ? obj.toolCalls : [];
        for (let i = 0; i < Math.min(calls.length, MAX_ITEMS); i++) {
          const c = asObj(calls[i]);
          if (!c) continue;
          const name = sval(c.name) || 'tool';
          const callId = sval(c.id) || `agy-call:${off}:${i}`;
          let parsedArgs: Obj = {};
          if (typeof c.args === 'string') {
            const dec = o.decode(c.args);
            parsedArgs = asObj(dec.v) ?? {};
          } else if (isObj(c.args)) {
            parsedArgs = c.args;
          } else if (isObj(c.arguments)) {
            parsedArgs = c.arguments;
          }
          const kind = Object.hasOwn(AGY_TOOL_KINDS, name) ? AGY_TOOL_KINDS[name]! : 'other';
          const u: Obj = {
            sessionUpdate: 'tool_call',
            toolCallId: callId,
            title: agyToolTitle(name, parsedArgs),
            kind,
            status: 'pending',
          };
          if (Object.keys(parsedArgs).length > 0) u.rawInput = o.bounded(u, parsedArgs);
          const p = agyToolPath(parsedArgs);
          if (p !== '' && (kind === 'read' || kind === 'edit')) u.locations = [{ path: p }];
          o.update(u);
          this.pendingCalls.push(callId);
        }

        const text = sval(obj.content) || sval(obj.response) || sval(obj.text);
        if (text !== '') {
          const [t, cut] = o.text(text);
          const u: Obj = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: t }, messageId: msgId };
          const model = sval(obj.model);
          if (model !== '') setMeta(u, 'model', model);
          if (cut) setMeta(u, 'truncated', true);
          o.update(u);
        }

        const inp = typeof obj.input_tokens === 'number' ? obj.input_tokens : 0;
        const outTok = typeof obj.output_tokens === 'number' ? obj.output_tokens : 0;
        const cacheRead = typeof obj.cache_read_tokens === 'number' ? obj.cache_read_tokens : 0;
        const used = Math.trunc(inp + cacheRead);
        if (used > 0 || outTok > 0) {
          o.add({ t: 'update', update: { sessionUpdate: 'usage_update', used: used > 0 ? used : Math.trunc(outTok) } });
        }

        // A response with text and no pending tool calls ends the turn.
        if (calls.length === 0 && trimSpace(text) !== '') {
          o.turn(Turn.End, 'end_turn');
        }
        break;
      }

      case 'GENERIC':
      case 'TOOL_RESULT': {
        const raw = sval(obj.content) || sval(obj.output) || sval(obj.result);
        const { body, at } = stripAgyStamp(raw);
        if (!ts && at) o.setTime(at);
        const explicitId = sval(obj.tool_call_id) || sval(obj.toolCallId);
        const callId = explicitId || this.pendingCalls.shift() || '';
        if (!callId) {
          if (trimSpace(body) === '') return;
          // Unpaired generic step (e.g., checkpoint or system note) -> ignore noise.
          return;
        }
        const cleaned = plain(body);
        const code = agyExitCode(cleaned);
        const failed =
          obj.is_error === true || obj.isError === true || (code !== null && code !== 0) || /^Error:/i.test(trimSpace(cleaned));
        const u: Obj = {
          sessionUpdate: 'tool_call_update',
          toolCallId: callId,
          status: failed ? 'failed' : 'completed',
        };
        if (code !== null) setMeta(u, 'exitCode', code);
        const [sample, cut] = cutMiddle(cleaned, o.lim.tool * 4);
        if (cut) setMeta(u, 'truncated', true);
        const content = o.output(u, sample);
        if (content) u.content = content;
        o.update(u);
        break;
      }

      case 'COMPACTION':
      case 'CONTEXT_COMPACTION':
        o.notice(Notice.Compacted);
        break;

      case 'ERROR': {
        const msg = sval(obj.content) || sval(obj.message) || sval(obj.error);
        if (trimSpace(msg) !== '') o.notice(Notice.Error, { text: o.text(msg)[0] });
        break;
      }

      case 'SYSTEM_MESSAGE':
      case 'CHECKPOINT':
      case 'EPHEMERAL_MESSAGE':
      case 'METADATA':
        // Non-conversation system records.
        break;

      default:
        // Unknown step kinds are ignored without crashing.
        break;
    }
  }
}

export function agyFrame(line: string, run: AgyRun = new AgyRun(), off = 0, lim?: Limits) {
  const o = new LineOut(bounds(lim));
  const trimmed = line.trim();
  if (trimmed.length > 0) run.parse(trimmed, off, o);
  if (o.over) o.unknown++;
  return { events: o.made.map((m) => m.ev), unknown: o.unknown };
}
