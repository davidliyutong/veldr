import { commandWindow } from '@workspace/ui/window';
// The places dictation writes to, of every kind: chat composers
// (conversation/aiHooks.ts), terminals (terminal/aiHooks.ts) and editors
// (editorDictation.ts), each registered by what shows it. The target of a
// dictation started without one is the place the keyboard is in, else the
// one that had it last; where its HUD goes follows from the target (above
// a composer, at the bottom of a terminal's pane, at an editor's cursor).
import { composerRegistration, useConversationAiHooks } from '@workspace/session-views/conversation/aiHooks';
import { terminalRegistration, useTerminalAiHooks } from '@host/terminalHooks';
import { shownRect, workspaceRect, type FloatSpot } from '@host/float';
import { useEditorDictationTargets } from './editorDictation';

export type DictationTargetKind = 'chat' | 'terminal' | 'editor';

export interface DictationTargetInfo {
  kind: DictationTargetKind;
  id: string;
  label: string;
}

interface Candidate extends DictationTargetInfo {
  el: HTMLElement | null;
  focusedAt: number;
}

/** The targets dictation may write to now, chats first, then terminals,
 * then editors (an editor once it has had the keyboard). */
export function dictationCandidates(): Candidate[] {
  const out: Candidate[] = [];
  for (const c of Object.values(useConversationAiHooks.getState().composers)) {
    if (!c.viewOnly) out.push({ kind: 'chat', id: c.id, label: c.label, el: c.el, focusedAt: c.focusedAt });
  }
  for (const tm of Object.values(useTerminalAiHooks.getState().targets)) {
    out.push({ kind: 'terminal', id: tm.id, label: tm.label, el: tm.el, focusedAt: tm.focusedAt });
  }
  const active = typeof commandWindow()?.document === 'undefined' ? null : commandWindow()?.document.activeElement;
  for (const e of Object.values(useEditorDictationTargets.getState().targets)) {
    if (e.readOnly()) continue;
    const focused = !!active && !!e.el?.contains(active);
    if (e.focusedAt > 0 || focused) out.push({ kind: 'editor', id: e.id, label: e.label, el: e.el, focusedAt: e.focusedAt });
  }
  return out;
}

const info = (c: Candidate): DictationTargetInfo => ({ kind: c.kind, id: c.id, label: c.label });

/** The target the keyboard is in (an editor's is a hidden field inside
 * its element), else the one that had it last (on a tie the first kind,
 * within a kind the one registered last). */
export function resolveActiveDictationTarget(): DictationTargetInfo | undefined {
  const candidates = dictationCandidates();
  const active = typeof commandWindow()?.document === 'undefined' ? null : commandWindow()?.document.activeElement;
  if (active && active !== commandWindow()?.document.body) {
    const focused = candidates.find((c) => c.el && (c.el === active || c.el.contains(active)));
    if (focused) return info(focused);
  }
  let best: Candidate | undefined;
  for (const c of candidates) {
    if (!best || c.focusedAt > best.focusedAt || (c.kind === best.kind && c.focusedAt === best.focusedAt)) best = c;
  }
  return best && info(best);
}

export function targetRegistration(target: Pick<DictationTargetInfo, 'kind' | 'id'>) {
  if (target.kind === 'chat') return composerRegistration(target.id);
  if (target.kind === 'terminal') return terminalRegistration(target.id);
  return useEditorDictationTargets.getState().targets[target.id]?.registration;
}

export function watchTarget(target: DictationTargetInfo, changed: () => void) {
  if (target.kind === 'chat') return useConversationAiHooks.subscribe(changed);
  if (target.kind === 'terminal') return useTerminalAiHooks.subscribe(changed);
  return useEditorDictationTargets.subscribe(changed);
}

/** Gives the keyboard to target (where a dictation's text went, once its
 * HUD closes); false when it is gone. */
export function focusDictationTarget(previous: { target: DictationTargetInfo; registration: symbol } | undefined): boolean {
  if (!previous || targetRegistration(previous.target) !== previous.registration) return false;
  const { target } = previous;
  const found =
    target.kind === 'chat'
      ? useConversationAiHooks.getState().composers[target.id]
      : target.kind === 'terminal'
        ? useTerminalAiHooks.getState().targets[target.id]
        : useEditorDictationTargets.getState().targets[target.id];
  if (!found) return false;
  found.focus();
  return true;
}

/** Where floats go without a target: the bottom of the workspace. */
export function workspaceSpot(align: FloatSpot['align'] = 'center'): FloatSpot {
  return { rect: workspaceRect(), side: 'inside-bottom', align };
}

/** Where the HUD of a dictation into target goes: above a composer, at
 * the bottom of a terminal's pane, below an editor's cursor; the bottom of
 * the workspace when it is not shown. */
export function dictationTargetSpot(target: { kind: DictationTargetKind; id: string } | undefined): FloatSpot {
  if (target?.kind === 'chat') {
    const el = useConversationAiHooks.getState().composers[target.id]?.el;
    const rect = shownRect(el?.closest('.conv-composer') ?? el);
    if (rect) return { rect, side: 'above', align: 'center' };
  } else if (target?.kind === 'terminal') {
    const el = useTerminalAiHooks.getState().targets[target.id]?.el;
    const rect = shownRect(el?.closest('.term-host') ?? el);
    if (rect) return { rect, side: 'inside-bottom', align: 'center' };
  } else if (target?.kind === 'editor') {
    const rect = useEditorDictationTargets.getState().targets[target.id]?.cursorRect();
    if (rect) return { rect, side: 'below', align: 'start' };
  }
  return workspaceSpot('center');
}

/** Tells of the target's moves the window's events miss (an editor's
 * scrolling); undefined for other kinds. */
export function dictationTargetWatch(target: { kind: DictationTargetKind; id: string } | undefined) {
  if (target?.kind !== 'editor') return undefined;
  return (changed: () => void) => useEditorDictationTargets.getState().targets[target.id]?.watch(changed) ?? (() => {});
}
