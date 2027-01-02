import { RemoteErrorCode } from '../../../packages/hub-contract/src/remote.ts';
import { Fail } from '../lib/fail.ts';
import type { CloudSession, CloudHttpClient } from './http.ts';

export interface PublisherGrant extends Omit<CloudSession, 'token'> {
  readonly registrationId: string;
  readonly registration: string;
}

export function sanitizeHubName(name: string, fallback: string): string {
  const cleaned = name
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .trim()
    .slice(0, 64);
  return cleaned || fallback.slice(0, 64);
}

/** Why the Cloud did not register the hub, as the UI names it; undefined for
 * a failure of something else. */
export function registrationError(error: unknown): RemoteErrorCode | undefined {
  if (!(error instanceof Fail)) return undefined;
  const { CloudOutdated, CloudPublishFailed, CloudUnreachable } = RemoteErrorCode;
  return [CloudOutdated, CloudPublishFailed, CloudUnreachable].find((code) => code === error.code);
}

// A rejected account session stays `unauthenticated`: its owner retires it.
function refused(error: unknown): never {
  if (!(error instanceof Fail) || error.code === 'unauthenticated') throw error;
  // Registering creates what is missing, so only the route itself can be.
  if (error.code === 'not_found') throw new Fail(RemoteErrorCode.CloudOutdated, 502, error.message);
  if (error.code === 'upstream_unreachable') throw new Fail(RemoteErrorCode.CloudUnreachable, 502, error.message);
  throw new Fail(RemoteErrorCode.CloudPublishFailed, 502, error.message);
}

/** The user token authorizes exactly one enrollment. Only this result goes to
 * the built-in Hub, which has no use for the desktop's account session. */
export async function registerPublisher(
  http: CloudHttpClient,
  session: CloudSession,
  hub: { hubId: string; hubPubkey: string; name: string },
  signal: AbortSignal,
): Promise<PublisherGrant> {
  const { url, user, token, savedAt } = session;
  const result = await http
    .cloudJson<{ registration: string; registrationId: string; hubId: string; accountId: string }>(
      url,
      '/v1/hubs/' + encodeURIComponent(hub.hubId) + '/registration',
      {
        method: 'POST',
        token,
        signal,
        body: { name: sanitizeHubName(hub.name, hub.hubId), hubPubkey: hub.hubPubkey },
      },
    )
    .catch(refused);
  if (
    result.accountId !== user.id ||
    result.hubId !== hub.hubId ||
    typeof result.registrationId !== 'string' ||
    !result.registrationId ||
    typeof result.registration !== 'string' ||
    !result.registration ||
    result.registration === token
  )
    throw new Fail(RemoteErrorCode.CloudPublishFailed, 502, 'Invalid registration receipt');
  return { url, user, savedAt, registrationId: result.registrationId, registration: result.registration };
}
