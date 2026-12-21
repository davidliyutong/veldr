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

/** The user token authorizes exactly one enrollment. Only this result goes to
 * the built-in Hub, which has no use for the desktop's account session. */
export async function registerPublisher(
  http: CloudHttpClient,
  session: CloudSession,
  hub: { hubId: string; hubPubkey: string; name: string },
  signal: AbortSignal,
): Promise<PublisherGrant> {
  const { url, user, token, savedAt } = session;
  const result = await http.cloudJson<{ registration: string; registrationId: string; hubId: string; accountId: string }>(
    url,
    '/v1/hubs/' + encodeURIComponent(hub.hubId) + '/registration',
    {
      method: 'POST',
      token,
      signal,
      body: { name: sanitizeHubName(hub.name, hub.hubId), hubPubkey: hub.hubPubkey },
    },
  );
  if (
    result.accountId !== user.id ||
    result.hubId !== hub.hubId ||
    typeof result.registrationId !== 'string' ||
    !result.registrationId ||
    typeof result.registration !== 'string' ||
    !result.registration ||
    result.registration === token
  )
    throw new Fail('upstream_error', 502, 'Invalid registration receipt');
  return { url, user, savedAt, registrationId: result.registrationId, registration: result.registration };
}
