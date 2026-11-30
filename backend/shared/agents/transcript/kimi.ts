// Kimi Code transcript parser: ~/.kimi-code/sessions/<ws>/session_<id>/[agents/main/]wire.jsonl
//
// Supports both Kimi wire-protocol envelopes:
//   { timestamp, message: { type: 'TurnBegin' | 'TurnEnd' | 'StepInterrupted' | 'ContentPart' | 'ToolCall' | 'ToolResult' | 'StatusUpdate' | 'CompactionEnd' | ..., payload } }
// and flat JSONL records:
//   { timestamp, type: 'turn.start' | 'turn.end' | 'user.message' | 'assistant.message' | 'assistant.delta' | 'tool.call' | 'tool.result' | 'usage.record' | 'compaction' | 'error', ... }
import { formatRFC3339 } from '#shared/lib/gotime.ts';
import { trimSpace } from '#shared/lib/gostrings.ts';
import { Notice, Turn } from '#shared/proto/agentproto/index.ts';
import { exitCode, plain } from './claude.ts';
import { LineOut, MAX_ITEMS, MAX_TITLE, bounds, cutMiddle, cutText, imageBlock, setMeta, type Limits, type Obj } from './events.ts';
import { valid } from './json.ts';

const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const asObj = (v: unknown): Obj | null => (isObj(v) ? v : null);
const sval = (v: unknown): string => (typeof v === 'string' ? v : '');

const KIMI_TOOL_KINDS: Readonly<Record<string, string>> = {
  Shell: 'execute',
  shell: 'execute',
  Bash: 'execute',
  bash: 'execute',
  RunCommand: 'execute',
  ReadFile: 'read',
  read_file: 'read',
  WriteFile: 'edit',
  write_file: 'edit',
  StrReplaceFile: 'edit',
  EditFile: 'edit',
  edit_file: 'edit',
  SearchWeb: 'fetch',
  FetchURL: 'fetch',
  Grep: 'search',
  Glob: 'search',
  Task: 'think',
  SetTodoList: 'other',
};

function setTimestamp(raw: unknown, o: LineOut): void {
  if (typeof raw === 'string') {
    o.setTime(raw);
  } else if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    const ms = raw < 1e12 ? Math.trunc(raw * 1000) : Math.trunc(raw);
    o.at = formatRFC3339(new Date(ms));
  }
}

function kimiToolTitle(name: string, input: Obj): string {
  for (const k of ['command', 'cmd', 'path', 'file_path', 'url', 'query', 'pattern', 'description']) {
    const s = trimSpace(sval(input[k]));
    if (s !== '') return cutText(s, MAX_TITLE)[0];
  }
  return cutText(name, MAX_TITLE)[0];
}

function extractUserBlocks(raw: unknown, o: LineOut): Obj[] {
  const blocks: Obj[] = [];
  if (typeof raw === 'string') {
    if (trimSpace(raw) !== '') blocks.push(o.textBlock(raw));
    return blocks;
  }
  if (Array.isArray(raw)) {
    for (const item of raw.slice(0, MAX_ITEMS)) {
      if (typeof item === 'string') {
        if (trimSpace(item) !== '') blocks.push(o.textBlock(item));
        continue;
      }
      const m = asObj(item);
      if (!m) continue;
      const t = sval(m.type).toLowerCase();
      if (t === 'image' || t === 'image_url' || t === 'input_image') {
        blocks.push(imageBlock());
      } else {
        const text = sval(m.text) || sval(m.content);
        if (text !== '') blocks.push(o.textBlock(text));
      }
    }
  }
  return blocks;
}

function parseArgs(raw: unknown, o: LineOut): Obj {
  if (isObj(raw)) return raw;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const dec = o.decode(raw);
    return asObj(dec.v) ?? {};
  }
  return {};
}

function emitToolCall(o: LineOut, id: string, name: string, args: Obj): void {
  const kind = Object.hasOwn(KIMI_TOOL_KINDS, name) ? KIMI_TOOL_KINDS[name]! : 'other';
  const u: Obj = {
    sessionUpdate: 'tool_call',
    toolCallId: id,
    title: kimiToolTitle(name, args),
    kind,
    status: 'pending',
  };
  if (Object.keys(args).length > 0) u.rawInput = o.bounded(u, args);
  const p = sval(args.path) || sval(args.file_path);
  if (p !== '' && (kind === 'read' || kind === 'edit')) u.locations = [{ path: p }];
  o.update(u);
}

function emitToolResult(o: LineOut, id: string, rawOutput: unknown, isError: boolean): void {
  const texts: string[] = [];
  let images = 0;
  if (typeof rawOutput === 'string') {
    texts.push(rawOutput);
  } else if (Array.isArray(rawOutput)) {
    for (const item of rawOutput.slice(0, MAX_ITEMS)) {
      if (typeof item === 'string') {
        texts.push(item);
        continue;
      }
      const m = asObj(item);
      if (!m) continue;
      const t = sval(m.type).toLowerCase();
      if (t === 'image' || t === 'image_url') images++;
      else {
        const s = sval(m.text) || sval(m.content) || sval(m.message);
        if (s !== '') texts.push(s);
      }
    }
  } else if (isObj(rawOutput)) {
    const out = rawOutput.output ?? rawOutput.content ?? rawOutput.message ?? rawOutput.text;
    if (typeof out === 'string') texts.push(out);
    else if (Array.isArray(out)) {
      for (const item of out.slice(0, MAX_ITEMS)) {
        const m = asObj(item);
        if (!m) continue;
        if (sval(m.type).toLowerCase().includes('image')) images++;
        else {
          const s = sval(m.text) || sval(m.content);
          if (s !== '') texts.push(s);
        }
      }
    }
    if (rawOutput.is_error === true || rawOutput.isError === true) isError = true;
  }
  const combined = plain(texts.join('\n'));
  const code = exitCode(combined);
  const failed = isError || (code !== null && code !== 0);
  const u: Obj = {
    sessionUpdate: 'tool_call_update',
    toolCallId: id,
    status: failed ? 'failed' : 'completed',
  };
  if (code !== null) setMeta(u, 'exitCode', code);
  const [sample, cut] = cutMiddle(combined, o.lim.tool * 4);
  if (cut) setMeta(u, 'truncated', true);
  let content = o.output(u, sample);
  for (let i = 0; i < Math.min(images, MAX_ITEMS); i++) {
    (content ??= []).push({ type: 'content', content: imageBlock() });
  }
  if (content) u.content = content;
  o.update(u);
}

/** Parses one line of a Kimi Code wire.jsonl transcript into o. */
export function parseKimiLine(line: string, off: number, o: LineOut): void {
  if (!valid(line)) {
    o.unknown++;
    return;
  }
  const { v, ok } = o.decode(line);
  const root = asObj(v);
  if (!ok || !root) {
    o.unknown++;
    return;
  }
  setTimestamp(root.timestamp ?? root.ts ?? root.time, o);

  // Envelope form: { timestamp, message: { type, payload } }
  const msg = asObj(root.message);
  const typ = msg ? sval(msg.type) : sval(root.type);
  const payload = msg ? (asObj(msg.payload) ?? msg) : root;

  if (!typ) {
    o.unknown++;
    return;
  }

  switch (typ) {
    case 'TurnBegin':
    case 'turn.start':
    case 'user.message': {
      const blocks = extractUserBlocks(payload.user_input ?? payload.content ?? payload.text ?? payload.message, o);
      if (typ !== 'user.message' || blocks.length > 0) o.turn(Turn.Start);
      if (blocks.length > 0) o.user(blocks);
      break;
    }

    case 'TurnEnd':
    case 'turn.end': {
      const stop = sval(payload.stop_reason) || sval(payload.stopReason);
      o.turn(Turn.End, stop || 'end_turn');
      break;
    }

    case 'StepInterrupted':
    case 'turn.cancelled':
      o.turn(Turn.End, 'cancelled');
      break;

    case 'ContentPart': {
      const partType = sval(payload.type).toLowerCase();
      const id = sval(payload.id) || sval(payload.message_id);
      if (partType === 'think' || partType === 'thinking' || partType === 'reasoning') {
        const text = sval(payload.think) || sval(payload.thinking) || sval(payload.text);
        if (text !== '') {
          const [t, cut] = o.text(text);
          const u: Obj = { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: t } };
          if (id) u.messageId = id;
          if (cut) setMeta(u, 'truncated', true);
          o.update(u);
        }
      } else if (partType === 'image' || partType === 'image_url') {
        const u: Obj = { sessionUpdate: 'agent_message_chunk', content: imageBlock() };
        if (id) u.messageId = id;
        o.update(u);
      } else {
        const text = sval(payload.text) || sval(payload.content);
        if (text !== '') {
          const [t, cut] = o.text(text);
          const u: Obj = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: t } };
          if (id) u.messageId = id;
          if (cut) setMeta(u, 'truncated', true);
          o.update(u);
        }
      }
      break;
    }

    case 'assistant.message':
    case 'assistant.delta': {
      const id = sval(payload.id) || sval(payload.message_id);
      const thinking = sval(payload.thinking) || sval(payload.reasoning);
      if (thinking !== '') {
        const [t, cut] = o.text(thinking);
        const u: Obj = { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: t } };
        if (id) u.messageId = id;
        if (cut) setMeta(u, 'truncated', true);
        o.update(u);
      }
      const text = sval(payload.text) || sval(payload.content);
      if (text !== '') {
        const [t, cut] = o.text(text);
        const u: Obj = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: t } };
        if (id) u.messageId = id;
        if (cut) setMeta(u, 'truncated', true);
        o.update(u);
      }
      break;
    }

    case 'ToolCall':
    case 'tool.call': {
      const fn = asObj(payload.function);
      const id = sval(payload.id) || sval(payload.tool_call_id) || `kimi-call:${off}`;
      const name = sval(fn?.name) || sval(payload.name) || 'tool';
      const args = parseArgs(fn?.arguments ?? payload.arguments ?? payload.input, o);
      emitToolCall(o, id, name, args);
      break;
    }

    case 'ToolResult':
    case 'tool.result': {
      const id = sval(payload.tool_call_id) || sval(payload.toolCallId) || sval(payload.id);
      if (!id) return;
      const rv = payload.return_value ?? payload.result ?? payload.output ?? payload.content;
      const isErr = payload.is_error === true || payload.isError === true || (isObj(rv) && rv.is_error === true);
      emitToolResult(o, id, rv, isErr);
      break;
    }

    case 'StatusUpdate':
    case 'usage.record': {
      const tu = asObj(payload.token_usage) ?? asObj(payload.usage) ?? payload;
      const inp = typeof tu.input_other === 'number' ? tu.input_other : typeof tu.input_tokens === 'number' ? tu.input_tokens : 0;
      const cacheRead =
        typeof tu.input_cache_read === 'number'
          ? tu.input_cache_read
          : typeof tu.cache_read_input_tokens === 'number'
            ? tu.cache_read_input_tokens
            : 0;
      const cacheCreate =
        typeof tu.input_cache_creation === 'number'
          ? tu.input_cache_creation
          : typeof tu.cache_creation_input_tokens === 'number'
            ? tu.cache_creation_input_tokens
            : 0;
      const used = Math.trunc(inp + cacheRead + cacheCreate);
      if (used > 0) {
        const u: Obj = { sessionUpdate: 'usage_update', used };
        const ctxMax = typeof payload.context_tokens === 'number' ? payload.context_tokens : 0;
        if (ctxMax > 0) u.size = Math.trunc(ctxMax);
        o.update(u);
      }
      break;
    }

    case 'CompactionEnd':
    case 'compaction':
      o.notice(Notice.Compacted);
      break;

    case 'Error':
    case 'error': {
      const text = sval(payload.message) || sval(payload.error) || sval(payload.text);
      if (trimSpace(text) !== '') o.notice(Notice.Error, { text: o.text(text)[0] });
      break;
    }

    case 'StepBegin':
    case 'StepEnd':
    case 'ToolCallPart':
    case 'CompactionBegin':
    case 'ApprovalRequest':
    case 'ApprovalResponse':
    case 'SubagentEvent':
    case 'Notification':
      // Streaming deltas or internal wire metadata.
      break;

    default:
      break;
  }
}

export function kimiFrame(line: string, off = 0, lim?: Limits) {
  const o = new LineOut(bounds(lim));
  const trimmed = line.trim();
  if (trimmed.length > 0) parseKimiLine(trimmed, off, o);
  if (o.over) o.unknown++;
  return { events: o.made.map((m) => m.ev), unknown: o.unknown };
}
