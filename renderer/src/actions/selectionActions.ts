import { isDomElement } from '@workspace/ui/window';
// Cycle-free leaf registry of what can be done with selected text (the AI
// assistant's Explain and Translate): the menus of a terminal's text, a chat
// transcript, a rendered Markdown file and a Monaco editor
// (editor/monacoMenu.tsx) list them for their selection without importing
// any plugin, as terminal/aiHooks.ts and conversation/aiHooks.ts let the plugin
// reach terminals and chats.

import type { ReactNode } from 'react';
import type { AnchorRect, FloatAlign } from '../core/anchoredFloat';
import type { MenuEntry, MenuItem } from '@workspace/ui/contextMenu';
import { t, type MessageKey } from '../i18n';

/** Where selected text comes from: what a translation keeps of it and how
 * its result reads (a terminal's text as it is, a chat's as Markdown, an
 * editor's by its language). */
export type SelectionSurface = 'terminal' | 'chat' | 'document' | 'editor';

/** What a result about the selection is placed by. */
export interface SelectionAnchor {
  /** The anchor in the window; undefined once it is not shown. */
  rect(): AnchorRect | undefined;
  /** Tells of moves the window's events miss. */
  watch?(changed: () => void): () => void;
  /** Which of its edges the result lines up with (default start). */
  align?: FloatAlign;
}

/** Where a selection is, for an action run on it. */
export interface SelectionContext {
  surface: SelectionSurface;
  anchor: SelectionAnchor;
  /** A document's path and its editor language ('markdown'). */
  filePath?: string;
  codeLanguage?: string;
  /** An editor's lines before and after the selection. */
  surrounding?: { before: string; after: string };
  /** The machine and the pane the selection is in, where the menu knows
   * them (a terminal's: its address). */
  m?: string;
  pane?: string;
}

export interface SelectionAction {
  id: string;
  label: MessageKey;
  icon?: ReactNode;
  run(text: string, at: SelectionContext): void;
  /** Choices its item opens beside itself (an agent to hand the text to),
   * in place of running; none: it runs. */
  submenu?(text: string, at: SelectionContext): MenuEntry[] | undefined;
}

/** In the order registered: the menus list them so. */
const actions = new Map<string, SelectionAction>();

/** Adds an action to the menus of selected text; returns its removal. */
export function registerSelectionAction(action: SelectionAction): () => void {
  actions.set(action.id, action);
  return () => {
    if (actions.get(action.id) === action) actions.delete(action.id);
  };
}

/** The menu items of the actions for text selected at `at`; none for text
 * of only white space (nothing to explain or translate). */
export function selectionMenuItems(text: string, at: SelectionContext): MenuItem[] {
  if (!text.trim()) return [];
  return [...actions.values()].map((a) => {
    const submenu = a.submenu?.(text, at);
    return { label: t(a.label), icon: a.icon, ...(submenu ? { submenu } : {}), run: () => a.run(text, at) };
  });
}

/** An anchor at a point of the window (a right click's). */
export function pointAnchor(x: number, y: number): SelectionAnchor {
  return { rect: () => ({ left: x, top: y, right: x, bottom: y }) };
}

/** An anchor at a range of the page: its box while it shows (it moves with
 * scrolling; once its text is gone, it has none). */
export function rangeAnchor(range: Range): SelectionAnchor {
  const r = range.cloneRange();
  return {
    rect: () => {
      // A range whose text is gone has collapsed where it was.
      if (r.collapsed || typeof r.getBoundingClientRect !== 'function' || !r.startContainer.isConnected) return undefined;
      const b = r.getBoundingClientRect();
      if (b.width <= 0 && b.height <= 0) return undefined;
      return { left: b.left, top: b.top, right: b.right, bottom: b.bottom };
    },
  };
}

import { HIDDEN_SUBTREE, TEXT_FIELD } from '@workspace/session-views/selectionScope';

/** The page's selected text when it lies within a visible `root` and outside a
 * text field, with its range; undefined otherwise (nothing selected, white
 * space only, hidden/kept subtree, or selected elsewhere). */
export function selectionWithin(root: Element): { text: string; range: Range } | undefined {
  if (root.closest(HIDDEN_SUBTREE)) return undefined;
  const sel = root.ownerDocument.defaultView?.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return undefined;
  const range = sel.getRangeAt(0);
  const node = range.commonAncestorContainer;
  const el = isDomElement(node) ? node : node.parentElement;
  if (!el || !root.contains(el) || el.closest(TEXT_FIELD) || el.closest(HIDDEN_SUBTREE)) return undefined;
  const text = sel.toString();
  return text.trim() ? { text, range } : undefined;
}

/** Single-line non-input selection within `root` suitable for seeding Find. */
export function singleLineSeedWithin(root: Element | null | undefined, maxLen = 200): string | undefined {
  if (!root) return undefined;
  const hit = selectionWithin(root);
  if (!hit) return undefined;
  const trimmed = hit.text.trim();
  if (!trimmed || trimmed.includes('\n') || trimmed.includes('\r') || trimmed.length > maxLen) return undefined;
  return trimmed;
}
