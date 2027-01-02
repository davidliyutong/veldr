import { useMemo, useState } from 'react';
import { t } from '@host/i18n';
import { useWork } from '@host/workOwner';
import { ErrorState, LoadingState } from '@workspace/ui';
import type { EditorSnapshot, FileEditorApi } from '@host/services';
import { citationText } from './model';
import { bibKey, cancelBibliography, latexVisibility, latexWork, startBibliographyLoad, useBibStaleNotice } from './work';

export function Bibliography({ editor, snapshot, names }: { names: readonly string[]; editor: FileEditorApi; snapshot: EditorSnapshot }) {
  const key = bibKey(snapshot.machine, snapshot.pane, snapshot.path, names.join('\0'));
  const workState = useWork(latexWork, key, { visibility: latexVisibility });
  const staleNotice = useBibStaleNotice(key);
  const [query, setQuery] = useState('');
  const [insertError, setInsertError] = useState<string>();

  const busy = workState?.kind === 'running';
  const loaded =
    workState?.kind === 'done' &&
    workState.value.kind === 'bib' &&
    workState.value.editor === editor &&
    workState.value.source.version === snapshot.version &&
    !workState.value.watchCtl.signal.aborted
      ? workState.value
      : undefined;
  const entries = loaded?.entries;
  const error = insertError ?? staleNotice ?? (workState?.kind === 'failed' ? workState.error : undefined);

  const load = (live: boolean) => {
    setInsertError(undefined);
    void startBibliographyLoad(snapshot, editor, names, live);
  };
  const insert = (citationKey: string) => {
    const text = citationText(citationKey);
    if (!text || !loaded || loaded.watchCtl.signal.aborted || !entries?.some((row) => row.name === citationKey && !row.duplicate)) return;
    setInsertError(editor.replace(snapshot, snapshot.start, snapshot.end, text) ? undefined : t('latex.stale'));
  };
  const matches = useMemo(() => {
    const search = query.trim().toLowerCase();
    return entries?.filter((row) => row.name.toLowerCase().includes(search)) ?? [];
  }, [entries, query]);
  if (names.length > 16) return <ErrorState>{t('latex.bibLimit')}</ErrorState>;
  const name = names.join(', ');
  return (
    <>
      <button className="btn sm" disabled={busy} onClick={() => load(false)}>
        {t('latex.bib', { name })}
      </button>
      <button className="btn sm" disabled={busy} onClick={() => load(true)}>
        {t('latex.liveBib', { name })}
      </button>
      {error && <ErrorState>{error}</ErrorState>}
      {busy && (
        <>
          <LoadingState />
          <button
            className="btn sm"
            onClick={() => {
              setInsertError(undefined);
              cancelBibliography(key);
            }}
          >
            {t('latex.stopLookup')}
          </button>
        </>
      )}
      {entries && (
        <>
          <input
            type="search"
            aria-label={t('latex.find')}
            placeholder={t('latex.find')}
            value={query}
            onChange={(e) => setQuery(e.currentTarget.value)}
          />
          {!matches.length && <div>{t('latex.none')}</div>}
          {matches.slice(0, 40).map((row) => (
            <button className="btn sm" key={row.name} disabled={snapshot.readOnly || !!row.duplicate} onClick={() => insert(row.name)}>
              {row.duplicate
                ? t('latex.duplicateCitation', {
                    key: row.name,
                    first: row.file,
                    firstLine: row.line,
                    second: row.duplicate.file,
                    secondLine: row.duplicate.line,
                  })
                : t('latex.insert', { key: row.name })}
              {names.length > 1 && !row.duplicate && (
                <span className="muted">
                  {' · '}
                  {row.file}
                </span>
              )}
            </button>
          ))}
          {matches.length > 40 && <div>{t('latex.short', { count: 40 })}</div>}
        </>
      )}
    </>
  );
}
