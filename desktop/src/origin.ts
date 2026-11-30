// The app's origin, where its windows' pages are: https, so that they are
// a secure context and code-server's resources and CacheStorage work as on
// a site; under .localhost, which names this computer only. The app's
// session intercepts it (protocol.ts): no request to it leaves the app,
// and nothing listens for it.
//
// Isolated VS Code panes run on per-(hubId, machineId) origins
// `https://<machineLabel>.code.<hubLabel>.<slug>.localhost` in dedicated
// partitions `persist:code-<hubLabel>_<machineLabel>` so workbench scripts
// and extensions cannot read the UI origin or other machines' workbenches.
// Kept free of Node-only imports so sandboxed preloads can import it directly.
import { APP_SLUG } from '../../web/src/brand';

export const APP_HOST = `${APP_SLUG}.localhost`;
export const APP_ORIGIN = `https://${APP_HOST}`;

export const CODE_PARTITION_PREFIX = 'persist:code-';

/** RFC 1123 lowercase DNS label (1..63 chars, alphanumeric + interior hyphens). */
export const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

const ESCAPED_APP_HOST = APP_HOST.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const CODE_ORIGIN_RE = new RegExp(
  `^https://([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\\.code\\.([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\\.${ESCAPED_APP_HOST}$`,
);

export interface ParsedCodeOrigin {
  readonly hubLabel: string;
  readonly machineLabel: string;
}

/** Parses an isolated VS Code origin `https://<machineLabel>.code.<hubLabel>.<slug>.localhost`. */
export function parseCodeOrigin(origin: string): ParsedCodeOrigin | undefined {
  const m = CODE_ORIGIN_RE.exec(origin);
  if (!m) return undefined;
  return { machineLabel: m[1]!, hubLabel: m[2]! };
}

/** Whether `origin` is a valid isolated VS Code origin for this app. */
export function isCodeOrigin(origin: string): boolean {
  return parseCodeOrigin(origin) !== undefined;
}

/** Builds the isolated VS Code host `<machineLabel>.code.<hubLabel>.<slug>.localhost`. */
export function codeHostForLabels(hubLabel: string, machineLabel: string): string {
  if (!DNS_LABEL_RE.test(hubLabel) || !DNS_LABEL_RE.test(machineLabel)) {
    throw new Error('invalid code origin DNS label');
  }
  return `${machineLabel}.code.${hubLabel}.${APP_HOST}`;
}

/** Builds the isolated VS Code origin `https://<machineLabel>.code.<hubLabel>.<slug>.localhost`. */
export function codeOriginForLabels(hubLabel: string, machineLabel: string): string {
  return `https://${codeHostForLabels(hubLabel, machineLabel)}`;
}

/** Builds the collision-free isolated VS Code partition `persist:code-<hubLabel>_<machineLabel>`.
 * Because `DNS_LABEL_RE` permits only `[a-z0-9-]`, `_` never appears in either label, so
 * distinct `(hubLabel, machineLabel)` pairs (e.g. `('hub-a', 'b')` vs `('hub', 'a-b')`) never collide. */
export function codePartitionForLabels(hubLabel: string, machineLabel: string): string {
  if (!DNS_LABEL_RE.test(hubLabel) || !DNS_LABEL_RE.test(machineLabel)) {
    throw new Error('invalid code partition DNS label');
  }
  return `${CODE_PARTITION_PREFIX}${hubLabel}_${machineLabel}`;
}
