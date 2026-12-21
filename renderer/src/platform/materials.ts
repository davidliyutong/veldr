// The materials of the desktop app's windows (spec/tokens.json `materials`,
// the setting window.material): the first is the page's own opaque
// background; any other is a material of the system the desktop shell draws
// behind the page (macOS vibrancy, Windows 11 acrylic; desktop/src/material.ts).
// The page lets it through only while the shell draws it (<html
// data-material="id">, styles/material.css), so a browser, Linux or an
// older Windows keeps the opaque background whatever the setting says.
import tokens from '../../../spec/tokens.json';
import { host, type MaterialPort } from '../host';

export interface Material {
  id: string;
  /** The vibrancy of macOS the shell draws. */
  mac?: string;
  /** The system backdrop of Windows 11 the shell draws. */
  windows?: string;
  /** The chrome's opacity as a share of the terminals'. */
  chrome?: number;
}

export const materials: readonly Material[] = tokens.materials;

export const DEFAULT_MATERIAL = materials[0].id;

type MaterialSource = Partial<Pick<MaterialPort, 'materials'>> | undefined;

/** The data-material attribute for a material: its id while the shell
 * draws it; none for the opaque one, an unknown id (a newer client's) or a
 * material this shell cannot draw. */
export function materialAttribute(id: string | undefined, source: MaterialSource = host().material): string | undefined {
  return id && id !== DEFAULT_MATERIAL && source?.materials?.includes(id) ? id : undefined;
}

/** Whether the setting's rows mean anything here: in a shell that draws a
 * material. */
export function materialsAvailable(source: MaterialSource = host().material): boolean {
  return !!source?.materials?.some((id) => id !== DEFAULT_MATERIAL);
}

/** How opaque the terminals' own background is drawn, 0 to 1: the opacity
 * setting while the shell draws a material, else 1. */
export function backgroundAlpha(material: string | undefined, opacity: unknown, source: MaterialSource = host().material): number {
  if (!materialAttribute(material, source)) return 1;
  const v = typeof opacity === 'number' && Number.isFinite(opacity) ? opacity / 100 : 1;
  return Math.min(1, Math.max(0, v));
}
