// Grok's subscription: the account ~/.grok/auth.json ($GROK_HOME) is
// signed in to, its credits as Grok's CLI reads them, and its plan.
//
//   - A token that has not ended: GET /v1/billing?format=credits and
//     /v1/settings of the CLI's proxy, with that token.
//   - An ended token is never sent. On a manual refresh, or while the panel
//     is watched, Grok's CLI is asked instead: `grok agent stdio`, ACP's
//     initialize, then the CLI's own x.ai/billing (_x.ai/billing on the
//     wire), which answers the credits and the plan. The CLI renews its
//     sign-in itself as it starts, under its own lock, and writes it back:
//     nothing here renews or writes it (the refresh token is good once, and
//     the lock and the sign-in's proof are the CLI's). x.ai/billing takes
//     the token the CLI has when asked, so one asked before the renewal
//     ended is asked again. Over ACP the CLI signs in only when its client
//     asks it to, which this one never does (`grok models` may start a
//     sign-in in the browser). A run that gave no billing is not repeated
//     within grokBackoffMs while auth.json stays as it was, unless by hand;
//     it ends after grokMs, its process group with it (run.ts).
//   - The answer is proto3 JSON, which leaves a zero out: as the CLI reads
//     it, a period without a percentage is one nothing was used in yet,
//     and the on-demand ratio is no share of the plan's pool. On-demand and
//     prepaid credits are USD cents, counted only when there are any.
import { stat } from 'node:fs/promises';
import { posix } from 'node:path';
import { NAME } from '../../../backend/shared/lib/brand.ts';
import { waitForResult } from '../../../backend/shared/lib/wait.ts';
import { RequestError, client, ndJsonStream } from '../../../backend/shared/vendor/acp.ts';
import {
  MODEL,
  MONTHLY,
  SESSION,
  WEEKLY,
  arr,
  clampPct,
  expand,
  findProgram,
  first,
  getenv,
  isObj,
  nowSec,
  num,
  obj,
  skipped,
  skips,
  sleep,
  str,
  text,
  timeOf,
  win,
  type Account,
  type Credits,
  type LimitsOptions,
  type UsageEnv,
} from './env.ts';
import { failed, getJSON } from './http.ts';
import { talk, type Pipes } from './run.ts';

/** The longest line taken from Grok's CLI. */
const MAX_MESSAGE = 1 << 20;
/** ACP's error of a call that needs a sign-in first: asked again, it stays one. */
const AUTH_REQUIRED = -32000;
/** How often x.ai/billing is asked at most in one run. */
const BILLING_TRIES = 3;

export function grokHome(e: UsageEnv): string {
  const h = getenv(e, 'GROK_HOME');
  return h ? expand(e.home, h) : posix.join(e.home, '.grok');
}

/** The Grok subscription's credits: ~/.grok/auth.json (an entry per
 * issuer scope; x.ai's own first), its proxy's billing and settings, or
 * the CLI's for a token that ended. */
export async function grokAccounts(e: UsageEnv, o: LimitsOptions): Promise<Account[]> {
  const file = posix.join(grokHome(e), 'auth.json');
  const t = await text(file);
  if (t === null) return [{ provider: 'grok', status: 'missing' }];
  let entries: Record<string, unknown>;
  try {
    const v: unknown = JSON.parse(t);
    if (!isObj(v)) throw new Error('not an object');
    entries = v;
  } catch {
    return [{ provider: 'grok', status: 'missing', code: 'bad_credentials' }];
  }
  const xai = (k: string) => k.startsWith('https://auth.x.ai::');
  const keys = Object.keys(entries).sort((a, b) => (xai(a) !== xai(b) ? (xai(a) ? -1 : 1) : a < b ? -1 : a > b ? 1 : 0));
  // Each entry on its own: one without a key lends nothing to the next.
  const k = keys.find((k) => str(obj(entries[k]).key) !== '');
  if (k === undefined) return [{ provider: 'grok', status: 'missing', code: 'no_key' }];
  const entry = obj(entries[k]);
  const a: Account = { provider: 'grok', id: str(entry.user_id), email: str(entry.email), source: 'api', status: '' };
  if (skips(o, 'grok', a.id)) return [skipped(a)];
  const exp = timeOf(entry.expires_at);
  if (exp > 0 && exp < nowSec(e)) return [await fromCli(e, o, a, file)];
  const headers = { Authorization: `Bearer ${str(entry.key)}`, 'X-XAI-Token-Auth': 'xai-grok-cli' };
  try {
    parseGrokBilling(a, await getJSON(e, 'grokBilling', headers));
  } catch (err) {
    return [failed(a, err)];
  }
  try {
    const s = await getJSON(e, 'grokSettings', headers);
    a.plan = str(first(s, 'subscription_tier_display', 'subscriptionTierDisplay'));
  } catch {
    // no plan
  }
  return [{ ...a, status: 'ok', asOf: nowSec(e) }];
}

/** A file's size and time; "" when it is not there. */
async function stampOf(p: string): Promise<string> {
  try {
    const st = await stat(p);
    return `${st.size}:${Math.trunc(st.mtimeMs)}`;
  } catch {
    return '';
  }
}

/** The credits and plan Grok's CLI tells for account a, whose token in
 * file ended; stale (token_expired) when it is not asked or tells none. */
async function fromCli(e: UsageEnv, o: LimitsOptions, a: Account, file: string): Promise<Account> {
  const ended: Account = { ...a, status: 'stale', code: 'token_expired' };
  if (!o.force && !o.watching) return ended;
  const bin = await findProgram(e, 'grok', posix.join(grokHome(e), 'bin'));
  if (!bin) return ended;
  const last = e.memo.grokFailed.get(file);
  if (!o.force && last && e.now() - last.at < e.t.grokBackoffMs && last.stamp === (await stampOf(file))) return ended;
  let r: Record<string, unknown> | undefined;
  try {
    r = await (e.talk ?? talk)(
      bin,
      ['agent', 'stdio'],
      { env: { ...e.env, NO_COLOR: '1' }, ms: e.t.grokMs, signal: e.signal, signIn: true },
      (pipes, signal) => cliBilling(e, pipes, signal),
    );
  } catch {
    // no billing
  }
  // A run the poll cut short says nothing about the CLI.
  if (e.signal.aborted) return ended;
  if (!r) {
    e.memo.grokFailed.set(file, { at: e.now(), stamp: await stampOf(file) });
    return ended;
  }
  e.memo.grokFailed.delete(file);
  const b: Account = { ...a, source: 'cli', status: '' };
  parseGrokBilling(b, r);
  b.plan = str(r.subscription_tier);
  return { ...b, status: 'ok', asOf: nowSec(e) };
}

/** The CLI's billing over ACP: initialize, then x.ai/billing, asked again
 * after grokRetryMs while the CLI may still be renewing its sign-in (not
 * when it needs one). */
async function cliBilling(e: UsageEnv, pipes: Pipes, signal: AbortSignal): Promise<Record<string, unknown>> {
  const lines = ndJsonStream(pipes.stdin, pipes.stdout, { maxMessageBytes: MAX_MESSAGE });
  const conn = client({ name: NAME }).connect({ readable: lines.readable, writable: lines.writable });
  const ask = (method: string, params: unknown) => waitForResult(conn.agent.request<unknown, unknown>(method, params), signal);
  try {
    await ask('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    for (let i = 1; ; i++) {
      try {
        const r = await ask('_x.ai/billing', {});
        if (!isObj(r)) throw new Error('not an object');
        return r;
      } catch (err) {
        if (i >= BILLING_TRIES || signal.aborted || (err instanceof RequestError && err.code === AUTH_REQUIRED)) throw err;
        await sleep(e.t.grokRetryMs, signal);
      }
    }
  } finally {
    conn.close();
  }
}

/** The kind of the credits' window, told by its period's length: a week
 * for the subscriptions Grok's CLI has, also when the answer gives none. */
function grokPeriodKind(sec: number): string {
  if (sec <= 0) return WEEKLY;
  if (sec <= 86400) return SESSION;
  if (sec < 20 * 86400) return WEEKLY;
  return MONTHLY;
}

/** Reads a billing answer ({config} or the config itself) as Grok's CLI
 * does: config.creditUsagePercent, else the deprecated used over
 * monthlyLimit, else 0 for an answer with a period; the period
 * (currentPeriod, else the deprecated billingPeriodStart/End); the share of
 * each product; on-demand use and cap and the prepaid balance, in USD. */
export function parseGrokBilling(a: Account, m: Record<string, unknown>): void {
  const c = isObj(m.config) ? m.config : m;
  const windows = (a.windows ??= []);
  const period = obj(c.currentPeriod);
  const start = timeOf(period.start) || timeOf(c.billingPeriodStart);
  const end = timeOf(period.end) || timeOf(c.billingPeriodEnd);
  const sec = start > 0 && end > start ? end - start : 0;
  const cents = (v: unknown) => num(obj(v).val);
  const included = cents(c.monthlyLimit);
  let pct = num(c.creditUsagePercent);
  if (pct === undefined && included !== undefined && included > 0) pct = ((cents(c.used) ?? 0) / included) * 100;
  if (pct === undefined && end > 0) pct = 0;
  if (pct !== undefined) windows.push(win(grokPeriodKind(sec), clampPct(pct), end, sec));
  for (const x of arr(c.productUsage)) {
    const xo = obj(x);
    const label = str(first(xo, 'product', 'name', 'label', 'model'));
    const p = num(first(xo, 'usagePercent', 'creditUsagePercent', 'percent', 'usedPercent'));
    if (!label || p === undefined) continue;
    windows.push(win(MODEL, clampPct(p), end, sec, label));
  }
  const used = cents(c.onDemandUsed) ?? 0;
  const cap = cents(c.onDemandCap) ?? 0;
  const prepaid = cents(c.prepaidBalance) ?? 0;
  if (used > 0 || cap > 0 || prepaid > 0) {
    const cr: Credits = {};
    if (used > 0 || cap > 0) {
      cr.used = used / 100;
      cr.limit = cap / 100;
    }
    if (prepaid > 0) cr.balance = prepaid / 100;
    a.credits = cr;
  }
}
