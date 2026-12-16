// Pi v3 is an append-only tree. Keep file order, including abandoned
// branches, and mark jumps instead of replaying shared ancestors.
import { Notice, Turn } from '#shared/proto/agentproto/index.ts';
import { bounds, imageBlock, LineOut, MAX_BLOCKS, MAX_TITLE, cutText, type Obj } from './events.ts';
import { valid } from './json.ts';

const object = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown) => (typeof v === 'string' ? v : '');

export function piRecord(text: string, o = new LineOut(bounds())): Obj | undefined {
  if (!valid(text)) return;
  const { v, ok } = o.decode(text);
  return ok && object(v) ? v : undefined;
}

export class PiRun {
  private previous?: string;
  constructor(previous?: string) {
    this.previous = previous;
  }
  parse(text: string, o: LineOut) {
    const row = piRecord(text, o);
    if (!row) {
      o.unknown++;
      this.previous = undefined;
      return;
    }
    o.setTime(str(row.timestamp));
    if (row.type === 'session') return;
    if (!str(row.id) || typeof row.id !== 'string' || row.id.length > 128) {
      o.unknown++;
      this.previous = undefined;
      return;
    }
    if (this.previous !== undefined && row.parentId !== this.previous) o.notice('branch_changed');
    this.previous = row.id;
    if (row.type === 'session_info') {
      o.title = cutText(str(row.name), MAX_TITLE)[0];
      o.custom = !!o.title;
      return;
    }
    if (row.type === 'model_change') {
      o.notice(Notice.Model, { model: cutText(str(row.modelId), MAX_TITLE)[0] });
      return;
    }
    if (row.type === 'compaction' || row.type === 'branch_summary') {
      o.notice(row.type === 'compaction' ? Notice.Compacted : 'branch_summary', { text: o.text(str(row.summary))[0] });
      return;
    }
    if (row.type !== 'message' || !object(row.message)) return;
    piMessage(row.message, o);
  }
}

/** Completed messages have the same shape on disk and over RPC. */
export function piMessage(m: Obj, o: LineOut) {
  const parts: unknown[] = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : Array.isArray(m.content) ? m.content : [];
  if (parts.length > MAX_BLOCKS) o.unknown++;
  const blocks = parts.slice(0, MAX_BLOCKS).filter(object);
  if (m.role === 'user') {
    o.turn(Turn.Start);
    o.user(blocks.flatMap((b) => (b.type === 'text' ? [o.textBlock(str(b.text))] : b.type === 'image' ? [imageBlock()] : [])));
    return;
  }
  if (m.role === 'toolResult') {
    const id = str(m.toolCallId);
    if (!id || id.length > MAX_TITLE) {
      o.unknown++;
      return;
    }
    const u: Obj = { sessionUpdate: 'tool_call_update', toolCallId: id, status: m.isError ? 'failed' : 'completed' };
    const content = o.output(
      u,
      blocks
        .filter((b) => b.type === 'text')
        .map((b) => str(b.text))
        .join('\n'),
    );
    if (content) u.content = content;
    o.update(u);
    return;
  }
  if (m.role !== 'assistant') return;
  for (const b of blocks) {
    if (b.type === 'text' || b.type === 'thinking') {
      o.update({
        sessionUpdate: b.type === 'text' ? 'agent_message_chunk' : 'agent_thought_chunk',
        content: o.textBlock(str(b[b.type])),
      });
    } else if (b.type === 'toolCall') {
      const id = str(b.id),
        name = str(b.name);
      if (!id || id.length > MAX_TITLE) {
        o.unknown++;
        continue;
      }
      const kind =
        name === 'bash'
          ? 'execute'
          : name === 'read'
            ? 'read'
            : name === 'edit' || name === 'write'
              ? 'edit'
              : ['grep', 'find', 'ls'].includes(name)
                ? 'search'
                : 'other';
      const u: Obj = { sessionUpdate: 'tool_call', toolCallId: id, title: cutText(name, MAX_TITLE)[0], kind, status: 'pending' };
      if (object(b.arguments)) u.rawInput = o.bounded(u, b.arguments);
      o.update(u);
    }
  }
  if (m.stopReason === 'error') o.notice(Notice.Error, { text: o.text(str(m.errorMessage))[0] });
  if (m.stopReason === 'error') o.turn(Turn.Error);
  else if (m.stopReason !== 'toolUse')
    o.turn(Turn.End, m.stopReason === 'aborted' ? 'cancelled' : m.stopReason === 'length' ? 'max_tokens' : 'end_turn');
}
