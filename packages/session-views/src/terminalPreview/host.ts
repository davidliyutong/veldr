// What the terminal preview (TerminalPreviewCurtain.tsx and its modules)
// asks of the client it runs in: the terminal's record as the client follows
// it (its agent, the agent's status and session), whether the page only
// views, whether the preview is on, the machine's routes it reads and writes
// (agents/tail, candidates, choose), and how the curtain behaves on its
// screen (its forms, the one it starts in, what it does when the agent waits
// in the terminal). The desktop app gives the answers of its stores and
// settings (desktopHosts.ts, set at its start); the Mobile PWA its own
// (mobile/src/ui/terminalPreview.tsx), with the routes over its operations.
// Nothing here imports a client's store: the module graph of the preview
// stays free of the desktop app's globals.
import type { TerminalRecord } from '@workspace/terminal/protocol';
import type { CandidatesAnswer } from './sessionChoice';
import type { CurtainMode } from './state';
import type { TailResponse } from './transcript';

/** What the curtain does when the agent starts waiting in the terminal
 * (blocked): it folds onto the terminal, and either stays folded (stay: the
 * desktop app, where the terminal is one key away) or goes back to the form
 * it had once the agent no longer waits (return: the phone, whose default is
 * the preview). */
export type BlockedFold = 'stay' | 'return';

export interface TerminalPreviewHost {
  /** The terminal's record as the client follows it; a hook, drawn again as
   * it changes. */
  useRecord(m: string, terminal: string): TerminalRecord | undefined;
  /** The same, read now (Send to Terminal's checks). */
  record(m: string, terminal: string): TerminalRecord | undefined;
  /** Whether the preview is on for the terminal: the agents plugin's
   * setting (the desktop app), or what the hub tells in the record (a
   * client that cannot read the setting: the hub reports a session only
   * while the plugin is on); a hook. */
  useEnabled(record: TerminalRecord | undefined): boolean;
  /** Whether the transcript shows its minimap (chat.minimap); a hook. */
  useMinimap?(): boolean;
  /** The machine's home directory (a transcript's `~/` paths); a hook. */
  useHome?(m: string): string | undefined;
  /** The terminal's working directory (a transcript's relative paths). */
  directory?(m: string, terminal: string): string | undefined;
  /** Opens a file the transcript names, from the terminal's pane; absent,
   * a file link opens nothing. */
  openFile?(m: string, terminal: string, path: string, line?: number, col?: number): void;
  /** Whether a key press is Switch Agent Preview Layout's (cycle.ts), which
   * the Send to Terminal bar takes before its composer. */
  isCycleKey?(e: KeyboardEvent): boolean;
  /** Switching the terminal's agent to a chat (the curtain's header
   * button); absent, the curtain offers none. */
  switchToChat?: {
    /** Whether chats are on; a hook. */
    useEnabled(): boolean;
    /** What the switch continues: undefined when the agent cannot be. */
    target(record: TerminalRecord | undefined): unknown;
    run(m: string, terminal: string, target: unknown): Promise<unknown>;
    /** Button label and tooltip, supplied by the plugin owning the action. */
    label(): string;
    title(agent: string): string;
  };
  /** Reads a page of a transcript (GET /api/m/{m}/p/agents/tail?s=<s>&wait=);
   * absent, from the client's own origin. */
  tail?(m: string, s: string, wait: number, signal: AbortSignal): Promise<TailResponse>;
  /** The sessions machine m offers for terminal's agent (GET
   * …/agents/candidates); a refusal
   * throws an ApiError (lib/api.ts) with its code. */
  candidates(m: string, terminal: string, signal?: AbortSignal): Promise<CandidatesAnswer>;
  /** The user's choice of terminal's session (POST …/agents/choose). */
  choose(m: string, terminal: string, session: string, generation: string): Promise<{ ok: boolean; code?: string }>;
  /** The form a terminal's curtain is in until the user picks one for it;
   * absent, folded (cli). */
  defaultMode?(record: TerminalRecord | undefined): CurtainMode;
  /** The forms the curtain offers now; absent, all of them. A hook (the
   * phone held upright offers no split). */
  useModes?(): readonly CurtainMode[];
  /** Whether the curtain's header shows its forms (the phone switches them
   * in its title bar). Absent: shown. */
  headerModes?: boolean;
  /** Whether a form that shows the terminal (cli, split) gives it the
   * keyboard; absent: it does (a phone's soft keyboard would cover the
   * screen: a tap on the terminal gives it the keyboard there). */
  focusTerminal?: boolean;
  /** What the curtain does when the agent waits in the terminal; absent:
   * stay. */
  blockedFold?: BlockedFold;
  /** Whether the folded curtain shows its pull pill over the terminal's
   * top (absent: it does). A client that switches the forms elsewhere (the
   * phone's title bar) leaves the terminal's first row uncovered; a drag of
   * the open curtain's handle still shows it where a release would fold. */
  pullPill?: boolean;
  /** Whether continuous transcript long-polling suspends while the terminal's
   * agent is quiet (`idle` / `done` / absent); absent: true for HTTP tailing
   * (`!tail`), false when a client supplies its own multiplexed `tail` stream. */
  suspendIdlePoll?: boolean;
}

/** A client with replaceable connections must bind all three operations
 * together. A partial override could read one hub and write another. */
export type PreviewRoutes = Required<Pick<TerminalPreviewHost, 'tail' | 'candidates' | 'choose'>>;

/** The client's answers; none until it sets them (setTerminalPreviewHost):
 * no terminal has a record, so no curtain is drawn. */
export const terminalPreviewHost: TerminalPreviewHost = {
  useRecord: () => undefined,
  record: () => undefined,
  useEnabled: () => false,
  candidates: async () => ({ kind: '', candidates: [], code: 'offline' }),
  choose: async () => ({ ok: false, code: 'offline' }),
};

/** Sets the client's answers, before any terminal is shown. */
export function setTerminalPreviewHost(host: Partial<TerminalPreviewHost>): void {
  Object.assign(terminalPreviewHost, host);
}
