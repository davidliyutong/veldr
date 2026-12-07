// Context menu for a chat transcript (`.conv-scroll`), the same object
// offering the same items wherever it is (docs/features/37-agent-chats.md):
//  - Selected text inside the transcript: Copy, the selection actions (AI
//    Explain / Translate, anchored to the selection), Quote in Reply.
//  - A web link: Open Link (as a click opens it), Copy Link.
//  - A file link: Open File (at its line), then the File Explorer's menu of
//    a path (Open to the Side, Open in VS Code and Terminal, Reveal in
//    Explorer and in the system's file manager, Copy Path and Copy Relative
//    Path from the chat's folder, Download); without the explorer, Open in
//    VS Code and Copy Path.
//  - A code block / tool `<pre>`: Copy Code; a command the agent ran: Copy
//    Command and Copy Output.
//  - Anywhere inside a message: the actions its hover toolbar offers (Edit &
//    Rewind, Rewind to Here, Fork from Here, Translate), Quote in Reply, and
//    Copy Message (Markdown) and (Plain Text); a plan or a thought, the copies.
// Every copy says that it copied (copyWithFeedback).

import type { MouseEvent, ReactNode } from 'react';
import { AlignLeft, Code, Copy, ExternalLink, FileText, GitFork, Languages, Link, Pencil, Quote, RotateCcw, Terminal } from 'lucide-react';
import { actions } from '../actions';
import { CodeIcon } from '../components/icons';
import { isItem, openMenu, type MenuEntry } from '../contextMenu';
import { t } from '../i18n';
import { relativePath, within } from '../lib/paths';
import { safeWebUrl } from '../lib/webUrl';
import { markdownHost } from '../markdown/host';
import { FileExplorerService, serviceRegistry } from '../plugins/platform';
import { isPluginOn } from '../plugins/registry';
import { rangeAnchor, selectionMenuItems, selectionWithin } from '../selectionActions';
import { mediaExt } from '../terminal/links';
import { copyWithFeedback } from '../ui/toast';
import { asText } from './model/decode';
import { commandOf, plainOutput } from './format';
import { blocksText, type Item } from './model';

export interface TranscriptMenuContext {
  /** Looks up the conversation item by `[data-item]` id for clean Markdown copy. */
  getItem?: (id: string) => Item | undefined;
  /** Opens a file path at optional line & column from a right-clicked file link. */
  openFile?: (path: string, line?: number, col?: number) => void;
  /** Machine id for "Open in VS Code" when the vscode plugin is enabled. */
  machine?: string;
  /** The chat's folder: what Copy Relative Path counts from. */
  dir?: string;
  /** Puts a text, quoted, into the composer (Quote in Reply); absent where
   * there is no composer (read-only, a terminal's preview). */
  quote?: (text: string) => void;
}

function copyText(text: string): void {
  if (!text) return;
  void copyWithFeedback(text);
}

/** Markdown's quote of text: every line behind `> `, a blank line after. */
export function quoted(text: string): string {
  return `${text
    .trim()
    .split('\n')
    .map((l) => (l ? `> ${l}` : '>'))
    .join('\n')}\n\n`;
}

/** The icons of a message's hover actions, by their `data-act`. */
const ACT_ICONS: Record<string, ReactNode> = {
  edit: <Pencil />,
  rewind: <RotateCcw />,
  fork: <GitFork />,
};

function stripComments(text: string): string {
  if (!text.includes('<!--')) return text;
  let out = '';
  let i = 0;
  while (i < text.length) {
    const start = text.indexOf('<!--', i);
    if (start < 0) {
      out += text.slice(i);
      break;
    }
    out += text.slice(i, start);
    const end = text.indexOf('-->', start + 4);
    if (end < 0) break;
    i = end + 3;
  }
  return out;
}

/** Converts Markdown source into clean readable plain text for "Copy Message (Plain Text)". */
export function markdownToPlainText(md: string): string {
  return stripComments(md)
    .replace(/^```[^\n]*\r?\n?/gm, '')
    .replace(/^~~~[^\n]*\r?\n?/gm, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
    .replace(/^[ \t]*>[ \t]?/gm, '')
    .replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, '$2')
    .replace(/~~(?=\S)(.+?)(?<=\S)~~/g, '$1')
    .replace(/(^|[^\w])\*([^*\n]+)\*(?!\w)/g, '$1$2')
    .replace(/(^|[^\w])_([^_\n]+)_(?!\w)/g, '$1$2')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function parsePositiveInt(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

function fallbackItemText(itemEl: HTMLElement): string {
  const mdEl = itemEl.querySelector<HTMLElement>('.markdown, .conv-user-text, .conv-thought-text');
  if (mdEl) return (mdEl.textContent ?? '').trim();
  const clone = itemEl.cloneNode(true) as HTMLElement;
  clone.querySelectorAll('.conv-sr, .conv-agent-actions, .conv-user-actions').forEach((n) => n.remove());
  return (clone.textContent ?? '').trim();
}

function itemCopyPayloads(itemEl: HTMLElement, item?: Item): { markdown: string; plain: string } | undefined {
  if (item) {
    if (item.kind === 'message' || item.kind === 'thought') {
      const md = blocksText(item.content);
      if (!md.trim()) return undefined;
      return { markdown: md, plain: markdownToPlainText(md) || md.trim() };
    }
    if (item.kind === 'plan' && item.entries.length > 0) {
      const md = item.entries.map((e) => `- [${e.status === 'completed' ? 'x' : ' '}] ${e.content}`).join('\n');
      const plain = item.entries.map((e) => e.content).join('\n');
      return { markdown: md, plain };
    }
    return undefined;
  }
  if (itemEl.classList.contains('conv-agent') || itemEl.classList.contains('conv-user')) {
    const text = fallbackItemText(itemEl);
    if (text) return { markdown: text, plain: text };
  }
  return undefined;
}

/** The entries of a file link: Open File at its line, then the File
 * Explorer's menu of the path (its own Open left out: ours opens at the
 * line). */
function fileEntries(
  filePath: string,
  line: number | undefined,
  col: number | undefined,
  ctx: TranscriptMenuContext | undefined,
): MenuEntry[] {
  const out: MenuEntry[] = [];
  if (ctx?.openFile) {
    const open = ctx.openFile;
    out.push({
      label: t('conversation.menu.openFile'),
      icon: <FileText />,
      run: () => (col !== undefined ? open(filePath, line, col) : open(filePath, line)),
    });
  }
  const m = ctx?.machine;
  const explorer = m ? serviceRegistry.peek(FileExplorerService) : undefined;
  if (m && explorer) {
    const own = t('files.open');
    const more = explorer.fileMenuEntries(m, [filePath], ctx?.dir ? { root: ctx.dir } : {});
    out.push(...more.filter((e) => !(isItem(e) && e.label === own && ctx?.openFile)), 'sep');
    return out;
  }
  if (m && !mediaExt.test(filePath) && isPluginOn('vscode')) {
    out.push({
      label: t('conversation.menu.openInCode'),
      icon: <CodeIcon />,
      run: () => void actions.openInCode(m, filePath, line, col),
    });
  }
  out.push({ label: t('conversation.menu.copyPath'), icon: <Copy />, run: () => copyText(filePath) });
  const dir = ctx?.dir;
  if (dir && filePath !== dir && within(filePath, dir))
    out.push({ label: t('conversation.menu.copyRelativePath'), run: () => copyText(relativePath(dir, filePath)) });
  out.push('sep');
  return out;
}

/** The transcript's onContextMenu (on its scroller, `.conv-scroll`). */
export function transcriptContextMenu(e: MouseEvent<HTMLElement>, ctx?: TranscriptMenuContext): void {
  const target = e.target instanceof Element ? e.target : null;
  if (target?.closest('textarea, input, [contenteditable=""], [contenteditable="true"]')) return;

  const entries: MenuEntry[] = [];
  const quote = ctx?.quote;

  // 1. Selected text within the transcript.
  const sel = selectionWithin(e.currentTarget);
  if (sel) {
    const { text, range } = sel;
    entries.push(
      { label: t('surface.copy'), icon: <Copy />, run: () => copyText(text) },
      'sep',
      ...selectionMenuItems(text, { surface: 'chat', anchor: rangeAnchor(range) }),
    );
    if (quote) entries.push({ label: t('conversation.menu.quote'), icon: <Quote />, run: () => quote(quoted(text)) });
    entries.push('sep');
  }

  // 2. Right-clicked file link (Markdown anchor, inline code path, prose path, or tool path).
  const fileEl = target?.closest<HTMLElement>('[data-file-path]');
  const filePath = fileEl?.getAttribute('data-file-path') || undefined;
  if (fileEl && filePath) {
    const line = parsePositiveInt(fileEl.getAttribute('data-file-line'));
    const col = parsePositiveInt(fileEl.getAttribute('data-file-col'));
    entries.push(...fileEntries(filePath, line, col, ctx));
  } else {
    // A web link of a message.
    const href = target?.closest<HTMLAnchorElement>('a[href]')?.getAttribute('href') ?? '';
    const url = href ? safeWebUrl(href) : undefined;
    if (url) {
      const m = ctx?.machine;
      entries.push(
        {
          label: t('conversation.menu.openLink'),
          icon: <ExternalLink />,
          run: () =>
            m && markdownHost.openWebLink
              ? markdownHost.openWebLink(url, m, { ask: true })
              : void window.open(url, '_blank', 'noopener,noreferrer'),
        },
        { label: t('conversation.menu.copyLink'), icon: <Link />, run: () => copyText(url) },
        'sep',
      );
    }
  }

  // 3. Right-clicked fenced code block or tool output `<pre>`.
  const codeEl = target?.closest<HTMLElement>('.md-code, pre.conv-pre');
  if (codeEl) {
    const codeText = codeEl.classList.contains('md-code') ? (codeEl.querySelector('pre')?.textContent ?? '') : (codeEl.textContent ?? '');
    if (codeText) {
      entries.push({ label: t('conversation.menu.copyCode'), icon: <Code />, run: () => copyText(codeText) }, 'sep');
    }
  }

  // 4. Right-clicked message / plan / thought / command.
  const itemEl = target?.closest<HTMLElement>('[data-item]');
  if (itemEl) {
    const itemId = itemEl.getAttribute('data-item') ?? '';
    const item = itemId ? ctx?.getItem?.(itemId) : undefined;
    if (item?.kind === 'tool' && item.toolKind === 'execute') {
      const command = commandOf(item.rawInput);
      const output = plainOutput(
        item.content.flatMap((c) => (c.type === 'content' && c.content.type === 'text' ? (asText(c.content.text) ?? []) : [])).join('\n'),
      );
      if (command) entries.push({ label: t('conversation.menu.copyCommand'), icon: <Terminal />, run: () => copyText(command) });
      if (output.trim()) entries.push({ label: t('conversation.menu.copyOutput'), icon: <Copy />, run: () => copyText(output) });
      entries.push('sep');
    }
    // What the message's hover toolbar offers, by the same buttons.
    for (const btn of itemEl.querySelectorAll<HTMLButtonElement>('[data-act]')) {
      if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') continue;
      const act = btn.getAttribute('data-act') ?? '';
      entries.push({ label: btn.getAttribute('aria-label') ?? act, icon: ACT_ICONS[act] ?? <Languages />, run: () => btn.click() });
    }
    const payloads = itemCopyPayloads(itemEl, item);
    if (payloads && quote && !sel && (item?.kind === 'message' || !item))
      entries.push({ label: t('conversation.menu.quote'), icon: <Quote />, run: () => quote(quoted(payloads.markdown)) });
    if (payloads) {
      entries.push(
        'sep',
        { label: t('conversation.menu.copyMarkdown'), icon: <Copy />, run: () => copyText(payloads.markdown) },
        { label: t('conversation.menu.copyPlainText'), icon: <AlignLeft />, run: () => copyText(payloads.plain) },
      );
    }
  }

  openMenu(e, entries);
}
