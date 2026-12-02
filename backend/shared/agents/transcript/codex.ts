// Codex's rollouts: ~/.codex/sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl,
// lines {timestamp, type, payload}. Newer versions record each item of a
// turn once it completed (event_msg item_completed) and the same content
// again in the model's wire form (response_item); older ones have no items
// and are read from response_item and their own event_msg forms. Which form
// a line belongs to goes by the nearest line before it that tells
// (codexEvidence): within the page read, else within a bounded look back
// from the page's start, else the first such line after it in the page.
import { posix } from 'node:path';
import { Notice, Turn } from '#shared/proto/agentproto/index.ts';
import { exitCode } from './claude.ts';
import { LineOut, MAX_ITEMS, MAX_TITLE, bounds, cutText, imageBlock, setMeta, type Limits, type Obj } from './events.ts';
import { elements, member, memberString, present, valid } from './json.ts';

/** The forms of a Codex rollout. */
export const CodexForm = {
  Unknown: 0,
  Old: 1,
  New: 2,
} as const;
export type CodexForm = (typeof CodexForm)[keyof typeof CodexForm];

/** Bounds for looking back from a page offset to infer Codex rollout form & model. */
export const CODEX_BACK_BYTES = 1 << 20;
export const CODEX_BACK_LINES = 2000;

const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const asObj = (v: unknown): Obj | null => (isObj(v) ? v : null);
const asArr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const sval = (v: unknown): string => (typeof v === 'string' ? v : '');

function first(m: Obj | null, ...keys: string[]): unknown {
  if (!m) return undefined;
  for (const k of keys) if (Object.hasOwn(m, k) && m[k] !== null && m[k] !== undefined) return m[k];
  return undefined;
}

function num(v: unknown): [number, boolean] {
  if (typeof v === 'number' && Number.isFinite(v)) return [v, true];
  return [0, false];
}

function stringsOf(v: unknown): string[] | null {
  if (!Array.isArray(v)) return null;
  const out: string[] = [];
  for (const e of v) {
    if (typeof e === 'string') out.push(e);
  }
  return out;
}

/** The form a rollout line tells: an item, or a turn started with the newer
 * attribution, is the newer form's; the older event_msg forms of messages
 * are the older one's. */
export function codexEvidence(line: string): CodexForm {
  if (memberString(line, 'type') !== 'event_msg') return CodexForm.Unknown;
  const p = member(line, 'payload');
  if (!p) return CodexForm.Unknown;
  switch (memberString(p, 'type')) {
    case 'item_completed':
      return CodexForm.New;
    case 'task_started':
      if (present(member(p, 'turn_attribution'))) return CodexForm.New;
      break;
    case 'user_message':
    case 'agent_message':
    case 'agent_reasoning':
    case 'agent_reasoning_raw_content':
      return CodexForm.Old;
  }
  return CodexForm.Unknown;
}

/** The model named by a turn_context line, or "" for none. */
export function codexTurnModel(line: string): string {
  if (memberString(line, 'type') !== 'turn_context') return '';
  const p = member(line, 'payload');
  return p ? memberString(p, 'model') : '';
}

/** State carried across a sequence of lines of a Codex rollout. */
export class CodexRun {
  form: CodexForm = CodexForm.Unknown;
  fallback: CodexForm = CodexForm.Unknown;
  model = '';

  prepare(lines: readonly string[]): void {
    if (this.form !== CodexForm.Unknown) return;
    for (const line of lines) {
      const f = codexEvidence(line);
      if (f !== CodexForm.Unknown) {
        this.fallback = f;
        return;
      }
    }
  }

  current(): CodexForm {
    if (this.form !== CodexForm.Unknown) return this.form;
    if (this.fallback !== CodexForm.Unknown) return this.fallback;
    return CodexForm.Old;
  }

  parse(line: string, off: number, o: LineOut): void {
    const typ = memberString(line, 'type');
    switch (typ) {
      case 'event_msg':
      case 'turn_context':
      case 'compacted':
        break;
      case 'response_item':
        if (this.current() === CodexForm.New) return;
        break;
      case '':
        if (member(line, 'type') === null) o.unknown++;
        return;
      default:
        // session_meta, world_state, token_usage_record, ...
        return;
    }
    if (!valid(line)) {
      o.unknown++;
      return;
    }
    const p = member(line, 'payload');
    if (p === null && typ !== 'compacted') {
      o.unknown++;
      return;
    }
    o.setTime(memberString(line, 'timestamp'));
    switch (typ) {
      case 'compacted':
        o.notice(Notice.Compacted);
        break;
      case 'turn_context': {
        const m = p ? memberString(p, 'model') : '';
        if (m !== '') {
          if (this.model !== '' && m !== this.model) o.notice(Notice.Model, { model: m });
          this.model = m;
        }
        break;
      }
      case 'event_msg':
        if (p) this.event(p, o);
        break;
      case 'response_item': {
        const { v, ok } = o.decode(p ?? undefined);
        const it = asObj(v);
        if (!ok || !it) {
          o.unknown++;
          return;
        }
        codexResponse(it, off, o);
        break;
      }
    }
  }

  private event(p: string, o: LineOut): void {
    switch (memberString(p, 'type')) {
      case 'task_started':
        if (present(member(p, 'turn_attribution'))) this.form = CodexForm.New;
        o.turn(Turn.Start);
        break;
      case 'task_complete':
        o.turn(Turn.End);
        break;
      case 'turn_aborted':
        o.turn(Turn.End, 'cancelled');
        break;
      case 'token_count': {
        let t: {
          info?: {
            last_token_usage?: { input_tokens?: number };
            model_context_window?: number;
          };
        };
        try {
          t = JSON.parse(p);
        } catch {
          return;
        }
        const last = t?.info?.last_token_usage;
        if (!last || typeof last.input_tokens !== 'number') return;
        const u: Obj = { sessionUpdate: 'usage_update', used: Math.trunc(last.input_tokens) };
        const win = t.info?.model_context_window;
        if (typeof win === 'number' && win > 0) u.size = Math.trunc(win);
        o.update(u);
        break;
      }
      case 'item_completed': {
        this.form = CodexForm.New;
        const item = member(p, 'item');
        const { v, ok } = o.decode(item ?? undefined);
        const it = asObj(v);
        if (!ok || !it) {
          o.unknown++;
          return;
        }
        codexItem(it, o);
        break;
      }
      case 'user_message': {
        this.form = CodexForm.Old;
        const rawImages = member(p, 'images');
        const rawLocal = member(p, 'local_images');
        const [images, ok1] = countStrings(rawImages);
        const [local, ok2] = countStrings(rawLocal);
        let msg = '';
        let kind = '';
        try {
          const parsed = JSON.parse(p) as Record<string, unknown>;
          if (parsed.message !== undefined && parsed.message !== null) {
            if (typeof parsed.message !== 'string') {
              o.unknown++;
              return;
            }
            msg = parsed.message;
          }
          if (parsed.kind !== undefined && parsed.kind !== null) {
            if (typeof parsed.kind !== 'string') {
              o.unknown++;
              return;
            }
            kind = parsed.kind;
          }
        } catch {
          o.unknown++;
          return;
        }
        if (!ok1 || !ok2) {
          o.unknown++;
          return;
        }
        if ((kind !== '' && kind !== 'plain') || injected(msg)) return;
        const blocks: Obj[] = [];
        if (msg !== '') blocks.push(o.textBlock(msg));
        for (let i = 0; i < Math.min(images + local, MAX_ITEMS); i++) blocks.push(imageBlock());
        if (blocks.length > 0) {
          o.turn(Turn.Start);
          o.user(blocks);
        }
        break;
      }
      case 'agent_message':
      case 'agent_reasoning':
      case 'agent_reasoning_raw_content':
        // The response_item lines have the same.
        this.form = CodexForm.Old;
        break;
    }
  }
}

/** Parses one Codex rollout line standalone (or with an optional CodexRun). */
export function codexFrame(line: string, run: CodexRun = new CodexRun(), off = 0, lim?: Limits) {
  const o = new LineOut(bounds(lim));
  const trimmed = line.trim();
  if (trimmed.length > 0) run.parse(trimmed, off, o);
  if (o.over) o.unknown++;
  return { events: o.made.map((m) => m.ev), unknown: o.unknown };
}

function countStrings(raw: string | null): [number, boolean] {
  if (!present(raw)) return [0, true];
  let n = 0;
  let bad = false;
  const r = elements(raw, -1, (v) => {
    const t = v.trim();
    if (t[0] !== '"' && t !== 'null') {
      bad = true;
      return false;
    }
    n++;
    return true;
  });
  return [n, r.ok && !bad];
}

function injected(s: string): boolean {
  const t = s.trim();
  return t.startsWith('<environment_context>') || t.startsWith('<user_instructions>');
}

function normType(s: string): string {
  return s.replaceAll('_', '').toLowerCase();
}

function failedStatus(s: string): boolean {
  switch (normType(s)) {
    case 'failed':
    case 'declined':
    case 'cancelled':
    case 'canceled':
    case 'error':
    case 'rejected':
      return true;
    default:
      return false;
  }
}

function chunk(o: LineOut, kind: string, text: string, messageId: string): Obj {
  const [s, cut] = o.text(text);
  const u: Obj = { sessionUpdate: kind, content: { type: 'text', text: s } };
  if (messageId !== '') u.messageId = messageId;
  if (cut) setMeta(u, 'truncated', true);
  return u;
}

function execCall(o: LineOut, id: string, cmd: string, cwd: string, status: string): Obj {
  const [title] = cutText(cmd, MAX_TITLE);
  const u: Obj = { sessionUpdate: 'tool_call', toolCallId: id, kind: 'execute', title, status };
  const input: Obj = { command: cmd };
  if (cwd !== '') input.cwd = cwd;
  u.rawInput = o.bounded(u, input);
  return u;
}

function searchCall(o: LineOut, id: string, query: string): Obj {
  const [title] = cutText(query, MAX_TITLE);
  const u: Obj = { sessionUpdate: 'tool_call', toolCallId: id, kind: 'fetch', title, status: 'completed' };
  if (query !== '') u.rawInput = o.bounded(u, { query });
  return u;
}

function pathCall(id: string, p: string, kind: string): Obj {
  const [title] = cutText(p, MAX_TITLE);
  const u: Obj = { sessionUpdate: 'tool_call', toolCallId: id, kind, title, status: 'pending' };
  if (p !== '') u.locations = [{ path: p }];
  return u;
}

function planEntries(items: unknown[], key: string, o: LineOut): Obj[] | undefined {
  if (!Array.isArray(items)) return undefined;
  const entries: Obj[] = [];
  for (const it of items.slice(0, MAX_ITEMS)) {
    const m = asObj(it);
    if (!m) continue;
    let status = sval(m.status);
    if (!['pending', 'in_progress', 'completed'].includes(status)) status = 'pending';
    if (m.completed === true) status = 'completed';
    let priority = sval(m.priority);
    if (!['high', 'medium', 'low'].includes(priority)) priority = 'medium';
    entries.push({ content: o.text(sval(m[key]))[0], status, priority });
  }
  return entries;
}

function codexItem(it: Obj, o: LineOut): void {
  const id = sval(it.id);
  switch (normType(sval(it.type))) {
    case 'usermessage':
      o.user(codexUserContent(asArr(it.content), o));
      break;
    case 'agentmessage': {
      const text = asArr(it.content).map((b) => sval(asObj(b)?.text));
      const u = chunk(o, 'agent_message_chunk', text.join(''), id);
      const ph = sval(it.phase);
      if (ph !== '') setMeta(u, 'phase', ph);
      o.update(u);
      break;
    }
    case 'reasoning': {
      const summary = stringsOf(first(it, 'summary_text', 'summary')) ?? [];
      o.update(chunk(o, 'agent_thought_chunk', summary.join('\n\n'), id));
      break;
    }
    case 'commandexecution': {
      let cmd = sval(it.command);
      const argv = stringsOf(it.command);
      if (argv) cmd = shellCommand(argv);
      let status = 'completed';
      const [code, hasCode] = num(first(it, 'exit_code', 'exitCode'));
      if ((hasCode && code !== 0) || failedStatus(sval(it.status))) status = 'failed';
      const u = execCall(o, id, cmd, fileURLPath(sval(it.cwd)), status);
      const c = o.output(u, sval(first(it, 'aggregated_output', 'aggregatedOutput')));
      if (c) u.content = c;
      if (hasCode) setMeta(u, 'exitCode', Math.trunc(code));
      o.update(u);
      break;
    }
    case 'filechange':
    case 'patchapply':
      codexFileChange(it, id, o);
      break;
    case 'mcptoolcall':
      codexMCPCall(it, id, o);
      break;
    case 'websearch': {
      let q = sval(it.query);
      if (q === '') q = sval(asObj(it.action)?.query);
      o.update(searchCall(o, id, q));
      break;
    }
    case 'extension': {
      // Codex 0.172's extension items: its web search is the one known
      // (kind web.search: a query, or a page searched for a pattern).
      if (sval(it.kind) !== 'web.search') {
        o.unknown++;
        break;
      }
      const action = asObj(it.action);
      let q = sval(it.query) || sval(action?.query);
      if (q === '') q = stringsOf(action?.queries)?.[0] ?? '';
      if (q === '') q = [sval(action?.pattern), sval(action?.url)].filter(Boolean).join(' · ');
      o.update(searchCall(o, id, q));
      break;
    }
    case 'todolist': {
      const entries = planEntries(asArr(it.items), 'text', o);
      if (entries) o.update({ sessionUpdate: 'plan', entries });
      break;
    }
    case 'imageview': {
      const u = pathCall(id, sval(it.path), 'read');
      u.status = 'completed';
      o.update(u);
      break;
    }
    case 'contextcompaction':
      // The rollout's compacted line makes the notice.
      break;
    default:
      o.unknown++;
  }
}

function codexUserContent(content: unknown[], o: LineOut): Obj[] {
  const blocks: Obj[] = [];
  for (const b of content.slice(0, MAX_ITEMS)) {
    const m = asObj(b);
    switch (normType(sval(m?.type))) {
      case 'text':
      case 'inputtext':
        blocks.push(o.textBlock(sval(m?.text)));
        break;
      case 'image':
      case 'localimage':
      case 'inputimage':
        blocks.push(imageBlock());
        break;
      default:
        o.unknown++;
    }
  }
  return blocks;
}

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish']);
const PLAIN_WORD = /^[A-Za-z0-9_./=:@%+,-]+$/;

export function shellCommand(argv: readonly string[]): string {
  const n = argv.length;
  if (n >= 3 && SHELLS.has(posix.basename(argv[0]!))) {
    const flags = argv.slice(1, n - 1);
    if (flags.every((f) => f.startsWith('-')) && flags[flags.length - 1]!.includes('c')) {
      return argv[n - 1]!;
    }
  }
  return argv.map((a) => (PLAIN_WORD.test(a) ? a : `'${a.replaceAll("'", `'\\''`)}'`)).join(' ');
}

function fileURLPath(s: string): string {
  if (!s.startsWith('file://')) return s;
  try {
    const u = new URL(s);
    if (u.pathname) return decodeURIComponent(u.pathname);
  } catch {
    // fallback
  }
  return s.slice('file://'.length);
}

function changeFields(m: Obj): [string, Obj] {
  const t = sval(m.type);
  if (t !== '') return [t, m];
  const k = asObj(m.kind);
  if (k) return [sval(k.type), { ...m, ...k }];
  for (const key of ['add', 'delete', 'update']) {
    const f = asObj(m[key]);
    if (f) return [key, f];
  }
  return ['', m];
}

function codexFileChange(it: Obj, id: string, o: LineOut): void {
  const status = failedStatus(sval(it.status)) ? 'failed' : 'completed';
  const u: Obj = { sessionUpdate: 'tool_call', toolCallId: id, kind: 'edit', status };
  const content: Obj[] = [];
  const locs: Obj[] = [];
  const paths: string[] = [];
  const add = (p: string, m: Obj | null) => {
    if (content.length >= MAX_ITEMS || !m) return;
    const [kind, f] = changeFields(m);
    let finalPath = p;
    switch (normType(kind)) {
      case 'add':
        content.push(o.diff(u, finalPath, '', sval(first(f, 'content', 'diff')), false));
        break;
      case 'delete':
        content.push(o.diff(u, finalPath, sval(first(f, 'content', 'diff')), '', true));
        break;
      default: {
        let change: Obj = { operation: 'modify', path: finalPath };
        const mv = sval(first(f, 'move_path', 'movePath'));
        if (mv !== '') {
          change = { operation: 'move', path: mv, oldPath: finalPath };
          finalPath = mv;
        }
        const d: Obj = { type: 'diff', changes: [change] };
        const [text, cut] = o.text(sval(first(f, 'unified_diff', 'unifiedDiff', 'diff')));
        if (text !== '') {
          d.patch = { format: 'unified', text };
          if (cut) setMeta(u, 'truncated', true);
        }
        content.push(d);
      }
    }
    paths.push(finalPath);
    locs.push({ path: finalPath });
  };
  const ch = it.changes;
  if (isObj(ch)) {
    for (const k of Object.keys(ch).sort()) add(k, asObj(ch[k]));
  } else if (Array.isArray(ch)) {
    for (const e of ch) {
      const m = asObj(e);
      if (m) add(sval(m.path), m);
    }
  }
  u.title = cutText(paths.join(', '), MAX_TITLE)[0];
  if (content.length > 0) {
    u.content = content;
    u.locations = locs;
  }
  o.update(u);
}

function codexMCPCall(it: Obj, id: string, o: LineOut): void {
  const server = sval(it.server);
  const tool = sval(it.tool);
  const title = server !== '' ? `${server}/${tool}` : tool;
  let status = failedStatus(sval(it.status)) ? 'failed' : 'completed';
  const u: Obj = { sessionUpdate: 'tool_call', toolCallId: id, kind: 'other', status, title: cutText(title, MAX_TITLE)[0] };
  if (it.arguments !== undefined && it.arguments !== null) u.rawInput = o.bounded(u, it.arguments);
  const text: string[] = [];
  let images = 0;
  let res = asObj(it.result);
  const okRes = asObj(res?.Ok);
  if (okRes) res = okRes;
  const errVal = first(res, 'Err');
  if (errVal !== undefined) {
    status = 'failed';
    text.push(sval(errVal));
  }
  for (const b of asArr(res?.content)) {
    const m = asObj(b);
    const t = sval(m?.type);
    if (t === 'text') text.push(sval(m?.text));
    else if (t === 'image') images++;
  }
  if (it.error !== undefined && it.error !== null) {
    status = 'failed';
    const s = sval(it.error);
    text.push(s !== '' ? s : sval(asObj(it.error)?.message));
  }
  u.status = status;
  let content = o.output(u, text.join('\n'));
  for (let i = 0; i < Math.min(images, MAX_ITEMS); i++) {
    (content ??= []).push({ type: 'content', content: imageBlock() });
  }
  if (content) u.content = content;
  o.update(u);
}

// ---- older form (response_item) ----

function codexResponse(it: Obj, off: number, o: LineOut): void {
  const callID = sval(first(it, 'call_id', 'id'));
  switch (sval(it.type)) {
    case 'message': {
      if (sval(it.role) !== 'assistant') return;
      const text: string[] = [];
      for (const b of asArr(it.content)) {
        const m = asObj(b);
        const t = sval(m?.type);
        if (t === 'output_text' || t === 'text') text.push(sval(m?.text));
      }
      if (text.length === 0) return;
      const u = chunk(o, 'agent_message_chunk', text.join(''), sval(it.id));
      const ph = sval(it.phase);
      if (ph !== '') setMeta(u, 'phase', ph);
      o.update(u);
      break;
    }
    case 'reasoning': {
      const text = asArr(it.summary).map((b) => sval(asObj(b)?.text));
      o.update(chunk(o, 'agent_thought_chunk', text.join('\n\n'), sval(it.id)));
      break;
    }
    case 'function_call': {
      const args = sval(it.arguments);
      const { v } = o.decode(args);
      codexCall(sval(it.name), callID, asObj(v), args, o);
      break;
    }
    case 'custom_tool_call': {
      const input = sval(it.input);
      if (sval(it.name) === 'apply_patch') {
        o.update(patchCall(o, callID, input));
        return;
      }
      codexCall(sval(it.name), callID, { input }, input, o);
      break;
    }
    case 'local_shell_call': {
      const action = asObj(it.action);
      const argv = stringsOf(action?.command) ?? [];
      o.update(execCall(o, callID, shellCommand(argv), sval(first(action, 'working_directory', 'workdir')), 'pending'));
      break;
    }
    case 'function_call_output':
    case 'custom_tool_call_output':
      codexCallOutput(it, o);
      break;
    case 'web_search_call': {
      const id = sval(it.id) || `web_search:${off}`;
      o.update(searchCall(o, id, sval(asObj(it.action)?.query)));
      break;
    }
  }
}

function codexCall(name: string, id: string, a: Obj | null, args: string, o: LineOut): void {
  switch (name) {
    case 'shell':
    case 'container.exec':
    case 'shell_command':
    case 'exec_command':
    case 'local_shell': {
      let cmd = '';
      const raw = first(a, 'command', 'cmd');
      if (Array.isArray(raw)) cmd = shellCommand(stringsOf(raw) ?? []);
      else if (typeof raw === 'string') cmd = raw;
      o.update(execCall(o, id, cmd, sval(first(a, 'workdir', 'cwd', 'working_directory')), 'pending'));
      break;
    }
    case 'apply_patch': {
      const patch = a ? sval(first(a, 'input', 'patch')) : args;
      o.update(patchCall(o, id, patch));
      break;
    }
    case 'update_plan': {
      const entries = planEntries(asArr(a?.plan), 'step', o);
      if (entries) o.update({ sessionUpdate: 'plan', entries });
      break;
    }
    case 'view_image':
      o.update(pathCall(id, sval(a?.path), 'read'));
      break;
    default: {
      const u: Obj = { sessionUpdate: 'tool_call', toolCallId: id, kind: 'other', status: 'pending', title: cutText(name, MAX_TITLE)[0] };
      if (a) u.rawInput = o.bounded(u, a);
      o.update(u);
    }
  }
}

const PATCH_HEADERS: ReadonlyArray<{ prefix: string; operation: string }> = [
  { prefix: '*** Update File: ', operation: 'modify' },
  { prefix: '*** Add File: ', operation: 'add' },
  { prefix: '*** Delete File: ', operation: 'delete' },
  { prefix: '*** Move to: ', operation: 'move' },
];

function patchCall(o: LineOut, id: string, patch: string): Obj {
  const changes: Obj[] = [];
  const locs: Obj[] = [];
  const paths: string[] = [];
  for (const raw of patch.split('\n')) {
    const line = raw.replace(/\r$/, '');
    for (const h of PATCH_HEADERS) {
      if (!line.startsWith(h.prefix)) continue;
      const p = line.slice(h.prefix.length);
      if (p === '' || changes.length >= MAX_ITEMS) continue;
      if (h.operation === 'move') {
        if (changes.length > 0) {
          const prev = changes[changes.length - 1]!;
          prev.oldPath = prev.path;
          prev.path = p;
          prev.operation = 'move';
          paths[paths.length - 1] = p;
          locs[locs.length - 1] = { path: p };
        }
        continue;
      }
      changes.push({ operation: h.operation, path: p });
      paths.push(p);
      locs.push({ path: p });
    }
  }
  const u: Obj = {
    sessionUpdate: 'tool_call',
    toolCallId: id,
    kind: 'edit',
    status: 'pending',
    title: cutText(paths.join(', '), MAX_TITLE)[0],
  };
  const [text, cut] = o.text(patch);
  if (cut) setMeta(u, 'truncated', true);
  u.content = [{ type: 'diff', changes, patch: { format: 'apply_patch', text } }];
  if (locs.length > 0) u.locations = locs;
  return u;
}

const PLAN_UPDATED = 'Plan updated';

function codexCallOutput(it: Obj, o: LineOut): void {
  const text: string[] = [];
  let images = 0;
  let status = 'completed';
  const raw = it.output;
  if (typeof raw === 'string') {
    text.push(raw);
  } else if (Array.isArray(raw)) {
    for (const b of raw) {
      const m = asObj(b);
      const t = sval(m?.type);
      if (t === 'input_text' || t === 'output_text' || t === 'text') text.push(sval(m?.text));
      else if (t === 'input_image' || t === 'image') images++;
    }
  } else if (isObj(raw)) {
    text.push(sval(raw.content));
    if (raw.success === false) status = 'failed';
  }
  let out = text.join('');
  if (out.trim() === PLAN_UPDATED) return;
  let code = 0;
  let hasCode = false;
  if (out.trim().startsWith('{')) {
    try {
      const j = JSON.parse(out) as { output?: unknown; metadata?: { exit_code?: unknown } };
      if (typeof j?.output === 'string') {
        out = j.output;
        if (typeof j.metadata?.exit_code === 'number' && Number.isInteger(j.metadata.exit_code)) {
          code = j.metadata.exit_code;
          hasCode = true;
        }
      }
    } catch {
      // fall back to exitCode regex
    }
  }
  if (!hasCode) {
    const c = exitCode(out);
    if (c !== null) {
      code = c;
      hasCode = true;
    }
  }
  if (hasCode && code !== 0) status = 'failed';
  const u: Obj = { sessionUpdate: 'tool_call_update', toolCallId: sval(it.call_id), status };
  if (hasCode) setMeta(u, 'exitCode', code);
  let content = o.output(u, out);
  for (let i = 0; i < Math.min(images, MAX_ITEMS); i++) {
    (content ??= []).push({ type: 'content', content: imageBlock() });
  }
  if (content) u.content = content;
  o.update(u);
}
