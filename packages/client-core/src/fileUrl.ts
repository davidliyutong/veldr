/** URL showing a file of machine m (ranges, for media). Saving one goes
 * through download.ts startDownload, which the downloads panel follows. */
export function fileUrl(m: string, path: string): string {
  return `/api/m/${encodeURIComponent(m)}/file?${new URLSearchParams({ path })}`;
}
