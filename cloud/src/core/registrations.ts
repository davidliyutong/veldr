import { CloudError, type CloudServiceContext } from '../types';
import { randomId, randomToken, sha256Hex } from './crypto';
import { getHubById, registerHub } from './directory';

export const HUB_SESSION_PREFIX = 'hba_';
const TTL = 15 * 60_000;

export interface Publisher {
  accountId: string;
  hubId: string;
  hubPubkey: string;
  registrationId: string;
}

function inactive(): never {
  throw new CloudError(401, 'registration_revoked', 'Hub registration is inactive');
}

// A fresh interactive authorization replaces the registration for this identity.
// Its secret can be exchanged only here. It never authenticates an account API.
export async function enrollPublisher(
  ctx: CloudServiceContext,
  input: { accountId: string; hubId: string; hubPubkey: string; name: string },
) {
  const before = await getHubById(ctx.db, input.hubId);
  if (before && (before.accountId !== input.accountId || before.hubPubkey !== input.hubPubkey))
    throw new CloudError(409, 'hub_changed', 'Hub identity changed');
  const hub = before ?? (await registerHub(ctx, { ...input, published: false }));
  const registration = randomToken(32);
  const registrationId = randomId('reg');
  const result = await ctx.db.run(
    `INSERT OR REPLACE INTO hub_registrations(hub_id,account_id,hub_pubkey,id,secret_hash,created_at)
      SELECT hub_id,account_id,hub_pubkey,?,?,? FROM hub_directory
      WHERE hub_id=? AND account_id=? AND hub_pubkey=? AND EXISTS (SELECT 1 FROM users WHERE id=? AND status='active')`,
    [registrationId, await sha256Hex(registration), ctx.now(), hub.hubId, input.accountId, input.hubPubkey, input.accountId],
  );
  if (!result.changes) inactive();
  return { registration, registrationId, hubId: hub.hubId, accountId: hub.accountId };
}

export async function issuePublisherSession(ctx: CloudServiceContext, hubId: string, secret: string) {
  if (!secret || secret.length > 256) inactive();
  const token = HUB_SESSION_PREFIX + randomToken(32);
  const expiresAt = ctx.now() + TTL;
  const result = await ctx.db.run(
    `INSERT INTO hub_sessions(token_hash, registration_id,expires_at)
      SELECT ?, r.id, ? FROM hub_registrations r
      JOIN users u ON r.account_id=u.id
      JOIN hub_directory h ON h.hub_id=r.hub_id AND h.hub_pubkey=r.hub_pubkey AND h.account_id=r.account_id
      WHERE r.hub_id=? AND r.secret_hash=? AND u.status='active'`,
    [await sha256Hex(token), expiresAt, hubId, await sha256Hex(secret)],
  );
  if (!result.changes) inactive();
  return { token, expiresAt };
}

export async function authenticatePublisher(ctx: CloudServiceContext, token: string): Promise<Publisher> {
  const row = await ctx.db.first<Publisher>(
    `SELECT r.id AS registrationId, r.account_id AS accountId,r.hub_id AS hubId,r.hub_pubkey AS hubPubkey
       FROM hub_sessions s JOIN hub_registrations r ON r.id=s.registration_id
       JOIN users u ON r.account_id=u.id
       JOIN hub_directory h ON h.hub_id=r.hub_id AND h.hub_pubkey=r.hub_pubkey AND h.account_id=r.account_id
       WHERE s.token_hash=? AND s.expires_at>? AND u.status='active'`,
    [await sha256Hex(token), ctx.now()],
  );
  if (!row) throw new CloudError(401, 'publisher_session_expired', 'Sign in again');
  return row;
}

export async function unregisterPublisher(ctx: CloudServiceContext, accountId: string, hubId: string, id: string) {
  const now = ctx.now();
  const where = 'hub_id=? AND account_id=?';
  const match = where + ' AND EXISTS(SELECT 1 FROM hub_registrations WHERE hub_id=? AND account_id=? AND id=?)';
  const args = [hubId, accountId, hubId, accountId, id];
  const results = await ctx.db.batch([
    { sql: `UPDATE hub_directory SET published=0, online=0, updated_at=? WHERE ${match}`, params: [now, ...args] },
    { sql: `UPDATE signaling_tickets SET redeemed_at=? WHERE redeemed_at IS NULL AND ${match}`, params: [now, ...args] },
    { sql: `UPDATE session_leases SET revoked_at=? WHERE revoked_at IS NULL AND ${match}`, params: [now, ...args] },
    { sql: `DELETE FROM hub_registrations WHERE ${where} AND id=?`, params: [hubId, accountId, id] },
  ]);
  if (!results.at(-1)?.changes) throw new CloudError(404, 'registration_not_found', 'Registration not found');
  await ctx.signalingNotifier?.revokeHub?.(hubId, 'registration_revoked');
}

export async function openPairingWindow(ctx: CloudServiceContext, publisher: Publisher) {
  const windowId = randomId('win');
  const expiresAt = ctx.now() + 5 * 60_000;
  const res = await ctx.db.run(
    'UPDATE hub_registrations SET window_id=?,window_expires=? WHERE id=? AND EXISTS (SELECT 1 FROM hub_directory WHERE hub_id=? AND published=1)',
    [windowId, expiresAt, publisher.registrationId, publisher.hubId],
  );
  if (!res.changes) throw new CloudError(409, 'hub_unpublished', 'Publish the Hub first');
  return { windowId, expiresAt };
}

export async function closePairingWindow(ctx: CloudServiceContext, publisher: Publisher, id: string) {
  await ctx.db.batch([
    {
      sql: 'UPDATE hub_registrations SET window_id=NULL, window_expires=NULL WHERE id=? AND window_id=?',
      params: [publisher.registrationId, id],
    },
    {
      sql: "UPDATE pairing_sessions SET status='cancelled' WHERE hub_id=? AND directory_window=? AND status IN ('open','claimed')",
      params: [publisher.hubId, id],
    },
  ]);
}
