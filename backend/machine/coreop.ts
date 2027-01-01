// Temporary herdr-core adapter. A new or changed terminal service always
// requires the caller to retry through the native owner.
import { closeSync, constants, fstatSync, openSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Fail } from '#shared/lib/fail.ts';
import { defaultRedactor } from '#shared/lib/redact.ts';
import { classifySystemError } from '#shared/lib/syserr.ts';
import { sleep } from '#shared/lib/wait.ts';
import { HCCode, writeLine, type Header, type Reply } from '#shared/proto/agentproto/index.ts';
import { validDigest, type TerminalCore } from './core.ts';
import { prepareCoreSocket } from './coresocket.ts';
import type { Conn } from './stream.ts';
import { tryLock } from './sys/fs.ts';

const CORE_LOCK_TIMEOUT_MS = 15_000;
const CORE_LOCK_POLL_MS = 50;

/** Acquires the instance's shared `termcore.lock` (matching Rust `daemon.rs`)
 * so delegated legacy mutations never race native `termcore` launches or stops. */
async function acquireCoreLock(run: string, signal: AbortSignal): Promise<number> {
  signal.throwIfAborted();
  const fd = openSync(
    join(run, 'termcore.lock'),
    constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    0o600,
  );
  try {
    const st = fstatSync(fd);
    const uid = process.geteuid?.() ?? process.getuid!();
    if (!st.isFile() || st.uid !== uid || st.nlink !== 1 || (st.mode & 0o077) !== 0) {
      throw new Fail(HCCode.StartFailed, 409, 'unsafe terminal core lock');
    }
    const deadline = Date.now() + CORE_LOCK_TIMEOUT_MS;
    while (!tryLock(fd, 'exclusive')) {
      if (Date.now() >= deadline) throw new Fail(HCCode.StartFailed, 409, 'terminal core lock busy');
      await sleep(CORE_LOCK_POLL_MS, signal);
      signal.throwIfAborted();
    }
    return fd;
  } catch (e) {
    closeSync(fd);
    throw e;
  }
}

type Failed = (code: string, e: unknown, extra?: Pick<Reply, 'hc_installed'>) => Promise<void>;

/** Serves op hc. Before herdr-core starts or restarts its executable is
 * hashed again: it runs only while it is the one the hub expects (h.digest,
 * the executable the hub carries and installed; empty when it carries
 * none). */
export async function serveHC(conn: Conn, h: Header, core: TerminalCore, signal: AbortSignal): Promise<void> {
  const st = conn.stream;
  const pref = h.core ?? 'auto';
  const failed: Failed = async (code, e, extra = {}) => {
    const raw = (e as Error)?.message ?? String(e);
    const detail = e instanceof Fail ? (e.detail ?? defaultRedactor.redactLine(e.message)) : defaultRedactor.redactLine(raw);
    return writeLine(st, {
      ok: false,
      error: detail || raw,
      code,
      ...(detail ? { detail } : {}),
      hc: await core.status(signal, pref),
      ...extra,
    } satisfies Reply);
  };
  const codeOf = (e: unknown, fallback: string): string => {
    if (e instanceof Fail) return e.code;
    return classifySystemError(e)?.code ?? fallback;
  };
  if (h.action === 'status') return writeLine(st, { ok: true, hc: await core.status(signal, pref, h.hc_inventory) } satisfies Reply);
  return core.serialized(async () => {
    signal.throwIfAborted();
    if (core.handedOver && (h.action === 'ensure' || h.action === 'start' || h.action === 'restart'))
      return failed(HCCode.StartFailed, new Fail(HCCode.StartFailed, 409, 'another node serves this instance now'), {
        hc_installed: false,
      });
    let lockFd: number | undefined;
    if (h.action === 'ensure' || h.action === 'start' || h.action === 'restart' || h.action === 'stop') {
      try {
        lockFd = await acquireCoreLock(dirname(core.socket), signal);
      } catch (e) {
        if (signal.aborted) throw e;
        return failed(
          h.action === 'stop' ? HCCode.StopFailed : HCCode.StartFailed,
          e,
          h.action === 'ensure' ? { hc_installed: false } : undefined,
        );
      }
    }
    try {
      switch (h.action) {
        case 'ensure':
          return await ensure(conn, h, core, signal, failed);
        case 'start':
        case 'restart': {
          const decision = await core.decide(pref, signal);
          if (decision.action === 'refuse-occupied') {
            return failed(HCCode.StartFailed, new Fail(HCCode.StartFailed, 409, `terminal core socket is occupied (${decision.reason})`));
          }
          const kind = decision.kind;
          const running = decision.action === 'adopt';
          if (kind === 'internal') return failed(HCCode.StartFailed, new Error('terminal service changed'));
          // TEMPORARY herdr-core compatibility (AGENTS.md Rule 7): adopt running legacy core.
          if (running && h.action === 'start') break;
          const herdr = core.herdr;
          if (h.digest) {
            const got = await herdr.digest(true);
            if (got === '') return failed(HCCode.NotInstalled, new Error('herdr-core is not installed'));
            if (got !== h.digest)
              return failed(HCCode.BadDigest, new Error(`herdr-core's sha256 ${got} does not match expected ${h.digest}`));
          } else if ((await herdr.digest()) === '') return failed(HCCode.NotInstalled, new Error('herdr-core is not installed'));
          // herdr-core starts the core detached from the node (a user service
          // or launchd job); a restart's successor adopts the programs.
          try {
            if (!running) await prepareCoreSocket(core.socket);
            await herdr.run(['server', h.action, '--json'], signal);
          } catch (e) {
            return failed(codeOf(e, HCCode.StartFailed), e);
          }
          await herdr.privateSocket();
          break;
        }
        case 'stop':
          try {
            await core.stopLegacy(signal);
          } catch (e) {
            return failed(e instanceof Fail && e.code === HCCode.NotInstalled ? e.code : HCCode.StopFailed, e);
          }
          break;
        case 'install': {
          // herdr-core's executable, uploaded by the hub.
          await writeLine(st, { ok: true } satisfies Reply);
          try {
            await core.herdr.install(h.digest ?? '', conn.reader);
          } catch (e) {
            return failed(codeOf(e, HCCode.BadDigest), e);
          }
          break;
        }
        case 'install-embedded':
          // The herdr-core this build carries, when it is the one the hub
          // expects (the digest this build reported).
          try {
            await core.herdr.installEmbedded(h.digest ?? '');
          } catch (e) {
            return failed((e as { code?: string }).code ?? HCCode.BadDigest, e);
          }
          break;
        default:
          return writeLine(st, { ok: false, error: `hc: unknown action ${JSON.stringify(h.action ?? '')}` } satisfies Reply);
      }
      return writeLine(st, { ok: true, hc: await core.status(signal, pref) } satisfies Reply);
    } finally {
      if (lockFd !== undefined) closeSync(lockFd);
    }
  });
}

/** Brings the core up under the lifecycle lock: adopts the one that runs,
 * else starts the one chosen, installing herdr-core first when that is it
 * and its executable is not the one the hub expects. Concurrent hubs see
 * the completed state. */
async function ensure(conn: Conn, h: Header, core: TerminalCore, signal: AbortSignal, failed: Failed): Promise<void> {
  const pref = h.core ?? 'auto';
  const decision = await core.decide(pref, signal);
  if (decision.action === 'refuse-occupied') {
    return failed(HCCode.StartFailed, new Fail(HCCode.StartFailed, 409, `terminal core socket is occupied (${decision.reason})`), {
      hc_installed: false,
    });
  }
  const kind = decision.kind;
  const running = decision.action === 'adopt';
  if (kind === 'internal') return failed(HCCode.StartFailed, new Error('terminal service changed'));
  // TEMPORARY herdr-core compatibility (AGENTS.md Rule 7): a reconnect is
  // never authority to rotate a running legacy executable or start a parallel core.
  if (running && !h.restart)
    return writeLine(conn.stream, { ok: true, hc: await core.status(signal, pref), hc_installed: false } satisfies Reply);
  const herdr = core.herdr;
  const before = await herdr.digest();
  const expected = h.digest ?? '';
  let installed = false;
  if (expected && before !== expected) {
    try {
      signal.throwIfAborted();
      if (await herdr.embedded()) await herdr.installEmbedded(expected);
      else {
        if (!validDigest(expected)) throw new Error('bad digest');
        await writeLine(conn.stream, { ok: true, hc_upload: true } satisfies Reply);
        await herdr.install(expected, conn.reader);
      }
      installed = true;
    } catch (e) {
      const sys = classifySystemError(e);
      return failed(e instanceof Fail ? e.code : (sys?.code ?? HCCode.InstallFailed), e);
    }
  }
  const digest = expected || before;
  const action = running ? 'restart' : 'start';
  if (!digest) return failed(HCCode.NotInstalled, new Error('herdr-core is not installed'));
  const extra = { hc_installed: installed };
  if ((await herdr.digest(true)) !== digest) return failed(HCCode.BadDigest, new Error("herdr-core's executable changed"), extra);
  try {
    signal.throwIfAborted();
    if (!running) await prepareCoreSocket(core.socket);
    await herdr.run(['server', action, '--json'], signal);
  } catch (e) {
    const sys = classifySystemError(e);
    return failed(e instanceof Fail ? e.code : (sys?.code ?? HCCode.StartFailed), e, extra);
  }
  await herdr.privateSocket();
  const now = await core.status(signal, pref);
  await writeLine(conn.stream, { ok: true, hc: now, hc_installed: installed, hc_action: action } satisfies Reply);
}
