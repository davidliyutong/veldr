// OpenCode transcript mapper: converts read-only SQLite rows from opencode.db
// (message + part tables, read via ReadOnlySQLiteWorker) into bounded
// agentproto TranscriptEvent[] with deterministic monotonic seq numbers.
import { Notice, Turn, transcriptSeq, type TranscriptEvent } from '#shared/proto/agentproto/index.ts';
import {
  LineOut,
  MAX_ITEMS,
  MAX_TITLE,
  asObj,
  bounds,
  cutText,
  imageBlock,
  isObj,
  pickTitle,
  setMeta,
  sval,
  type Limits,
  type Obj,
} from './events.ts';

/** Shape of one OpenCode message row paired with its part rows (matches
 * backend/machine/agents/opencode.ts OpenCodeMessageRow). */
export interface OpenCodeMessageInput {
  id: string;
  timeCreated: number;
  timeUpdated: number;
  data: Record<string, unknown>;
  parts: Array<{
    id: string;
    timeCreated: number;
    timeUpdated: number;
    data: Record<string, unknown>;
  }>;
}

const OPENCODE_TOOL_KINDS: Readonly<Record<string, string>> = {
  bash: 'execute',
  shell: 'execute',
  read: 'read',
  view: 'read',
  edit: 'edit',
  write: 'edit',
  patch: 'edit',
  multiedit: 'edit',
  glob: 'search',
  grep: 'search',
  list: 'search',
  webfetch: 'fetch',
  websearch: 'fetch',
  task: 'think',
};

const OPENCODE_TITLE_KEYS = ['command', 'filePath', 'file_path', 'path', 'pattern', 'query', 'url', 'description'] as const;

function toolTitle(name: string, input: Obj): string {
  return pickTitle(input, OPENCODE_TITLE_KEYS, name);
}

function mapToolPart(partId: string, p: Obj, o: LineOut): void {
  const name = sval(p.tool) || sval(p.toolName) || sval(p.name) || 'tool';
  const callId = sval(p.callID) || sval(p.callId) || sval(p.toolCallId) || partId;
  const state = asObj(p.state) ?? p;
  const rawInput = asObj(state.input) ?? asObj(p.args) ?? {};
  const statusRaw = sval(state.status) || sval(p.status);
  let status = 'pending';
  if (statusRaw === 'completed' || statusRaw === 'done' || statusRaw === 'result') status = 'completed';
  else if (statusRaw === 'error' || statusRaw === 'failed' || statusRaw === 'cancelled') status = 'failed';
  else if (statusRaw === 'running' || statusRaw === 'in_progress') status = 'in_progress';

  const kind = OPENCODE_TOOL_KINDS[name.toLowerCase()] ?? 'other';
  const title = cutText(sval(state.title) || toolTitle(name, rawInput), MAX_TITLE)[0];

  const call: Obj = { sessionUpdate: 'tool_call', toolCallId: callId, title, kind, status };
  if (Object.keys(rawInput).length > 0) call.rawInput = o.bounded(call, rawInput);
  const pathVal = sval(rawInput.filePath) || sval(rawInput.file_path) || sval(rawInput.path);
  if (pathVal !== '' && (kind === 'read' || kind === 'edit')) call.locations = [{ path: pathVal }];

  const outputText =
    typeof state.output === 'string'
      ? state.output
      : typeof state.error === 'string'
        ? state.error
        : typeof p.result === 'string'
          ? p.result
          : '';
  if (outputText !== '') {
    const out = o.plainOutput(call, outputText);
    if (out) call.content = out;
  }
  o.update(call);
}

/** Maps one OpenCode message row (and its parts) into TranscriptEvents. */
export function mapOpenCodeMessage(msg: OpenCodeMessageInput, msgIndex: number, lim?: Limits): TranscriptEvent[] {
  const o = new LineOut(bounds(lim));
  const data = msg.data;
  const timeObj = asObj(data.time);
  const created = typeof timeObj?.created === 'number' ? timeObj.created : msg.timeCreated;
  o.setTimeValue(created);

  const role = sval(data.role).toLowerCase();
  const rawParts: Array<{ id: string; data: Obj }> =
    msg.parts.length > 0
      ? msg.parts.map((pt) => ({ id: pt.id, data: pt.data }))
      : Array.isArray(data.parts)
        ? data.parts
            .filter(isObj)
            .slice(0, MAX_ITEMS)
            .map((pt, i) => ({ id: `${msg.id}:p${i}`, data: pt }))
        : [];

  if (role === 'user') {
    const blocks: Obj[] = [];
    for (const pt of rawParts.slice(0, MAX_ITEMS)) {
      const t = sval(pt.data.type).toLowerCase();
      if (t === 'text') {
        const text = sval(pt.data.text);
        if (text !== '' && pt.data.synthetic !== true) blocks.push(o.textBlock(text));
      } else if (t === 'file' || t === 'image' || t === 'image_url') {
        const mime = sval(pt.data.mime) || sval(pt.data.mediaType);
        if (t !== 'file' || mime.startsWith('image/')) blocks.push(imageBlock());
        else {
          const fname = sval(pt.data.filename) || sval(pt.data.url);
          if (fname) blocks.push(o.textBlock(fname));
        }
      }
    }
    if (blocks.length === 0) {
      const fallback = sval(data.text) || sval(data.content);
      if (fallback.trim() !== '') blocks.push(o.textBlock(fallback));
    }
    if (blocks.length > 0) {
      o.turn(Turn.Start);
      o.user(blocks);
    }
  } else if (role === 'assistant') {
    const model = sval(data.modelID) || sval(data.model);
    if (rawParts.length > 0) {
      for (const pt of rawParts.slice(0, MAX_ITEMS)) {
        const t = sval(pt.data.type).toLowerCase();
        switch (t) {
          case 'text': {
            const text = sval(pt.data.text);
            if (text === '') break;
            const u = o.chunk('agent_message_chunk', text, msg.id);
            if (model) setMeta(u, 'model', model);
            o.update(u);
            break;
          }
          case 'reasoning':
          case 'thinking': {
            const text = sval(pt.data.text) || sval(pt.data.thinking);
            o.update(o.chunk('agent_thought_chunk', text, msg.id));
            break;
          }
          case 'tool':
          case 'tool-invocation':
            mapToolPart(pt.id, pt.data, o);
            break;
          case 'patch': {
            const files = Array.isArray(pt.data.files) ? pt.data.files.filter((x): x is string => typeof x === 'string') : [];
            const title = cutText(files.join(', ') || 'patch', MAX_TITLE)[0];
            const u: Obj = {
              sessionUpdate: 'tool_call',
              toolCallId: pt.id,
              title,
              kind: 'edit',
              status: 'completed',
              ...(files.length > 0 ? { locations: files.slice(0, MAX_ITEMS).map((p) => ({ path: p })) } : {}),
            };
            o.update(u);
            break;
          }
          case 'file':
          case 'image': {
            const mime = sval(pt.data.mime) || sval(pt.data.mediaType);
            if (t === 'image' || mime.startsWith('image/')) {
              o.update({ sessionUpdate: 'agent_message_chunk', content: imageBlock(), messageId: msg.id });
            }
            break;
          }
          case 'compaction':
            o.notice(Notice.Compacted);
            break;
          default:
            break;
        }
      }
    } else {
      const fallback = sval(data.text) || sval(data.content);
      if (fallback !== '') {
        const u = o.chunk('agent_message_chunk', fallback, msg.id);
        if (model) setMeta(u, 'model', model);
        o.update(u);
      }
    }

    const tokens = asObj(data.tokens);
    if (tokens) {
      const inp = typeof tokens.input === 'number' ? tokens.input : 0;
      const cache = asObj(tokens.cache);
      const cacheRead = typeof cache?.read === 'number' ? cache.read : 0;
      const cacheWrite = typeof cache?.write === 'number' ? cache.write : 0;
      const used = Math.trunc(inp + cacheRead + cacheWrite);
      if (used > 0) o.update({ sessionUpdate: 'usage_update', used });
    }

    const err = asObj(data.error);
    if (err) {
      const errData = asObj(err.data);
      const text = sval(errData?.message) || sval(err.message) || sval(err.name);
      if (text.trim() !== '') o.notice(Notice.Error, { text: o.text(text)[0] });
    }

    const finish = sval(data.finish);
    if (
      finish === 'stop' ||
      finish === 'end_turn' ||
      finish === 'length' ||
      (typeof timeObj?.completed === 'number' && timeObj.completed > 0 && finish !== 'tool-calls')
    ) {
      o.turn(Turn.End, finish === 'length' ? 'max_tokens' : 'end_turn');
    }
  }

  return o.made.map((m, idx) => ({ ...m.ev, seq: transcriptSeq(msgIndex, idx) }));
}

/** Converts a complete list of OpenCode session messages into paged
 * TranscriptEvents using message-index cursors (offset = message index). */
export function parseOpenCodeSession(
  messages: readonly OpenCodeMessageInput[],
  from: number,
  back: boolean,
  maxBytes: number,
  lim?: Limits,
): { events: TranscriptEvent[]; next: number; more: boolean } {
  const total = messages.length;
  const budget = Math.max(maxBytes, 4096);
  if (total === 0) return { events: [], next: 0, more: false };

  if (back) {
    // Backward page ending at message index `end` (from <= 0 means tail from end).
    const end = from <= 0 || from > total ? total : from;
    const chunks: TranscriptEvent[][] = [];
    let bytes = 0;
    let firstIdx = end;
    for (let i = end - 1; i >= 0; i--) {
      const evs = mapOpenCodeMessage(messages[i]!, i, lim);
      const size = evs.reduce((acc, e) => acc + Buffer.byteLength(JSON.stringify(e)) + 2, 0);
      if (chunks.length > 0 && bytes + size > budget) break;
      chunks.push(evs);
      bytes += size;
      firstIdx = i;
    }
    chunks.reverse();
    return {
      events: chunks.flat(),
      next: firstIdx,
      more: firstIdx > 0,
    };
  }

  // Forward read starting at message index `start` (from < 0 means start at tail, i.e., last page).
  if (from < 0) {
    const page = parseOpenCodeSession(messages, total, true, budget, lim);
    return { events: page.events, next: total, more: page.more };
  }
  const start = Math.min(from, total);
  const events: TranscriptEvent[] = [];
  let bytes = 0;
  let nextIdx = start;
  for (let i = start; i < total; i++) {
    const evs = mapOpenCodeMessage(messages[i]!, i, lim);
    const size = evs.reduce((acc, e) => acc + Buffer.byteLength(JSON.stringify(e)) + 2, 0);
    if (events.length > 0 && bytes + size > budget) break;
    events.push(...evs);
    bytes += size;
    nextIdx = i + 1;
  }
  return { events, next: nextIdx, more: nextIdx < total };
}
