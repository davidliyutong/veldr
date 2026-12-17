// A machine's terminal core as its agent runs it (op hc): its status, started
// when none runs (the kind the machine's setting asks for; a running one is
// kept whatever it is), restarted when asked (its successor adopts the
// programs). For herdr-core, kept as a fallback beside the node's own
// core, the executable this build carries is installed where it differs; the
// agent hashes it again and runs it only when it is the build's. Nodes of
// earlier releases report no kind: they run herdr-core.
import type { Logger } from '../../../backend/shared/lib/log.ts';
import { defaultRedactor } from '../../../backend/shared/lib/redact.ts';
import { classifyErrnoName, classifySystemError } from '../../../backend/shared/lib/syserr.ts';
import {
  ChunkWriter,
  HCCode,
  Op,
  readLine,
  type CoreChoice,
  type CoreInventory,
  type HCStatus,
  type Reply,
} from '../../../backend/shared/proto/agentproto/index.ts';
import type { Audit } from '../../../backend/kernel/audit.ts';
import type { Machine } from '../../../backend/kernel/machines/machine.ts';
import { AgentError, closeStream, type AgentStream } from '../../../backend/kernel/machines/transport/session.ts';
import { Code } from './messages.ts';

/** herdr-core for a platform (os linux or darwin, arch amd64 or arm64, as
 * the release archives name them): gzip-compressed, and
 * the SHA-256 of the executable (kernel/payloads.ts). */
export type HCSource = (os: string, arch: string) => Promise<{ gz: Uint8Array; digest: string }>;

export interface LifecycleDeps {
  hc?: HCSource;
  /** The SHA-256 of the herdr-core a machine build of the core's release
   * carries for a platform (Payloads.embeddedHC); null when the build did
   * not record it. */
  embeddedHC?: (os: string, arch: string) => Promise<string | null>;
  logger: Logger;
  audit: Audit;
}

/** Whether the machine has an agent session. */
export const online = (m: Machine): boolean => m.connected;

/** The terminal core's status (action status); throws when the agent does
 * not answer with one. */
export async function hcStatus(
  m: Machine,
  signal: AbortSignal,
  timeoutMs: number,
  core?: CoreChoice,
  inventory = false,
): Promise<HCStatus> {
  const rep = await m.request(
    {
      op: Op.HC,
      action: 'status',
      ...(core ? { core } : {}),
      ...(inventory ? { hc_inventory: true } : {}),
    },
    { signal, timeoutMs },
  );
  if (!rep.hc) throw new Error('hc status: no status in the reply');
  return rep.hc;
}

/** Read-only terminal core inventory for a machine. Never starts a core and
 * never throws on offline machines or transport errors: offline machines are
 * marked explicitly as `{ state: 'unknown', reason: 'offline' }`. */
export async function hcInventory(m: Machine, signal: AbortSignal, timeoutMs: number, core?: CoreChoice): Promise<CoreInventory> {
  if (!online(m)) return { instance: '', host: '', state: 'unknown', reason: 'offline' };
  try {
    const st = await hcStatus(m, signal, timeoutMs, core, true);
    if (st.inventory) return st.inventory;
    return {
      instance: '',
      host: '',
      state: 'unknown',
      reason: st.running ? 'incomplete' : 'stopped',
    };
  } catch {
    return {
      instance: '',
      host: '',
      state: 'unknown',
      reason: online(m) ? 'unreachable' : 'offline',
    };
  }
}

/** Runs an action of the terminal core (start, restart, stop); throws when
 * the agent refuses it or does not answer. */
export async function hcAction(
  m: Machine,
  action: string,
  digest: string,
  signal: AbortSignal,
  timeoutMs: number,
  core?: CoreChoice,
): Promise<Reply> {
  return m.request(
    {
      op: Op.HC,
      action,
      ...(digest ? { digest } : {}),
      ...(core ? { core } : {}),
    },
    { signal, timeoutMs },
  );
}

/** Uploads the executable (gz, of digest) as ChunkWriter chunks after the
 * agent's first reply, and returns its second reply. */
async function install(m: Machine, gz: Uint8Array, digest: string, signal: AbortSignal, timeoutMs: number): Promise<Reply> {
  const { conn } = await m.open({ op: Op.HC, action: 'install', digest }, { signal, timeoutMs });
  return sendExecutable(conn, gz, signal);
}

async function sendExecutable(conn: AgentStream, gz: Uint8Array | null, signal: AbortSignal): Promise<Reply> {
  const stop = () => conn.stream.destroy(new Error('aborted'));
  signal.addEventListener('abort', stop, { once: true });
  try {
    signal.throwIfAborted();
    if (!gz) throw new Error('the hub has no terminal core to upload');
    const cw = new ChunkWriter(conn.stream);
    await cw.write(gz);
    await cw.finish();
    return await readLine<Reply>(conn.reader);
  } finally {
    signal.removeEventListener('abort', stop);
    conn.reader.release();
    closeStream(conn.stream);
  }
}

export interface EnsureOptions {
  /** Restarts a core that runs (its successor adopts the programs). */
  restart: boolean;
  /** The core was stopped from the UI: none is started until it is started
   * again. */
  stopped: () => boolean;
  /** Who the backend is, for the log. */
  id: string;
  /** The core the machine's setting asks for when none runs. */
  core?: CoreChoice;
  signal: AbortSignal;
  timeoutMs: number;
}

/** Result of bringing a machine's terminal core up: empty `code` when ready,
 * else the machine/system error code with an optional redacted detail string. */
export interface EnsureResult {
  readonly code: string;
  readonly detail?: string;
}

const OK_RESULT: EnsureResult = { code: '' };

function detailOf(err: unknown, rep?: Reply): string | undefined {
  const raw = rep?.detail ?? rep?.error ?? (err instanceof Error ? err.message : err ? String(err) : '');
  const clean = raw ? defaultRedactor.redactLine(raw) : '';
  return clean || undefined;
}

function classifiedCode(err: unknown, rep: Reply | undefined, fallback: string): string {
  if (rep?.code) {
    if (classifyErrnoName(rep.code, rep.error ?? rep.code)) return rep.code;
  }
  const sys = classifySystemError(err) ?? (rep?.error ? classifySystemError(rep.error) : undefined);
  if (sys) return sys.code;
  return fallback;
}

/** Makes the machine's terminal core run the executable this build carries
 * and returns once it answers: `{ code: '' }` when it runs, else the error
 * code and optional redacted technical detail of why not. */
export async function ensure(m: Machine, o: EnsureOptions, d: LifecycleDeps): Promise<EnsureResult> {
  const info = m.state().info;
  if (!online(m) || !info) return { code: Code.Offline };
  const signal = AbortSignal.any([o.signal, AbortSignal.timeout(o.timeoutMs)]);
  let st: HCStatus;
  try {
    st = await hcStatus(m, signal, o.timeoutMs, o.core);
  } catch (e) {
    return { code: Code.Offline, detail: detailOf(e) };
  }
  if (st.kind !== 'internal' && st.running && !o.restart) return OK_RESULT;
  let gz: Uint8Array | null = null;
  let digest = '';
  // herdr-core's executable matters only when herdr-core runs or would
  // start; a node of an earlier release reports no kind and runs it.
  const herdr = st.kind === undefined || st.kind === 'herdr-core';
  if (!herdr) {
    // The node's own core: nothing to install from here.
  } else if (st.embedded) {
    // The machine build carries its platform's herdr-core (the TypeScript
    // machine executable, verified by its digest when it was installed):
    // that one runs, installed from the machine's own copy, when it is the
    // one the hub's release recorded for the platform.
    const expected = await d.embeddedHC?.(info.os, info.arch);
    if (expected && expected !== st.embedded) {
      const msg = `the machine build carries herdr-core ${st.embedded}, not the release's ${expected}`;
      d.logger(`term ${o.id}: ${msg}`);
      return { code: Code.Install, detail: defaultRedactor.redactLine(msg) };
    }
    digest = st.embedded;
  } else if (d.hc && herdr)
    try {
      ({ gz, digest } = await d.hc(info.os, info.arch));
    } catch {
      // none in this build for the machine's platform
    }
  if (o.stopped()) return st.running ? OK_RESULT : { code: Code.Stopped };
  if (st.atomic_ensure) return ensureAtomically(m, o, d, signal, digest, gz);
  // Below: nodes of earlier releases, which run herdr-core alone.
  if (digest && (gz || st.embedded) && st.digest !== digest) {
    let r: Reply | undefined;
    let err: unknown;
    try {
      if (st.embedded) r = await hcAction(m, 'install-embedded', digest, signal, o.timeoutMs);
      else r = await install(m, gz!, digest, signal, o.timeoutMs);
    } catch (e) {
      err = e;
      if (e instanceof AgentError) r = e.reply;
    }
    if (!r?.ok || !r.hc) {
      const detail = detailOf(err, r);
      const code = classifiedCode(err, r, Code.Install);
      d.logger(`term ${o.id}: install (${code}): ${detail ?? ''}`);
      return { code, ...(detail ? { detail } : {}) };
    }
    d.audit.log(null, 'term.install', { machine: o.id, digest });
    st = r.hc;
  }
  if (!st.digest && !st.running) return { code: Code.NotBundled };
  const action = !st.running ? 'start' : o.restart ? 'restart' : '';
  if (!action) return OK_RESULT;
  if (o.stopped() && !st.running) return { code: Code.Stopped };
  let rep: Reply | undefined;
  let err: unknown;
  try {
    rep = await hcAction(m, action, digest, signal, o.timeoutMs);
  } catch (e) {
    err = e;
    if (e instanceof AgentError) rep = e.reply;
  }
  if (err || !rep?.hc?.running) {
    const detail = detailOf(err, rep);
    const code = classifiedCode(err, rep, Code.Start);
    d.logger(`term ${o.id}: ${action} (${code}): ${detail ?? ''}`);
    return { code, ...(detail ? { detail } : {}) };
  }
  d.audit.log(null, `term.${action}`, {
    machine: o.id,
    version: rep.hc.version ?? '',
  });
  return OK_RESULT;
}

/** A current node serializes the entire ensure, including its own status
 * check, any upload and a start or restart. */
async function ensureAtomically(
  m: Machine,
  o: EnsureOptions,
  d: LifecycleDeps,
  signal: AbortSignal,
  digest: string,
  gz: Uint8Array | null,
): Promise<EnsureResult> {
  let rep: Reply | undefined;
  let err: unknown;
  let uploading = false;
  try {
    const { conn, reply } = await m.open(
      {
        op: Op.HC,
        action: 'ensure',
        ...(digest ? { digest } : {}),
        ...(o.restart ? { restart: true } : {}),
        ...(o.core ? { core: o.core } : {}),
      },
      { signal, timeoutMs: o.timeoutMs },
    );
    if (reply.hc_upload) {
      uploading = true;
      rep = await sendExecutable(conn, gz, signal);
    } else {
      conn.reader.release();
      closeStream(conn.stream);
      rep = reply;
    }
  } catch (e) {
    err = e;
    if (e instanceof AgentError) rep = e.reply;
  }
  if (rep?.hc_installed) d.audit.log(null, 'term.install', { machine: o.id, digest });
  if (rep?.ok && rep.hc?.running) {
    if (rep.hc_action)
      d.audit.log(null, `term.${rep.hc_action}`, {
        machine: o.id,
        version: rep.hc.version ?? '',
      });
    return OK_RESULT;
  }
  const detail = detailOf(err, rep);
  let code: string;
  if (rep?.code === HCCode.NotInstalled) code = Code.NotBundled;
  else if (rep?.code === HCCode.InstallFailed || (uploading && !rep)) code = classifiedCode(err, rep, Code.Install);
  else code = classifiedCode(err, rep, Code.Start);
  d.logger(`term ${o.id}: ensure (${code}): ${detail ?? ''}`);
  return { code, ...(detail ? { detail } : {}) };
}
