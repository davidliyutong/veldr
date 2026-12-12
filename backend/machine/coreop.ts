// Op hc: the terminal core's status, install, ensure, start, restart and
// stop (core.ts). The hub's choice (Header.core) applies only when no core
// runs; a core that answers is adopted whatever it is.
import { Fail } from '#shared/lib/fail.ts';
import { defaultRedactor } from '#shared/lib/redact.ts';
import { classifySystemError } from '#shared/lib/syserr.ts';
import { HCCode, writeLine, type Header, type Reply } from '#shared/proto/agentproto/index.ts';
import { validDigest, type TerminalCore } from './core.ts';
import type { Conn } from './stream.ts';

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
  if (h.action === 'status') return writeLine(st, { ok: true, hc: await core.status(signal, pref) } satisfies Reply);
  return core.serialized(async () => {
    signal.throwIfAborted();
    switch (h.action) {
      case 'ensure':
        return ensure(conn, h, core, signal, failed);
      case 'start':
      case 'restart': {
        const c = await core.choose(pref, signal);
        if (c.kind === 'internal') {
          try {
            if (h.action === 'restart') await core.internal.restart();
            else await core.internal.start();
          } catch (e) {
            return failed(codeOf(e, HCCode.StartFailed), e);
          }
          break;
        }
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
          await herdr.run(['server', h.action, '--json'], signal);
        } catch (e) {
          return failed(codeOf(e, HCCode.StartFailed), e);
        }
        await herdr.privateSocket();
        core.pendingRestart = '';
        break;
      }
      case 'stop':
        // Ends the programs of whichever core runs.
        try {
          await core.stop(signal);
        } catch (e) {
          return failed(e instanceof Fail && e.code === HCCode.NotInstalled ? e.code : HCCode.StopFailed, e);
        }
        core.pendingRestart = '';
        break;
      case 'install': {
        // herdr-core's executable, uploaded by the hub.
        const before = await core.herdr.digest();
        const running = (await core.running(signal)) === 'herdr-core';
        await writeLine(st, { ok: true } satisfies Reply);
        try {
          await core.herdr.install(h.digest ?? '', conn.reader);
        } catch (e) {
          return failed(codeOf(e, HCCode.BadDigest), e);
        }
        if (running && h.digest && before !== h.digest) core.pendingRestart = h.digest;
        break;
      }
      case 'install-embedded':
        // The herdr-core this build carries, when it is the one the hub
        // expects (the digest this build reported).
        try {
          const before = await core.herdr.digest();
          const running = (await core.running(signal)) === 'herdr-core';
          await core.herdr.installEmbedded(h.digest ?? '');
          if (running && h.digest && before !== h.digest) core.pendingRestart = h.digest;
        } catch (e) {
          return failed((e as { code?: string }).code ?? HCCode.BadDigest, e);
        }
        break;
      default:
        return writeLine(st, { ok: false, error: `hc: unknown action ${JSON.stringify(h.action ?? '')}` } satisfies Reply);
    }
    return writeLine(st, { ok: true, hc: await core.status(signal, pref) } satisfies Reply);
  });
}

/** Brings the core up under the lifecycle lock: adopts the one that runs,
 * else starts the one chosen, installing herdr-core first when that is it
 * and its executable is not the one the hub expects. Concurrent hubs see
 * the completed state. */
async function ensure(conn: Conn, h: Header, core: TerminalCore, signal: AbortSignal, failed: Failed): Promise<void> {
  const pref = h.core ?? 'auto';
  const c = await core.choose(pref, signal);
  if (c.kind === 'internal') {
    // Started when this node does not serve it yet (none runs, or another
    // node of the instance still does, which lets go first).
    const action: 'start' | 'restart' | undefined = !core.internal.running ? 'start' : h.restart ? 'restart' : undefined;
    if (action) {
      try {
        signal.throwIfAborted();
        if (action === 'restart') await core.internal.restart();
        else await core.internal.start();
      } catch (e) {
        const sys = classifySystemError(e);
        return failed(e instanceof Fail ? e.code : (sys?.code ?? HCCode.StartFailed), e, { hc_installed: false });
      }
    }
    await writeLine(conn.stream, {
      ok: true,
      hc: await core.status(signal, pref),
      hc_installed: false,
      ...(action ? { hc_action: action } : {}),
    } satisfies Reply);
    return;
  }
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
      if (c.running) core.pendingRestart = expected;
    } catch (e) {
      const sys = classifySystemError(e);
      return failed(e instanceof Fail ? e.code : (sys?.code ?? HCCode.InstallFailed), e);
    }
  }
  const digest = expected || before;
  const action = !c.running ? 'start' : h.restart || (digest && core.pendingRestart === digest) ? 'restart' : undefined;
  if (!action) return writeLine(conn.stream, { ok: true, hc: await core.status(signal, pref), hc_installed: installed } satisfies Reply);
  if (!digest) return failed(HCCode.NotInstalled, new Error('herdr-core is not installed'));
  const extra = { hc_installed: installed };
  if ((await herdr.digest(true)) !== digest) return failed(HCCode.BadDigest, new Error("herdr-core's executable changed"), extra);
  try {
    signal.throwIfAborted();
    await herdr.run(['server', action, '--json'], signal);
  } catch (e) {
    const sys = classifySystemError(e);
    return failed(e instanceof Fail ? e.code : (sys?.code ?? HCCode.StartFailed), e, extra);
  }
  await herdr.privateSocket();
  const now = await core.status(signal, pref);
  if (now.running) core.pendingRestart = '';
  await writeLine(conn.stream, { ok: true, hc: now, hc_installed: installed, hc_action: action } satisfies Reply);
}
