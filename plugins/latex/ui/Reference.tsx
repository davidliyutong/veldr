import { useLayoutEffect, useState } from 'react';
import { t } from '@host/i18n';
import { useWork } from '@host/workOwner';
import { ErrorState, LoadingState } from '@workspace/ui';
import type { FileEditorApi, EditorSnapshot } from '@host/services';
import { citationText, hasKey } from './model';
import {
  clearReferenceLookup,
  latexVisibility,
  latexWork,
  referenceKey,
  startReferenceLookup,
  syncReferenceDocument,
  type RecordData,
} from './work';

export type { RecordData };

const special: Record<string, string> = {
  '\\': '\\textbackslash{}',
  '~': '\\textasciitilde{}',
  '^': '\\textasciicircum{}',
};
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
  const workKeyId = referenceKey(snapshot.machine);
  const workState = useWork(latexWork, workKeyId, {
    visibility: latexVisibility,
  });

  // Cancel any prior lookup owned by a different document or editor version.
  // Unmounting on sidebar hide does not cancel the active lookup.
  useLayoutEffect(() => {
    syncReferenceDocument(snapshot, editor);
  }, [snapshot, editor]);

  const settled =
    workState?.kind === 'done' &&
    workState.value.kind === 'reference' &&
    workState.value.source.machine === snapshot.machine &&
    workState.value.source.pane === snapshot.pane &&
    workState.value.source.path === snapshot.path &&
    workState.value.source.version === snapshot.version
      ? workState.value
      : undefined;

  const [identifier, setIdentifier] = useState(() => settled?.identifier ?? '');
  const [editedKey, setEditedKey] = useState<{
    readonly id: number;
    readonly value: string;
  }>();
  const [applyError, setApplyError] = useState<string>();

  const busy = workState?.kind === 'running';
  const record = settled?.record;
  const key = workState?.kind === 'done' && editedKey?.id === workState.id ? editedKey.value : (settled?.key ?? '');
  const error = applyError ?? (workState?.kind === 'failed' ? workState.error : undefined);

  const reset = () => {
    setApplyError(undefined);
    setEditedKey(undefined);
    clearReferenceLookup(snapshot.machine);
  };

  const id = identifier.trim().replace(/^(?:doi|arxiv):\s*/i, '');
  const purpose = id.startsWith('10.') ? 'doi' : 'arxiv';
  const lookup = () => {
    setApplyError(undefined);
    setEditedKey(undefined);
    void startReferenceLookup(snapshot, editor, identifier);
  };
  const change = record && addition(snapshot.text, key, record);
  const duplicate = change && hasKey(snapshot.text, key);
  const apply = () => {
    if (!change || duplicate || snapshot.readOnly) return;
    if (!editor.replace(snapshot, snapshot.text.length, snapshot.text.length, change)) setApplyError(t('latex.stale'));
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
        <button className="btn sm" disabled={!id || snapshot.readOnly} onClick={lookup}>
          {t('latex.searchReference', {
            source: purpose === 'doi' ? 'Crossref' : 'arXiv',
          })}
        </button>
      )}
      {error && <ErrorState>{error}</ErrorState>}
      {record && (
        <>
          <label>
            {t('latex.key')}{' '}
            <input
              maxLength={128}
              value={key}
              onChange={(e) => workState?.kind === 'done' && setEditedKey({ id: workState.id, value: e.target.value })}
            />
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
