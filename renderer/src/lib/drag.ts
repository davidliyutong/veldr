// What a drag over the page carries, read from its types alone (the items
// themselves are readable only once it drops).

/** Whether a drag carries files from outside the page. */
export function carriesFiles(dt: DataTransfer | null): boolean {
  return !!dt && Array.from(dt.types).includes('Files');
}
