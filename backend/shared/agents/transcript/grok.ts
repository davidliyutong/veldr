// Grok CLI transcript parser: ~/.grok/sessions/<encodeURIComponent(cwd)>/<uuid>/updates.jsonl
//
// Each line is an ACP-shaped JSON-RPC notification written by Grok CLI:
//   { jsonrpc: '2.0', method: 'session/update' | '_x.ai/session_notification',
//     params: { sessionId, update: { sessionUpdate: ... }, _meta?: { agentTimestampMs? } } }
// Also handles plain update objects { sessionUpdate: ... } or { type, ... } defensively.
// Images are replaced with imageBlock() placeholders; raw base64 is never forwarded.
import { formatRFC3339 } from '#shared/lib/gotime.ts';
import { trimSpace } from '#shared/lib/gostrings.ts';
import { Notice, Turn } from '#shared/proto/agentproto/index.ts';
import { plain } from './claude.ts';
import { LineOut, MAX_ITEMS, MAX_TITLE, bounds, cutMiddle, cutText, imageBlock, setMeta, type Limits, type Obj } from './events.ts';
import { valid } from './json.ts';

const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const asObj = (v: unknown): Obj | null => (isObj(v) ? v : null);
const sval = (v: unknown): string => (typeof v === 'string' ? v : '');

function setTimestamp(params: Obj | null, root: Obj, o: LineOut): void {
  const meta = asObj(params?._meta);
  const raw = meta?.agentTimestampMs ?? params?.timestamp ?? root.timestamp;
  if (typeof raw === 'string') {
    o.setTime(raw);
  } else if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    const ms = raw < 1e12 ? Math.trunc(raw * 1000) : Math.trunc(raw);
    o.at = formatRFC3339(new Date(ms));
  }
}

function sanitizeContentBlock(raw: unknown, o: LineOut): Obj | null {
  const m = asObj(raw);
  if (!m) return null;
  const typ = sval(m.type).toLowerCase();
  if (typ === 'image' || typ === 'image_url' || typ === 'input_image') return imageBlock();
  if (typ === 'text') return o.textBlock(sval(m.text));
  if (typ === 'resource' || typ === 'resource_link') {
    const uri = sval(m.uri) || sval(asObj(m.resource)?.uri);
    const name = sval(m.name) || uri;
    return name ? o.textBlock(name) : null;
  }
  const text = sval(m.text);
  return text !== '' ? o.textBlock(text) : null;
}

function sanitizeToolContent(items: unknown, u: Obj, o: LineOut): Obj[] | undefined {
  if (!Array.isArray(items) || items.length === 0) return undefined;
  const out: Obj[] = [];
  for (const item of items.slice(0, MAX_ITEMS)) {
    const m = asObj(item);
    if (!m) continue;
    const t = sval(m.type);
    if (t === 'diff') {
      const p = sval(m.path);
      const newText = sval(m.newText);
      const hasOld = typeof m.oldText === 'string';
      out.push(o.diff(u, p, hasOld ? (m.oldText as string) : '', newText, hasOld));
      continue;
    }
    if (t === 'content') {
      const inner = asObj(m.content);
      if (!inner) continue;
      const it = sval(inner.type).toLowerCase();
      if (it === 'image' || it === 'image_url') {
        out.push({ type: 'content', content: imageBlock() });
      } else if (it === 'text') {
        const [sample, cut] = cutMiddle(plain(sval(inner.text)), o.lim.tool);
        if (cut) setMeta(u, 'truncated', true);
        out.push({ type: 'content', content: { type: 'text', text: sample } });
      }
    }
  }
  return out.length > 0 ? out : undefined;
}

function sanitizeLocations(raw: unknown): Obj[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: Obj[] = [];
  for (const item of raw.slice(0, MAX_ITEMS)) {
    const m = asObj(item);
    const p = sval(m?.path);
    if (!p) continue;
    const loc: Obj = { path: p };
    if (typeof m?.line === 'number' && Number.isInteger(m.line) && m.line > 0) loc.line = m.line;
    out.push(loc);
  }
  return out.length > 0 ? out : undefined;
}

/** Parses one line of Grok's updates.jsonl into o. */
export function parseGrokLine(line: string, off: number, o: LineOut): void {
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

  const method = sval(root.method);
  const params = asObj(root.params);
  setTimestamp(params, root, o);

  // Ignore non-conversation ACP / x.ai control notifications.
  if (method && method !== 'session/update' && method !== '_x.ai/session_notification') {
    return;
  }

  const upd = asObj(params?.update) ?? (typeof root.sessionUpdate === 'string' ? root : null);
  if (!upd) {
    // Allow empty/control notifications without marking unknown.
    if (method) return;
    o.unknown++;
    return;
  }

  const kind = sval(upd.sessionUpdate);
  if (!kind) {
    o.unknown++;
    return;
  }

  switch (kind) {
    case 'user_message_chunk': {
      const blocks: Obj[] = [];
      if (Array.isArray(upd.content)) {
        for (const item of upd.content.slice(0, MAX_ITEMS)) {
          const b = sanitizeContentBlock(item, o);
          if (b) blocks.push(b);
        }
      } else {
        const b = sanitizeContentBlock(upd.content, o);
        if (b) blocks.push(b);
      }
      if (blocks.length > 0) {
        o.turn(Turn.Start);
        o.user(blocks);
      }
      break;
    }

    case 'agent_message_chunk':
    case 'agent_thought_chunk': {
      const b = sanitizeContentBlock(upd.content, o);
      if (!b) return;
      const u: Obj = { sessionUpdate: kind, content: b };
      const mid = sval(upd.messageId);
      if (mid) u.messageId = mid;
      o.update(u);
      break;
    }

    case 'tool_call': {
      const id = sval(upd.toolCallId) || `grok-call:${off}`;
      const title = cutText(sval(upd.title) || sval(upd.name) || 'tool', MAX_TITLE)[0];
      const toolKind = sval(upd.kind) || 'other';
      const status = sval(upd.status) || 'pending';
      const u: Obj = { sessionUpdate: 'tool_call', toolCallId: id, title, kind: toolKind, status };
      if (upd.rawInput !== undefined && upd.rawInput !== null) u.rawInput = o.bounded(u, upd.rawInput);
      const locs = sanitizeLocations(upd.locations);
      if (locs) u.locations = locs;
      const content = sanitizeToolContent(upd.content, u, o);
      if (content) u.content = content;
      o.update(u);
      break;
    }

    case 'tool_call_update': {
      const id = sval(upd.toolCallId);
      if (!id) return;
      const u: Obj = { sessionUpdate: 'tool_call_update', toolCallId: id };
      const status = sval(upd.status);
      if (status) u.status = status;
      const title = sval(upd.title);
      if (title) u.title = cutText(title, MAX_TITLE)[0];
      const locs = sanitizeLocations(upd.locations);
      if (locs) u.locations = locs;
      const content = sanitizeToolContent(upd.content, u, o);
      if (content) u.content = content;
      else if (typeof upd.rawOutput === 'string' && upd.rawOutput !== '') {
        const out = o.output(u, plain(upd.rawOutput));
        if (out) u.content = out;
      }
      o.update(u);
      break;
    }

    case 'plan': {
      if (!Array.isArray(upd.entries)) return;
      const entries: Obj[] = [];
      for (const item of upd.entries.slice(0, MAX_ITEMS)) {
        const m = asObj(item);
        if (!m) continue;
        const st = sval(m.status);
        const pr = sval(m.priority);
        entries.push({
          content: o.text(sval(m.content))[0],
          status: ['pending', 'in_progress', 'completed'].includes(st) ? st : 'pending',
          priority: ['high', 'medium', 'low'].includes(pr) ? pr : 'medium',
        });
      }
      o.update({ sessionUpdate: 'plan', entries });
      break;
    }

    case 'usage_update': {
      const used = typeof upd.used === 'number' && Number.isFinite(upd.used) ? Math.trunc(upd.used) : 0;
      const size = typeof upd.size === 'number' && Number.isFinite(upd.size) ? Math.trunc(upd.size) : 0;
      if (used > 0 || size > 0) {
        const u: Obj = { sessionUpdate: 'usage_update', used };
        if (size > 0) u.size = size;
        o.update(u);
      }
      break;
    }

    case 'turn_started':
      o.turn(Turn.Start);
      break;

    case 'turn_completed': {
      const usage = asObj(upd.usage);
      const inp =
        typeof usage?.inputTokens === 'number' ? usage.inputTokens : typeof usage?.input_tokens === 'number' ? usage.input_tokens : 0;
      const cache =
        typeof usage?.cachedReadTokens === 'number'
          ? usage.cachedReadTokens
          : typeof usage?.cache_read_input_tokens === 'number'
            ? usage.cache_read_input_tokens
            : 0;
      const used = Math.trunc(inp + cache);
      if (used > 0) o.update({ sessionUpdate: 'usage_update', used });
      o.turn(Turn.End, sval(upd.stopReason) || 'end_turn');
      break;
    }

    case 'compacted':
    case 'context_compacted':
      o.notice(Notice.Compacted);
      break;

    case 'error': {
      const text = sval(upd.message) || sval(upd.text) || sval(upd.error);
      if (trimSpace(text) !== '') o.notice(Notice.Error, { text: o.text(text)[0] });
      break;
    }

    case 'available_commands_update':
    case 'config_option_update':
    case 'current_mode_update':
    case 'session_info_update':
      // Session metadata updates; not rendered as chat entries.
      break;

    default:
      break;
  }
}

export function grokFrame(line: string, off = 0, lim?: Limits) {
  const o = new LineOut(bounds(lim));
  const trimmed = line.trim();
  if (trimmed.length > 0) parseGrokLine(trimmed, off, o);
  if (o.over) o.unknown++;
  return { events: o.made.map((m) => m.ev), unknown: o.unknown };
}
