import { APP_NAME } from '@workspace/client-core/brand';
import { confirmDialog } from '@workspace/ui/dialogState';
import { host } from '@host/desktop';
import { t } from '@host/i18n';

/** Granted, denied or unknown, for files (the app) and terminals
 * with the executable that macOS checks. */
export type Access = 'granted' | 'denied' | 'unknown';
export interface PrivacyState {
  files: Access;
  terminals: Access;
  /** The terminals' program (the terminal core's): its path and kind. */
  hc: string;
  kind?: 'internal' | 'herdr-core';
}

const accessValues: readonly string[] = ['granted', 'denied', 'unknown'];
const access = (v: unknown): Access => (accessValues.includes(v as string) ? (v as Access) : 'unknown');

/** The access of machine m's processes; all unknown when the hub cannot
 * tell (machine offline, an error). */
export async function fetchPrivacy(m: string, signal: AbortSignal): Promise<PrivacyState> {
  try {
    const res = await fetch(`/api/m/${encodeURIComponent(m)}/privacy`, { signal });
    if (res.ok) {
      const body = (await res.json()) as Partial<PrivacyState>;
      return {
        files: access(body.files),
        terminals: access(body.terminals),
        hc: typeof body.hc === 'string' ? body.hc : '',
        ...(body.kind === 'internal' || body.kind === 'herdr-core' ? { kind: body.kind } : {}),
      };
    }
  } catch {
    /* unknown */
  }
  return { files: 'unknown', terminals: 'unknown', hc: '' };
}

/** Quits the app and opens it again, after asking. */
export async function relaunchApp() {
  const fda = host().fullDiskAccess;
  if (!fda.available) return;
  const ok = await confirmDialog({
    title: t('fda.relaunchTitle', { app: APP_NAME }),
    message: t('fda.relaunchInfo'),
    confirm: t('fda.relaunchConfirm'),
  });
  if (ok) fda.relaunch();
}
