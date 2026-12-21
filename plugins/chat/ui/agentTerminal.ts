// An explicit handoff asks the attached shell to resume only the selected
// session. The machine validates its directory before the claim.
import { resumeArgv } from '@workspace/client-core/agents';
import { confirmedAgentSession } from '@host/machine';
import { withView } from '@workspace/terminal/panes';
import { useStore } from '@host/windowState';
import { terms, useTerms } from '@host/terminals';
import * as L from '@host/layout';
import { isLive } from '@workspace/terminal/protocol';

export interface AgentTerminalOptions {
  /** The workspace of the new tab (the selected one by default, or when
   * it is gone). */
  workspace?: string;
  /** Where the shell starts; as a new tab's terminal otherwise
   * (state/terms.ts run). */
  cwd?: string;
}

/** Starts the machine's shell in a new terminal in a new tab of machine m,
 * shows it and gives it the keyboard; its leaf asks for the agent of kind
 * to resume session, which its pane types once attached (restore.ts
 * takeResume). Nothing for a kind that does not
 * resume a session by its id or a session that is not a session id.
 * Resolves to the terminal's address, undefined when none started; rejects
 * with the terminal protocol's failure (term/protocol.ts TermError), which
 * the caller says. */
export async function resumeInTerminal(
  m: string,
  kind: string,
  session: string,
  o: AgentTerminalOptions = {},
): Promise<string | undefined> {
  if (!resumeArgv(kind, session)) return undefined;
  const ws = o.workspace;
  const address = await terms.run(m, { workspace: ws, cwd: o.cwd, resume: { kind, id: session } }, (l, a) =>
    L.openTerminal(l, a, ws && l.workspaces.some((w) => w.id === ws) ? ws : undefined),
  );
  if (address) {
    useStore.getState().selectMachine(m);
    withView(m, address, (h) => h.focus());
  }
  return address;
}

/** A historical hint alone never establishes a live writer. */
export function sessionTerminal(m: string, kind: string, session: string): string | undefined {
  if (!session) return undefined;
  const machine = useTerms.getState().machines[m];
  const records = machine?.terminals ?? {};
  for (const r of Object.values(records)) {
    const binding = confirmedAgentSession(r);
    if (isLive(r) && binding?.kind === kind && binding.session === session) return r.address;
  }
  for (const ws of machine?.layout?.workspaces ?? []) {
    for (const tab of ws.tabs) {
      for (const leaf of L.leavesOf(tab.root)) {
        if (!L.isTerminalLeaf(leaf) || leaf.session !== session || leaf.recover !== undefined) continue;
        const r = records[leaf.terminal];
        if (r && isLive(r) && leaf.resume === kind) return leaf.terminal;
      }
    }
  }
  return undefined;
}
