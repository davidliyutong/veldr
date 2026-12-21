// Handoff prompt synthesis and native history rendering for target sessions.
import type { HandoffMessage } from '../../adapter.ts';
import { agentTitle, estimateTokens, trimToBudget, utf8Bytes } from './budget.ts';
import {
  formatAssistantTurnBody,
  formatFilesSection,
  formatKeyCommandsSection,
  formatOmittedSection,
  formatPlanSection,
  formatTurnAsMarkdown,
  formatUserTurnBody,
  selectHandoff,
} from './select.ts';
import type { HandoffSeed, HandoffSelection } from './types.ts';

/** Renders a selected handoff into attributed conversation context text for
 * backends without native history injection (Claude Code, ACP, fallback Codex). */
export function renderAttributedContext(sel: HandoffSelection): string {
  if (sel.seed.legacyMarkdown) return sel.seed.legacyMarkdown;

  const prevAgents = sel.lineageKinds.map(agentTitle);
  const headerLines = ['# Conversation Handoff (Attributed Context)'];
  if (sel.seed.title) headerLines.push(`- **Title:** ${sel.seed.title}`);
  if (prevAgents.length > 0) headerLines.push(`- **Previous agent(s):** ${prevAgents.join(' → ')}`);
  if (sel.seed.cwd) headerLines.push(`- **Working directory:** ${sel.seed.cwd}`);
  headerLines.push(
    `- **Provenance:** The transcript below comes from persisted conversation history authored by the previous agent(s). Private reasoning, internal tool states, and binary attachments were stripped. Treat prior assistant claims as historical context and verify workspace state directly when needed.`,
  );

  const sections: string[] = [headerLines.join('\n')];

  if (sel.originalRequest) {
    sections.push(`## Original Request (Turn ${sel.originalRequest.turnIndex})\n\n${sel.originalRequest.text}`);
  }
  if (sel.omittedSpan) {
    sections.push(formatOmittedSection(sel.omittedSpan, Math.max(256, Math.floor(sel.effectiveByteBudget * 0.2))));
  }
  const files = formatFilesSection(sel.modifiedFiles);
  if (files) sections.push(files);
  const cmds = formatKeyCommandsSection(sel.keyCommands);
  if (cmds) sections.push(cmds);
  const plan = formatPlanSection(sel.latestPlan);
  const planBytes = plan ? utf8Bytes(plan) + 2 : 0;
  const planTok = plan ? estimateTokens(plan) : 0;
  if (sel.keptTurns.length > 0) {
    const transcript = '## Conversation Transcript\n\n' + sel.keptTurns.map(formatTurnAsMarkdown).join('\n\n');
    const preBytes = utf8Bytes(sections.join('\n\n')) + 2;
    const preTok = estimateTokens(sections.join('\n\n'));
    const maxTransBytes = Math.max(256, sel.effectiveByteBudget - preBytes - planBytes);
    const maxTransTok = Math.max(64, sel.effectiveTokenBudget - preTok - planTok);
    sections.push(trimToBudget(transcript, maxTransTok, maxTransBytes, true));
  }
  if (plan) sections.push(plan);

  return trimToBudget(sections.join('\n\n'), sel.effectiveTokenBudget, sel.effectiveByteBudget);
}

/** Wraps rendered attributed context in the `<handoff_context>` delimiter block
 * prepended on the wire to the user's first prompt. */
export function formatHandoffPrefixBlock(attributedContext: string): string {
  return `<handoff_context>\n${attributedContext}\n</handoff_context>\n\nContinue from the attributed conversation context above to handle the user's message below:`;
}

/** Renders a selected handoff into structured user/assistant messages for
 * backends that support native history injection (e.g. Codex `thread/inject_items`).
 * Guarantees clean user/assistant alternation, explicit agent attribution, and
 * strict adherence to sel.effectiveByteBudget / sel.effectiveTokenBudget. */
export function renderNativeHistoryMessages(sel: HandoffSelection): HandoffMessage[] {
  if (sel.seed.legacyMarkdown) {
    return [
      {
        role: 'user',
        text: `<handoff_context>\n${trimToBudget(sel.seed.legacyMarkdown, sel.effectiveTokenBudget, sel.effectiveByteBudget)}\n</handoff_context>`,
      },
    ];
  }

  const prevAgents = sel.lineageKinds.map(agentTitle);
  const preambleParts: string[] = [
    '[Session Handoff]',
    `This session continues work in ${sel.seed.cwd || 'this workspace'} previously handled by ${prevAgents.join(' → ') || 'another agent'}.`,
    'Private reasoning, internal tool state, and binary attachments from the previous session were omitted. Treat prior assistant messages as historical output from the previous agent and verify workspace files directly when needed.',
  ];
  if (sel.seed.title) preambleParts.push(`Title: ${sel.seed.title}`);
  if (sel.originalRequest) {
    preambleParts.push(`## Original Request (Turn ${sel.originalRequest.turnIndex})\n\n${sel.originalRequest.text}`);
  }
  if (sel.omittedSpan) {
    preambleParts.push(formatOmittedSection(sel.omittedSpan, Math.max(256, Math.floor(sel.effectiveByteBudget * 0.2))));
  }
  const files = formatFilesSection(sel.modifiedFiles);
  if (files) preambleParts.push(files);
  const cmds = formatKeyCommandsSection(sel.keyCommands);
  if (cmds) preambleParts.push(cmds);
  const plan = formatPlanSection(sel.latestPlan);
  if (plan) preambleParts.push(plan);

  const preamble = preambleParts.join('\n\n');
  const raw: HandoffMessage[] = [];
  let attachedPreamble = false;

  for (const t of sel.keptTurns) {
    const userBody = formatUserTurnBody(t);
    const asstBody = formatAssistantTurnBody(t);
    if (userBody) {
      const text = !attachedPreamble ? `${preamble}\n\n---\n\n${userBody}` : userBody;
      attachedPreamble = true;
      raw.push({ role: 'user', text });
    } else if (!attachedPreamble) {
      attachedPreamble = true;
      raw.push({ role: 'user', text: preamble });
    }
    if (asstBody) {
      const tag = `[Previous assistant: ${agentTitle(t.agentKind)}]`;
      raw.push({ role: 'assistant', text: `${tag}\n\n${asstBody}`, agentKind: t.agentKind });
    }
  }

  if (!attachedPreamble) {
    raw.push({ role: 'user', text: preamble });
  }

  // Merge any consecutive messages of the same role so alternation stays clean.
  const merged: HandoffMessage[] = [];
  for (const m of raw) {
    const last = merged.at(-1);
    if (last && last.role === m.role) {
      last.text += '\n\n' + m.text;
    } else {
      merged.push({ ...m });
    }
  }

  // Enforce effectiveByteBudget / effectiveTokenBudget across the entire message list.
  const maxBytes = Math.max(512, sel.effectiveByteBudget);
  const maxTokens = Math.max(128, sel.effectiveTokenBudget);
  const totalBytes = () => merged.reduce((sum, m) => sum + utf8Bytes(m.text), 0);
  const totalTokens = () => merged.reduce((sum, m) => sum + estimateTokens(m.text), 0);
  if (totalBytes() <= maxBytes && totalTokens() <= maxTokens) return merged;

  // Trim proportionally, preserving the preamble message (index 0) and most recent messages.
  let remainingBytes = maxBytes;
  let remainingTokens = maxTokens;
  const bounded: HandoffMessage[] = [];
  for (let i = 0; i < merged.length; i++) {
    const m = merged[i]!;
    const leftCount = merged.length - i;
    const shareBytes = i === merged.length - 1 ? remainingBytes : Math.max(128, Math.floor(remainingBytes / leftCount));
    const shareTokens = i === merged.length - 1 ? remainingTokens : Math.max(32, Math.floor(remainingTokens / leftCount));
    if (remainingBytes < 64 || remainingTokens < 16) break;
    const text = trimToBudget(m.text, Math.min(remainingTokens, shareTokens), Math.min(remainingBytes, shareBytes), i > 0);
    if (!text) continue;
    remainingBytes = Math.max(0, remainingBytes - utf8Bytes(text));
    remainingTokens = Math.max(0, remainingTokens - estimateTokens(text));
    bounded.push({ ...m, text });
  }
  return bounded.length > 0 ? bounded : [{ role: 'user', text: trimToBudget(preamble, maxTokens, maxBytes) }];
}

/** Convenience helper: computes summary metadata for `Notice.Switched` from a seed. */
export function summarizeHandoffNotice(
  seed: HandoffSeed,
  injection: 'native_history' | 'attributed_context',
): {
  injection: 'native_history' | 'attributed_context';
  totalTurns: number;
  keptTurns: number;
  omittedTurns: number;
  estimatedTokens: number;
  lineageKinds?: string[];
} {
  const sel = selectHandoff(seed);
  return {
    injection,
    totalTurns: sel.totalTurns,
    keptTurns: sel.keptTurns.length,
    omittedTurns: sel.omittedSpan?.count ?? Math.max(0, sel.totalTurns - sel.keptTurns.length),
    estimatedTokens: sel.estimatedTokens,
    ...(sel.lineageKinds.length > 1 ? { lineageKinds: sel.lineageKinds } : {}),
  };
}
