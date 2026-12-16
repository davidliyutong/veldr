// @state mobile-permissions | Chat channel, machine, chat and request | newer options, completion or channel close | read the active permission again | evict old choices and completion markers together | Chat host permission events
// @state-input mobile-sync | New channels start without the prior session's choices
// The permission a chat waits on, as the attention inbox shows it and its
// quick approval answers it: read from the chat's events (a `permission`
// event that no `permission_done` of its id followed), never from a replay of
// the whole chat.
import { OPTION_ALLOW_SESSION } from '@workspace/conversation/model';
import type { PendingApprovalHint, PermissionOptionHint } from './workspaces.ts';

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** A tool call's title and the gist of what it does (its command, path or query). */
export function summarizeToolCall(raw: unknown): { title: string; detail: string } {
  if (!isObj(raw)) return { title: 'Tool action', detail: '' };
  const title = str(raw.title).trim() || str(raw.kind).trim() || 'Tool action';
  const parts: string[] = [];
  if (isObj(raw.rawInput)) {
    const ri = raw.rawInput;
    const cmd = str(ri.command || ri.cmd || ri.CommandLine).trim();
    const filePath = str(ri.file_path || ri.path || ri.Path || ri.target_file || ri.TargetFile).trim();
    const query = str(ri.pattern || ri.query || ri.url).trim();
    if (cmd) parts.push(cmd);
    else if (filePath) parts.push(filePath);
    else if (query) parts.push(query);
  }
  if (parts.length === 0 && Array.isArray(raw.locations)) {
    const paths = raw.locations
      .filter((loc): loc is Record<string, unknown> => isObj(loc) && typeof loc.path === 'string' && loc.path !== '')
      .slice(0, 3)
      .map((loc) => (typeof loc.line === 'number' ? `${String(loc.path)}:${loc.line}` : String(loc.path)));
    if (paths.length > 0) parts.push(paths.join(', '));
  }
  if (parts.length === 0 && typeof raw.rawInput === 'string' && raw.rawInput.trim()) parts.push(raw.rawInput.trim().slice(0, 240));
  return { title, detail: parts.join('\n').slice(0, 400) };
}

/** A permission's line in a list: its tool call's title, then the first
 * line of what it does unless the title already says it (agents title a
 * call "Write train.py" or with its command). */
export function approvalLine(hint: Pick<PendingApprovalHint, 'title' | 'detail'>): string {
  const what = hint.detail.split('\n')[0]!.trim();
  return [hint.title, what && !hint.title.includes(what) ? what : ''].filter(Boolean).join(' · ');
}

function permissionOptions(ev: Record<string, unknown>) {
  const options: PermissionOptionHint[] = [];
  if (Array.isArray(ev.options)) {
    for (const o of ev.options) {
      if (!isObj(o) || typeof o.optionId !== 'string' || !o.optionId || typeof o.kind !== 'string') continue;
      options.push({ optionId: o.optionId, kind: o.kind, ...(typeof o.name === 'string' && o.name ? { name: o.name } : {}) });
    }
  }
  return options;
}

/** The hint of a `permission` event; null for any other event. */
export function permissionHintOf(ev: unknown): PendingApprovalHint | null {
  if (!isObj(ev) || ev.t !== 'permission' || typeof ev.id !== 'string' || !ev.id) return null;
  const options = permissionOptions(ev);
  const summary = summarizeToolCall(ev.toolCall);
  return {
    approvalId: ev.id,
    ...(typeof ev.seq === 'number' && Number.isSafeInteger(ev.seq) && ev.seq > 0 ? { seq: ev.seq } : {}),
    title: summary.title,
    detail: summary.detail,
    options,
  };
}

const choices = {
  approve: ['allow_once', 'allow_session', 'allow_always'],
  deny: ['reject_once', 'reject_always'],
} as const;
type Decision = keyof typeof choices;
type ChoiceKind = (typeof choices)[Decision][number];

/** Native agents encode session permission as a specific allow_always option. */
export function choiceKind(option: PermissionOptionHint): ChoiceKind | undefined {
  if (option.kind === 'allow_always' && option.optionId === OPTION_ALLOW_SESSION) return 'allow_session';
  for (const kind of [...choices.approve, ...choices.deny]) if (kind === option.kind) return kind;
  return undefined;
}

export function optionDecisions(options: readonly PermissionOptionHint[]) {
  const decisions = new Map<string, Decision | undefined>();
  for (const option of options) {
    if (!option?.optionId) continue;
    const kind = choiceKind(option);
    const decision = kind && !decisions.has(option.optionId) ? (choices.approve.some((k) => k === kind) ? 'approve' : 'deny') : undefined;
    decisions.set(option.optionId, decision);
  }
  return decisions;
}

export function optionDecision(options: readonly PermissionOptionHint[], id: string) {
  return optionDecisions(options).get(id);
}

/** Prefer the narrowest scope. Never substitute another id for an explicit choice. */
export function preferredOption(options: readonly PermissionOptionHint[], decision: Decision): string | undefined {
  for (const kind of choices[decision]) {
    const o = options.find((o) => choiceKind(o) === kind);
    if (o) return optionDecision(options, o.optionId) === decision ? o.optionId : undefined;
  }
  return undefined;
}

export function quickOption(hint: PendingApprovalHint | undefined, decision: Decision): string | undefined {
  return preferredOption(hint?.options ?? [], decision);
}

// Keep completion markers as well as open choices. A command-only
// subscription has no replay, unlike a view which may have seen a newer
// version or a completion. Count options too, not just requests.
const optionBudget = 1024;
export class PermissionHistory<T> {
  private readonly entries = new Map<string, { machine: string; chat: string; seq: number; value: T | null; cost: number }>();
  private weight = 0;
  constructor(
    private readonly project: (ev: Record<string, unknown>) => T,
    private readonly size: (value: T) => number = () => 0,
  ) {}
  private remove(key: string) {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.weight -= entry.cost;
    this.entries.delete(key);
  }
  forgetMachine(machine: string) {
    for (const [key, entry] of this.entries) if (entry.machine === machine) this.remove(key);
  }
  clear() {
    this.entries.clear();
    this.weight = 0;
  }
  get(machine: string, chat: string, id: string) {
    return this.entries.get(JSON.stringify([machine, chat, id]))?.value;
  }
  observe(machine: string, chat: string, ev: Record<string, unknown>) {
    if (ev.t === 'reset') {
      for (const [key, entry] of this.entries) if (entry.machine === machine && entry.chat === chat) this.remove(key);
      return true;
    }
    if ((ev.t !== 'permission' && ev.t !== 'permission_done') || typeof ev.id !== 'string' || !ev.id) return false;
    const key = JSON.stringify([machine, chat, ev.id]);
    const seq = typeof ev.seq === 'number' && Number.isSafeInteger(ev.seq) && ev.seq > 0 ? ev.seq : 0;
    const previous = this.entries.get(key);
    if (previous && previous.seq > 0 && previous.seq >= seq) return false;
    const value = ev.t === 'permission_done' ? null : this.project(ev);
    const cost = 1 + (value === null ? 0 : this.size(value));
    this.remove(key);
    this.entries.set(key, { machine, chat, seq, value, cost });
    this.weight += cost;
    while (this.weight > optionBudget) this.remove(this.entries.keys().next().value!);
    return true;
  }
}

export class ChannelPermissions extends PermissionHistory<readonly PermissionOptionHint[]> {
  constructor() {
    super(
      (ev) =>
        Array.isArray(ev.options) && ev.options.length < optionBudget
          ? permissionOptions(ev).map(({ optionId, kind }) => ({ optionId, kind }))
          : [],
      (options) => options.length,
    );
  }
}
