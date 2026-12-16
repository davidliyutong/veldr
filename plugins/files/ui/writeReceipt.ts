// @state file-save | Working copy, path and model revision | file baseline changes or the model moves | verify the submitted bytes once | release the write when the receipt settles | Machine file contents
// @state-input save-receipts | One verified result advances every holder's baseline
import { sha256Hex } from '@workspace/client-core/bytes';
import { boundedBytes } from '@host/responseBody';
import { fileUrl, versionOf, type FileVersion } from '@host/files';
import { fileCopyUri, type WorkingCopy } from '@host/documents';
import { BOM } from '@host/buffer';
import { isMixed, mixedLineEndings, restoreEols } from '@host/eol';
import { filesApi, FilesError, type FileWriteExpect } from './api';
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

// Capture once before any asynchronous verification. A confirmed older
// revision may advance the baseline but must never clear newer typing.
export async function saveCopy(copy: WorkingCopy, path: string, force: boolean) {
  const mode = mixedLineEndings();
  const { m, model, raw, fileVersion: base } = copy;
  if (!model || model.isDisposed?.() || copy.disposed || copy.path !== path || copy.uri !== fileCopyUri(m, path)) return false;
  if (mode === 'readOnly' && isMixed(raw)) return false;
  const claim = receipts.claim(copy, m, path);
  if (!claim) throw new FilesError('busy', 'busy');
  const current = () => claim.connected() && claim.current();
  try {
    const at = model.getAlternativeVersionId();
    const value = model.getValue();
    const body = mode === 'keep' ? restoreEols(raw, value) : value;
    const bom = !!base?.bom;
    const prefix = bom ? BOM : '';
    const text = prefix + body;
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
