// Standalone GUI program window route parser (/m/{machine}/gui/{window}).
// Kept dependency-free so plugins/index.ts can register standaloneRoutes
// without bundling GuiWindowPage or GUI state into the main entry chunk.

/** Parses a GUI window page path: /m/{machine}/gui/{window}. */
export function parseGuiPath(path: string): { m: string; id: number } | undefined {
  const r = /^\/m\/([^/]+)\/gui\/(\d+)\/?$/.exec(path);
  if (!r) return undefined;
  const id = Number(r[2]);
  if (!Number.isSafeInteger(id) || id <= 0) return undefined;
  try {
    return { m: decodeURIComponent(r[1]), id };
  } catch {
    return undefined;
  }
}
