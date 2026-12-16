// The desktop page's machines and terminals as `@` mentions (model.ts),
// installed once by main.tsx for every window of the page: the machines
// of the hub, and the terminals of the tabs of every machine whose layout
// the page follows, by their tab bar's names (a tab of several terminals
// names each by its pane too). The input's own machine comes first.
//
// A terminal's content is its screen: the pane's when one shows it here
// (what the user sees), else the terminal core's `terminal.read` without
// history lines, which never scrolls a program (AGENTS.md).
import { paneTitle, tabCaption, workspaceTitle } from '../actions/context';
import { paneHandle } from '@workspace/terminal/panes';
import { useStore } from '../state/store';
import { terms, useTerms } from '../state/terms';
import * as L from '../core/layout';
import { MAX_PER_KIND, rankByName, registerMentions, type Mention, type MentionContext } from '@workspace/session-views/mentions/model';

/** The most characters of a screen a mention holds (its end kept). */
export const MAX_SCREEN = 16_000;

/** A screen's text without the blank lines around it and the blanks at
 * its lines' ends, at most MAX_SCREEN characters (its last ones). */
export function screenOf(text: string): string {
  const lines = text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.trimEnd());
  while (lines.length && !lines[0]) lines.shift();
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  const all = lines.join('\n');
  if (all.length <= MAX_SCREEN) return all;
  const cut = all.slice(all.length - MAX_SCREEN);
  const nl = cut.indexOf('\n');
  return nl >= 0 ? cut.slice(nl + 1) : cut;
}

/** The machines that match, the input's first among equals. */
function machines(query: string, ctx: MentionContext): Mention[] {
  const s = useStore.getState();
  const list = s.order.flatMap((id) => (s.machines[id] ? [s.machines[id]] : []));
  return rankByName(
    list,
    query,
    (x) => x.label,
    (x) => x.id === ctx.m,
  )
    .slice(0, MAX_PER_KIND)
    .map((x) => ({
      ref: { kind: 'machine', m: x.id },
      label: x.label,
      ...(x.kind === 'ssh' && x.target ? { detail: x.target, address: x.target } : {}),
    }));
}

/** The terminals of the tabs of the machines the page follows. */
function terminals(query: string, ctx: MentionContext): Mention[] {
  const s = useStore.getState();
  const layouts = useTerms.getState().machines;
  const ids = [...new Set([ctx.m, s.machineId, ...s.order].filter((x): x is string => !!x))];
  const all: { mention: Mention; mine: boolean }[] = [];
  for (const m of ids) {
    const layout = layouts[m]?.layout;
    if (!layout) continue;
    const machine = s.machines[m]?.label ?? m;
    for (const ws of layout.workspaces) {
      const where = `${workspaceTitle(m, ws)} · ${machine}`;
      for (const [i, tab] of ws.tabs.entries()) {
        const list = L.tabTerminals(tab);
        const caption = tabCaption(m, tab, i);
        for (const terminal of list) {
          const label = list.length > 1 ? `${caption} · ${paneTitle(m, L.leafOf(tab.root, terminal), terminal)}` : caption;
          all.push({ mention: { ref: { kind: 'terminal', m, terminal }, label, detail: where }, mine: m === ctx.m });
        }
      }
    }
  }
  return rankByName(
    all,
    query,
    (x) => x.mention.label,
    (x) => x.mine,
  )
    .slice(0, MAX_PER_KIND)
    .map((x) => x.mention);
}

async function screen(m: string, terminal: string): Promise<string> {
  const shown = paneHandle(m, terminal);
  if (shown) return screenOf(shown.screenText());
  const r = await terms.call(m, 'terminal.read', { terminal, lines: 0 });
  return screenOf(typeof r.text === 'string' ? r.text : '');
}

/** Offers the page's machines and terminals to every input that takes
 * mentions; returns a function that takes them back. */
export function installDesktopMentions(): () => void {
  const offMachines = registerMentions('machine', { suggest: machines });
  const offTerminals = registerMentions('terminal', {
    suggest: terminals,
    content: (ref) => (ref.kind === 'terminal' ? screen(ref.m, ref.terminal) : Promise.reject(new Error('unreadable'))),
  });
  return () => {
    offMachines();
    offTerminals();
  };
}
