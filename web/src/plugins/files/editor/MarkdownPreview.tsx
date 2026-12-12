// Rendered Markdown document preview, selection/link context menu, and
// in-preview Cmd+F find bar for EditorPane.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { Code as CodeIcon, Columns2, Copy, ExternalLink, Eye, FolderTree, Link, TextSelect } from 'lucide-react';
import { highlightDomMatches } from '../../../components/domFind';
import { PaneFindBar } from '../../../components/FindBar';
import { openMenu, type MenuEntry } from '../../../contextMenu';
import { paneFindKey, useFindTarget } from '../../../findTarget';
import { t } from '../../../i18n';
import { safeLink } from '../../../markdown/links';
import { Markdown } from '../../../markdown/Markdown';
import { rangeAnchor, selectionMenuItems, selectionWithin } from '../../../selectionActions';
import { selectScope, selectScopeText } from '../../../selectionScope';
import { openWebLink } from '../../../terminal/openLink';
import { compileFindQuery } from '../../../vt/find';
import { copyText, openEditor, reveal, revealEntries } from '../ops';
import { parentOf } from '../tree';
import type { MarkdownMode } from './viewState';

export interface UseMarkdownFindOptions {
  m: string;
  pane: string;
  path: string;
  mdMode: MarkdownMode;
  showPreview: boolean;
  isTextReady: boolean;
  paneShown: boolean;
  deferredContent: string;
  rootRef: RefObject<HTMLDivElement | null>;
  previewRef: RefObject<HTMLDivElement | null>;
}

/** Markdown preview Cmd+F find state and DOM match highlighting (active when
 * preview is shown; the source's editor has its own, monacoFind.tsx). */
export function useMarkdownFind({
  m,
  pane,
  path,
  mdMode,
  showPreview,
  isTextReady,
  paneShown,
  deferredContent,
  rootRef,
  previewRef,
}: UseMarkdownFindOptions) {
  const [finding, setFinding] = useState(false);
  const [query, setQuery] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [regex, setRegex] = useState(false);
  const [focusSeq, setFocusSeq] = useState(0);
  const [total, setTotal] = useState(0);
  const [selected, setSelected] = useState<number | undefined>(undefined);
  const marksRef = useRef<HTMLElement[]>([]);

  const compiled = useMemo(
    () => (finding && query ? compileFindQuery(query, { caseSensitive, wholeWord, regex }) : {}),
    [finding, query, caseSensitive, wholeWord, regex],
  );

  useEffect(() => {
    if ((!showPreview || !isTextReady) && finding) setFinding(false);
  }, [showPreview, isTextReady, finding]);

  useLayoutEffect(() => {
    marksRef.current = [];
    if (!showPreview || !isTextReady || !finding || !query || !compiled.re || !previewRef.current) {
      setTotal(0);
      setSelected(undefined);
      return;
    }
    const { marks, clear } = highlightDomMatches(previewRef.current, compiled.re);
    marksRef.current = marks;
    setTotal(marks.length);
    setSelected(marks.length > 0 ? 0 : undefined);
    return () => {
      marksRef.current = [];
      clear();
    };
  }, [showPreview, isTextReady, finding, query, compiled.re, deferredContent, path, previewRef]);

  useEffect(() => {
    if (!finding || selected === undefined) return;
    const marks = marksRef.current;
    marks.forEach((el, i) => el.classList.toggle('current', i === selected));
    marks[selected]?.scrollIntoView?.({ block: 'center', inline: 'nearest' });
  }, [finding, selected, total]);

  const open = useCallback((seed?: string) => {
    setFinding(true);
    setFocusSeq((n) => n + 1);
    if (seed !== undefined && seed !== '') setQuery(seed);
  }, []);

  const step = useCallback(
    (dir: 1 | -1) => {
      if (!finding || !query) {
        open();
        return;
      }
      if (total <= 0) return;
      setSelected((prev) => {
        const start = prev ?? (dir > 0 ? -1 : 0);
        return (((start + dir) % total) + total) % total;
      });
    },
    [finding, query, total, open],
  );

  const close = useCallback(() => {
    setFinding(false);
    setSelected(undefined);
    previewRef.current?.focus({ preventScroll: true });
  }, [previewRef]);

  useFindTarget(
    paneFindKey(m, pane),
    mdMode === 'preview' ? rootRef : previewRef,
    {
      open,
      next: () => step(1),
      previous: () => step(-1),
      close,
    },
    isTextReady && showPreview && paneShown,
  );

  return {
    finding,
    query,
    setQuery,
    caseSensitive,
    toggleCaseSensitive: useCallback(() => setCaseSensitive((v) => !v), []),
    wholeWord,
    toggleWholeWord: useCallback(() => setWholeWord((v) => !v), []),
    regex,
    toggleRegex: useCallback(() => setRegex((v) => !v), []),
    focusSeq,
    total,
    selected,
    invalid: !!compiled.error,
    step,
    close,
  };
}

export interface MarkdownPreviewProps {
  m: string;
  path: string;
  mdMode: MarkdownMode;
  deferredContent: string;
  previewRef: RefObject<HTMLDivElement | null>;
  onScroll: (el: HTMLDivElement) => void;
  onSwitchMdMode: (mode: MarkdownMode) => void;
  find: ReturnType<typeof useMarkdownFind>;
}

/** Rendered Markdown document preview with selection/link context menu and
 * in-preview find bar. */
export function MarkdownPreview({ m, path, mdMode, deferredContent, previewRef, onScroll, onSwitchMdMode, find }: MarkdownPreviewProps) {
  const mdBase = useMemo(() => ({ m, dir: parentOf(path) }), [m, path]);
  const openRelative = useCallback(
    (target: string) => {
      void openEditor(m, target, { preview: true });
    },
    [m],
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
          const inPreview = selectionWithin(e.currentTarget);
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
              run: () => selectScopeText(e.currentTarget),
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
                codeLanguage: 'markdown',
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
            entries.push({ label: t('files.markdown.preview'), icon: <Eye />, run: () => onSwitchMdMode('preview') });
          }
          if (mdMode !== 'split') {
            entries.push({ label: t('files.markdown.split'), icon: <Columns2 />, run: () => onSwitchMdMode('split') });
          }
          entries.push({ label: t('files.markdown.source'), icon: <CodeIcon />, run: () => onSwitchMdMode('source') });
          entries.push(
            'sep',
            { label: t('files.copyPath'), icon: <Copy />, run: () => void copyText(path) },
            { label: t('files.reveal'), icon: <FolderTree />, run: () => reveal(m, path) },
            ...revealEntries(m, path),
          );
          openMenu(e, entries);
        }}
      >
        <Markdown text={deferredContent} variant="document" base={mdBase} onOpenPath={openRelative} />
      </div>
      {find.finding && (
        <PaneFindBar
          query={find.query}
          onQueryChange={find.setQuery}
          total={find.total}
          selected={find.selected}
          focusSeq={find.focusSeq}
          onPrevious={() => find.step(-1)}
          onNext={() => find.step(1)}
          onClose={find.close}
          caseSensitive={find.caseSensitive}
          onToggleCaseSensitive={find.toggleCaseSensitive}
          wholeWord={find.wholeWord}
          onToggleWholeWord={find.toggleWholeWord}
          regex={find.regex}
          onToggleRegex={find.toggleRegex}
          invalid={find.invalid}
        />
      )}
    </>
  );
}
