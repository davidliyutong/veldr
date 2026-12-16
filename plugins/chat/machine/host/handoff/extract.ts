// Transcript extraction and seed construction for cross-agent session handoff:
// builds structured turns and workspace state from persisted journal events,
// stripping private agent reasoning, permissions, subagent internals, live
// deltas, and binary image payloads.
import { mergeTool, transcript } from './transcript.ts';
import { bytesToTokenBudget, clampHandoffBytes, isObj, relPath, str, trimUtf8End, trimUtf8Middle, utf8Bytes } from './budget.ts';
import {
  DEFAULT_HANDOFF_BYTES,
  MAX_COMPLETED_OUTPUT_BYTES,
  MAX_FAILED_OUTPUT_BYTES,
  MAX_KEY_COMMANDS,
  MAX_MODIFIED_FILES,
  MAX_STORED_TURNS,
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
    const target = { mode: 'handoff', cwd: segCwd } as const;

    let cur: {
      seqStart: number;
      seqEnd: number;
      at?: string;
      userText: string;
      clarifications: HandoffClarification[];
      assistantChunks: string[];
      tools: Map<string, HandoffToolAction>;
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

    const flushCur = (endSeq = 0) => {
      if (!cur) return;
      if (endSeq > 0) cur.seqEnd = Math.max(cur.seqEnd, endSeq);
      const prose = cur.assistantChunks.join('').trim();
      const tools = [...cur.tools.values()];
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

    for (const [ev, entry] of transcript(seg.events, target)) {
      const seq = ev.seq ?? 0;
      switch (entry.type) {
        case 'user':
          flushCur();
          if (entry.text) ensureCur(seq, ev.at).userText = entry.text;
          break;
        case 'assistant':
          ensureCur(seq, ev.at).assistantChunks.push(entry.text);
          break;
        case 'tool': {
          const tools = ensureCur(seq, ev.at).tools;
          const previous = tools.get(entry.id);
          const tool = mergeTool(previous, entry.update, target, recordModified);
          const exitCode = extractExitCode(entry.update) ?? previous?.exitCode;
          const output = extractToolOutput(entry.update, tool.kind, tool.status) || previous?.output;
          tools.set(entry.id, { ...tool, ...(exitCode !== undefined ? { exitCode } : {}), ...(output ? { output } : {}) });
          break;
        }
        case 'plan':
          latestPlan = entry.lines;
          break;
        case 'answers':
          ensureCur(seq, ev.at).clarifications.push(...entry.items);
          break;
        case 'compacted':
          ensureCur(seq, ev.at).notices.push('Context was compacted earlier in this session.');
          break;
        case 'error':
          ensureCur(seq, ev.at).notices.push(`Error: ${trimUtf8End(entry.message.replace(/\s+/g, ' ').trim(), 320)}`);
          break;
        case 'end':
          if (entry.error) {
            const message = trimUtf8End(entry.error.replace(/\s+/g, ' ').trim(), 320);
            if (message) ensureCur(seq, ev.at).notices.push(`Turn failed: ${message}`);
          }
          flushCur(seq);
          break;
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
