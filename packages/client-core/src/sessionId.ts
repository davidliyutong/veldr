const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Whether s is an agent's session id: a lower-case UUID
 * (agentkinds.ValidSessionID). */
export function isSessionId(s: unknown): s is string {
  return typeof s === 'string' && SESSION_ID.test(s);
}
