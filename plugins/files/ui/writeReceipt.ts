// @state file-save | Working copy, path and model revision | file baseline changes or the model moves | verify the submitted bytes once | release the write when the receipt settles | Machine file contents
// @state-input save-receipts | One verified result advances every holder's baseline
import { sha256Hex } from '@workspace/client-core/bytes';
import { boundedBytes } from '@host/responseBody';
import { fileUrl, versionOf, type FileVersion } from '@host/files';
import { changeFiles, workingCopies, reserveSave, fileCopyUri, type WorkingCopy } from '@host/documents';
import { BOM } from '@host/buffer';
import { isMixed, mixedLineEndings, restoreEols } from '@host/eol';
import { quickInput } from '@workspace/ui';
import { captureMachine } from '@host/writeContext';
import { useStore } from '@host/windowState';
import { t } from '@host/i18n';
import { terms } from '@host/terminals';
import { followMove, lostSaveTarget } from './followMove';
import { filesApi, errorText, ConflictError, FilesError, type FileWriteExpect } from './api';
import { editorSaved } from './editorService';
import { noteFile, notifyFileActivity } from './gone';
import { saveReceipts, type Submission, type Observation } from '@host/saveReceipts';
import { putCachedFile } from './fileCache';

type Pending = Submission & { bom: boolean };
type Match = FileVersion & { text: string };

async function observe(p: Pending, signal: AbortSignal): Promise<Observation<Match>> {
  const r = await fetch(fileUrl(p.m, p.path) + '&max_size=' + Math.max(1, p.size), {
    cache: 'no-store',
    signal,
  });
  const version = versionOf(r.headers.get('ETag'));
  if (r.status !== 200 || !version || !Number.isSafeInteger(version.mtime) || version.size !== p.size || !r.body) {
    await r.body?.cancel();
    return {
      kind: r.status === 404 || r.status === 413 || (r.status === 200 && version && version.size !== p.size) ? 'different' : 'unknown',
    };
  }
  const bytes = await boundedBytes(r, p.size, signal);
  if (!bytes) return { kind: 'different' };
  if (bytes.length !== p.size) return { kind: 'unknown' };
  if ((await sha256Hex(bytes)) !== p.hash) return { kind: 'different' };
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  return { kind: 'match', text, ...version };
}

function publish(copy: WorkingCopy, at: number, bom: boolean, raw: string, { size, mtime, stamp }: FileVersion) {
  const { m, path } = copy;
  const fileVersion = { size, mtime, stamp, bom };
  const checkedAt = Date.now();
  putCachedFile(m, path, raw, fileVersion, checkedAt);
  copy.markSaved({ raw, savedAt: at, fileVersion, checkedAt });
  noteFile(m, path, true);
  notifyFileActivity(m, path, true);
  editorSaved(m, path);
}

const receipts = saveReceipts(observe, (copy, { at, bom }, result) => {
  publish(copy, at, bom, bom ? result.text.slice(1) : result.text, result);
});
export const { recover: recoverFile, saving: savingFile } = receipts;

function submission(copy: WorkingCopy) {
  const model = copy.model;
  if (!model || model.isDisposed?.() || copy.disposed) return;
  const mode = mixedLineEndings();
  if (mode === 'readOnly' && isMixed(copy.raw)) return;
  const at = model.getAlternativeVersionId();
  const value = model.getValue();
  const body = mode === 'keep' ? restoreEols(copy.raw, value) : value;
  const bom = !!copy.fileVersion?.bom;
  const prefix = bom ? BOM : '';
  return { at, body, bom, prefix, text: prefix + body };
}

class DisplacedDraft extends Error {}

export function saveIssue(error: unknown) {
  if (error instanceof DisplacedDraft || (error instanceof FilesError && error.code === 'not_found')) return { kind: 'saveAs' } as const;
  if (error instanceof ConflictError)
    return error.current.exists ? ({ kind: 'changed', current: error.current } as const) : ({ kind: 'saveAs' } as const);
}

/** Claim a fresh path before retargeting any view or advancing the baseline. */
export async function saveAs(copy: WorkingCopy) {
  const { m, path, uri, model, fileVersion } = copy;
  const allowed = captureMachine(m);
  const current = () =>
    allowed() &&
    !copy.disposed &&
    copy.uri === uri &&
    copy.model === model &&
    copy.fileVersion === fileVersion &&
    workingCopies.canSave(copy) &&
    workingCopies.get(uri) === copy;
  const to = await quickInput({
    title: t('files.conflict.saveAs'),
    value: path,
    validate(value) {
      if (
        value === path ||
        !value.startsWith('/') ||
        value.includes('\0') ||
        value
          .slice(1)
          .split('/')
          .some((part) => !part || part === '.' || part === '..')
      )
        return t('files.conflict.newPath');
      if (workingCopies.isDirty(fileCopyUri(m, value))) return t('files.error.exists');
    },
  });
  if (!to || !current()) return false;
  const before = terms.presented(m);
  try {
    return !!(await changeFiles(m, [path], [to], async (change) => {
      if (!current() || workingCopies.isDirty(fileCopyUri(m, to))) return false;
      const submitted = submission(copy);
      if (!submitted) return false;
      const { text, at, body, bom } = submitted;
      const version = await filesApi.write(m, to, new TextEncoder().encode(text), 'new', current);
      if (!current()) return false;
      change.replaced(to);
      followMove(m, [[path, to]], before);
      if (copy.path !== to) return false;
      receipts.forget(copy);
      publish(copy, at, bom, body, version);
      return true;
    }));
  } catch (error) {
    if (current())
      useStore.getState().toast(error instanceof ConflictError ? t('files.error.exists') : errorText(error), undefined, undefined, 'error');
    return false;
  }
}

// Capture once before any asynchronous verification. A confirmed older
// revision may advance the baseline but must never clear newer typing.
export function saveCopy(copy: WorkingCopy, path: string, force: boolean) {
  return reserveSave(copy, path, () => write(copy, path, force), false);
}
async function write(copy: WorkingCopy, path: string, force: boolean) {
  const { m, raw, fileVersion: base } = copy;
  if (copy.path !== path || copy.uri !== fileCopyUri(m, path)) return false;
  if (lostSaveTarget(copy)) throw new DisplacedDraft();
  const submitted = submission(copy);
  if (!submitted) return false;
  const claim = receipts.claim(copy, m, path);
  if (!claim) throw new FilesError('busy', 'busy');
  const current = () => claim.connected() && claim.current();
  try {
    const { at, body, bom, prefix, text } = submitted;
    let expected: FileWriteExpect = force ? 'force' : base ? { mtime: base.mtime, size: base.size, original: prefix + raw } : 'new';
    if (!force) {
      const prior = await receipts.check(copy);
      if (prior && (!current() || prior.result.kind === 'unknown')) throw new FilesError('write_unconfirmed', 'write_unconfirmed');
      if (prior?.result.kind === 'match') {
        const { text: original, size, mtime } = prior.result;
        if (original === text) {
          receipts.forget(copy);
          publish(copy, at, bom, body, prior.result);
          return true;
        }
        expected = { size, mtime, original };
      }
    }
    const bytes = new TextEncoder().encode(text);
    let version: FileVersion;
    try {
      version = await filesApi.write(m, path, bytes, expected, current);
    } catch (error) {
      if (!(error instanceof FilesError && error.code === 'write_unconfirmed' && claim.current())) throw error;
      receipts.remember(copy, { m, path, at, bom, size: bytes.length, hash: await sha256Hex(bytes), current: claim.current });
      const found = current() ? await receipts.check(copy) : undefined;
      if (!current() || found?.result.kind !== 'match') throw error;
      version = found.result;
    }
    if (!claim.current()) return false;
    receipts.forget(copy);
    publish(copy, at, bom, body, version);
    return true;
  } finally {
    claim.release();
  }
}
