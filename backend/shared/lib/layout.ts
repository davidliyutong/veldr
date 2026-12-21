// Pure, runtime-agnostic layout document parsing and chat wire-layout helpers
// shared by the hub (notifications, terminals/collab) and the Mobile PWA
// (docs/features/22-terminal-protocol.md, docs/features/53-mobile-pwa.md):
//
//   - Zero Node or browser built-in imports so both Node/Bun and the Mobile PWA
//     can import this module directly.
//   - `layoutPlacements` reads a layout document tolerantly for notification
//     muting (`shown` / `muted` / `unplaced`).
//   - `layoutTerminalWorkspaces` maps each placed terminal address to its
//     workspace id, deduplicating duplicate workspace ids identically.
//   - `CHAT_WIRE_PLUGIN`, `parseChatLayoutView`, `makeChatLayoutView`, and
//     `isChatPluginEnvelope` define the single wire schema for chat panes in
//     layout documents and `/ws` plugin envelopes.

import { MAX_LAYOUT_DEPTH } from '../../../packages/hub-contract/src/layout.ts';
export { LAYOUT_DOCUMENT, isSharedLayout } from '../../../packages/hub-contract/src/layout.ts';

/** Wire feature id for chat panes in layout documents and `/ws` plugin envelopes. */
export const CHAT_WIRE_PLUGIN = 'chat';
export const TERMINAL_WIRE_PLUGIN = 'terminals';

export function isTerminalPluginEnvelope(msg: unknown): msg is {
  t: 'plugin';
  plugin: typeof TERMINAL_WIRE_PLUGIN;
  m: string;
  data: Record<string, unknown>;
} {
  return (
    isObject(msg) &&
    msg.t === 'plugin' &&
    msg.plugin === TERMINAL_WIRE_PLUGIN &&
    typeof msg.m === 'string' &&
    msg.m.length > 0 &&
    isObject(msg.data)
  );
}

/** Wire view kind for a chat pane inside a layout document. */
export const CHAT_LAYOUT_VIEW_KIND = 'chat';

/** Parsed chat pane reference from a layout leaf's `view` object. */
export interface ChatLayoutView {
  readonly chatId: string;
  readonly id?: string;
  readonly agent?: string;
  readonly title?: string;
}

/** Wire-format layout `view` descriptor for a chat pane. */
export interface ChatLayoutViewWire {
  readonly id?: string;
  readonly plugin: typeof CHAT_WIRE_PLUGIN;
  readonly kind: typeof CHAT_LAYOUT_VIEW_KIND;
  readonly chat: string;
  readonly agent?: string;
  readonly title?: string;
}

/** Hub `/ws` plugin broadcast envelope emitted by the chat feature. */
export interface ChatPluginEnvelope {
  readonly t: 'plugin';
  readonly plugin: typeof CHAT_WIRE_PLUGIN;
  readonly m?: unknown;
  readonly data: Record<string, unknown>;
}

/** For each terminal address and chat id in a layout's panes: whether one of
 * its panes is in a tab and workspace neither of which is muted. */
export interface LayoutPlacements {
  readonly terminals: ReadonlyMap<string, boolean>;
  readonly chats: ReadonlyMap<string, boolean>;
}

/** Where a session is: in an unmuted pane, only in muted ones, in none. */
export type Placement = 'shown' | 'muted' | 'unplaced';

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Unwraps `doc.get`'s `{ name, version, value }` envelope when present, else
 * returns `doc` as-is. */
function unwrapLayoutDoc(doc: unknown): unknown {
  return isObject(doc) && 'value' in doc && !('workspaces' in doc) && !('tabs' in doc) ? doc.value : doc;
}

/** Parses a layout leaf's `view` object when it represents a chat pane
 * (`{ plugin: 'chat', kind: 'chat', chat: <non-empty> }`), or returns null. */
export function parseChatLayoutView(view: unknown): ChatLayoutView | null {
  if (!isObject(view)) return null;
  if (view.plugin !== CHAT_WIRE_PLUGIN || view.kind !== CHAT_LAYOUT_VIEW_KIND) return null;
  if (typeof view.chat !== 'string' || !view.chat) return null;
  return {
    chatId: view.chat,
    ...(typeof view.id === 'string' && view.id ? { id: view.id } : {}),
    ...(typeof view.agent === 'string' && view.agent ? { agent: view.agent } : {}),
    ...(typeof view.title === 'string' && view.title ? { title: view.title } : {}),
  };
}

/** Builds a wire-format layout `view` object for a chat pane. */
export function makeChatLayoutView(fields: {
  readonly id?: string;
  readonly chat: string;
  readonly agent?: string;
  readonly title?: string;
}): ChatLayoutViewWire {
  return {
    ...(fields.id !== undefined ? { id: fields.id } : {}),
    plugin: CHAT_WIRE_PLUGIN,
    kind: CHAT_LAYOUT_VIEW_KIND,
    chat: fields.chat,
    ...(fields.agent !== undefined ? { agent: fields.agent } : {}),
    ...(fields.title !== undefined ? { title: fields.title } : {}),
  };
}

/** Type guard for Hub `/ws` plugin broadcast envelopes emitted by the chat feature. */
export function isChatPluginEnvelope(msg: unknown): msg is ChatPluginEnvelope {
  return isObject(msg) && msg.t === 'plugin' && msg.plugin === CHAT_WIRE_PLUGIN && isObject(msg.data);
}

/** The placements a layout document holds: doc.get's answer ({name, version,
 * value}) or its value. A document never written (value null) has no panes;
 * a value of no shape this reading knows (neither the version 2/3 workspaces
 * nor the version 1 tabs) is null. */
export function layoutPlacements(doc: unknown, purpose: 'display' | 'migration' = 'display'): LayoutPlacements | null {
  const value = unwrapLayoutDoc(doc);
  const terminals = new Map<string, boolean>();
  const chats = new Map<string, boolean>();
  if (value === null || value === undefined) return { terminals, chats };
  if (!isObject(value)) return null;
  // Migration must reserve every address in the saved bytes, even below
  // a view field or in a duplicate workspace that a client skips.
  const all = purpose === 'migration';
  const place = (into: Map<string, boolean>, key: string, shown: boolean) => into.set(key, (into.get(key) ?? false) || shown);
  const walk = (node: unknown, shown: boolean, depth: number): boolean => {
    if (!isObject(node) || depth > MAX_LAYOUT_DEPTH) return !all;
    if (typeof node.terminal === 'string' && node.terminal) {
      place(terminals, node.terminal, shown);
      if (!all) return true;
    }
    if (isObject(node.view)) {
      const chatView = parseChatLayoutView(node.view);
      if (chatView) place(chats, chatView.chatId, shown);
      if (!all) return true;
    }
    if (!Array.isArray(node.children)) return !all || (node.children === undefined && node.split === undefined);
    return node.children.every((child) => walk(child, shown, depth + 1));
  };
  const tabs = (list: unknown, workspaceMuted: boolean) => {
    if (!Array.isArray(list)) return !all;
    return list.every((tab) => (isObject(tab) ? walk(tab.root, !workspaceMuted && tab.muted !== true, 0) : !all));
  };
  if (Array.isArray(value.workspaces)) {
    // As the clients read it: a workspace whose id an earlier one has is none.
    const seen = new Set<string>();
    for (const ws of value.workspaces) {
      if (!isObject(ws)) {
        if (all) return null;
        continue;
      }
      if (!all && typeof ws.id === 'string' && ws.id) {
        if (seen.has(ws.id)) continue;
        seen.add(ws.id);
      }
      if (!tabs(ws.tabs, ws.muted === true)) return null;
    }
    // A newer writer can preserve a legacy tab list alongside workspaces.
    if (all && Array.isArray(value.tabs) && !tabs(value.tabs, false)) return null;
    return { terminals, chats };
  }
  return Array.isArray(value.tabs) && tabs(value.tabs, false) ? { terminals, chats } : null;
}

/** Where a terminal (by its address) or a chat (by its id) is in a layout. */
export function placementOf(p: LayoutPlacements, session: { readonly terminal?: string; readonly chatId?: string }): Placement {
  const shown = session.terminal ? p.terminals.get(session.terminal) : session.chatId ? p.chats.get(session.chatId) : undefined;
  return shown === undefined ? 'unplaced' : shown ? 'shown' : 'muted';
}

/** The workspace id of each terminal placed in a tab of a version 2/3 layout
 * document (`doc.get`'s `{ name, version, value }` reply or its bare value),
 * keyed by terminal address. Duplicate workspace ids are skipped identically
 * to `layoutPlacements`. */
export function layoutTerminalWorkspaces(doc: unknown): Map<string, string> {
  const placed = new Map<string, string>();
  const value = unwrapLayoutDoc(doc);
  if (!isObject(value) || !Array.isArray(value.workspaces)) return placed;
  const seen = new Set<string>();
  const walk = (node: unknown, wsId: string, depth: number): void => {
    if (!isObject(node) || depth > MAX_LAYOUT_DEPTH) return;
    if (typeof node.terminal === 'string' && node.terminal) {
      placed.set(node.terminal, wsId);
      return;
    }
    if (Array.isArray(node.children)) {
      for (const c of node.children) walk(c, wsId, depth + 1);
    }
  };
  for (const ws of value.workspaces) {
    if (!isObject(ws) || typeof ws.id !== 'string' || !ws.id) continue;
    if (seen.has(ws.id)) continue;
    seen.add(ws.id);
    if (!Array.isArray(ws.tabs)) continue;
    for (const tab of ws.tabs) if (isObject(tab)) walk(tab.root, ws.id, 0);
  }
  return placed;
}
