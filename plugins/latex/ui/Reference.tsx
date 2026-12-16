import { useLayoutEffect, useRef, useState } from 'react';
import { t } from '@host/i18n';
import { answer, ApiError, jsonInit, request } from '@host/http';
import { ErrorState, LoadingState } from '@workspace/ui';
import type { FileEditorApi, EditorSnapshot } from '@host/services';
import { citationText, hasKey } from './model';

export interface RecordData {
  purpose: 'doi' | 'arxiv';
  id: string;
  title: string;
  authors: string[];
  year?: string;
}

const special: Record<string, string> = { '\\': '\\textbackslash{}', '~': '\\textasciitilde{}', '^': '\\textasciicircum{}' };
const plain = (s: string) =>
  s.replace(/[\s\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]+/g, ' ').replace(/[\\{}%&$#_~^]/g, (c) => special[c] ?? '\\' + c);

export function addition(source: string, key: string, record: RecordData) {
  if (!citationText(key)) return;
  const fields = [['title', record.title]];
  if (record.authors.length) fields.push(['author', record.authors.join(' and ')]);
  if (record.year) fields.push(['year', record.year]);
  if (record.purpose === 'doi') fields.push(['doi', record.id]);
  else fields.push(['archivePrefix', 'arXiv'], ['eprint', record.id]);
  const lines = fields.map(([field, value]) => '  ' + field + ' = {' + plain(value) + '}');
  return (source ? (source.endsWith('\n') ? '\n' : '\n\n') : '') + '@misc{' + key + ',\n' + lines.join(',\n') + '\n}\n';
}

export function Reference({ snapshot, editor }: { snapshot: EditorSnapshot; editor: FileEditorApi }) {
  const [identifier, setIdentifier] = useState('');
  const [key, setKey] = useState('');
  const [error, setError] = useState<string>();
  const [record, setRecord] = useState<RecordData>();
  const [busy, setBusy] = useState(false);
  const current = useRef<AbortController | undefined>(undefined);
  useLayoutEffect(() => () => current.current?.abort(), []);
  const reset = () => {
    current.current?.abort();
    setBusy(false);
    setError(undefined);
    setRecord(undefined);
  };
  const id = identifier.trim().replace(/^(?:doi|arxiv):\s*/i, '');
  const purpose = id.startsWith('10.') ? 'doi' : 'arxiv';
  const lookup = async () => {
    reset();
    const ctl = new AbortController();
    current.current = ctl;
    setBusy(true);
    try {
      const res = await request('/api/m/' + encodeURIComponent(snapshot.machine) + '/p/latex/reference', {
        ...jsonInit('POST', { purpose, id }),
        signal: ctl.signal,
      });
      const data = await answer<RecordData>(res);
      if (ctl.signal.aborted || !editor.currentVersion(snapshot)) return;
      if (data.purpose !== purpose || data.id !== id.toLowerCase()) throw new Error();
      setKey((purpose + '-' + id.replace(/[^a-z0-9.-]+/gi, '-')).slice(0, 128));
      setRecord(data);
    } catch (e) {
      if (!ctl.signal.aborted) {
        const code = e instanceof ApiError ? e.code : '';
        setError(t(code === 'offline' ? 'latex.offline' : code === 'busy' ? 'latex.wait' : 'latex.noReference'));
      }
    } finally {
      if (!ctl.signal.aborted) setBusy(false);
    }
  };
  const change = record && addition(snapshot.text, key, record);
  const duplicate = change && hasKey(snapshot.text, key);
  const apply = () => {
    if (!change || duplicate || snapshot.readOnly) return;
    if (!editor.replace(snapshot, snapshot.text.length, snapshot.text.length, change)) setError(t('latex.stale'));
    else reset();
  };
  return (
    <>
      <strong>{t('latex.lookup')}</strong>
      <div className="muted">{t('latex.privacy')}</div>
      <input
        aria-label={t('latex.identifier')}
        placeholder={t('latex.identifier')}
        maxLength={206}
        value={identifier}
        onChange={(e) => {
          reset();
          setIdentifier(e.target.value);
        }}
      />
      {busy ? (
        <>
          <LoadingState />
          <button className="btn sm" onClick={reset}>
            {t('latex.stopLookup')}
          </button>
        </>
      ) : (
        <button className="btn sm" disabled={!id || snapshot.readOnly} onClick={() => void lookup()}>
          {t('latex.searchReference', { source: purpose === 'doi' ? 'Crossref' : 'arXiv' })}
        </button>
      )}
      {error && <ErrorState>{error}</ErrorState>}
      {record && (
        <>
          <label>
            {t('latex.key')} <input maxLength={128} value={key} onChange={(e) => setKey(e.target.value)} />
          </label>
          {change ? <pre className="latex-log">{change}</pre> : <ErrorState>{t('latex.invalidKey')}</ErrorState>}
          {duplicate && <ErrorState>{t('latex.exists')}</ErrorState>}
          <button className="btn sm" disabled={!change || !!duplicate || snapshot.readOnly} onClick={apply}>
            {t('latex.append')}
          </button>
        </>
      )}
    </>
  );
}
