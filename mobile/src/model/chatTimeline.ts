// Pure chat timeline reducer for Mobile PWA.
//
// Reduces stored + live chatproto events from `/api/p/chat/ws` (`chat.event`) into
// clean, deduplicated mobile conversation items:
//   - user messages (deduplicated against optimistic sends by clientId / text)
//   - agent messages (streaming `live: true` deltas coalesced by `item` and cleanly
//     replaced when the final stored event with `seq` arrives)
//   - compact tool call cards (`tool_call` / `tool_call_update`)
//   - interactive permission approval cards (`permission` / `permission_done`)
//   - interactive agent question cards (`question` / `question_done`)
//   - turn errors and live working/waiting state

export interface PermissionOptionItem {
  readonly optionId: string;
  readonly name: string;
  readonly kind: string;
}

export interface QuestionOptionItem {
  readonly label: string;
  readonly description?: string;
}

export interface QuestionPromptItem {
  readonly id: string;
  readonly header?: string;
  readonly question: string;
  readonly multiSelect?: boolean;
  readonly allowOther?: boolean;
  readonly optional?: boolean;
  readonly options?: readonly QuestionOptionItem[];
}

export type ChatTimelineItem =
  | {
      readonly kind: 'user';
      readonly id: string;
      readonly text: string;
      readonly seq?: number;
      readonly clientId?: string;
      readonly queued?: boolean;
      readonly messageId?: string;
      readonly timestamp: number;
    }
  | {
      readonly kind: 'agent';
      readonly id: string;
      readonly itemId?: string;
      readonly text: string;
      readonly live: boolean;
      readonly seq?: number;
      readonly timestamp: number;
    }
  | {
      readonly kind: 'tool';
      readonly id: string;
      readonly toolCallId: string;
      readonly title: string;
      readonly toolKind?: string;
      readonly status: string;
      readonly detail?: string;
      readonly seq?: number;
      readonly timestamp: number;
    }
  | {
      readonly kind: 'approval';
      readonly id: string;
      readonly approvalId: string;
      readonly permKind: string;
      readonly title: string;
      readonly detail: string;
      readonly options: readonly PermissionOptionItem[];
      readonly status: 'pending' | 'approved' | 'denied' | 'uncertain';
      readonly outcomeLabel?: string;
      readonly seq?: number;
      readonly timestamp: number;
    }
  | {
      readonly kind: 'question';
      readonly id: string;
      readonly questionId: string;
      readonly questions: readonly QuestionPromptItem[];
      readonly status: 'pending' | 'answered' | 'cancelled' | 'uncertain';
      readonly answers?: Readonly<Record<string, readonly string[]>>;
      readonly seq?: number;
      readonly timestamp: number;
    }
  | {
      readonly kind: 'error';
      readonly id: string;
      readonly text: string;
      readonly seq?: number;
      readonly timestamp: number;
    };

export interface ChatTimelineState {
  readonly items: readonly ChatTimelineItem[];
  readonly maxSeq: number;
  readonly busy: boolean;
  readonly chatState: string;
  readonly title: string;
  readonly agentKind: string;
}

export const EMPTY_CHAT_TIMELINE: ChatTimelineState = {
  items: [],
  maxSeq: 0,
  busy: false,
  chatState: '',
  title: '',
  agentKind: '',
};

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const asStr = (v: unknown): string => (typeof v === 'string' ? v : '');

function eventTime(ev: Record<string, unknown>, fallback = Date.now()): number {
  if (typeof ev.at === 'string') {
    const ms = Date.parse(ev.at);
    if (Number.isFinite(ms)) return ms;
  }
  return fallback;
}

/** Extracts readable text from chatproto content blocks (`text`, `image`, `resource_link`). */
export function extractContentText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (!isObj(block)) continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    } else if (block.type === 'image') {
      parts.push('[image]');
    } else if (block.type === 'resource_link' && typeof block.name === 'string') {
      parts.push(`@${block.name}`);
    } else if (block.type === 'resource' && isObj(block.resource) && typeof block.resource.text === 'string') {
      parts.push(block.resource.text);
    }
  }
  return parts.join('\n').trim();
}

/** Extracts a concise summary string from an ACP tool call payload (command / file path / input). */
export function summarizeToolCall(raw: unknown): { title: string; detail: string; kind?: string } {
  if (!isObj(raw)) return { title: 'Tool action', detail: '' };
  const title = asStr(raw.title).trim() || asStr(raw.kind).trim() || 'Tool action';
  const kind = typeof raw.kind === 'string' && raw.kind ? raw.kind : undefined;
  const detailParts: string[] = [];

  if (isObj(raw.rawInput)) {
    const ri = raw.rawInput;
    const cmd = asStr(ri.command || ri.cmd || ri.CommandLine).trim();
    const filePath = asStr(ri.file_path || ri.path || ri.Path || ri.target_file || ri.TargetFile).trim();
    const query = asStr(ri.pattern || ri.query || ri.url).trim();
    if (cmd) detailParts.push(cmd);
    else if (filePath) detailParts.push(filePath);
    else if (query) detailParts.push(query);
  }
  if (detailParts.length === 0 && Array.isArray(raw.locations)) {
    const paths = raw.locations
      .filter((loc): loc is Record<string, unknown> => isObj(loc) && typeof loc.path === 'string' && loc.path !== '')
      .slice(0, 3)
      .map((loc) => (typeof loc.line === 'number' ? `${loc.path}:${loc.line}` : String(loc.path)));
    if (paths.length > 0) detailParts.push(paths.join(', '));
  }
  if (detailParts.length === 0 && typeof raw.rawInput === 'string' && raw.rawInput.trim()) {
    detailParts.push(raw.rawInput.trim().slice(0, 240));
  }

  return { title, detail: detailParts.join('\n').slice(0, 400), ...(kind ? { kind } : {}) };
}

function parsePermissionOptions(raw: unknown): PermissionOptionItem[] {
  if (!Array.isArray(raw)) return [];
  const out: PermissionOptionItem[] = [];
  for (const o of raw) {
    if (!isObj(o) || typeof o.optionId !== 'string' || !o.optionId || typeof o.kind !== 'string') continue;
    out.push({
      optionId: o.optionId,
      name: asStr(o.name).trim() || o.kind.replace(/_/g, ' '),
      kind: o.kind,
    });
  }
  return out;
}

function parseQuestions(raw: unknown): QuestionPromptItem[] {
  if (!Array.isArray(raw)) return [];
  const out: QuestionPromptItem[] = [];
  for (let i = 0; i < raw.length; i++) {
    const q = raw[i];
    if (!isObj(q) || typeof q.question !== 'string' || !q.question.trim()) continue;
    const options = Array.isArray(q.options)
      ? q.options
          .filter((o): o is Record<string, unknown> => isObj(o) && typeof o.label === 'string' && o.label.trim() !== '')
          .map((o) => ({
            label: String(o.label),
            ...(typeof o.description === 'string' && o.description.trim() ? { description: o.description.trim() } : {}),
          }))
      : undefined;
    out.push({
      id: typeof q.id === 'string' && q.id ? q.id : `q_${i}`,
      ...(typeof q.header === 'string' && q.header.trim() ? { header: q.header.trim() } : {}),
      question: q.question,
      ...(q.multiSelect === true ? { multiSelect: true } : {}),
      ...(q.allowOther === true ? { allowOther: true } : {}),
      ...(q.optional === true ? { optional: true } : {}),
      ...(options && options.length > 0 ? { options } : {}),
    });
  }
  return out;
}

/** Appends an optimistic local user prompt (replaced automatically when echoed by the Hub). */
export function appendOptimisticUserPrompt(
  state: ChatTimelineState,
  input: { readonly text: string; readonly clientId: string; readonly timestamp?: number },
): ChatTimelineState {
  const ts = input.timestamp ?? Date.now();
  return {
    ...state,
    items: [
      ...state.items,
      {
        kind: 'user',
        id: `local_${input.clientId}`,
        text: input.text,
        clientId: input.clientId,
        timestamp: ts,
      },
    ],
  };
}

/** Updates a pending approval item's local status (e.g. approved / denied / uncertain). */
export function setApprovalItemStatus(
  state: ChatTimelineState,
  approvalId: string,
  status: 'pending' | 'approved' | 'denied' | 'uncertain',
): ChatTimelineState {
  let changed = false;
  const items = state.items.map((item) => {
    if (item.kind === 'approval' && item.approvalId === approvalId) {
      changed = true;
      return { ...item, status };
    }
    return item;
  });
  return changed ? { ...state, items } : state;
}

/** Updates a pending question item's local status. */
export function setQuestionItemStatus(
  state: ChatTimelineState,
  questionId: string,
  status: 'pending' | 'answered' | 'cancelled' | 'uncertain',
  answers?: Readonly<Record<string, readonly string[]>>,
): ChatTimelineState {
  let changed = false;
  const items = state.items.map((item) => {
    if (item.kind === 'question' && item.questionId === questionId) {
      changed = true;
      return { ...item, status, ...(answers ? { answers } : {}) };
    }
    return item;
  });
  return changed ? { ...state, items } : state;
}

/** Reduces one chatproto event into the chat timeline state. */
export function applyChatEvent(state: ChatTimelineState, ev: Record<string, unknown>, now = Date.now()): ChatTimelineState {
  const t = asStr(ev.t);
  if (!t) return state;

  const seq = typeof ev.seq === 'number' && Number.isInteger(ev.seq) && ev.seq > 0 ? ev.seq : undefined;
  const maxSeq = seq !== undefined && seq > state.maxSeq ? seq : state.maxSeq;
  const ts = eventTime(ev, now);

  if (t === 'reset') {
    return { ...state, items: [], maxSeq: seq ?? 0 };
  }

  if (t === 'info') {
    if (!isObj(ev.chat)) return maxSeq === state.maxSeq ? state : { ...state, maxSeq };
    const chatObj = ev.chat;
    const chatState = asStr(chatObj.state) || state.chatState;
    return {
      ...state,
      maxSeq,
      title: asStr(chatObj.title) || state.title,
      agentKind: asStr(chatObj.kind) || state.agentKind,
      chatState,
      busy: chatState === 'working' || chatState === 'starting',
    };
  }

  if (t === 'state') {
    const chatState = asStr(ev.state) || state.chatState;
    const busy = chatState === 'working' || chatState === 'starting';
    let items = state.items;
    if (chatState === 'failed' && isObj(ev.error)) {
      const errText = asStr(ev.error.message) || asStr(ev.error.code);
      if (errText) {
        items = [...items, { kind: 'error', id: `err_${seq ?? ts}`, text: errText, ...(seq ? { seq } : {}), timestamp: ts }];
      }
    }
    return { ...state, items, maxSeq, chatState, busy };
  }

  if (t === 'turn') {
    const turnState = asStr(ev.state);
    if (turnState === 'start') {
      return { ...state, maxSeq, busy: true };
    }
    if (turnState === 'end') {
      return { ...state, maxSeq, busy: false };
    }
    if (turnState === 'error') {
      const errObj = isObj(ev.error) ? ev.error : null;
      const errText = asStr(errObj?.message) || asStr(errObj?.code) || 'Turn failed';
      return {
        ...state,
        maxSeq,
        busy: false,
        items: [...state.items, { kind: 'error', id: `turn_err_${seq ?? ts}`, text: errText, ...(seq ? { seq } : {}), timestamp: ts }],
      };
    }
    return maxSeq === state.maxSeq ? state : { ...state, maxSeq };
  }

  if (t === 'user') {
    const text = extractContentText(ev.content);
    if (!text) return maxSeq === state.maxSeq ? state : { ...state, maxSeq };
    const clientId = asStr(ev.clientId) || undefined;
    const items = [...state.items];
    // Replace optimistic local prompt or queued prompt with the stored event.
    const existingIdx = items.findIndex(
      (it) =>
        it.kind === 'user' &&
        ((seq !== undefined && it.seq === seq) ||
          (clientId && it.clientId === clientId) ||
          (!it.seq && it.text === text && Math.abs(ts - it.timestamp) < 60_000)),
    );
    const nextItem: ChatTimelineItem = {
      kind: 'user',
      id: seq !== undefined ? `user_${seq}` : `user_${clientId ?? ts}`,
      text,
      ...(seq !== undefined ? { seq } : {}),
      ...(clientId ? { clientId } : {}),
      timestamp: ts,
    };
    if (existingIdx >= 0) items[existingIdx] = nextItem;
    else items.push(nextItem);
    return { ...state, items, maxSeq };
  }

  if (t === 'queued') {
    const qState = asStr(ev.state);
    const messageId = asStr(ev.message) || undefined;
    const clientId = asStr(ev.clientId) || undefined;
    const text = extractContentText(ev.content);
    const items = [...state.items];
    const idx = items.findIndex(
      (it) => it.kind === 'user' && ((messageId && it.messageId === messageId) || (clientId && it.clientId === clientId)),
    );
    if (qState === 'cancelled') {
      if (idx >= 0) items.splice(idx, 1);
      return { ...state, items, maxSeq };
    }
    if (qState === 'taken') {
      if (idx >= 0 && items[idx]!.kind === 'user') {
        items[idx] = { ...items[idx]!, queued: false };
      }
      return { ...state, items, maxSeq };
    }
    if (qState === 'queued' && text) {
      const nextItem: ChatTimelineItem = {
        kind: 'user',
        id: `queued_${messageId ?? clientId ?? seq ?? ts}`,
        text,
        queued: true,
        ...(messageId ? { messageId } : {}),
        ...(clientId ? { clientId } : {}),
        ...(seq !== undefined ? { seq } : {}),
        timestamp: ts,
      };
      if (idx >= 0) items[idx] = nextItem;
      else items.push(nextItem);
      return { ...state, items, maxSeq };
    }
    return maxSeq === state.maxSeq ? state : { ...state, maxSeq };
  }

  if (t === 'permission') {
    const approvalId = asStr(ev.id);
    if (!approvalId) return maxSeq === state.maxSeq ? state : { ...state, maxSeq };
    const { title, detail } = summarizeToolCall(ev.toolCall);
    const options = parsePermissionOptions(ev.options);
    const permKind = asStr(ev.kind) || 'tool';
    const items = [...state.items];
    const idx = items.findIndex((it) => it.kind === 'approval' && it.approvalId === approvalId);
    const nextItem: ChatTimelineItem = {
      kind: 'approval',
      id: `perm_${approvalId}`,
      approvalId,
      permKind,
      title,
      detail,
      options,
      status: 'pending',
      ...(seq !== undefined ? { seq } : {}),
      timestamp: ts,
    };
    if (idx >= 0) items[idx] = nextItem;
    else items.push(nextItem);
    return { ...state, items, maxSeq };
  }

  if (t === 'permission_done') {
    const approvalId = asStr(ev.id);
    if (!approvalId) return maxSeq === state.maxSeq ? state : { ...state, maxSeq };
    const outcome = isObj(ev.outcome) ? ev.outcome : null;
    const outcomeKind = asStr(outcome?.outcome);
    const chosenId = asStr(outcome?.optionId);
    const items = state.items.map((it) => {
      if (it.kind !== 'approval' || it.approvalId !== approvalId) return it;
      const chosen = chosenId ? it.options.find((o) => o.optionId === chosenId) : undefined;
      const denied = outcomeKind === 'cancelled' || (chosen?.kind.startsWith('reject') ?? false);
      return {
        ...it,
        status: denied ? ('denied' as const) : ('approved' as const),
        ...(chosen?.name ? { outcomeLabel: chosen.name } : {}),
      };
    });
    return { ...state, items, maxSeq };
  }

  if (t === 'question') {
    const questionId = asStr(ev.id);
    const questions = parseQuestions(ev.questions);
    if (!questionId || questions.length === 0) return maxSeq === state.maxSeq ? state : { ...state, maxSeq };
    const items = [...state.items];
    const idx = items.findIndex((it) => it.kind === 'question' && it.questionId === questionId);
    const nextItem: ChatTimelineItem = {
      kind: 'question',
      id: `q_${questionId}`,
      questionId,
      questions,
      status: 'pending',
      ...(seq !== undefined ? { seq } : {}),
      timestamp: ts,
    };
    if (idx >= 0) items[idx] = nextItem;
    else items.push(nextItem);
    return { ...state, items, maxSeq };
  }

  if (t === 'question_done') {
    const questionId = asStr(ev.id);
    if (!questionId) return maxSeq === state.maxSeq ? state : { ...state, maxSeq };
    const answers = isObj(ev.answers) ? (ev.answers as Record<string, string[]>) : undefined;
    const answered = answers !== undefined && Object.keys(answers).length > 0;
    const items = state.items.map((it) => {
      if (it.kind !== 'question' || it.questionId !== questionId) return it;
      return {
        ...it,
        status: answered ? ('answered' as const) : ('cancelled' as const),
        ...(answered ? { answers } : {}),
      };
    });
    return { ...state, items, maxSeq };
  }

  if (t === 'update' && isObj(ev.update)) {
    const u = ev.update;
    const kind = asStr(u.sessionUpdate);
    const itemId = asStr(ev.item) || undefined;
    const isLive = ev.live === true;

    if (kind === 'agent_message_chunk') {
      const content = isObj(u.content) ? u.content : null;
      const text = content?.type === 'text' && typeof content.text === 'string' ? content.text : '';
      if (!text) return maxSeq === state.maxSeq ? state : { ...state, maxSeq };

      const items = [...state.items];
      if (itemId) {
        const idx = items.findIndex((it) => it.kind === 'agent' && it.itemId === itemId);
        if (idx >= 0) {
          const prev = items[idx]!;
          if (prev.kind === 'agent') {
            items[idx] = {
              ...prev,
              // Live increments append; a stored event replaces with the final complete text.
              text: isLive ? prev.text + text : text,
              live: isLive,
              ...(seq !== undefined ? { seq } : {}),
              timestamp: ts,
            };
          }
          return { ...state, items, maxSeq };
        }
      } else if (isLive && items.length > 0) {
        const last = items[items.length - 1]!;
        if (last.kind === 'agent' && last.live && !last.itemId) {
          items[items.length - 1] = { ...last, text: last.text + text, timestamp: ts };
          return { ...state, items, maxSeq };
        }
      }

      // Deduplicate identical stored seq replays.
      if (seq !== undefined && items.some((it) => it.kind === 'agent' && it.seq === seq)) {
        return { ...state, maxSeq };
      }
      items.push({
        kind: 'agent',
        id: itemId ? `agent_${itemId}` : seq !== undefined ? `agent_seq_${seq}` : `agent_${ts}_${items.length}`,
        ...(itemId ? { itemId } : {}),
        text,
        live: isLive,
        ...(seq !== undefined ? { seq } : {}),
        timestamp: ts,
      });
      return { ...state, items, maxSeq };
    }

    if (kind === 'user_message_chunk') {
      const content = isObj(u.content) ? u.content : null;
      const text = content?.type === 'text' && typeof content.text === 'string' ? content.text : '';
      if (!text) return maxSeq === state.maxSeq ? state : { ...state, maxSeq };
      const items = [...state.items];
      const id = itemId ? `user_${itemId}` : seq !== undefined ? `user_seq_${seq}` : `user_${ts}_${items.length}`;
      const idx = items.findIndex((it) => it.kind === 'user' && it.id === id);
      if (idx >= 0) {
        const prev = items[idx]!;
        if (prev.kind === 'user') items[idx] = { ...prev, text: isLive ? prev.text + text : text };
      } else {
        items.push({ kind: 'user', id, text, ...(seq !== undefined ? { seq } : {}), timestamp: ts });
      }
      return { ...state, items, maxSeq };
    }

    if (kind === 'tool_call' || kind === 'tool_call_update') {
      // Skip subagent internal tool noise to keep the mobile view focused.
      if (typeof ev.parent === 'string' && ev.parent) {
        return maxSeq === state.maxSeq ? state : { ...state, maxSeq };
      }
      const toolCallId = asStr(u.toolCallId) || itemId;
      if (!toolCallId) return maxSeq === state.maxSeq ? state : { ...state, maxSeq };
      const summary = summarizeToolCall(u);
      const status = asStr(u.status) || (kind === 'tool_call' ? 'in_progress' : '');
      const items = [...state.items];
      const idx = items.findIndex((it) => it.kind === 'tool' && it.toolCallId === toolCallId);
      if (idx >= 0) {
        const prev = items[idx]!;
        if (prev.kind === 'tool') {
          items[idx] = {
            ...prev,
            title: asStr(u.title).trim() || prev.title,
            toolKind: summary.kind ?? prev.toolKind,
            status: status || prev.status,
            detail: summary.detail || prev.detail,
            ...(seq !== undefined ? { seq } : {}),
            timestamp: ts,
          };
        }
      } else {
        items.push({
          kind: 'tool',
          id: `tool_${toolCallId}`,
          toolCallId,
          title: summary.title,
          ...(summary.kind ? { toolKind: summary.kind } : {}),
          status: status || 'in_progress',
          ...(summary.detail ? { detail: summary.detail } : {}),
          ...(seq !== undefined ? { seq } : {}),
          timestamp: ts,
        });
      }
      return { ...state, items, maxSeq };
    }
  }

  return maxSeq === state.maxSeq ? state : { ...state, maxSeq };
}
