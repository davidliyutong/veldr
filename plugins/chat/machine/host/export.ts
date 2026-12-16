// Markdown is a bounded view of the same conversation used for handoff.
// Raw JSON preserves the original journal representation.
import type * as chat from '../../../../backend/shared/proto/chatproto/index.ts';
import { clampHandoffBytes, isObj, str, trimUtf8End } from './handoff/budget.ts';
import { mergeTool, transcript } from './handoff/transcript.ts';
import { MAX_MODIFIED_FILES } from './handoff/types.ts';

/** Maximum serialized byte size for raw JSON exports (12 MiB, safely under MAX_LINE). */
export const MAX_EXPORT_JSON_BYTES = 12 << 20;

const MAX_ERROR_SUMMARY = 640;
const MAX_ISSUES = 12;

type ToolSummary = ReturnType<typeof mergeTool> & { error: string };

interface TurnEntry {
  kind: 'user' | 'assistant' | 'qa' | 'notice';
  text: string;
}

function extractToolError(upd: Record<string, unknown>): string {
  const status = str(upd.status);
  if (status !== 'failed') return '';
  if (isObj(upd.rawOutput)) {
    const msg = str(upd.rawOutput.error) || str(upd.rawOutput.stderr) || str(upd.rawOutput.message) || str(upd.rawOutput.output);
    if (msg) return trimUtf8End(msg.replace(/\s+/g, ' ').trim(), MAX_ERROR_SUMMARY);
  } else if (typeof upd.rawOutput === 'string' && upd.rawOutput.trim()) {
    return trimUtf8End(upd.rawOutput.replace(/\s+/g, ' ').trim(), MAX_ERROR_SUMMARY);
  }
  if (Array.isArray(upd.content)) {
    for (const c of upd.content) {
      if (isObj(c) && c.type === 'content' && isObj(c.content) && c.content.type === 'text') {
        const t = str(c.content.text).trim();
        if (t) return trimUtf8End(t.replace(/\s+/g, ' '), MAX_ERROR_SUMMARY);
      }
    }
  }
  return '';
}

export interface ExportOptions {
  title?: string;
  kind?: string;
  cwd?: string;
  maxBytes?: number;
}

/** Formats stored chat events into a structured, size-bounded Markdown export.
 * Preserves short conversations intact (no per-turn chopping when total fits),
 * and on long conversations preserves workspace file changes, recent issues,
 * the original user request, recent turns, and the latest plan. */
export function exportMarkdown(events: readonly chat.Event[], opts: ExportOptions = {}): string {
  const maxBytes = clampHandoffBytes(opts.maxBytes);
  const turns: TurnEntry[] = [];
  let assistantChunks: string[] = [];
  let assistantTools = new Map<string, ToolSummary>();
  let latestPlan: string[] = [];
  const modifiedFiles: string[] = [];
  const issues: string[] = [];
  const target = { mode: 'export' } as const;

  const recordModified = (path: string) => {
    if (!path || modifiedFiles.includes(path) || modifiedFiles.length >= MAX_MODIFIED_FILES) return;
    modifiedFiles.push(path);
  };
  const recordIssue = (msg: string) => {
    const clean = trimUtf8End(msg.replace(/\s+/g, ' ').trim(), MAX_ERROR_SUMMARY);
    if (!clean) return;
    if (issues.at(-1) === clean) return;
    issues.push(clean);
    if (issues.length > MAX_ISSUES) issues.shift();
  };

  const flushAssistant = () => {
    const bodyParts: string[] = [];
    const prose = assistantChunks.join('').trim();
    if (prose) bodyParts.push(prose);
    if (assistantTools.size > 0) {
      const lines: string[] = [];
      for (const t of assistantTools.values()) {
        const loc = t.locations.length ? ` (${t.locations.slice(0, 4).join(', ')})` : '';
        const det = t.detail && !loc.includes(t.detail) ? `: \`${t.detail}\`` : '';
        const status = t.status ? ` [${t.status}]` : '';
        const err = t.error ? ` — ${t.error}` : '';
        lines.push(`- ${t.title || t.kind || 'tool'}${loc}${det}${status}${err}`);
        if (t.status === 'failed') {
          const label = t.title || t.kind || 'tool';
          recordIssue(`${label}${loc}${t.error ? `: ${t.error}` : ' failed'}`);
        }
      }
      bodyParts.push('**Tools & files:**\n' + lines.join('\n'));
    }
    if (bodyParts.length > 0) {
      turns.push({ kind: 'assistant', text: bodyParts.join('\n\n') });
    }
    assistantChunks = [];
    assistantTools = new Map();
  };

  for (const [, entry] of transcript(events, target)) {
    switch (entry.type) {
      case 'user':
        flushAssistant();
        if (entry.text) turns.push({ kind: 'user', text: entry.text });
        break;
      case 'assistant':
        assistantChunks.push(entry.text);
        break;
      case 'tool': {
        const previous = assistantTools.get(entry.id);
        const tool = mergeTool(previous, entry.update, target, recordModified);
        const error = extractToolError(entry.update) || previous?.error || '';
        assistantTools.set(entry.id, { ...tool, error });
        break;
      }
      case 'plan':
        latestPlan = entry.lines;
        break;
      case 'answers': {
        flushAssistant();
        const lines = entry.items.map(({ question, answers }) => `- **Q:** ${question}\n  **A:** ${answers.join(', ')}`);
        turns.push({ kind: 'qa', text: lines.join('\n') });
        break;
      }
      case 'compacted':
        flushAssistant();
        turns.push({ kind: 'notice', text: '_[Context compacted earlier in session]_' });
        break;
      case 'error':
        recordIssue(entry.message);
        break;
      case 'end':
        flushAssistant();
        if (entry.error) {
          const msg = trimUtf8End(entry.error, MAX_ERROR_SUMMARY);
          recordIssue(`Turn error: ${msg}`);
          turns.push({ kind: 'notice', text: `_[Turn failed: ${msg}]_` });
        }
        break;
    }
  }
  flushAssistant();

  const headerLines = ['# Conversation Handoff'];
  if (opts.title) headerLines.push(`- **Title:** ${opts.title}`);
  if (opts.kind) headerLines.push(`- **Previous agent:** ${opts.kind}`);
  if (opts.cwd) headerLines.push(`- **Working directory:** ${opts.cwd}`);
  const header = headerLines.join('\n');

  const filesCap = Math.min(4096, Math.floor(maxBytes / 8));
  const filesSection =
    modifiedFiles.length > 0 ? trimUtf8End(`\n\n## Files Modified\n\n${modifiedFiles.map((f) => `- \`${f}\``).join('\n')}`, filesCap) : '';

  const issuesCap = Math.min(2048, Math.floor(maxBytes / 10));
  const issuesSection =
    issues.length > 0 ? trimUtf8End(`\n\n## Recent Issues\n\n${issues.map((i) => `- ${i}`).join('\n')}`, issuesCap) : '';

  const planCap = Math.min(8192, Math.floor(maxBytes / 4));
  const planSection = latestPlan.length > 0 ? trimUtf8End(`\n\n## Latest Plan\n\n${latestPlan.join('\n')}`, planCap) : '';
  const omittedNote = '\n\n_[Earlier turns omitted to fit context budget]_\n';

  if (turns.length === 0) {
    return trimUtf8End(header + filesSection + issuesSection + planSection, maxBytes);
  }

  const formatted = turns.map((t) => {
    if (t.kind === 'notice') return t.text;
    const label = t.kind === 'user' ? '### User' : t.kind === 'qa' ? '### Clarifications' : '### Assistant';
    return `${label}\n\n${t.text}`;
  });

  const auxSections = filesSection + issuesSection;
  const fullDoc = `${header}${auxSections}\n\n## Transcript\n\n${formatted.join('\n\n')}${planSection}`;
  if (Buffer.byteLength(fullDoc, 'utf8') <= maxBytes) {
    return fullDoc;
  }

  const fixedBytes = Buffer.byteLength(header + auxSections + planSection + '\n\n## Transcript\n\n', 'utf8');
  const rawAvail = maxBytes - fixedBytes - Buffer.byteLength(omittedNote, 'utf8');
  if (rawAvail <= 0) {
    return trimUtf8End(header + auxSections + planSection, maxBytes);
  }
  const budget = rawAvail;

  // Reserve space for Original Request when budget >= 4 KiB so a large final turn
  // never crowds it out.
  let goalSection = '';
  let goalBytes = 0;
  const firstUserIdx = turns.findIndex((t) => t.kind === 'user');
  if (maxBytes >= 4096 && firstUserIdx >= 0 && budget > 512) {
    const goalCap = Math.min(8192, Math.max(512, Math.floor(maxBytes / 6)));
    const cand = trimUtf8End(`\n\n## Original Request\n\n${turns[firstUserIdx]!.text}`, goalCap);
    const cb = Buffer.byteLength(cand, 'utf8');
    if (cb < budget - 256) {
      goalSection = cand;
      goalBytes = cb;
    }
  }
  const tailBudget = Math.max(0, budget - goalBytes);

  // Keep the most recent turns that fit the byte budget.
  const kept: string[] = [];
  let used = 0;
  let truncated = false;
  let firstKeptIndex = formatted.length;
  for (let i = formatted.length - 1; i >= 0; i--) {
    const chunk = formatted[i]!;
    const cost = Buffer.byteLength(chunk, 'utf8') + (kept.length > 0 ? 2 : 0);
    if (kept.length > 0 && used + cost > tailBudget) {
      truncated = true;
      break;
    }
    if (cost > tailBudget) {
      kept.push(trimUtf8End(chunk, tailBudget));
      firstKeptIndex = i;
      truncated = i > 0;
      break;
    }
    kept.push(chunk);
    used += cost;
    firstKeptIndex = i;
  }
  kept.reverse();

  if (!truncated || firstUserIdx >= firstKeptIndex) {
    goalSection = '';
  }

  const body = (truncated ? omittedNote + '\n' : '\n\n') + kept.join('\n\n');
  return trimUtf8End(`${header}${goalSection}${auxSections}\n\n## Transcript${body}${planSection}`, maxBytes);
}

export interface ExportJsonOptions {
  chat: chat.Chat;
  upToSeq?: number;
  exportedAt: string;
  maxBytes?: number;
}

/** Produces a lossless structured JSON export of a chat and its stored events,
 * keeping the serialized payload safely under MAX_EXPORT_JSON_BYTES so it
 * always fits a single chatproto Response line. */
export function exportJson(events: readonly chat.Event[], opts: ExportJsonOptions): chat.ChatExport {
  const c = opts.chat;
  const maxBytes = Math.max(64 << 10, Math.min(MAX_EXPORT_JSON_BYTES, opts.maxBytes ?? MAX_EXPORT_JSON_BYTES));
  const meta: chat.ChatExport['chat'] = {
    id: c.id,
    kind: c.kind,
    title: c.title,
    cwd: c.cwd,
    sessionId: c.sessionId,
    state: c.state,
    created: c.created,
    updated: c.updated,
    seq: c.seq,
    ...(c.agentVersion ? { agentVersion: c.agentVersion } : {}),
    ...(c.closed ? { closed: c.closed } : {}),
    ...(c.archived ? { archived: c.archived } : {}),
    ...(c.usage ? { usage: c.usage } : {}),
  };
  const base: chat.ChatExport = {
    version: 1,
    exportedAt: opts.exportedAt,
    chat: meta,
    ...(opts.upToSeq !== undefined ? { upToSeq: opts.upToSeq } : {}),
    events: [],
  };
  const stored = events.filter((ev) => !ev.live);
  const overhead = Buffer.byteLength(JSON.stringify({ ...base, truncated: true, omittedEvents: stored.length }), 'utf8');
  const budget = Math.max(0, maxBytes - overhead);

  const kept: chat.Event[] = [];
  let used = 0;
  for (let i = stored.length - 1; i >= 0; i--) {
    const ev = stored[i]!;
    const cost = Buffer.byteLength(JSON.stringify(ev), 'utf8') + (kept.length > 0 ? 1 : 0);
    if (used + cost > budget) break;
    kept.push(ev);
    used += cost;
  }
  kept.reverse();
  const omitted = stored.length - kept.length;
  return {
    ...base,
    ...(omitted > 0 ? { truncated: true, omittedEvents: omitted } : {}),
    events: kept,
  };
}

/** Prepends a conversation handoff digest to a user's first prompt blocks. */
export function wrapSeedPrompt(seedContext: string, content: readonly unknown[]): unknown[] {
  const prefix = {
    type: 'text',
    text: `<handoff_context>\n${seedContext}\n</handoff_context>\n\nContinue from the handoff context above to answer the user's message below:`,
  };
  return [prefix, ...content];
}
