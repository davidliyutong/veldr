import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { t } from '@host/i18n';
import { readFileHead } from '@host/files';
import { ErrorState, LoadingState } from '@workspace/ui';
import type { EditorSnapshot, FileEditorApi } from '@host/services';
import { projectText } from './projectInput';
import { citationText, citationIndex, MAX_SOURCE } from './model';

export function Bibliography({ editor, snapshot, names }: { names: readonly string[]; editor: FileEditorApi; snapshot: EditorSnapshot }) {
  const [entries, setEntries] = useState<ReturnType<typeof citationIndex> | null>();
  const [query, setQuery] = useState('');
  const [error, setError] = useState<string>();
  const current = useRef<AbortController | undefined>(undefined);
  useLayoutEffect(() => {
    setEntries(undefined);
    setError(undefined);
    return () => {
      current.current?.abort();
      current.current = undefined;
    };
  }, [editor]);
  const load = async (live: boolean) => {
    current.current?.abort();
    const ctl = new AbortController();
    current.current = ctl;
    const stale = () => {
      if (ctl.signal.aborted) return;
      ctl.abort();
      setEntries(undefined);
      setError(t('latex.bibChanged'));
    };
    setError(undefined);
    setEntries(null);
    const texts = new Map<string, string>();
    const dir = snapshot.path.slice(0, snapshot.path.lastIndexOf('/') + 1);
    let total = 0;
    try {
      for (const name of names) {
        const read = async () => {
          const data = await readFileHead(snapshot.machine, dir + name, MAX_SOURCE + 1, ctl.signal);
          if (!data || data.length > MAX_SOURCE) throw new Error();
          return { text: new TextDecoder('utf-8', { fatal: true }).decode(data) };
        };
        const text = live ? await projectText(snapshot, editor, name, ctl.signal, stale, read) : (await read()).text;
        if (ctl.signal.aborted) return;
        if (!editor.currentVersion(snapshot)) return stale();
        if (text.length > MAX_SOURCE) throw new Error();
        const size = new TextEncoder().encode(text).length;
        total += size;
        if (size > MAX_SOURCE || total > 2 << 20) throw new Error();
        texts.set(name, text);
      }
      setEntries(citationIndex(texts));
    } catch {
      if (ctl.signal.aborted) return;
      ctl.abort();
      setEntries(undefined);
      setError(t('latex.badBib'));
    }
  };
  const insert = (key: string) => {
    const text = citationText(key);
    if (!text || !current.current || current.current.signal.aborted || !entries?.some((row) => row.name === key && !row.duplicate)) return;
    setError(editor.replace(snapshot, snapshot.start, snapshot.end, text) ? undefined : t('latex.stale'));
  };
  const matches = useMemo(() => {
    const search = query.trim().toLowerCase();
    return entries?.filter((row) => row.name.toLowerCase().includes(search)) ?? [];
  }, [entries, query]);
  if (names.length > 16) return <ErrorState>{t('latex.bibLimit')}</ErrorState>;
  const name = names.join(', ');
  return (
    <>
      <button className="btn sm" disabled={entries === null} onClick={() => void load(false)}>
        {t('latex.bib', { name })}
      </button>
      <button className="btn sm" disabled={entries === null} onClick={() => void load(true)}>
        {t('latex.liveBib', { name })}
      </button>
      {error && <ErrorState>{error}</ErrorState>}
      {entries === null && (
        <>
          <LoadingState />
          <button
            className="btn sm"
            onClick={() => {
              current.current?.abort();
              setEntries(undefined);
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
