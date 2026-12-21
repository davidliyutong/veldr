import { programWindow } from '@workspace/desktop-contract/shellPaths';
import { navigationParams } from '@workspace/hub-contract/path';

/** Parses a GUI window page path: /m/{machine}/gui/{window}. */
export function parseGuiPath(path: string): { m: string; id: number } | undefined {
  const params = navigationParams(programWindow, path.endsWith('/') ? path.slice(0, -1) : path);
  if (!params) return;
  try {
    return { m: decodeURIComponent(params.id!), id: Number(params.positive) };
  } catch {
    return undefined;
  }
}
