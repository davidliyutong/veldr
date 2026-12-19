import { commandWindow } from '@workspace/ui/window';
// The Git plugin's diff of binary files (DiffPane.tsx). An image or a PDF
// (the types the previews' media cache keeps, state/mediaCache.ts) is shown
// as each version has it: the old beside the new (side by side), or in one
// place (inline: two images crossfaded with a slider, a PDF
// switched between them), each named by where it comes from, with its size;
// a file one side does not have shows the other alone (added, deleted). Two
// PDFs side by side scroll together; inline, the other one opens where the
// reader was. The working tree's version comes from
// the file route, followed as a preview follows its file; the index's,
// HEAD's and a revision's from the raw route (gitApi.rawUrl), verified when
// the diff reads its sides again. Any other binary file is told by its
// versions' sizes and whether its contents changed. Each version can be
// downloaded: from its context menu, or from the row of a binary file's.

import { useMemo, useState } from 'react';
import { Download } from 'lucide-react';
import type { MenuEntry } from '@workspace/ui/contextMenu';
import { canDownload, startDownload } from '@host/transfers';
import { t } from '@host/i18n';
import { formatSize } from '@host/files';
import { mediaLimits, mediaType } from '@host/mediaCache';
import { MediaView } from '@host/media';
import { ScrollLink } from '@host/scrollLink';
import { gitApi, type Blob, type Source } from './api';
import { Badge, EmptyState, IconButton, PaneHeaderSlot, Segmented, Tooltip } from '@workspace/ui';
import { baseName, join, short } from './ops';

/** Download of a version: the working tree's as the file's download (not
 * from the desktop app's own machine, where the file is already), any
 * other from the raw route, saved under the file's name. */
function downloadEntries(m: string, repo: string, spec: SideSpec): MenuEntry[] {
  const label = t('git.diff.downloadVersion', { version: sideLabel(spec) });
  if (spec.source === 'worktree')
    return canDownload(m) ? [{ label, icon: <Download />, run: () => void startDownload(m, [join(repo, spec.path)]) }] : [];
  return [
    {
      label,
      icon: <Download />,
      run: () => {
        const a = commandWindow()?.document.createElement('a');
        a.href = gitApi.rawUrl(m, repo, spec.path, spec.source as Exclude<Source, 'worktree'>, spec.parent);
        a.download = baseName(spec.path);
        a.rel = 'noopener';
        a.click();
      },
    },
  ];
}

/** Where a side of a diff is read from: a file of the repository (its path
 * from the top level) at a source, with parent of the source's parent. */
export interface SideSpec {
  path: string;
  source: Source;
  parent?: number;
}

/** Both sides of a diff, with where they were read from (no left side for
 * an untracked file). */
export interface Sides {
  left: Blob;
  right: Blob;
  leftSpec?: SideSpec;
  rightSpec: SideSpec;
}

/** How a diff shows its files: media when one is binary (or too large to
 * compare as text) and every version there is an image or a PDF; binary
 * for any other binary file; undefined for text. */
export function binaryKind(s: Sides): 'media' | 'binary' | undefined {
  const both = [
    { blob: s.left, spec: s.leftSpec },
    { blob: s.right, spec: s.rightSpec },
  ];
  if (!both.some((x) => x.blob.binary || x.blob.tooLarge)) return undefined;
  if (both.every((x) => !x.blob.exists || (x.spec && mediaType(x.spec.path)))) return 'media';
  return s.left.binary || s.right.binary ? 'binary' : undefined;
}

/** What happened to a file's contents between the sides; undefined when
 * neither its size nor its digest tells. */
export function contentChange(l: Blob, r: Blob): 'added' | 'deleted' | 'changed' | 'same' | undefined {
  if (!l.exists) return r.exists ? 'added' : undefined;
  if (!r.exists) return 'deleted';
  if (l.size !== r.size) return 'changed';
  if (l.digest && r.digest) return l.digest === r.digest ? 'same' : 'changed';
  return undefined;
}

/** What a side is called: where it comes from. */
export function sideLabel(s: SideSpec): string {
  switch (s.source) {
    case 'worktree':
      return t('git.diff.side.worktree');
    case 'index':
      return t('git.diff.side.index');
    case 'head':
      return 'HEAD';
  }
  if (!s.parent) return short(s.source);
  return s.parent > 1
    ? t('git.diff.side.parentN', { rev: short(s.source), n: s.parent })
    : t('git.diff.side.parent', { rev: short(s.source) });
}

/** A version shown. */
interface Shown {
  key: 'old' | 'new';
  blob: Blob;
  spec: SideSpec;
  /** added or deleted: the other side does not have it. */
  note?: 'added' | 'deleted';
}

function shownSides(s: Sides): Shown[] {
  const out: Shown[] = [];
  if (s.left.exists && s.leftSpec) out.push({ key: 'old', blob: s.left, spec: s.leftSpec, note: s.right.exists ? undefined : 'deleted' });
  if (s.right.exists) out.push({ key: 'new', blob: s.right, spec: s.rightSpec, note: s.left.exists ? undefined : 'added' });
  return out;
}

const isImage = (path: string) => mediaType(path)?.startsWith('image/') ?? false;

/** A version's name, size and what happened to it. */
function Head({ side }: { side: Shown }) {
  return (
    <>
      <span className="git-media-label ellipsis">{sideLabel(side.spec)}</span>
      <span className="muted small">{formatSize(side.blob.size)}</span>
      {side.note && <Badge className={`git-media-note ${side.note}`}>{t(`git.diff.${side.note}`)}</Badge>}
    </>
  );
}

/** A version's picture or document: the working tree's from the file
 * route, any other from the raw route, unless larger than the hub sends. */
function Body({ m, repo, side, reload, scroll }: { m: string; repo: string; side: Shown; reload: number; scroll?: ScrollLink }) {
  const { spec, blob } = side;
  if (spec.source !== 'worktree' && blob.size > mediaLimits.file)
    return <EmptyState>{t('git.diff.previewTooLarge', { size: formatSize(blob.size) })}</EmptyState>;
  const src = spec.source === 'worktree' ? undefined : gitApi.rawUrl(m, repo, spec.path, spec.source, spec.parent);
  // Each version is a PDF of its own: its pages and zoom over it, not in
  // the diff pane's header, which has one place for them.
  return (
    <PaneHeaderSlot.Provider value={null}>
      <MediaView
        m={m}
        path={join(repo, spec.path)}
        src={src}
        reload={reload}
        pdf={{ ...(scroll ? { scroll } : {}), persist: false }}
        menu={() => downloadEntries(m, repo, spec)}
      />
    </PaneHeaderSlot.Provider>
  );
}

/** Images and PDFs as each version has them (above). reload: changed when
 * the diff read its sides again. */
export function MediaDiff({ m, repo, sides, inline, reload }: { m: string; repo: string; sides: Sides; inline: boolean; reload: number }) {
  const shown = shownSides(sides);
  const scroll = useMemo(() => new ScrollLink(), []);
  // Inline: how much of the new image shows over the old, and which PDF.
  const [fade, setFade] = useState(1);
  const [pick, setPick] = useState<'old' | 'new'>('new');
  if (inline && shown.length === 2) {
    const [old, now] = shown;
    if (isImage(old.spec.path) && isImage(now.spec.path))
      return (
        <div className="git-media" data-layout="inline">
          <div className="git-media-side">
            <div className="git-media-head">
              <button className={`git-media-pick${fade === 0 ? ' on' : ''}`} aria-pressed={fade === 0} onClick={() => setFade(0)}>
                <Head side={old} />
              </button>
              <Tooltip content={t('git.diff.fade')}>
                <input
                  className="git-media-fade"
                  type="range"
                  min={0}
                  max={1}
                  step={0.01}
                  value={fade}
                  aria-label={t('git.diff.fade')}
                  onChange={(e) => setFade(Number(e.target.value))}
                />
              </Tooltip>
              <button className={`git-media-pick${fade === 1 ? ' on' : ''}`} aria-pressed={fade === 1} onClick={() => setFade(1)}>
                <Head side={now} />
              </button>
            </div>
            <div className="git-media-body git-media-stack">
              <div className="git-media-layer" data-side="old" style={{ opacity: 1 - fade }}>
                <Body m={m} repo={repo} side={old} reload={reload} />
              </div>
              <div className="git-media-layer" data-side="new" style={{ opacity: fade }}>
                <Body m={m} repo={repo} side={now} reload={reload} />
              </div>
            </div>
          </div>
        </div>
      );
    const side = pick === 'old' ? old : now;
    return (
      <div className="git-media" data-layout="inline">
        <div className="git-media-side">
          <div className="git-media-head">
            <Segmented<'old' | 'new'>
              size="sm"
              aria-label={t('git.diff.versions')}
              value={side.key}
              onChange={setPick}
              options={shown.map((s) => ({ value: s.key, label: <Head side={s} /> }))}
            />
          </div>
          <div className="git-media-body" data-side={side.key}>
            <Body key={side.key} m={m} repo={repo} side={side} reload={reload} scroll={scroll} />
          </div>
        </div>
      </div>
    );
  }
  const linked = shown.length === 2 && shown.every((s) => mediaType(s.spec.path) === 'application/pdf');
  return (
    <div className="git-media" data-layout="side">
      {shown.map((s) => (
        <div key={s.key} className="git-media-side">
          <div className="git-media-head">
            <Head side={s} />
          </div>
          <div className="git-media-body" data-side={s.key}>
            <Body m={m} repo={repo} side={s} reload={reload} scroll={linked ? scroll : undefined} />
          </div>
        </div>
      ))}
    </div>
  );
}

/** Any other binary file: the notice, each version's size, and whether
 * its contents changed. */
export function BinaryNote({ m, repo, name, sides }: { m: string; repo: string; name: string; sides: Sides }) {
  const change = contentChange(sides.left, sides.right);
  const rows = [...(sides.leftSpec ? [{ spec: sides.leftSpec, blob: sides.left }] : []), { spec: sides.rightSpec, blob: sides.right }];
  return (
    <div className="git-binary">
      <div className="muted">{t('git.diff.binary', { name })}</div>
      <table className="git-binary-sizes">
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              <th>{sideLabel(r.spec)}</th>
              <td>{r.blob.exists ? formatSize(r.blob.size) : t('git.diff.absent')}</td>
              <td>
                {r.blob.exists &&
                  downloadEntries(m, repo, r.spec).map((e) =>
                    e === 'sep' ? null : <IconButton key={e.label} icon={Download} label={e.label} onPress={() => e.run?.()} />,
                  )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {change && <div className="git-binary-change">{t(`git.diff.content.${change}`)}</div>}
    </div>
  );
}
