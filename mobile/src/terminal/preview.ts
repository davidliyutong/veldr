// The coding agent's preview on a terminal's page (docs/features/35-agent-native-view.md,
// 53-mobile-pwa.md#the-agents-preview): the web UI's terminal preview
// (web/src/components/terminalPreview, its curtain over the terminal) on the
// phone's answers to what it asks of its client (its host.ts):
//
//   - the terminal's record is the one the phone follows (state/mobileStore.ts:
//     the machine of the page shown is followed, its agent events carry the
//     session); the phone is never view-only;
//   - the preview is on where the hub tells the agent's session in the record
//     (a session, or a status: ambiguous, declined): the hub tells one only
//     while its agents plugin is on, a setting the phone cannot read;
//   - the curtain starts full (the conversation, and the bar that types into
//     the terminal) where there is something to read or choose (a session, a
//     session to choose), else folded (cli: the terminal); split only where
//     there is room for it (the phone on its side, a tablet); the forms are
//     switched in the page's bar, not the curtain's header, and the folded
//     curtain has no pull pill over the terminal's first row; a form that
//     shows the terminal does not open the soft keyboard (a tap on the
//     terminal does); the curtain folds while the agent waits in the terminal
//     and goes back once it no longer does;
//   - a session the hub finds while the page shows the terminal and the user
//     types into it (or its keyboard is open) does not take the screen: the
//     curtain is held folded, and the bar's switch tells the preview is
//     there (holdPreview).
//
// The routes it reads and writes (agents/tail, candidates, choose) are the
// phone's operations, set with the curtain (ui/TerminalPreview.tsx). A light
// module: the page's bar reads the form here before the preview's chunk loads.
import { useSyncExternalStore } from 'react';
import registry from '../../../spec/generated/registry.json';
import { useCurtainForm, pickCurtainForm, type CurtainForm } from '../../../web/src/components/terminalPreview/form.ts';
import { setTerminalPreviewHost } from '../../../web/src/components/terminalPreview/host.ts';
import { CurtainMode, useTerminalPreviewState } from '../../../web/src/components/terminalPreview/state.ts';
import type { TerminalRecord } from '../../../web/src/term/protocol.ts';
import { terminalDirectory, type HubTerminalRecord } from '../model/workspaces.ts';
import { observesOnly, useMobileStore } from '../state/mobileStore.ts';

export { CurtainMode, pickCurtainForm, type CurtainForm };

/** The agent kinds whose transcript the preview reads (the registry's rows
 * with a transcript, backend/shared/agents/kinds.ts). */
const TRANSCRIPT_KINDS: ReadonlySet<string> = new Set(
  ((registry as { agents?: Array<{ id?: string; transcript?: string }> }).agents ?? [])
    .filter((a) => typeof a.id === 'string' && typeof a.transcript === 'string' && a.transcript)
    .map((a) => a.id as string),
);

/** Whether the hub tells the record's agent session (a session, or why there
 * is none it can name): it does only while its agents plugin is on. */
export function tellsSession(rec: { readonly [key: string]: unknown } | undefined): boolean {
  return !!rec && ((typeof rec.agent_session === 'string' && rec.agent_session !== '') || typeof rec.agent_session_status === 'string');
}

/** Whether a terminal has the agent's preview: it runs, its agent's
 * transcript is one the preview reads, and the hub tells its session. */
export function hasPreview(rec: HubTerminalRecord | undefined): boolean {
  return !!rec && rec.state === 'live' && typeof rec.agent === 'string' && TRANSCRIPT_KINDS.has(rec.agent) && tellsSession(rec);
}

/** Whether there is room for a split: the phone on its side, or a tablet. */
function roomForSplit(): boolean {
  if (typeof window === 'undefined') return false;
  const scr = window.screen as Screen | undefined;
  if (scr && Math.min(scr.width, scr.height) >= 600) return true;
  const type = scr?.orientation?.type;
  if (typeof type === 'string') return type.startsWith('landscape');
  return typeof window.matchMedia === 'function' && window.matchMedia('(orientation: landscape)').matches;
}

function onTurn(fn: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const orientation = (window.screen as Screen | undefined)?.orientation;
  const mq = typeof window.matchMedia === 'function' ? window.matchMedia('(orientation: landscape)') : undefined;
  orientation?.addEventListener?.('change', fn);
  mq?.addEventListener?.('change', fn);
  return () => {
    orientation?.removeEventListener?.('change', fn);
    mq?.removeEventListener?.('change', fn);
  };
}

const PORTRAIT: readonly CurtainMode[] = [CurtainMode.Cli, CurtainMode.Fullscreen];
const ALL: readonly CurtainMode[] = [CurtainMode.Cli, CurtainMode.Split, CurtainMode.Fullscreen];

/** The forms offered now; a hook. */
function useModes(): readonly CurtainMode[] {
  return useSyncExternalStore(onTurn, () => (roomForSplit() ? ALL : PORTRAIT));
}

const asRecord = (rec: HubTerminalRecord | undefined) => rec as unknown as TerminalRecord | undefined;

setTerminalPreviewHost({
  useRecord: (m, terminal) => asRecord(useMobileStore((s) => s.terminalRecords[m]?.[terminal])),
  record: (m, terminal) => asRecord(useMobileStore.getState().terminalRecords[m]?.[terminal]),
  // The Hub's own level: the curtain is not of one machine.
  useViewOnly: () => useMobileStore((s) => observesOnly(s.levels, '')),
  viewOnly: () => observesOnly(useMobileStore.getState().levels, ''),
  useEnabled: (rec) => tellsSession(rec as { readonly [key: string]: unknown } | undefined),
  useMinimap: () => false,
  useHome: (m) => useMobileStore((s) => s.machines.find((x) => x.id === m)?.info?.home),
  directory: (m, terminal) => {
    const rec = useMobileStore.getState().terminalRecords[m]?.[terminal];
    return rec ? terminalDirectory(rec) || undefined : undefined;
  },
  defaultMode: (rec) =>
    rec?.agent_session_status === 'declined' || !tellsSession(rec as { readonly [key: string]: unknown } | undefined)
      ? CurtainMode.Cli
      : CurtainMode.Fullscreen,
  useModes,
  headerModes: false,
  focusTerminal: false,
  blockedFold: 'return',
  pullPill: false,
});

/** The form of the preview of terminal on machine m; a hook. */
export function usePreviewForm(m: string, terminal: string): CurtainForm {
  const rec = useMobileStore((s) => s.terminalRecords[m]?.[terminal]);
  return useCurtainForm(m, terminal, asRecord(rec));
}

/** Holds the preview of terminal on machine m folded until the user opens
 * it in the bar (on), or ends that (a page left). */
export function holdPreview(m: string, terminal: string, on: boolean): void {
  useTerminalPreviewState.getState().hold(m, terminal, on);
}

/** Folds the preview of terminal on machine m while its agent waits: the
 * page entered with the agent waiting shows the terminal from its first
 * paint (the curtain, a chunk of its own, unfolds it once it goes on). */
export function foldPreview(m: string, terminal: string): void {
  useTerminalPreviewState.getState().fold(m, terminal, true);
}
