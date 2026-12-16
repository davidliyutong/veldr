// An image file of a machine that a text names (a Markdown image beside
// its file, in a preview or a chat): from the media cache
// (state/mediaCache.ts), followed while it is drawn (PluginDef.followFile),
// so that an image a program writes again (a plot regenerated) is shown
// anew. A type the cache does not keep is loaded from its URL.

import type { ImgHTMLAttributes } from 'react';
import { fileUrl } from '../lib/files';
import { useMedia } from '../state/mediaCache';
import { FileWatchService, useService } from '../plugin-host/platform';

export function MachineImage({ m, path, ...img }: { m: string; path: string } & Omit<ImgHTMLAttributes<HTMLImageElement>, 'src'>) {
  const follow = useService(FileWatchService)?.followFile;
  const media = useMedia(m, path, { shown: true, reload: 0, follow });
  const url = fileUrl(m, path);
  if (media?.status === 'error') return <span className="muted">{img.alt}</span>;
  const src = !media
    ? url
    : media.status === 'ready'
      ? media.url
      : media.status === 'direct'
        ? `${url}&v=${encodeURIComponent(media.version ?? '')}`
        : undefined;
  return <img {...img} src={src} />;
}
