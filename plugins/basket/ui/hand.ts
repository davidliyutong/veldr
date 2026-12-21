import { commandWindow } from '@workspace/ui/window';
// Handing objects to an agent (docs/features/07-agent-native-workflow.md):
// the agents that take context (the chats, through the chat plugin's
// agentTargets; a coding agent in a terminal, here), a menu of them and
// the palette's list, and the hand-off itself: what the objects give is
// read (context.ts), put in the agent's composer as a draft and the agent
// shown. Nothing is sent for the user: what an agent is told is the
// user's to read and send.
//
// A terminal's agent has no composer of the product's (the terminal is the
// prompt, 07): the text is pasted at its prompt without Enter, after the
// checks Send to Terminal makes (not waiting for a confirmation, no list
// on its screen, terminalPreview/sendToTerminal.ts); its files are their
// paths.
import { createElement, type ComponentType } from 'react';
import { MessageSquarePlus } from 'lucide-react';
import type { HandContext, HandTarget } from '@host/contributions';
import { captureWrite } from '@host/writeContext';
import { pluginHandTargets } from '@host/registry';
import { actions } from '@host/workspace';
import { AgentIcon } from '@workspace/session-views/components/AgentIcon';
import {
  captureTerminalRecipient,
  checkTerminalSendState,
  sanitizeForBracketedPaste,
} from '@workspace/session-views/terminalPreview/sendToTerminal';
import { sendErrorText } from '@workspace/session-views/terminalPreview/terminalComposer';
import type { MenuEntry, MenuItem } from '@workspace/ui/contextMenu';
import { agentKind } from '@workspace/client-core/agents';
import { t } from '@host/i18n';
import { agentOf, shortPath } from '@host/machine';
import type { ObjectRef } from '@workspace/ui/objects';
import { waitForPane } from '@workspace/terminal/panes';
import { useStore } from '@host/windowState';
import { terms, useTerms } from '@host/terminals';
import * as L from '@host/layout';
import { isLive } from '@workspace/terminal/protocol';
import { pick, type PickAnchor } from '@workspace/ui';
import { showToast } from '@workspace/ui/toast';
import { captureContext, machineName, readContext, terminalName } from './context';

/** How long reading what is handed may take. */
export const READ_TIMEOUT_MS = 20_000;
/** How long a terminal's pane, shown for the paste, has to come on screen. */
const PANE_WAIT_MS = 5000;

const icons = new Map<string, ComponentType<{ className?: string }>>();

/** The mark of an agent kind, as a menu's icon. */
function agentIcon(kind: string): ComponentType<{ className?: string }> {
  let icon = icons.get(kind);
  if (!icon) {
    icon = ({ className }) => createElement(AgentIcon, { kind, className });
    icons.set(kind, icon);
  }
  return icon;
}

/** What a terminal's agent is given: the files' paths, then the text. */
export function terminalText(ctx: HandContext): string {
  const paths = ctx.files.map((f) => f.path).join('\n');
  return [paths, ctx.text].filter((s) => s.trim()).join('\n\n');
}

/** Pastes the context at the prompt of the agent in terminal address of
 * machine m, without Enter, once its pane is shown and while it takes
 * what is typed; rejects saying why not. */
async function pasteInto(m: string, address: string, agent: string, ctx: HandContext, current: () => boolean): Promise<void> {
  if (!current()) throw new Error('');
  actions.focusPane(m, address);
  const mounted = await waitForPane(m, address, PANE_WAIT_MS);
  if (!current()) throw new Error('');
  const st = checkTerminalSendState(m, address);
  if (!st.ok) throw new Error(sendErrorText(st.reason, agent));
  if (mounted?.() !== st.handle || !current()) throw new Error('');
  st.handle.paste(sanitizeForBracketedPaste(terminalText(ctx)));
  st.handle.focus();
}

/** The coding agents at work in terminals that are panes of their
 * machines' layouts, on the machines connected. */
export function terminalTargets(): HandTarget[] {
  const s = useStore.getState();
  const tm = useTerms.getState().machines;
  const out: HandTarget[] = [];
  for (const m of s.order) {
    if (s.machines[m]?.status !== 'ready') continue;
    const layout = tm[m]?.layout;
    const home = s.machines[m]?.info?.home;
    for (const r of Object.values(tm[m]?.terminals ?? {})) {
      const agent = agentOf(r);
      if (!agent || !isLive(r) || L.unplaced(layout, r.address)) continue;
      const model = terms;
      const permitted = captureWrite(m);
      const program = model.guardProgram(m, r.address);
      const recipient = captureTerminalRecipient(m, r.address);
      const current = () => permitted() && terms === model && program() && recipient() && !L.unplaced(model.layout(m), r.address);
      if (!current()) continue;
      const name = agentKind(agent)?.title || agent;
      const dir = terms.directory(m, r.address);
      out.push({
        id: `terminal:${m}\n${r.address}`,
        m,
        label: t('basket.terminalAgent', { agent: name, terminal: terminalName(m, r.address) }),
        ...(dir ? { detail: shortPath(dir, home) } : {}),
        icon: agentIcon(agent),
        current,
        take: (ctx, sources) => pasteInto(m, r.address, name, ctx, () => current() && (sources?.() ?? true)),
      });
    }
  }
  return out;
}

/** The agents at work that take context: the plugins' (chats), then the
 * terminals'. */
export function handTargets(): HandTarget[] {
  return [...pluginHandTargets(), ...terminalTargets()];
}

/** The machine a new agent for refs starts on: theirs when they have one,
 * else the focused pane's, else the one shown. */
export function machineOf(refs: readonly ObjectRef[]): string | undefined {
  const ms = new Set(refs.map((r) => r.m).filter(Boolean));
  if (ms.size === 1) return [...ms][0];
  return actions.focusedContext()?.m ?? useStore.getState().machineId;
}

const parentOf = (p: string) => p.replace(/\/+$/, '').replace(/\/[^/]*$/, '') || '/';

/** The folder of an object, where it has one. */
function dirOfRef(r: ObjectRef): string | undefined {
  switch (r.kind) {
    case 'file':
      return parentOf(r.path);
    case 'dir':
      return r.path;
    case 'gitChange':
    case 'commit':
      return r.repo;
    case 'terminal':
      return terms.directory(r.m, r.terminal);
    case 'textSelection':
      return r.pane ? terms.directory(r.m, r.pane) : undefined;
    default:
      return undefined;
  }
}

/** The folder a new agent for refs starts in: the first object's of
 * machine m that has one. */
export function dirOf(refs: readonly ObjectRef[], m: string): string | undefined {
  for (const r of refs) {
    if (r.m !== m) continue;
    const d = dirOfRef(r);
    if (d) return d;
  }
  return undefined;
}

/** What runs once an agent took every object handed to it (the basket
 * empties), in place of the toast that says so. */
export type Taken = (target: HandTarget, refs: readonly ObjectRef[]) => void | Promise<void>;

/** Hands refs to an agent: reads what they give (on its machine's
 * terms), puts it in its composer and shows it, saying in a toast what
 * came of it (or `taken` says it, when every object was handed); true
 * when the agent took it. */
export async function handTo(
  refs: readonly ObjectRef[],
  target: HandTarget,
  taken?: Taken,
  sources = captureContext(refs),
): Promise<boolean> {
  const permitted = captureWrite(target.m);
  const current = () => permitted() && (target.current?.() ?? true);
  if (!current()) return false;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), READ_TIMEOUT_MS);
  let read;
  try {
    read = await readContext(sources, target.m, ac.signal);
  } catch {
    if (current() && !ac.signal.aborted) showToast(t('error.plugin_unavailable'), 'error');
    return false;
  } finally {
    clearTimeout(timer);
  }
  if (!current() || !read.current()) return false;
  const { context, failed, left } = read;
  if (!context.text.trim() && !context.files.length) {
    showToast(t('basket.nothingRead', { agent: target.label, why: failed[0]?.why ?? '' }).trim(), 'error');
    return false;
  }
  try {
    await target.take(context, read.current);
    if (!current() || !read.current()) return false;
  } catch (e) {
    // An error without words: the agent said why itself.
    const error = e instanceof Error ? e.message : String(e);
    if (error) showToast(t('basket.handFailed', { agent: target.label, error }), 'error');
    return false;
  }
  const missed = failed.length + left;
  if (missed)
    showToast(
      t('basket.handedPartly', { n: refs.length - missed, total: refs.length, agent: target.label, why: failed[0]?.why ?? '' }).trim(),
      'warning',
    );
  else if (taken) await taken(target, refs);
  else showToast(t('basket.handed', { agent: target.label }), 'success');
  return true;
}

/** The agents that can start on the objects' machine (New Chat). */
function starts(refs: readonly ObjectRef[]): HandTarget[] {
  const m = machineOf(refs);
  return m ? pluginHandTargets({ m, dir: dirOf(refs, m) }) : [];
}

/** What a list names an agent by: with its machine when the agents are of
 * several. */
const nameOf = (target: HandTarget, several: boolean) => (several ? `${target.label} — ${machineName(target.m)}` : target.label);

/** The menu of agents to hand refs to (Hand to Agent's submenu): those at
 * work, then New Chat with each agent the objects' machine offers. */
export function handMenu(refs: readonly ObjectRef[], taken?: Taken): MenuEntry[] {
  const sources = captureContext(refs);
  const targets = handTargets();
  const several = new Set(targets.map((x) => x.m)).size > 1;
  const item = (target: HandTarget, label: string): MenuItem => ({
    label,
    ...(target.detail ? { keywords: target.detail } : {}),
    ...(target.icon ? { icon: createElement(target.icon) } : {}),
    run: () => void handTo(refs, target, taken, sources),
  });
  const out: MenuEntry[] = targets.map((x) => item(x, nameOf(x, several)));
  const fresh = starts(refs);
  if (fresh.length)
    out.push('sep', { label: t('basket.newChat'), icon: createElement(MessageSquarePlus), submenu: fresh.map((x) => item(x, x.label)) });
  if (!out.length) out.push({ label: t('basket.noAgents'), disabled: true });
  return out;
}

/** Where a list with no anchor opens: centered, a little below the
 * window's top, where the palette was. */
function topCenter(): { x: number; y: number } {
  return { x: Math.round(commandWindow().innerWidth / 2), y: Math.round(commandWindow().innerHeight * 0.12) };
}

/** Asks which agent to hand refs to, in a list (the palette's, a key's
 * Hand to Agent), and hands them. */
export async function pickAndHand(refs: readonly ObjectRef[], anchor?: PickAnchor, taken?: Taken): Promise<void> {
  const sources = captureContext(refs);
  const targets = handTargets();
  const fresh = starts(refs);
  const several = new Set(targets.map((x) => x.m)).size > 1;
  const entry = (target: HandTarget, label: string, group: string) => ({
    value: target.id,
    label,
    group,
    ...(target.detail ? { description: target.detail } : {}),
    ...(target.icon ? { icon: createElement(target.icon) } : {}),
  });
  const chosen = await pick(anchor ?? topCenter(), {
    label: t('basket.pick'),
    placeholder: t('basket.pickPlaceholder'),
    emptyText: t('basket.noAgents'),
    keepOrder: true,
    items: [
      ...targets.map((x) => entry(x, nameOf(x, several), t('basket.group.running'))),
      ...fresh.map((x) => entry(x, x.label, t('basket.group.new'))),
    ],
  });
  const target = [...targets, ...fresh].find((x) => x.id === chosen);
  if (target) await handTo(refs, target, taken, sources);
}
