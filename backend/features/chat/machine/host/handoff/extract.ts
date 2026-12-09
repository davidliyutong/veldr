// Transcript extraction and seed construction for cross-agent session handoff:
// builds structured turns and workspace state from persisted journal events,
// stripping private agent reasoning, permissions, subagent internals, live
// deltas, and binary image payloads.
import * as chat from '#shared/proto/chatproto/index.ts';
import {
  bytesToTokenBudget,
  clampHandoffBytes,
  formatHandoffContent,
  isObj,
  relPath,
  str,
  trimUtf8End,
  trimUtf8Middle,
  utf8Bytes,
} from './budget.ts';
import {
  DEFAULT_HANDOFF_BYTES,
  MAX_COMPLETED_OUTPUT_BYTES,
  MAX_FAILED_OUTPUT_BYTES,
  MAX_KEY_COMMANDS,
  MAX_MODIFIED_FILES,
  MAX_STORED_TURNS,
  MAX_TOOL_DETAIL_BYTES,
  type BuildSeedOptions,
  type HandoffClarification,
  type HandoffCommandResult,
  type HandoffLineageEntry,
  type HandoffSeed,
  type HandoffSegment,
  type HandoffToolAction,
  type HandoffTurn,
  type OmittedTurnRef,
} from './types.ts';

function extractTextFromUpdate(upd: Record<string, unknown>): string {
  const c = upd.content;
  if (isObj(c) && c.type === 'text') return str(c.text);
  return str(upd.text);
}

function extractLocations(raw: unknown, cwd?: string): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const loc of raw) {
    if (!isObj(loc)) continue;
    const p = relPath(str(loc.path), cwd);
    if (p && !out.includes(p)) out.push(p);
  }
  return out;
}

function extractCommand(rawInput: Record<string, unknown>): string {
  const c = rawInput.command ?? rawInput.cmd;
  if (typeof c === 'string') return c;
  if (Array.isArray(c) && c.every((a) => typeof a === 'string')) {
    const argv = c as string[];
    if (argv.length === 3 && /(?:^|\/)(?:ba|z|da|k)?sh$/.test(argv[0]!) && /^-l?c$/.test(argv[1]!)) return argv[2]!;
    return argv.join(' ');
  }
  return '';
}

function extractExitCode(upd: Record<string, unknown>): number | undefined {
  if (isObj(upd._meta)) {
    for (const val of Object.values(upd._meta)) {
      if (isObj(val) && typeof val.exitCode === 'number' && Number.isFinite(val.exitCode)) {
        return Math.trunc(val.exitCode);
      }
    }
  }
  if (isObj(upd.rawOutput) && typeof upd.rawOutput.exitCode === 'number' && Number.isFinite(upd.rawOutput.exitCode)) {
    return Math.trunc(upd.rawOutput.exitCode);
  }
  return undefined;
}

function summarizeToolDetail(upd: Record<string, unknown>, cwd?: string): string {
  if (isObj(upd.rawInput)) {
    const cmd = extractCommand(upd.rawInput);
    if (cmd) return trimUtf8End(cmd.replace(/\s+/g, ' ').trim(), MAX_TOOL_DETAIL_BYTES);
    const p = relPath(str(upd.rawInput.file_path) || str(upd.rawInput.path) || str(upd.rawInput.filePath), cwd);
    if (p) return p;
    const query = str(upd.rawInput.pattern) || str(upd.rawInput.query) || str(upd.rawInput.url) || str(upd.rawInput.uri);
    if (query) return trimUtf8End(query.replace(/\s+/g, ' ').trim(), MAX_TOOL_DETAIL_BYTES);
  }
  if (Array.isArray(upd.content)) {
    for (const c of upd.content) {
      if (!isObj(c) || c.type !== 'diff') continue;
      if (str(c.path)) return `diff ${relPath(str(c.path), cwd)}`;
      if (Array.isArray(c.changes)) {
        const paths = c.changes.map((x) => (isObj(x) ? relPath(str(x.path), cwd) : '')).filter(Boolean);
        if (paths.length) return `diff ${paths.slice(0, 3).join(', ')}`;
      }
    }
  }
  return '';
}

function extractDiffPaths(upd: Record<string, unknown>, cwd?: string): string[] {
  const out: string[] = [];
  if (!Array.isArray(upd.content)) return out;
  for (const c of upd.content) {
    if (!isObj(c) || c.type !== 'diff') continue;
    const single = relPath(str(c.path), cwd);
    if (single && !out.includes(single)) out.push(single);
    if (Array.isArray(c.changes)) {
      for (const ch of c.changes) {
        if (!isObj(ch)) continue;
        const p = relPath(str(ch.path), cwd);
        if (p && !out.includes(p)) out.push(p);
      }
    }
  }
  return out;
}

function cleanCommandOutput(raw: string, maxBytes: number): string {
  // Collapse carriage-return redraw lines and excess blank lines while preserving line breaks.
  const normalized = raw
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!normalized) return '';
  return trimUtf8Middle(normalized, maxBytes);
}

/** Extracts command/tool output text for failed tools (any kind) and completed
 * execute commands (key command results). Never extracts raw read-file dumps. */
function extractToolOutput(upd: Record<string, unknown>, kind: string, status: string): string {
  const failed = status === 'failed';
  const isExec = kind === 'execute';
  if (!failed && !(isExec && status === 'completed')) return '';
  const cap = failed ? MAX_FAILED_OUTPUT_BYTES : MAX_COMPLETED_OUTPUT_BYTES;
  const pieces: string[] = [];
  if (isObj(upd.rawOutput)) {
    const err = str(upd.rawOutput.error).trim();
    const stderr = str(upd.rawOutput.stderr).trim();
    const stdout = str(upd.rawOutput.stdout).trim();
    const output = str(upd.rawOutput.output).trim();
    const msg = str(upd.rawOutput.message).trim();
    if (err) pieces.push(err);
    if (stderr && stderr !== err) pieces.push(stderr);
    if (stdout) pieces.push(stdout);
    if (output && !pieces.includes(output)) pieces.push(output);
    if (msg && !pieces.includes(msg)) pieces.push(msg);
  } else if (typeof upd.rawOutput === 'string' && upd.rawOutput.trim()) {
    pieces.push(upd.rawOutput.trim());
  }
  if (pieces.length === 0 && Array.isArray(upd.content)) {
    for (const c of upd.content) {
      if (isObj(c) && c.type === 'content' && isObj(c.content) && c.content.type === 'text') {
        const t = str(c.content.text).trim();
        if (t) pieces.push(t);
      }
    }
  }
  if (pieces.length === 0) return '';
  return cleanCommandOutput(pieces.join('\n'), cap);
}

interface RawTool {
  id: string;
  title: string;
  kind: string;
  status: string;
  locations: string[];
  detail: string;
  exitCode?: number;
  output: string;
}

export function summarizeOmittedTurn(t: HandoffTurn): OmittedTurnRef {
  const raw = t.userText || t.assistantText || t.notices[0] || '';
  const firstLine = raw.split('\n').find((l) => l.trim() !== '') ?? '';
  const summary = trimUtf8End(firstLine.replace(/\s+/g, ' ').trim(), 100);
  const touched: string[] = [];
  for (const tool of t.tools) {
    for (const loc of tool.locations) {
      if (loc && !touched.includes(loc) && touched.length < 4) touched.push(loc);
    }
    if (tool.kind === 'execute' && tool.detail && touched.length < 4) {
      const cmd = trimUtf8End(tool.detail, 40);
      if (!touched.includes(cmd)) touched.push(cmd);
    }
  }
  return {
    index: t.index,
    chatId: t.chatId,
    agentKind: t.agentKind,
    seqStart: t.seqStart,
    seqEnd: t.seqEnd,
    summary,
    touched,
  };
}

export function commandResultsOfTurn(t: HandoffTurn): HandoffCommandResult[] {
  const out: HandoffCommandResult[] = [];
  for (const tool of t.tools) {
    const failed = tool.status === 'failed';
    const execWithOut = tool.kind === 'execute' && tool.status === 'completed' && !!tool.output;
    if (!failed && !execWithOut) continue;
    const label = tool.detail || tool.title || tool.kind || 'command';
    out.push({
      turnIndex: t.index,
      chatId: t.chatId,
      agentKind: t.agentKind,
      command: label,
      status: tool.status,
      ...(tool.exitCode !== undefined ? { exitCode: tool.exitCode } : {}),
      output: tool.output || (failed ? 'command failed' : ''),
    });
  }
  return out;
}

function estimateStoredTurnsBytes(turns: readonly HandoffTurn[]): number {
  let n = 0;
  for (const t of turns) n += utf8Bytes(t.userText) + utf8Bytes(t.assistantText) + 512;
  return n;
}

/** Extracts structured turns and workspace state from one or more chronological
 * lineage segments, stripping private agent reasoning, permissions, subagent
 * internals, live deltas, and binary image payloads. */
export function buildHandoffSeed(segments: readonly HandoffSegment[], opts: BuildSeedOptions = {}): HandoffSeed {
  const maxBytes = clampHandoffBytes(opts.maxBytes);
  const maxTokens = bytesToTokenBudget(maxBytes);
  const cwd = opts.cwd ?? segments.at(-1)?.cwd;

  const lineage: HandoffLineageEntry[] = [];
  const allTurns: HandoffTurn[] = [];
  const preOmitted: OmittedTurnRef[] = [];
  const preCommandResults: HandoffCommandResult[] = [];
  const modifiedFiles: string[] = [];
  let latestPlan: string[] = [];
  let originalRequest: HandoffSeed['originalRequest'];

  const recordModified = (p: string) => {
    const clean = relPath(p, cwd);
    if (!clean || modifiedFiles.includes(clean) || modifiedFiles.length >= MAX_MODIFIED_FILES) return;
    modifiedFiles.push(clean);
  };

  let turnIndex = 0;

  if (opts.fallbackSeed) {
    const fb = opts.fallbackSeed;
    for (const l of fb.lineage) lineage.push({ ...l });
    if (fb.originalRequest) originalRequest = { ...fb.originalRequest };
    for (const ref of fb.preOmitted) preOmitted.push({ ...ref, touched: [...ref.touched] });
    for (const cmd of fb.preCommandResults) preCommandResults.push({ ...cmd });
    for (const f of fb.modifiedFiles) recordModified(f);
    if (fb.latestPlan.length > 0) latestPlan = [...fb.latestPlan];
    for (const t of fb.turns) {
      allTurns.push({
        ...t,
        clarifications: t.clarifications.map((q) => ({ ...q, answers: [...q.answers] })),
        tools: t.tools.map((x) => ({ ...x, locations: [...x.locations] })),
        notices: [...t.notices],
      });
      if (t.index > turnIndex) turnIndex = t.index;
    }
    if (fb.totalTurns > turnIndex) turnIndex = fb.totalTurns;
  }

  for (const seg of segments) {
    if (!lineage.some((l) => l.chatId === seg.chatId)) {
      lineage.push({
        chatId: seg.chatId,
        kind: seg.kind,
        ...(seg.upToSeq !== undefined ? { upToSeq: seg.upToSeq } : {}),
      });
    }
    const segCwd = seg.cwd ?? cwd;
    const openQuestions = new Map<string, chat.Question[]>();
    const queuedWaiting = new Map<string, unknown[]>();

    let cur: {
      seqStart: number;
      seqEnd: number;
      at?: string;
      userText: string;
      clarifications: HandoffClarification[];
      assistantChunks: string[];
      tools: Map<string, RawTool>;
      notices: string[];
    } | null = null;

    const ensureCur = (seq: number, at?: string) => {
      if (!cur) {
        cur = {
          seqStart: seq,
          seqEnd: seq,
          ...(at ? { at } : {}),
          userText: '',
          clarifications: [],
          assistantChunks: [],
          tools: new Map(),
          notices: [],
        };
      } else {
        if (seq > 0) cur.seqEnd = Math.max(cur.seqEnd, seq);
      }
      return cur;
    };

    const flushCur = () => {
      if (!cur) return;
      const prose = cur.assistantChunks.join('').trim();
      const tools: HandoffToolAction[] = [];
      for (const t of cur.tools.values()) {
        tools.push({
          title: t.title,
          kind: t.kind,
          status: t.status,
          locations: t.locations,
          detail: t.detail,
          ...(t.exitCode !== undefined ? { exitCode: t.exitCode } : {}),
          ...(t.output ? { output: t.output } : {}),
        });
      }
      const hasAny = cur.userText !== '' || prose !== '' || tools.length > 0 || cur.clarifications.length > 0 || cur.notices.length > 0;
      if (hasAny) {
        turnIndex++;
        const turn: HandoffTurn = {
          index: turnIndex,
          chatId: seg.chatId,
          agentKind: seg.kind,
          seqStart: cur.seqStart,
          seqEnd: cur.seqEnd,
          ...(cur.at ? { at: cur.at } : {}),
          userText: cur.userText,
          clarifications: cur.clarifications,
          assistantText: prose,
          tools,
          notices: cur.notices,
        };
        if (!originalRequest && turn.userText) {
          originalRequest = {
            turnIndex: turn.index,
            chatId: turn.chatId,
            agentKind: turn.agentKind,
            seq: turn.seqStart,
            text: turn.userText,
          };
        }
        allTurns.push(turn);
      }
      cur = null;
    };

    for (const ev of seg.events) {
      if (ev.live) continue;
      const seq = ev.seq ?? 0;
      switch (ev.t) {
        case chat.EventType.User: {
          flushCur();
          const text = formatHandoffContent(ev.content, segCwd, 'handoff');
          if (text) {
            cur = {
              seqStart: seq,
              seqEnd: seq,
              ...(ev.at ? { at: ev.at } : {}),
              userText: text,
              clarifications: [],
              assistantChunks: [],
              tools: new Map(),
              notices: [],
            };
          }
          break;
        }
        case chat.EventType.Queued: {
          if (ev.state === chat.QueuedState.Waiting) {
            if (ev.message && Array.isArray(ev.content)) queuedWaiting.set(ev.message, ev.content);
          } else if (ev.state === chat.QueuedState.Cancelled) {
            if (ev.message) queuedWaiting.delete(ev.message);
          } else if (ev.state === chat.QueuedState.Taken) {
            flushCur();
            const content = Array.isArray(ev.content) ? ev.content : ev.message ? queuedWaiting.get(ev.message) : undefined;
            if (ev.message) queuedWaiting.delete(ev.message);
            const text = formatHandoffContent(content, segCwd, 'handoff');
            if (text) {
              cur = {
                seqStart: seq,
                seqEnd: seq,
                ...(ev.at ? { at: ev.at } : {}),
                userText: text,
                clarifications: [],
                assistantChunks: [],
                tools: new Map(),
                notices: [],
              };
            }
          }
          break;
        }
        case chat.EventType.Update: {
          // Strip subagent internal events (ev.parent) and private reasoning (agent_thought_chunk).
          if (ev.parent) break;
          const upd = ev.update;
          if (!isObj(upd)) break;
          const kind = str(upd.sessionUpdate);
          if (kind === 'agent_message_chunk') {
            const t = extractTextFromUpdate(upd);
            if (t) ensureCur(seq, ev.at).assistantChunks.push(t);
          } else if (kind === 'tool_call' || kind === 'tool_call_update') {
            const id = str(upd.toolCallId) || str(ev.item);
            if (!id) break;
            const c = ensureCur(seq, ev.at);
            const prev: RawTool = c.tools.get(id) ?? {
              id,
              title: '',
              kind: '',
              status: '',
              locations: [],
              detail: '',
              output: '',
            };
            const title = str(upd.title) || prev.title;
            const tk = str(upd.kind) || prev.kind;
            const status = str(upd.status) || prev.status;
            const locs = [...prev.locations];
            for (const p of extractLocations(upd.locations, segCwd)) if (!locs.includes(p)) locs.push(p);
            for (const p of extractDiffPaths(upd, segCwd)) {
              if (!locs.includes(p)) locs.push(p);
              recordModified(p);
            }
            if (tk === 'edit' || tk === 'delete' || tk === 'move') {
              for (const p of locs) recordModified(p);
              if (isObj(upd.rawInput)) {
                const p = str(upd.rawInput.file_path) || str(upd.rawInput.path) || str(upd.rawInput.filePath);
                if (p) recordModified(p);
              }
            }
            const detail = summarizeToolDetail(upd, segCwd) || prev.detail;
            const exitCode = extractExitCode(upd) ?? prev.exitCode;
            const output = extractToolOutput(upd, tk, status) || prev.output;
            c.tools.set(id, {
              id,
              title,
              kind: tk,
              status,
              locations: locs,
              detail,
              ...(exitCode !== undefined ? { exitCode } : {}),
              output,
            });
          } else if (kind === 'plan' && Array.isArray(upd.entries)) {
            const lines: string[] = [];
            for (const entry of upd.entries) {
              if (!isObj(entry)) continue;
              const c = str(entry.content).trim();
              if (!c) continue;
              const st = str(entry.status);
              const mark = st === 'completed' ? '[x]' : st === 'in_progress' ? '[-]' : '[ ]';
              lines.push(`- ${mark} ${c}`);
            }
            if (lines.length > 0) latestPlan = lines;
          }
          break;
        }
        case chat.EventType.Question: {
          if (ev.id && Array.isArray(ev.questions)) openQuestions.set(ev.id, ev.questions);
          break;
        }
        case chat.EventType.QuestionDone: {
          if (ev.id && ev.answers && Object.keys(ev.answers).length > 0) {
            const qs = openQuestions.get(ev.id) ?? [];
            const c = ensureCur(seq, ev.at);
            for (const [qid, vals] of Object.entries(ev.answers)) {
              const q = qs.find((x) => x.id === qid);
              const prompt = q?.question || q?.header || qid;
              c.clarifications.push({ question: prompt, answers: [...vals] });
            }
          }
          if (ev.id) openQuestions.delete(ev.id);
          break;
        }
        case chat.EventType.Notice: {
          const method = str(ev.method);
          const params = isObj(ev.params) ? ev.params : undefined;
          if (method.endsWith('/compacted')) {
            ensureCur(seq, ev.at).notices.push('Context was compacted earlier in this session.');
          } else if (method.endsWith('/error') && params && str(params.message)) {
            ensureCur(seq, ev.at).notices.push(`Error: ${trimUtf8End(str(params.message).replace(/\s+/g, ' ').trim(), 320)}`);
          }
          break;
        }
        case chat.EventType.Turn: {
          if (ev.state === chat.TurnState.End) {
            if (cur && seq > 0) cur.seqEnd = Math.max(cur.seqEnd, seq);
            flushCur();
          } else if (ev.state === chat.TurnState.Error) {
            const msg = ev.error?.message ? trimUtf8End(ev.error.message.replace(/\s+/g, ' ').trim(), 320) : '';
            if (msg) ensureCur(seq, ev.at).notices.push(`Turn failed: ${msg}`);
            if (cur && seq > 0) cur.seqEnd = Math.max(cur.seqEnd, seq);
            flushCur();
          }
          break;
        }
      }
    }
    flushCur();
  }

  // Bound the stored seed cleanly for huge multi-hundred-turn histories while
  // keeping full fidelity for normal sessions and retaining all tail turns up
  // to 2x maxBytes so prompt-time dynamic selection stays accurate.
  const storeBytesLimit = Math.max(maxBytes * 2, 128 << 10);
  let keptTurns = allTurns;
  if (allTurns.length > MAX_STORED_TURNS || estimateStoredTurnsBytes(allTurns) > storeBytesLimit) {
    const tail: HandoffTurn[] = [];
    let bytesUsed = 0;
    let firstKeptIdx = allTurns.length;
    for (let i = allTurns.length - 1; i >= 0 && tail.length < MAX_STORED_TURNS; i--) {
      const t = allTurns[i]!;
      const cost = utf8Bytes(t.userText) + utf8Bytes(t.assistantText) + 512;
      if (tail.length > 0 && bytesUsed + cost > storeBytesLimit) break;
      tail.push(t);
      bytesUsed += cost;
      firstKeptIdx = i;
    }
    tail.reverse();
    for (let i = 0; i < firstKeptIdx; i++) {
      const omitted = allTurns[i]!;
      preOmitted.push(summarizeOmittedTurn(omitted));
      for (const cmd of commandResultsOfTurn(omitted)) preCommandResults.push(cmd);
    }
    keptTurns = tail;
  }

  // Cap stored original request to a generous ceiling (32 KiB) so SQLite row stays bounded.
  if (originalRequest && utf8Bytes(originalRequest.text) > 32 << 10) {
    originalRequest = { ...originalRequest, text: trimUtf8Middle(originalRequest.text, 32 << 10) };
  }
  const trimmedPreCommands = preCommandResults.slice(-MAX_KEY_COMMANDS * 2);

  return {
    version: 1,
    ...(opts.title ? { title: opts.title } : {}),
    ...(cwd ? { cwd } : {}),
    ...(opts.targetKind ? { targetKind: opts.targetKind } : {}),
    maxBytes,
    maxTokens,
    lineage,
    totalTurns: turnIndex,
    ...(originalRequest ? { originalRequest } : {}),
    preOmitted,
    turns: keptTurns,
    preCommandResults: trimmedPreCommands,
    modifiedFiles,
    latestPlan,
  };
}

/** Parses a stored `seed:<id>` value (either structured HandoffSeed v1 or a
 * legacy plain Markdown string from an earlier build). */
export function parseHandoffSeed(raw: unknown): HandoffSeed | undefined {
  if (typeof raw === 'string') {
    if (!raw.trim()) return undefined;
    return {
      version: 1,
      maxBytes: DEFAULT_HANDOFF_BYTES,
      maxTokens: bytesToTokenBudget(DEFAULT_HANDOFF_BYTES),
      lineage: [],
      totalTurns: 0,
      preOmitted: [],
      turns: [],
      preCommandResults: [],
      modifiedFiles: [],
      latestPlan: [],
      legacyMarkdown: raw,
    };
  }
  if (!isObj(raw) || raw.version !== 1 || !Array.isArray(raw.turns)) return undefined;
  return raw as unknown as HandoffSeed;
}
