import { commandWindow } from '@workspace/ui/window';
// Opening what a pane's output names (links.ts): media in a preview pane and
// code files in a VS Code pane, beside the terminal or in one its workspace
// has; web addresses in a browser pane or outside the app. A document's web
// links (markdown/MarkdownBody.tsx) open the same way.

import { actions } from '../actions';
import { tryOpenWebLink } from '../plugin-host/registry';
import { safeWebUrl } from '@workspace/client-core/webUrl';
import { resolvePath, type FoundLink, type LinkContext } from '@workspace/terminal/links';

/**
 * Opens a web address the user clicked in a text of machine m, when it is
 * one a text may open (safeWebUrl): active plugins declaring `openWebLink`
 * (such as the browser plugin) get first refusal synchronously so popup-blocker
 * gestures are preserved when falling back to `window.open`.
 */
export function openWebLink(href: string, m: string, opts: { ask?: boolean } = {}) {
  const url = safeWebUrl(href);
  if (url === undefined) return;
  if (tryOpenWebLink(url, m, opts)) return;
  // No referrer: the UI's address is nothing for the site to know.
  commandWindow().open(url, '_blank', 'noopener,noreferrer');
}

/** Opens a URL in a new tab, or a path (Cmd/Ctrl+click): a folder in the
 * File Explorer's tree, a file in its preview editor split beside the pane
 * (default) or in VS Code (files.openLinks). */
export function openLink(l: { kind: FoundLink['kind']; text: string }, ctx: LinkContext) {
  // Targets come from pane output (OSC 8): web links only.
  if (l.kind === 'url') return openWebLink(l.text, ctx.m);
  const r = resolvePath(l.text, ctx);
  void actions.openPath(ctx.m, r.path, { line: r.line, col: r.col, endLine: r.endLine, endCol: r.endCol, from: ctx.pane, side: true });
}
