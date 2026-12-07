// The permission a chat waits on, as the attention inbox shows it and its
// quick approval answers it: read from the chat's events (a `permission`
// event that no `permission_done` of its id followed), never from a replay of
// the whole chat.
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

/** The hint of a `permission` event; null for any other event. */
export function permissionHintOf(ev: unknown): PendingApprovalHint | null {
  if (!isObj(ev) || ev.t !== 'permission' || typeof ev.id !== 'string' || !ev.id) return null;
  const options: PermissionOptionHint[] = [];
  if (Array.isArray(ev.options)) {
    for (const o of ev.options) {
      if (!isObj(o) || typeof o.optionId !== 'string' || !o.optionId || typeof o.kind !== 'string') continue;
      options.push({ optionId: o.optionId, kind: o.kind, ...(typeof o.name === 'string' && o.name ? { name: o.name } : {}) });
    }
  }
  const summary = summarizeToolCall(ev.toolCall);
  return { approvalId: ev.id, title: summary.title, detail: summary.detail, options };
}

/** The permission the events leave waiting (the last one asked and not
 * answered), or null. */
export function pendingPermission(events: readonly unknown[]): PendingApprovalHint | null {
  const open = new Map<string, PendingApprovalHint>();
  for (const ev of events) {
    const hint = permissionHintOf(ev);
    if (hint) {
      open.delete(hint.approvalId);
      open.set(hint.approvalId, hint);
    } else if (isObj(ev) && ev.t === 'permission_done' && typeof ev.id === 'string') {
      open.delete(ev.id);
    }
  }
  return [...open.values()].at(-1) ?? null;
}

/** The option a quick answer takes: allow once (else for the session, else
 * always), or reject once (else always); undefined when the permission
 * offers none of them. */
export function quickOption(hint: PendingApprovalHint | undefined, decision: 'approve' | 'deny'): string | undefined {
  const kinds = decision === 'approve' ? ['allow_once', 'allow_session', 'allow_always'] : ['reject_once', 'reject_always'];
  for (const k of kinds) {
    const o = hint?.options?.find((x) => x.kind === k);
    if (o) return o.optionId;
  }
  return undefined;
}
