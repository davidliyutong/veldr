import { agentOf, paneName, confirmedAgentSession } from '@host/machine';
import { freshArgv, startArgv } from '@workspace/client-core/agents';
import { isLive, type TerminalRecord } from '@workspace/terminal/protocol';
import { GPU_LABEL, terms } from '@host/terminals';
import { useStore } from '@host/windowState';
import { writeClaims } from '@host/writeContext';
import { confirmDialog } from '@workspace/ui/dialogState';
import { t } from '@host/i18n';
import * as L from '@host/layout';
import { closeCount, guardClose, lostText, focusDom, report, type CloseOptions } from '@host/actionContext';

// Start a replacement shell first. Only after the writer exits may that
// shell receive a validated resume request.
function restartPlan(r: TerminalRecord) {
  const ran = Array.isArray(r.argv) && r.argv.length && r.argv.every((x) => typeof x === 'string') ? (r.argv as string[]) : undefined;
  const kind = agentOf(r);
  const start = startArgv(kind);
  if (!kind || !ran || !start?.length || ran[0]?.split('/').pop() !== start[0]) return { argv: ran };
  const confirmed = confirmedAgentSession(r);
  if (confirmed) return { argv: undefined, resume: { kind, id: confirmed.session } };
  return { argv: freshArgv(kind), fresh: true };
}

const claimRestart = writeClaims<string>();

/** Starts a terminal's program again in its place (Restart): a new
 * terminal with the same command, in the directory it was started in
 * and with the pane's name, takes its pane, then the old one ends.
 * Nothing brings the old one back, so this runs at once only when the
 * user held the item that said what ends (`held`); else it asks, as
 * before an agent at work ends. */
export async function restartTerminal(m: string, terminal: string, opts: CloseOptions & { current?: () => boolean } = {}) {
  const r = terms.terminal(m, terminal);
  if (!r || !isLive(r)) return;
  const claim = claimRestart(JSON.stringify([m, terminal]));
  if (!claim) return;
  try {
    const { argv, resume, fresh } = restartPlan(r);
    const identity = JSON.stringify(confirmedAgentSession(r));
    const valid = guardClose(m, [terminal]);
    const sameProgram = terms.guardProgram(m, terminal);
    const current = () =>
      claim.current() &&
      (opts.current?.() ?? true) &&
      valid([terminal]) &&
      sameProgram() &&
      identity === JSON.stringify(confirmedAgentSession(terms.terminal(m, terminal)));
    if (!current()) return;
    const c = closeCount(m, [terminal]);
    if (fresh || !opts.held || c.working) {
      const ok = await confirmDialog({
        title: t('terminals.restartTitle'),
        message: t(fresh ? 'terminals.restartFresh' : c.working ? 'terminals.restartWorking' : 'terminals.restartBody', {
          what: lostText(c),
        }),
        confirm: t('terms.menu.restartProgram'),
        danger: true,
      });
      if (!ok || !current()) return;
    }
    const layout = terms.layout(m);
    const at = layout && L.locate(layout, terminal);
    const workspace = at ? layout.workspaces[at.workspace]?.id : undefined;
    const cwd = (typeof r.cwd === 'string' && r.cwd) || terms.directory(m, terminal);
    const name = paneName(r);
    const labels = r.labels as Record<string, unknown> | undefined;
    const gpu = typeof labels?.[GPU_LABEL] === 'string' && labels[GPU_LABEL] ? labels[GPU_LABEL] : undefined;
    let address: string | undefined;
    try {
      address = await terms.run(m, { workspace, argv, cwd, ...(gpu ? { gpu } : {}) }, (l, a) => {
        if (!current()) return l;
        // The new terminal in the old one's leaf; beside the others when
        // that pane closed meanwhile.
        const next = L.mapTerminals(l, (leaf) => (leaf.terminal === terminal ? { terminal: a } : leaf));
        return next === l ? L.openTerminal(l, a, workspace) : next;
      });
    } catch (e) {
      return report(e);
    }
    if (!address) return;
    const changed = () => useStore.getState().toast(t('terminals.restartChanged'), undefined, undefined, 'warning');
    const read = await terms.whenLayoutCommitted(m);
    const replaced = () => {
      const layout = read();
      const next = terms.terminal(m, address);
      return current() && layout && next && isLive(next) && L.locate(layout, address) && L.unplaced(layout, terminal);
    };
    if (!replaced()) return changed();
    if (name) await terms.call(m, 'terminal.label', { terminal: address, labels: { name } }).catch(report);
    if (!replaced()) return changed();
    focusDom(m, address);
    if (!replaced()) return changed();
    const sameReplacement = terms.guardProgram(m, address);
    if (!(await terms.kill(m, terminal))) {
      useStore.getState().toast(t('terms.restartEndFailed'), undefined, undefined, 'error');
      return;
    }
    if (resume && (!sameReplacement() || !claim.current() || !(opts.current?.() ?? true) || !terms.requestResume(m, address, resume)))
      changed();
  } finally {
    claim.release();
  }
}
