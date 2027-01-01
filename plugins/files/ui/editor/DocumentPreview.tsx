// Rendered document preview, selection/link context menu, and
// in-preview Cmd+F find bar for EditorPane.

import { Suspense, useCallback, useLayoutEffect, useMemo, type RefObject } from 'react';
import { Code as CodeIcon, Columns2, Copy, ExternalLink, Eye, FolderTree, Link, TextSelect } from 'lucide-react';
import type { useDocumentFind } from '@host/documentFind';
import { PaneFindBar } from '@host/findBar';
import { openMenu, ownedMenu, type MenuEntry } from '@workspace/ui/contextMenu';
import { t } from '@host/i18n';
import { safeLink } from '@workspace/session-views/markdown/links';
import type { EditorPreview } from '@host/preview';
import { rangeAnchor, selectionMenuItems, selectionWithin } from '@host/selectionActions';
import { selectScope, selectScopeText } from '@workspace/session-views/selectionScope';
import { openWebLink } from '@host/openLink';
import { copyText, openEditor, reveal, revealEntries } from '../ops';
import { parentOf } from '../tree';
import type { MarkdownMode } from './viewState';

export interface DocumentPreviewProps {
  provider: EditorPreview;
  current(): boolean;
  m: string;
  path: string;
  mdMode: MarkdownMode;
  deferredContent: string;
  previewRef: RefObject<HTMLDivElement | null>;
  onScroll: (el: HTMLDivElement) => void;
  onSwitchMdMode: (mode: MarkdownMode) => void;
  find: ReturnType<typeof useDocumentFind>['bar'];
}

/** Rendered document preview with selection/link context menu and
 * in-preview find bar. */
export function DocumentPreview({
  provider,
  current,
  m,
  path,
  mdMode,
  deferredContent,
  previewRef,
  onScroll,
  onSwitchMdMode,
  find,
}: DocumentPreviewProps) {
  const { Body } = provider;
  const generation = useMemo(() => ({ live: true }), [m, path, provider, deferredContent, mdMode]);
  useLayoutEffect(() => {
    generation.live = true;
    return () => {
      generation.live = false;
    };
  }, [generation]);
  const openRelative = useCallback(
    (target: string, line?: number, col?: number) => {
      if (generation.live && current()) void openEditor(m, target, { preview: true, line, col });
    },
    [m, generation, current],
  );

  return (
    <>
      <div
        ref={previewRef}
        className="files-md-preview"
        tabIndex={-1}
        {...selectScope}
        onScroll={(e) => onScroll(e.currentTarget)}
        onContextMenu={(e) => {
          const container = e.currentTarget;
          const inPreview = selectionWithin(container);
          const sel = inPreview?.text ?? '';
          const anchor = (e.target as HTMLElement | null)?.closest<HTMLAnchorElement>('a[href]');
          const rawHref = anchor?.getAttribute('href') ?? undefined;
          const webHref = rawHref ? safeLink(rawHref) : undefined;
          const entries: MenuEntry[] = [
            {
              label: t('surface.copy'),
              icon: <Copy />,
              disabled: !sel,
              run: () => void copyText(sel),
            },
            {
              label: t('surface.selectAll'),
              icon: <TextSelect />,
              disabled: !deferredContent,
              run: () => selectScopeText(container),
            },
          ];
          // The actions on text selected in the preview (Explain,
          // Translate), their result placed by the selection.
          if (inPreview) {
            entries.push(
              'sep',
              ...selectionMenuItems(inPreview.text, {
                surface: 'document',
                anchor: rangeAnchor(inPreview.range),
                filePath: path,
                codeLanguage: provider.language,
              }),
            );
          }
          if (webHref) {
            entries.push(
              'sep',
              {
                label: t('link.menuOpenUrl', { url: webHref }),
                icon: <ExternalLink />,
                run: () => openWebLink(webHref, m, { ask: true }),
              },
              { label: t('link.menuCopyUrl'), icon: <Link />, run: () => void copyText(webHref) },
            );
          }
          entries.push('sep');
          if (mdMode !== 'preview') {
            entries.push({ label: t(provider.labels.preview), icon: <Eye />, run: () => onSwitchMdMode('preview') });
          }
          if (mdMode !== 'split') {
            entries.push({ label: t(provider.labels.split), icon: <Columns2 />, run: () => onSwitchMdMode('split') });
          }
          entries.push({ label: t(provider.labels.source), icon: <CodeIcon />, run: () => onSwitchMdMode('source') });
          entries.push(
            'sep',
            { label: t('files.copyPath'), icon: <Copy />, run: () => void copyText(path) },
            { label: t('files.reveal'), icon: <FolderTree />, run: () => reveal(m, path) },
            ...revealEntries(m, path),
          );
          openMenu(
            e,
            ownedMenu(entries, () => generation.live && current() && container.isConnected),
          );
        }}
      >
        <Suspense fallback={null}>
          <Body text={deferredContent} machine={m} directory={parentOf(path)} onOpenPath={openRelative} />
        </Suspense>
      </div>
      {find && <PaneFindBar {...find} />}
    </>
  );
}
