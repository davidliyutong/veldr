// The two text views of a journal share queue, question and tool semantics.
// Keep turn boundaries in the views: an answer interrupts Markdown prose,
// but remains part of the same turn in an agent handoff.
import * as chat from '../../../../../backend/shared/proto/chatproto/index.ts';
import { isObj, relPath, str, trimUtf8End } from './budget.ts';
import { MAX_TOOL_DETAIL_BYTES, type HandoffClarification, type HandoffToolAction } from './types.ts';

type Target = { mode: 'export' } | { mode: 'handoff'; cwd: string | undefined };
type Update = Record<string, unknown>;
type Entry =
  | { type: 'user'; text: string }
  | { type: 'assistant'; text: string }
  | { type: 'tool'; id: string; update: Update }
  | { type: 'plan'; lines: string[] }
  | { type: 'answers'; items: HandoffClarification[] }
  | { type: 'compacted' }
  | { type: 'error'; message: string }
  | { type: 'end'; error: string };

// Historical resource links must not trigger a CLI's @ expansion on replay.
function formatContent(content: unknown[] | undefined, target: Target): string {
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const raw of content) {
    if (!isObj(raw)) continue;
    if (raw.type === 'text') {
      const text = str(raw.text).trim();
      if (text) parts.push(text);
    } else if (raw.type === 'resource_link') {
      const uri = str(raw.uri);
      const name = str(raw.name);
      const path = target.mode === 'export' ? name || uri : relPath(uri, target.cwd) || name;
      if (path) parts.push(target.mode === 'export' ? `@${path}` : `[file: ${path}]`);
    } else if (raw.type === 'image') {
      const mime = str(raw.mimeType);
      parts.push(target.mode === 'export' ? '[image attached]' : mime ? `[image omitted: ${mime}]` : '[image omitted]');
    }
  }
  return parts.join('\n');
}

function planLines(entries: unknown[]): string[] {
  const lines: string[] = [];
  for (const entry of entries) {
    if (!isObj(entry)) continue;
    const text = str(entry.content).trim();
    if (!text) continue;
    const mark = entry.status === 'completed' ? '[x]' : entry.status === 'in_progress' ? '[-]' : '[ ]';
    lines.push(`- ${mark} ${text}`);
  }
  return lines;
}

export function* transcript(events: readonly chat.Event[], target: Target): Generator<[chat.Event, Entry]> {
  const questions = new Map<string, chat.Question[]>();
  const waiting = new Map<string, unknown[]>();
  for (const ev of events) {
    if (ev.live) continue;
    switch (ev.t) {
      case chat.EventType.User:
        yield [ev, { type: 'user', text: formatContent(ev.content, target) }];
        break;
      case chat.EventType.Queued: {
        const id = ev.message;
        if (ev.state === chat.QueuedState.Waiting) {
          if (id && Array.isArray(ev.content)) waiting.set(id, ev.content);
        } else if (ev.state === chat.QueuedState.Cancelled) {
          if (id) waiting.delete(id);
        } else if (ev.state === chat.QueuedState.Taken) {
          const content = Array.isArray(ev.content) ? ev.content : id ? waiting.get(id) : undefined;
          if (id) waiting.delete(id);
          yield [ev, { type: 'user', text: formatContent(content, target) }];
        }
        break;
      }
      case chat.EventType.Update: {
        const update = ev.update;
        if (ev.parent || !isObj(update)) break;
        switch (update.sessionUpdate) {
          case 'agent_message_chunk': {
            const c = update.content;
            const text = isObj(c) && c.type === 'text' ? str(c.text) : str(update.text);
            if (text) yield [ev, { type: 'assistant', text }];
            break;
          }
          case 'tool_call':
          case 'tool_call_update': {
            const id = str(update.toolCallId) || str(ev.item);
            if (id) yield [ev, { type: 'tool', id, update }];
            break;
          }
          case 'plan': {
            if (!Array.isArray(update.entries)) break;
            const lines = planLines(update.entries);
            if (lines.length) yield [ev, { type: 'plan', lines }];
            break;
          }
        }
        break;
      }
      case chat.EventType.Question:
        if (ev.id && Array.isArray(ev.questions)) questions.set(ev.id, ev.questions);
        break;
      case chat.EventType.QuestionDone: {
        if (!ev.id) break;
        const prompts = questions.get(ev.id);
        questions.delete(ev.id);
        const items = Object.entries(ev.answers ?? {}).map(([id, answers]) => {
          const q = prompts?.find((x) => x.id === id);
          return { question: q?.question || q?.header || id, answers: [...answers] };
        });
        if (items.length) yield [ev, { type: 'answers', items }];
        break;
      }
      case chat.EventType.Notice: {
        const method = str(ev.method);
        if (method.endsWith('/compacted')) yield [ev, { type: 'compacted' }];
        else if (method.endsWith('/error') && isObj(ev.params)) {
          const message = str(ev.params.message);
          if (message) yield [ev, { type: 'error', message }];
        }
        break;
      }
      case chat.EventType.Turn:
        if (ev.state === chat.TurnState.End || ev.state === chat.TurnState.Error) {
          yield [ev, { type: 'end', error: ev.state === chat.TurnState.Error ? str(ev.error?.message) : '' }];
        }
        break;
    }
  }
}

function extractCommand(rawInput: Record<string, unknown>): string {
  const c = rawInput.command ?? rawInput.cmd;
  if (typeof c === 'string') return c;
  if (Array.isArray(c) && c.every((a) => typeof a === 'string')) {
    const argv = c;
    if (argv.length === 3 && /(?:^|\/)(?:ba|z|da|k)?sh$/.test(argv[0]!) && /^-l?c$/.test(argv[1]!)) return argv[2]!;
    return argv.join(' ');
  }
  return '';
}

type Tool = Omit<HandoffToolAction, 'output' | 'exitCode'>;

function detailOf(input: Update, path: string): string {
  const cmd = extractCommand(input);
  if (!cmd && path) return path;
  const text = cmd || str(input.pattern) || str(input.query) || str(input.url) || str(input.uri);
  return trimUtf8End(text.replace(/\s+/g, ' ').trim(), MAX_TOOL_DETAIL_BYTES);
}

// Only the views themselves decide which tool output is appropriate to include.
export function mergeTool(previous: Tool | undefined, update: Update, target: Target, modified: (path: string) => void): Tool {
  const pathOf = (raw: unknown) => (target.mode === 'export' ? str(raw) : relPath(str(raw), target.cwd));
  const locations = new Set(previous?.locations);
  if (Array.isArray(update.locations)) {
    for (const loc of update.locations) {
      const path = isObj(loc) && pathOf(loc.path);
      if (path) locations.add(path);
    }
  }
  const input = isObj(update.rawInput) ? update.rawInput : undefined;
  const file = input ? str(input.file_path) || str(input.path) || str(input.filePath) : '';
  let detail = input ? detailOf(input, pathOf(file)) : '';
  if (Array.isArray(update.content)) {
    for (const c of update.content) {
      if (!isObj(c) || c.type !== 'diff') continue;
      const first = pathOf(c.path);
      const files: string[] = [];
      if (first) files.push(first);
      if (Array.isArray(c.changes)) {
        for (const change of c.changes) {
          const path = isObj(change) && pathOf(change.path);
          if (path) files.push(path);
        }
      }
      if (!detail && files.length) detail = `diff ${first || files.slice(0, 3).join(', ')}`;
      for (const path of files) {
        locations.add(path);
        modified(path);
      }
    }
  }
  const kind = str(update.kind) || previous?.kind || '';
  if (kind === 'edit' || kind === 'delete' || kind === 'move') {
    for (const path of locations) modified(path);
    if (file) modified(file);
  }
  return {
    title: str(update.title) || previous?.title || '',
    kind,
    status: str(update.status) || previous?.status || '',
    locations: [...locations],
    detail: detail || previous?.detail || '',
  };
}
