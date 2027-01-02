import { APP_NAME } from '@workspace/client-core/brand';
import { confirmDialog } from '@workspace/ui/dialogState';
import { host } from '@host/desktop';
import { t } from '@host/i18n';
import type { PrivacyGrant } from '@workspace/desktop-contract';

export type Permission = PrivacyGrant['permission'];
export type Access = 'granted' | 'denied' | 'unknown';
/** Whether the app's processes and the terminals have each permission, with
 * the executable that macOS checks for the terminals. */
export interface PrivacyState extends Record<Permission, { app: Access; terminals: Access }> {
  /** The terminals' program (the terminal core's): its path and kind. */
  hc: string;
  kind: 'internal' | 'herdr-core';
}

const accessValues: readonly string[] = ['granted', 'denied', 'unknown'];
const access = (v: unknown): Access => (accessValues.includes(v as string) ? (v as Access) : 'unknown');

/** GET /api/m/{id}/privacy. */
interface PrivacyAnswer {
  files?: unknown;
  terminals?: unknown;
  accessibility?: { app?: unknown; terminals?: unknown };
  hc?: unknown;
  kind?: unknown;
}

/** The access of machine m's processes; all unknown when the hub cannot
 * tell (machine offline, an error). */
export async function fetchPrivacy(m: string, signal?: AbortSignal): Promise<PrivacyState> {
  try {
    const res = await fetch(`/api/m/${encodeURIComponent(m)}/privacy`, { signal });
    if (res.ok) {
      const body = (await res.json()) as PrivacyAnswer;
      return {
        fullDiskAccess: { app: access(body.files), terminals: access(body.terminals) },
        accessibility: { app: access(body.accessibility?.app), terminals: access(body.accessibility?.terminals) },
        hc: typeof body.hc === 'string' ? body.hc : '',
        kind: body.kind === 'herdr-core' ? body.kind : 'internal',
      };
    }
  } catch {
    /* unknown */
  }
  const unknown = { app: 'unknown', terminals: 'unknown' } as const;
  return { fullDiskAccess: unknown, accessibility: unknown, hc: '', kind: 'internal' };
}

/** The programs not known to have a permission. */
export function missing(state: PrivacyState, permission: Permission): PrivacyGrant['programs'] {
  const { app, terminals } = state[permission];
  return [...(terminals === 'granted' ? [] : [state.kind]), ...(app === 'granted' ? [] : ['app' as const])];
}

/** Quits the app and opens it again, after asking. */
export async function relaunchApp() {
  const { privacy } = host();
  if (!privacy.available) return;
  const ok = await confirmDialog({
    title: t('fda.relaunchTitle', { app: APP_NAME }),
    message: t('fda.relaunchInfo'),
    confirm: t('fda.relaunchConfirm'),
  });
  if (ok) privacy.relaunch();
}
