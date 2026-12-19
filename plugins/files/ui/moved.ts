import { workingCopies, fileCopyUri, normalizePosix } from '@host/documents';

/** Only the working tree moves. The index keeps its original entry. */
export function moveFileCopies(m: string, from: string, to: string) {
  const root = normalizePosix(from);
  workingCopies.notifyExternalFileSync({ kind: 'changed', m, path: root });
  for (const copy of workingCopies.filesUnder(m, [root])) {
    const path = normalizePosix(to) + copy.path.slice(root.length);
    workingCopies.relocate(copy, fileCopyUri(m, path), path);
  }
}
