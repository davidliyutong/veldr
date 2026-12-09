// Budget-priority handoff selection and Markdown section formatting.
import { agentTitle, bytesToTokenBudget, clampHandoffBytes, estimateTokens, trimToBudget, trimUtf8End, utf8Bytes } from './budget.ts';
import { commandResultsOfTurn, summarizeOmittedTurn } from './extract.ts';
import {
  MAX_KEY_COMMANDS,
  MAX_OMITTED_INDEX_ITEMS,
  MIN_HANDOFF_BYTES,
  MIN_HISTORY_TOKENS,
  type HandoffCommandResult,
  type HandoffSeed,
  type HandoffSelection,
  type HandoffToolAction,
  type HandoffTurn,
  type OmittedSpan,
  type OmittedTurnRef,
  type SelectHandoffOptions,
} from './types.ts';

function formatToolLines(tools: readonly HandoffToolAction[]): string {
  if (tools.length === 0) return '';
  const lines: string[] = [];
  for (const t of tools) {
    const loc = t.locations.length ? ` (${t.locations.slice(0, 4).join(', ')})` : '';
    const det = t.detail && !loc.includes(t.detail) ? `: \`${t.detail}\`` : '';
    const exit = t.exitCode !== undefined ? ` exit=${t.exitCode}` : '';
    const status = t.status ? ` [${t.status}${exit}]` : exit ? ` [${exit.trim()}]` : '';
    lines.push(`- ${t.title || t.kind || 'tool'}${loc}${det}${status}`);
    if (t.output) {
      const indented = t.output
        .split('\n')
        .map((l) => `  > ${l}`)
        .join('\n');
      lines.push(indented);
    }
  }
  return '**Actions & command results:**\n' + lines.join('\n');
}

export function formatAssistantTurnBody(t: HandoffTurn): string {
  const parts: string[] = [];
  if (t.assistantText) parts.push(t.assistantText);
  const tools = formatToolLines(t.tools);
  if (tools) parts.push(tools);
  if (t.notices.length > 0) parts.push(t.notices.map((n) => `_[${n}]_`).join('\n'));
  return parts.join('\n\n');
}

export function formatUserTurnBody(t: HandoffTurn): string {
  const parts: string[] = [];
  if (t.userText) parts.push(t.userText);
  if (t.clarifications.length > 0) {
    const qa = t.clarifications.map((q) => `- **Q:** ${q.question}\n  **A:** ${q.answers.join(', ')}`).join('\n');
    parts.push(`**Clarifications:**\n${qa}`);
  }
  return parts.join('\n\n');
}

export function formatTurnAsMarkdown(t: HandoffTurn): string {
  const parts: string[] = [];
  const user = formatUserTurnBody(t);
  if (user) parts.push(`### User (Turn ${t.index})\n\n${user}`);
  const assistant = formatAssistantTurnBody(t);
  if (assistant) parts.push(`### Assistant · ${agentTitle(t.agentKind)} (Turn ${t.index})\n\n${assistant}`);
  return parts.join('\n\n');
}

function trimTurnToBudget(t: HandoffTurn, maxTokens: number, maxBytes: number): HandoffTurn {
  const user = formatUserTurnBody(t);
  const assistant = formatAssistantTurnBody(t);
  const userTok = estimateTokens(user);
  const asstTok = estimateTokens(assistant);
  const totalTok = Math.max(1, userTok + asstTok);
  if (totalTok <= maxTokens && utf8Bytes(user) + utf8Bytes(assistant) <= maxBytes) return t;
  const userShare = Math.min(0.45, Math.max(0.2, userTok / totalTok));
  const uMaxTok = Math.max(48, Math.floor(maxTokens * userShare));
  const uMaxBytes = Math.max(192, Math.floor(maxBytes * userShare));
  const aMaxTok = Math.max(64, maxTokens - uMaxTok);
  const aMaxBytes = Math.max(256, maxBytes - uMaxBytes);

  // Reserve a portion of assistant budget for tools/clarifications/notices and
  // cap their count so a tool-heavy turn cannot blow past maxTokens / maxBytes
  // and crowd out `## Latest Plan` at the end of rendered context.
  const maxToolCap = Math.min(t.tools.length, Math.max(2, Math.floor(aMaxBytes / 256)));
  const maxClarCap = Math.min(t.clarifications.length, Math.max(1, Math.floor(aMaxBytes / 512)));
  const maxNoticeCap = Math.min(t.notices.length, Math.max(1, Math.floor(aMaxBytes / 512)));
  const trimmedTools = t.tools.slice(-maxToolCap).map((tool) => ({
    ...tool,
    ...(tool.output ? { output: trimToBudget(tool.output, Math.min(120, Math.floor(aMaxTok / 3)), 480, true) } : {}),
  }));
  const trimmedClar = t.clarifications.slice(-maxClarCap);
  const trimmedNotices = t.notices.slice(-maxNoticeCap);

  let out: HandoffTurn = {
    ...t,
    userText: trimToBudget(t.userText, uMaxTok, uMaxBytes, true),
    assistantText: trimToBudget(t.assistantText, aMaxTok, aMaxBytes, true),
    tools: trimmedTools,
    clarifications: trimmedClar,
    notices: trimmedNotices,
  };

  // If tools/notices/clarifications still push assistant body past budget,
  // shrink tool list / text proportionally until the turn actually fits.
  while (
    (estimateTokens(formatUserTurnBody(out) + formatAssistantTurnBody(out)) > maxTokens ||
      utf8Bytes(formatUserTurnBody(out) + formatAssistantTurnBody(out)) > maxBytes) &&
    (out.tools.length > 0 || out.notices.length > 0 || out.clarifications.length > 0)
  ) {
    if (out.tools.length > 0) out = { ...out, tools: out.tools.slice(Math.ceil(out.tools.length / 2)) };
    else if (out.notices.length > 0) out = { ...out, notices: out.notices.slice(Math.ceil(out.notices.length / 2)) };
    else if (out.clarifications.length > 0)
      out = { ...out, clarifications: out.clarifications.slice(Math.ceil(out.clarifications.length / 2)) };
  }

  // Final guard on userText/assistantText if framing overhead still exceeds budget.
  const combinedBytes = utf8Bytes(formatUserTurnBody(out)) + utf8Bytes(formatAssistantTurnBody(out));
  if (combinedBytes > maxBytes) {
    const uHeadroom = Math.max(64, Math.floor(maxBytes * 0.35));
    const aHeadroom = Math.max(64, maxBytes - uHeadroom - 64);
    out = {
      ...out,
      userText: trimToBudget(out.userText, Math.max(16, Math.floor(maxTokens * 0.35)), uHeadroom, true),
      assistantText: trimToBudget(out.assistantText, Math.max(16, Math.floor(maxTokens * 0.55)), aHeadroom, true),
    };
  }
  return out;
}

function buildOmittedSpan(refs: readonly OmittedTurnRef[]): OmittedSpan | undefined {
  if (refs.length === 0) return undefined;
  const sorted = [...refs].sort((a, b) => a.index - b.index);
  const bySource = new Map<string, { chatId: string; agentKind: string; seqStart: number; seqEnd: number }>();
  for (const r of sorted) {
    const key = `${r.chatId}\n${r.agentKind}`;
    const prev = bySource.get(key);
    if (!prev) {
      bySource.set(key, { chatId: r.chatId, agentKind: r.agentKind, seqStart: r.seqStart, seqEnd: r.seqEnd });
    } else {
      prev.seqStart = prev.seqStart === 0 ? r.seqStart : Math.min(prev.seqStart, r.seqStart || prev.seqStart);
      prev.seqEnd = Math.max(prev.seqEnd, r.seqEnd);
    }
  }
  // Keep a representative sample of omitted turn refs (first few + most recent few).
  let sample = sorted;
  if (sorted.length > MAX_OMITTED_INDEX_ITEMS) {
    const head = Math.floor(MAX_OMITTED_INDEX_ITEMS / 2);
    const tail = MAX_OMITTED_INDEX_ITEMS - head;
    sample = [...sorted.slice(0, head), ...sorted.slice(sorted.length - tail)];
  }
  return {
    fromTurn: sorted[0]!.index,
    toTurn: sorted.at(-1)!.index,
    count: sorted.length,
    sources: [...bySource.values()],
    refs: sample,
  };
}

function pickKeyCommands(commands: readonly HandoffCommandResult[]): HandoffCommandResult[] {
  if (commands.length <= MAX_KEY_COMMANDS) return [...commands];
  // Prioritize failed commands first, then most recent completed commands.
  const failed = commands.filter((c) => c.status === 'failed').slice(-Math.ceil(MAX_KEY_COMMANDS * 0.6));
  const completed = commands.filter((c) => c.status !== 'failed').slice(-(MAX_KEY_COMMANDS - failed.length));
  return [...failed, ...completed].sort((a, b) => a.turnIndex - b.turnIndex);
}

export function formatOmittedSection(span: OmittedSpan, maxBytes?: number): string {
  const sourceLabels = span.sources.map((s) => {
    const seq = s.seqEnd > 0 ? ` seq ${s.seqStart || 1}–${s.seqEnd}` : '';
    return `${agentTitle(s.agentKind)} chat \`${s.chatId}\`${seq}`;
  });
  const lines = [
    `## Omitted History Reference`,
    '',
    `- **Omitted range:** Turns ${span.fromTurn}–${span.toTurn} (${span.count} ${span.count === 1 ? 'turn' : 'turns'} omitted to fit context budget)`,
    `- **Source record(s):** ${sourceLabels.join('; ')}`,
    `- **Recall guidance:** Earlier details were intentionally omitted; verify current state from workspace files or git history, or ask the user if earlier decisions need clarification.`,
  ];
  if (span.refs.length > 0) {
    lines.push('', '**Omitted turn index:**');
    for (const r of span.refs) {
      const scope = r.touched.length ? ` [${r.touched.join(', ')}]` : '';
      const sum = r.summary || '(no text summary)';
      const line = `- Turn ${r.index} (${agentTitle(r.agentKind)}): ${sum}${scope}`;
      if (maxBytes !== undefined && utf8Bytes(lines.join('\n') + '\n' + line) > maxBytes) break;
      lines.push(line);
    }
  }
  const out = lines.join('\n');
  return maxBytes !== undefined ? trimUtf8End(out, maxBytes) : out;
}

export function formatKeyCommandsSection(commands: readonly HandoffCommandResult[]): string {
  if (commands.length === 0) return '';
  const lines = ['## Key Command Results (from earlier turns)', ''];
  for (const c of commands) {
    const exit = c.exitCode !== undefined ? ` exit=${c.exitCode}` : '';
    lines.push(`- **Turn ${c.turnIndex}** (${agentTitle(c.agentKind)}) \`${c.command}\` [${c.status}${exit}]`);
    if (c.output) {
      lines.push(
        c.output
          .split('\n')
          .map((l) => `  > ${l}`)
          .join('\n'),
      );
    }
  }
  return lines.join('\n');
}

export function formatFilesSection(files: readonly string[]): string {
  if (files.length === 0) return '';
  return `## Files Modified\n\n${files.map((f) => `- \`${f}\``).join('\n')}`;
}

export function formatPlanSection(plan: readonly string[]): string {
  if (plan.length === 0) return '';
  return `## Latest Plan\n\n${plan.join('\n')}`;
}

/** Selects turns and supporting context from a HandoffSeed under a token & byte
 * budget, preserving short conversations intact and strictly prioritizing
 * original request, recent turns, key command results, and omission markers. */
export function selectHandoff(seed: HandoffSeed, opts: SelectHandoffOptions = {}): HandoffSelection {
  const maxBytes = clampHandoffBytes(opts.maxBytes ?? seed.maxBytes);
  const baseTokens = opts.maxTokens ?? seed.maxTokens ?? bytesToTokenBudget(maxBytes);
  const promptTokens = Math.max(0, Math.trunc(opts.promptTokens ?? 0));

  let effectiveTokens = baseTokens;
  if (opts.targetContextTokens && opts.targetContextTokens > 0) {
    const windowShare = Math.max(2048, Math.floor(opts.targetContextTokens * 0.35));
    effectiveTokens = Math.min(effectiveTokens, windowShare);
  }
  // Never truncate the latest prompt: shrink history budget instead when the
  // incoming prompt consumes part of the budget.
  if (promptTokens > 0) {
    if (opts.targetContextTokens && opts.targetContextTokens > 0) {
      const remainingWindow = Math.max(MIN_HISTORY_TOKENS, Math.floor(opts.targetContextTokens * 0.75) - promptTokens);
      effectiveTokens = Math.min(effectiveTokens, remainingWindow);
    } else {
      effectiveTokens = Math.max(MIN_HISTORY_TOKENS, effectiveTokens - promptTokens);
    }
  }
  // Keep byte cap proportional when promptTokens shrank effectiveTokens heavily.
  const effectiveBytes = Math.min(maxBytes, Math.max(MIN_HANDOFF_BYTES, effectiveTokens * 6));
  const lineageKinds = [...new Set(seed.lineage.map((l) => l.kind).filter(Boolean))];

  if (seed.legacyMarkdown) {
    const trimmed = trimToBudget(seed.legacyMarkdown, effectiveTokens, effectiveBytes);
    return {
      seed: { ...seed, legacyMarkdown: trimmed },
      truncated: trimmed !== seed.legacyMarkdown,
      totalTurns: 0,
      keptTurns: [],
      keyCommands: [],
      modifiedFiles: [],
      latestPlan: [],
      lineageKinds,
      effectiveTokenBudget: effectiveTokens,
      effectiveByteBudget: effectiveBytes,
      estimatedTokens: estimateTokens(trimmed),
    };
  }

  if (seed.turns.length === 0) {
    return {
      seed,
      truncated: false,
      totalTurns: seed.totalTurns,
      keptTurns: [],
      keyCommands: [],
      modifiedFiles: seed.modifiedFiles,
      latestPlan: seed.latestPlan,
      lineageKinds,
      effectiveTokenBudget: effectiveTokens,
      effectiveByteBudget: effectiveBytes,
      estimatedTokens: 0,
    };
  }

  const framingReserveTokens = 140;
  const framingReserveBytes = 640;
  const availTokens = Math.max(128, effectiveTokens - framingReserveTokens);
  const availBytes = Math.max(768, effectiveBytes - framingReserveBytes);

  // Fast path: short conversation with no pre-omitted turns -> keep 100% intact!
  if (seed.preOmitted.length === 0) {
    const filesText = formatFilesSection(seed.modifiedFiles);
    const planText = formatPlanSection(seed.latestPlan);
    const allFormatted = seed.turns.map(formatTurnAsMarkdown).join('\n\n');
    const fullText = [filesText, allFormatted, planText].filter(Boolean).join('\n\n');
    const fullTok = estimateTokens(fullText);
    const fullBytes = utf8Bytes(fullText);
    if (fullTok <= availTokens && fullBytes <= availBytes) {
      return {
        seed,
        truncated: false,
        totalTurns: seed.totalTurns,
        keptTurns: seed.turns,
        keyCommands: [],
        modifiedFiles: seed.modifiedFiles,
        latestPlan: seed.latestPlan,
        lineageKinds,
        effectiveTokenBudget: effectiveTokens,
        effectiveByteBudget: effectiveBytes,
        estimatedTokens: fullTok + framingReserveTokens,
      };
    }
  }

  // Long conversation: budget-priority allocation.
  // 1. Reserve auxiliary state sections (files, plan) with bounded proportional caps
  //    so they never starve recent turns and Latest Plan is never chopped off at the end.
  let usedTokens = 0;
  let usedBytes = 0;

  let keptFiles: string[] = [];
  if (seed.modifiedFiles.length > 0) {
    const capTok = Math.min(512, Math.floor(availTokens * 0.08));
    const capBytes = Math.min(2048, Math.floor(availBytes * 0.08));
    for (const f of seed.modifiedFiles) {
      const cand = [...keptFiles, f];
      const txt = formatFilesSection(cand);
      if (estimateTokens(txt) > capTok || utf8Bytes(txt) > capBytes) break;
      keptFiles = cand;
    }
    if (keptFiles.length > 0) {
      const txt = formatFilesSection(keptFiles);
      usedTokens += estimateTokens(txt);
      usedBytes += utf8Bytes(txt);
    }
  }

  let keptPlan: string[] = [];
  if (seed.latestPlan.length > 0) {
    const capTok = Math.min(1024, Math.floor(availTokens * 0.12));
    const capBytes = Math.min(4096, Math.floor(availBytes * 0.12));
    for (const line of seed.latestPlan) {
      const cand = [...keptPlan, line];
      const txt = formatPlanSection(cand);
      if (estimateTokens(txt) > capTok || utf8Bytes(txt) > capBytes) break;
      keptPlan = cand;
    }
    if (keptPlan.length > 0) {
      const txt = formatPlanSection(keptPlan);
      usedTokens += estimateTokens(txt);
      usedBytes += utf8Bytes(txt);
    }
  }

  // 2. Reserve Original Request (Turn 1) budget up front so a large final turn
  //    can never evict the initial goal.
  let originalRequest: HandoffSeed['originalRequest'];
  let origTok = 0;
  let origBytes = 0;
  if (seed.originalRequest?.text) {
    const capTok = Math.min(4096, Math.max(128, Math.floor(availTokens * 0.2)));
    const capBytes = Math.min(16384, Math.max(512, Math.floor(availBytes * 0.2)));
    const text = trimToBudget(seed.originalRequest.text, capTok, capBytes, true);
    if (text) {
      originalRequest = { ...seed.originalRequest, text };
      const sec = `## Original Request (Turn ${originalRequest.turnIndex})\n\n${text}`;
      origTok = estimateTokens(sec);
      origBytes = utf8Bytes(sec);
    }
  }

  // 3. Reserve space for omitted reference index + key command results from omitted turns.
  const omittedReserveTok = Math.min(768, Math.floor(availTokens * 0.12));
  const omittedReserveBytes = Math.min(3072, Math.floor(availBytes * 0.12));
  const cmdReserveTok = Math.min(1536, Math.floor(availTokens * 0.15));
  const cmdReserveBytes = Math.min(6144, Math.floor(availBytes * 0.15));

  const tailBudgetTok = Math.max(128, availTokens - usedTokens - origTok - omittedReserveTok - cmdReserveTok);
  const tailBudgetBytes = Math.max(512, availBytes - usedBytes - origBytes - omittedReserveBytes - cmdReserveBytes);

  // 4. Fill recent turns backwards from newest.
  const kept: HandoffTurn[] = [];
  let tailUsedTok = 0;
  let tailUsedBytes = 0;
  let firstKeptArrayIdx = seed.turns.length;

  for (let i = seed.turns.length - 1; i >= 0; i--) {
    const turn = seed.turns[i]!;
    const rendered = formatTurnAsMarkdown(turn);
    const tTok = estimateTokens(rendered);
    const tBytes = utf8Bytes(rendered);
    if (kept.length > 0 && (tailUsedTok + tTok > tailBudgetTok || tailUsedBytes + tBytes > tailBudgetBytes)) {
      break;
    }
    if (kept.length === 0 && (tTok > tailBudgetTok || tBytes > tailBudgetBytes)) {
      const trimmed = trimTurnToBudget(turn, tailBudgetTok, tailBudgetBytes);
      const trRendered = formatTurnAsMarkdown(trimmed);
      kept.push(trimmed);
      tailUsedTok += estimateTokens(trRendered);
      tailUsedBytes += utf8Bytes(trRendered);
      firstKeptArrayIdx = i;
      break;
    }
    kept.push(turn);
    tailUsedTok += tTok;
    tailUsedBytes += tBytes;
    firstKeptArrayIdx = i;
  }
  kept.reverse();

  // Check if Turn 1 is already present in kept turns; if so, avoid duplicating Original Request.
  const firstKeptTurnIndex = kept[0]?.index ?? Number.POSITIVE_INFINITY;
  const includesOriginal = originalRequest !== undefined && firstKeptTurnIndex <= originalRequest.turnIndex;
  if (includesOriginal) {
    originalRequest = undefined;
    origTok = 0;
    origBytes = 0;
  }

  // 5. Collect omitted turns & key command results strictly from omitted turns.
  const omittedRefs: OmittedTurnRef[] = [...seed.preOmitted];
  const omittedCommands: HandoffCommandResult[] = [...seed.preCommandResults];
  for (let i = 0; i < firstKeptArrayIdx; i++) {
    const ot = seed.turns[i]!;
    // Don't mark Turn 1 as omitted when Original Request was preserved above —
    // unless Turn 1 also had assistant replies/tools that were omitted.
    if (!originalRequest || ot.index !== originalRequest.turnIndex || ot.assistantText || ot.tools.length > 0) {
      omittedRefs.push(summarizeOmittedTurn(ot));
    }
    for (const cmd of commandResultsOfTurn(ot)) omittedCommands.push(cmd);
  }

  const truncated = omittedRefs.length > 0 || seed.preOmitted.length > 0 || firstKeptArrayIdx > 0;
  const omittedSpan = truncated ? buildOmittedSpan(omittedRefs) : undefined;

  // Fit omitted command results within actual remaining budget (cmdReserve + any unused tail headroom).
  const remainingTokAfterTail = Math.max(0, availTokens - usedTokens - origTok - tailUsedTok);
  const remainingBytesAfterTail = Math.max(0, availBytes - usedBytes - origBytes - tailUsedBytes);
  const spanCapBytes = Math.max(256, Math.min(omittedReserveBytes, remainingBytesAfterTail || omittedReserveBytes));
  const spanText = omittedSpan ? formatOmittedSection(omittedSpan, spanCapBytes) : '';
  const spanTok = spanText ? estimateTokens(spanText) : 0;
  const spanBytes = spanText ? utf8Bytes(spanText) : 0;

  let keyCommands: HandoffCommandResult[] = [];
  const cmdAvailTok = Math.min(cmdReserveTok, Math.max(0, remainingTokAfterTail - spanTok));
  const cmdAvailBytes = Math.min(cmdReserveBytes, Math.max(0, remainingBytesAfterTail - spanBytes));
  if (truncated && omittedCommands.length > 0 && cmdAvailTok >= 48 && cmdAvailBytes >= 192) {
    const candidates = pickKeyCommands(omittedCommands);
    for (const cmd of candidates) {
      const next = [...keyCommands, cmd];
      const txt = formatKeyCommandsSection(next);
      if (estimateTokens(txt) > cmdAvailTok || utf8Bytes(txt) > cmdAvailBytes) break;
      keyCommands = next;
    }
  }

  const cmdText = formatKeyCommandsSection(keyCommands);
  const totalEstTokens = framingReserveTokens + usedTokens + origTok + tailUsedTok + spanTok + (cmdText ? estimateTokens(cmdText) : 0);

  return {
    seed,
    truncated,
    totalTurns: seed.totalTurns,
    keptTurns: kept,
    ...(omittedSpan ? { omittedSpan } : {}),
    ...(originalRequest ? { originalRequest } : {}),
    keyCommands,
    modifiedFiles: keptFiles,
    latestPlan: keptPlan,
    lineageKinds,
    effectiveTokenBudget: effectiveTokens,
    effectiveByteBudget: effectiveBytes,
    estimatedTokens: totalEstTokens,
  };
}
