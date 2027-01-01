import { isTag } from '@workspace/ui/window';
// An image, video, audio file or PDF of a machine, as large as fits: the
// body of a preview pane (PreviewPane.tsx) for media, of the file editor's
// pane for one, and each side of the Git diff of one.
//
// Images and PDFs come from the media cache (state/mediaCache.ts), shown at
// once when the pane is shown again and read again when their file changes
// (the pane follows it while shown, PluginDef.followFile). A PDF is drawn by
// the PDF viewer plugin (PdfViewerService), which keeps the reader's place
// when it changes. With src, an image's or PDF's bytes come from that URL
// instead (a version of the file in its repository, the Git plugin's diff),
// which is not followed; a change of reload (not its first value) verifies
// them (the diff read its sides again).
//
// Video and audio stream from the file's URL, loaded again when it changes.
// A video's box is the body's from its first frame (.preview-video), its
// picture inside: the sizes the element reports while a slow machine sends
// it (300×150, then the picture's) move nothing.
import { useEffect, useMemo, useRef, useState } from 'react';
import { Image as ImageIcon } from 'lucide-react';
import { openMenu, type MenuEntry } from '@workspace/ui/contextMenu';
import { ErrorState, type StateAction } from '@workspace/ui';
import { t } from '../i18n';
import { copyImage } from '@workspace/session-views/markdown/copyImage';
import { fileUrl } from '../lib/files';
import { useMedia } from '../state/mediaCache';
import { PdfViewerService, useService, type PdfViewerProps } from '../plugin-host/platform';
import { useStore } from '../state/store';
import { mediaExt } from '@workspace/terminal/links';
import { PluginBoundary } from '../plugin-host/PluginBoundary';
import { pluginName } from '../plugin-host/registry';
import { useFollowFile } from './PluginPane';

const imageExt = /\.(png|jpe?g|gif|webp|avif|svg|bmp|ico)$/i;
const videoExt = /\.(mp4|webm|mov|m4v|mkv|ogv)$/i;
const audioExt = /\.(mp3|wav|ogg|flac|m4a|aac|opus)$/i;
const pdfExt = /\.pdf$/i;

/** Whether a path is shown by MediaView (an image, video, audio or PDF). */
export const isMediaPath = (path: string) => mediaExt.test(path);

export function MediaView({
  m,
  path,
  pane,
  shown = true,
  src,
  reload = 0,
  pdf,
  menu,
  errorAction,
}: {
  m: string;
  path: string;
  pane?: string;
  shown?: boolean;
  src?: string;
  reload?: number;
  /** The PDF viewer's own options. */
  pdf?: Pick<PdfViewerProps, 'scroll' | 'storageKey' | 'persist'>;
  /** The file's entries of its context menu (Download, Copy Path,
   * Reveal…), after an image's Copy Image. */
  menu?: () => MenuEntry[];
  /** Optional recovery action (e.g. Go Back in a preview pane) shown on media load failure. */
  errorAction?: StateAction;
}) {
  const [videoError, setVideoError] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const videoRef = useRef<HTMLVideoElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  const machineStatus = useStore((s) => s.machines[m]?.status);
  const prevMachine = useRef({ m, status: machineStatus });
  const follow = useFollowFile();
  // What reload counts from: a pane mounted later reads from the cache.
  const reloaded = useRef(reload);
  const media = useMedia(m, path, { shown, reload: reloadKey + reload - reloaded.current, follow: src ? undefined : follow, src });
  const streamed = videoExt.test(path) || audioExt.test(path);
  // The reader's place in a PDF is kept unless it is a version from src
  // (the Git diff's) or one of views scrolled together, unless they name
  // where to keep it.
  const pdfStorageKey = useMemo(
    () => (pdf?.persist === false ? undefined : (pdf?.storageKey ?? (src || pdf?.scroll ? undefined : { m, pane, path }))),
    [pdf?.persist, pdf?.storageKey, pdf?.scroll, src, m, pane, path],
  );
  useEffect(() => setVideoError(false), [path, reloadKey]);
  useEffect(() => {
    const prev = prevMachine.current;
    prevMachine.current = { m, status: machineStatus };
    if (prev.m === m && prev.status !== 'ready' && machineStatus === 'ready') {
      setVideoError(false);
      setReloadKey((n) => n + 1);
    }
  }, [m, machineStatus]);
  useEffect(() => {
    if (!shown) {
      videoRef.current?.pause();
      audioRef.current?.pause();
    }
  }, [shown]);
  // A video or audio file written again while shown is loaded again.
  useEffect(() => {
    if (!streamed || !shown || !follow) return;
    let seen: string | undefined;
    return follow(m, path, (s) => {
      if (!s.exists) return;
      const v = `${s.size}-${s.mtime}`;
      if (seen !== undefined && seen !== v) setReloadKey((n) => n + 1);
      seen = v;
    });
  }, [m, path, streamed, shown, follow]);
  const url = src ?? fileUrl(m, path);
  const failed =
    media?.status === 'error' &&
    (errorAction ? (
      <div className="pad">
        <ErrorState action={errorAction}>{media.error}</ErrorState>
      </div>
    ) : (
      <div className="error pad">{media.error}</div>
    ));
  // The file's menu on the media itself; an image copies its picture too.
  const onMenu = (e: React.MouseEvent<HTMLElement>) => {
    const img = isTag(e.currentTarget, 'img') ? e.currentTarget : undefined;
    openMenu(e, [
      ...(img ? [{ label: t('preview.copyImage'), icon: <ImageIcon />, run: () => void copyImage(img) }, 'sep' as const] : []),
      ...(menu?.() ?? []),
    ]);
  };
  if (streamed && failed) return failed;
  return (
    <>
      {imageExt.test(path) &&
        media &&
        (failed ||
          (media.status === 'loading' ? (
            <div className="pad muted">{t('preview.loading')}</div>
          ) : media.status === 'direct' ? (
            <img src={`${url}&v=${encodeURIComponent(media.version ?? '')}`} alt={path} onContextMenu={onMenu} />
          ) : (
            <img src={media.url} alt={path} onContextMenu={onMenu} />
          )))}
      {videoExt.test(path) &&
        (videoError ? (
          errorAction ? (
            <div className="pad">
              <ErrorState action={errorAction}>{t('preview.videoUnsupported')}</ErrorState>
            </div>
          ) : (
            <div className="pad muted">{t('preview.videoUnsupported')}</div>
          )
        ) : (
          <video
            key={reloadKey}
            ref={videoRef}
            className="preview-video"
            src={url}
            controls
            autoPlay={shown}
            loop
            muted
            playsInline
            onError={() => setVideoError(true)}
            onContextMenu={menu && onMenu}
          />
        ))}
      {audioExt.test(path) && <audio key={reloadKey} ref={audioRef} src={url} controls autoPlay={shown} onContextMenu={menu && onMenu} />}
      {pdfExt.test(path) &&
        media &&
        (failed || (
          <PdfMedia
            blob={media.status === 'ready' ? media.blob : undefined}
            url={media.status === 'direct' ? url : undefined}
            version={media.version}
            title={path}
            shown={shown}
            {...pdf}
            storageKey={pdfStorageKey}
            menu={menu}
          />
        ))}
    </>
  );
}

/** A PDF, drawn by the PDF viewer plugin once it has loaded; its faults stay
 * inside its boundary. */
function PdfMedia(props: PdfViewerProps) {
  const viewer = useService(PdfViewerService);
  return (
    <PluginBoundary plugin={pluginName('pdf')} pluginId="pdf" resetKey={props.title}>
      {viewer ? <viewer.PdfView {...props} /> : <div className="pad muted">{t('preview.loading')}</div>}
    </PluginBoundary>
  );
}
