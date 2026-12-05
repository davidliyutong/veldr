// Context menu for a chat transcript (`.conv-scroll`):
//  - When text is selected inside the transcript: Copy + selection actions
//    (AI Explain / Translate, anchored to the selection).
//  - When right-clicking a file link: Open File, Open in VS Code (when
//    available), Copy Path.
//  - When right-clicking a code block / tool `<pre>`: Copy Code.
//  - When right-clicking anywhere inside a message / plan / thought (even
//    with an empty selection): Copy Message (Markdown) and Copy Message
//    (Plain Text).

import type { MouseEvent } from 'react';
import { AlignLeft, Code, Copy, FileText } from 'lucide-react';
import { actions } from '../actions';
import { CodeIcon } from '../components/icons';
import { openMenu, type MenuEntry } from '../contextMenu';
import { t } from '../i18n';
import { isPluginOn } from '../plugins/registry';
import { rangeAnchor, selectionMenuItems, selectionWithin } from '../selectionActions';
import { mediaExt } from '../terminal/links';
import { blocksText, type Item } from './model';

export interface TranscriptMenuContext {
  /** Looks up the conversation item by `[data-item]` id for clean Markdown copy. */
  getItem?: (id: string) => Item | undefined;
  /** Opens a file path at optional line & column from a right-clicked file link. */
  openFile?: (path: string, line?: number, col?: number) => void;
  /** Machine id for "Open in VS Code" when the vscode plugin is enabled. */
  machine?: string;
}

function copyText(text: string): void {
  if (!text) return;
  const clip = navigator.clipboard?.writeText;
  if (!clip) return;
  void Promise.resolve(clip.call(navigator.clipboard, text)).catch(() => {});
}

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

/** The transcript's onContextMenu (on its scroller, `.conv-scroll`). */
export function transcriptContextMenu(e: MouseEvent<HTMLElement>, ctx?: TranscriptMenuContext): void {
  const target = e.target instanceof Element ? e.target : null;
  if (target?.closest('textarea, input, [contenteditable=""], [contenteditable="true"]')) return;

  const entries: MenuEntry[] = [];

  // 1. Selected text within the transcript.
  const sel = selectionWithin(e.currentTarget);
  if (sel) {
    const { text, range } = sel;
    entries.push(
      { label: t('surface.copy'), icon: <Copy />, run: () => copyText(text) },
      'sep',
      ...selectionMenuItems(text, { surface: 'chat', anchor: rangeAnchor(range) }),
      'sep',
    );
  }

  // 2. Right-clicked file link (Markdown anchor, inline code path, prose path, or tool path).
  const fileEl = target?.closest<HTMLElement>('[data-file-path]');
  const filePath = fileEl?.getAttribute('data-file-path') || undefined;
  if (fileEl && filePath) {
    const line = parsePositiveInt(fileEl.getAttribute('data-file-line'));
    const col = parsePositiveInt(fileEl.getAttribute('data-file-col'));
    if (ctx?.openFile) {
      const open = ctx.openFile;
      entries.push({
        label: t('conversation.menu.openFile'),
        icon: <FileText />,
        run: () => (col !== undefined ? open(filePath, line, col) : open(filePath, line)),
      });
    }
    if (ctx?.machine && !mediaExt.test(filePath) && isPluginOn('vscode')) {
      const m = ctx.machine;
      entries.push({
        label: t('conversation.menu.openInCode'),
        icon: <CodeIcon />,
        run: () => void actions.openInCode(m, filePath, line, col),
      });
    }
    entries.push({ label: t('conversation.menu.copyPath'), icon: <Copy />, run: () => copyText(filePath) }, 'sep');
  }

  // 3. Right-clicked fenced code block or tool output `<pre>`.
  const codeEl = target?.closest<HTMLElement>('.md-code, pre.conv-pre');
  if (codeEl) {
    const codeText = codeEl.classList.contains('md-code') ? (codeEl.querySelector('pre')?.textContent ?? '') : (codeEl.textContent ?? '');
    if (codeText) {
      entries.push({ label: t('conversation.menu.copyCode'), icon: <Code />, run: () => copyText(codeText) }, 'sep');
    }
  }

  // 4. Right-clicked message / plan / thought: always offer Markdown & plain text copy.
  const itemEl = target?.closest<HTMLElement>('[data-item]');
  if (itemEl) {
    const itemId = itemEl.getAttribute('data-item') ?? '';
    const item = itemId ? ctx?.getItem?.(itemId) : undefined;
    const payloads = itemCopyPayloads(itemEl, item);
    if (payloads) {
      entries.push(
        { label: t('conversation.menu.copyMarkdown'), icon: <Copy />, run: () => copyText(payloads.markdown) },
        { label: t('conversation.menu.copyPlainText'), icon: <AlignLeft />, run: () => copyText(payloads.plain) },
      );
    }
  }

  openMenu(e, entries);
}
