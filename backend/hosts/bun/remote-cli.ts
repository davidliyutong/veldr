// Hub remote-mode CLI subcommands (PLAN.md §6.3, §6.5, §7):
//
//   <slug> dial [--instance X]
//     Pipes stdin/stdout to the local account Hub's `client.sock`, sending
//     DIAL_RELAY_MAGIC first so the connection NEVER receives `socket-owner`
//     and can only establish a Noise IK session. Safe for OpenSSH
//     authorized_keys `command="<slug> dial --instance X",restrict`.
//
//   <slug> pair [--instance X] [--pubkey KEY --name NAME [--device-class C]]
//     Registers a device's X25519 public key and name via `client.sock`
//     (`socket-owner`), returning `{hubId, pubkey, device}` as JSON.
//     Accepts flags or a single JSON object on stdin.
//
//   <slug> devices [--instance X] [list | revoke <id>] [--json]
//     Lists or revokes paired devices via `client.sock` (`socket-owner`).
//
// Exit codes:
//   0  success
//   1  runtime or hub error
//   2  invalid CLI usage or arguments
//   3  hub not running (`hub_not_running`)
//   4  unsupported platform (`unsupported_platform`, e.g. Windows)
import { createConnection } from 'node:net';
import { parseArgs } from 'node:util';
import { HUB_BIN, validInstance } from '#shared/lib/brand.ts';
import { DIAL_RELAY_MAGIC } from '#shared/proto/hublink/socket.ts';
import { isDeviceClass, type DeviceClass } from '#kernel/access/index.ts';
import { createInterface } from 'node:readline';
import { sleep } from '#shared/lib/wait.ts';
import { type CloudOwnerCommand, callSocketOwner, clientSocketPath } from '#kernel/hublink/socket-owner.ts';

export const EXIT_OK = 0;
export const EXIT_ERR = 1;
export const EXIT_USAGE = 2;
export const EXIT_HUB_NOT_RUNNING = 3;
export const EXIT_UNSUPPORTED = 4;

export interface CliIO {
  readonly stdin?: NodeJS.ReadableStream;
  readonly stdout?: NodeJS.WritableStream;
  readonly stderr?: NodeJS.WritableStream;
  readonly platform?: NodeJS.Platform;
  /** Optional explicit client.sock path override (for tests). */
  readonly socketPath?: string;
}

function writeErr(io: CliIO, code: string, message: string): void {
  const err = io.stderr ?? process.stderr;
  err.write(JSON.stringify({ error: code, message }) + '\n');
}

function writeOut(io: CliIO, text: string): void {
  const out = io.stdout ?? process.stdout;
  out.write(text);
}

function isHubUnavailableError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === 'ENOENT' || code === 'ECONNREFUSED' || code === 'ENOTCONN' || code === 'ECONNRESET';
}

function resolveSocketPath(instance: string, io: CliIO): string {
  if (io.socketPath) return io.socketPath;
  return clientSocketPath(instance);
}

async function readAllUtf8(stream: NodeJS.ReadableStream, limitBytes = 16 * 1024): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > limitBytes) throw new Error(`stdin exceeds ${limitBytes} bytes`);
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

/** `<slug> dial [--instance X]` */
export async function dialCommand(argv: string[], io: CliIO = {}): Promise<number> {
  const platform = io.platform ?? process.platform;
  if (platform === 'win32') {
    writeErr(io, 'unsupported_platform', `${HUB_BIN} dial is supported on Linux and macOS only`);
    return EXIT_UNSUPPORTED;
  }

  let parsed: { values: { instance: string }; positionals: string[] };
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        instance: { type: 'string', default: '' },
      },
      strict: true,
      allowPositionals: false,
    }) as { values: { instance: string }; positionals: string[] };
  } catch (err) {
    writeErr(io, 'invalid_args', `${(err as Error).message}; usage: ${HUB_BIN} dial [--instance NAME]`);
    return EXIT_USAGE;
  }

  const instance = parsed.values.instance;
  if (!validInstance(instance)) {
    writeErr(io, 'invalid_instance', '--instance must be lowercase letters, digits and dashes');
    return EXIT_USAGE;
  }

  let sockPath: string;
  try {
    sockPath = resolveSocketPath(instance, io);
  } catch (err) {
    writeErr(io, 'invalid_env', (err as Error).message);
    return EXIT_ERR;
  }

  const stdin: NodeJS.ReadableStream = io.stdin ?? process.stdin;
  const stdout: NodeJS.WritableStream = io.stdout ?? process.stdout;
  if (io.stdin === undefined) {
    process.on('SIGPIPE', () => {});
    stdout.on('error', () => {});
  }

  return new Promise<number>((resolve) => {
    let settled = false;
    let connected = false;
    const sock = createConnection(sockPath);

    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      if (io.stdin === undefined) {
        process.off('SIGINT', onSignal);
        process.off('SIGTERM', onSignal);
        process.off('SIGHUP', onSignal);
      }
      stdin.unpipe?.(sock);
      sock.unpipe(stdout);
      if (!sock.destroyed) sock.destroy();
      resolve(code);
    };

    const onSignal = () => finish(EXIT_OK);

    sock.once('error', (err) => {
      if (!connected) {
        if (isHubUnavailableError(err)) {
          writeErr(
            io,
            'hub_not_running',
            `no running ${HUB_BIN} hub found${instance ? ` for instance ${JSON.stringify(instance)}` : ''} (${sockPath})`,
          );
          finish(EXIT_HUB_NOT_RUNNING);
          return;
        }
        writeErr(io, 'connect_failed', err.message);
        finish(EXIT_ERR);
        return;
      }
      finish(EXIT_OK);
    });

    sock.once('connect', () => {
      connected = true;
      if (io.stdin === undefined) {
        process.once('SIGINT', onSignal);
        process.once('SIGTERM', onSignal);
        process.once('SIGHUP', onSignal);
      }
      // Always send DIAL_RELAY_MAGIC before forwarding any client bytes so
      // the Hub strips socket-owner privileges and requires Noise IK.
      sock.write(DIAL_RELAY_MAGIC);
      sock.pipe(stdout, { end: false });
      stdin.pipe(sock);
    });

    sock.once('end', () => finish(EXIT_OK));
    sock.once('close', () => finish(connected ? EXIT_OK : EXIT_ERR));
    stdin.once('error', () => finish(EXIT_OK));
  });
}

/** `<slug> pair [--instance X] [--pubkey KEY --name NAME [--device-class C]]` */
export async function pairCommand(argv: string[], io: CliIO = {}): Promise<number> {
  const platform = io.platform ?? process.platform;
  if (platform === 'win32') {
    writeErr(io, 'unsupported_platform', `${HUB_BIN} pair is supported on Linux and macOS only`);
    return EXIT_UNSUPPORTED;
  }

  let values: {
    instance: string;
    pubkey: string;
    name: string;
    'device-class': string;
    cloud?: boolean;
  };
  try {
    values = parseArgs({
      args: argv,
      options: {
        instance: { type: 'string', default: '' },
        pubkey: { type: 'string', default: '' },
        name: { type: 'string', default: '' },
        'device-class': { type: 'string', default: '' },
        cloud: { type: 'boolean' },
      },
      strict: true,
      allowPositionals: false,
    }).values as typeof values;
  } catch (err) {
    writeErr(
      io,
      'invalid_args',
      `${(err as Error).message}; usage: ${HUB_BIN} pair [--instance NAME] [--pubkey KEY --name NAME [--device-class desktop|mobile]]`,
    );
    return EXIT_USAGE;
  }

  const instance = values.instance;
  if (!validInstance(instance)) {
    writeErr(io, 'invalid_instance', '--instance must be lowercase letters, digits and dashes');
    return EXIT_USAGE;
  }

  if (values.cloud) {
    if (values.pubkey || values.name || values['device-class']) {
      writeErr(io, 'invalid_args', 'Cloud pairing takes only --instance');
      return EXIT_USAGE;
    }
    return cloudCommand(instance ? ['--instance', instance] : [], io, true);
  }

  let pubkey = values.pubkey.trim();
  let name = values.name.trim();
  let deviceClassRaw = values['device-class'].trim();

  // Support passing `{ pubkey, name, deviceClass? }` as JSON on stdin
  // (e.g. desktop pairing over SSH without putting device metadata in argv).
  if (!pubkey) {
    const stdin = io.stdin ?? process.stdin;
    if (io.stdin === undefined && (stdin as NodeJS.ReadStream).isTTY) {
      writeErr(
        io,
        'invalid_args',
        `missing --pubkey and --name (or pass JSON on stdin); usage: ${HUB_BIN} pair [--instance NAME] --pubkey KEY --name NAME`,
      );
      return EXIT_USAGE;
    }
    let text = '';
    try {
      text = (await readAllUtf8(stdin)).trim();
    } catch (err) {
      writeErr(io, 'invalid_args', (err as Error).message);
      return EXIT_USAGE;
    }
    if (!text) {
      writeErr(io, 'invalid_args', 'missing --pubkey and --name (or JSON payload on stdin)');
      return EXIT_USAGE;
    }
    let obj: Record<string, unknown>;
    try {
      const raw = JSON.parse(text);
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('expected JSON object');
      obj = raw as Record<string, unknown>;
    } catch (err) {
      writeErr(io, 'invalid_args', `invalid JSON on stdin: ${(err as Error).message}`);
      return EXIT_USAGE;
    }
    if (typeof obj.pubkey === 'string') pubkey = obj.pubkey.trim();
    if (!name && typeof obj.name === 'string') name = obj.name.trim();
    if (!deviceClassRaw && typeof obj.deviceClass === 'string') deviceClassRaw = obj.deviceClass.trim();
  }

  if (!pubkey || !name) {
    writeErr(io, 'invalid_args', 'both --pubkey and --name are required');
    return EXIT_USAGE;
  }

  let deviceClass: DeviceClass = 'desktop';
  if (deviceClassRaw) {
    if (!isDeviceClass(deviceClassRaw)) {
      writeErr(io, 'invalid_args', `--device-class must be desktop or mobile, got ${JSON.stringify(deviceClassRaw)}`);
      return EXIT_USAGE;
    }
    deviceClass = deviceClassRaw;
  }

  let sockPath: string;
  try {
    sockPath = resolveSocketPath(instance, io);
  } catch (err) {
    writeErr(io, 'invalid_env', (err as Error).message);
    return EXIT_ERR;
  }

  try {
    const res = await callSocketOwner(sockPath, {
      op: 'pair',
      pubkey,
      name,
      deviceClass,
    });
    if (!res.ok) {
      writeErr(io, res.error, res.message);
      return EXIT_ERR;
    }
    writeOut(
      io,
      JSON.stringify({
        hubId: res.hubId,
        pubkey: res.pubkey,
        device: res.device,
      }) + '\n',
    );
    return EXIT_OK;
  } catch (err) {
    if (isHubUnavailableError(err)) {
      writeErr(
        io,
        'hub_not_running',
        `no running ${HUB_BIN} hub found${instance ? ` for instance ${JSON.stringify(instance)}` : ''} (${sockPath})`,
      );
      return EXIT_HUB_NOT_RUNNING;
    }
    writeErr(io, 'pair_failed', (err as Error).message);
    return EXIT_ERR;
  }
}

/** `<slug> devices [--instance X] [list | revoke <id>] [--json]` */
export async function devicesCommand(argv: string[], io: CliIO = {}): Promise<number> {
  const platform = io.platform ?? process.platform;
  if (platform === 'win32') {
    writeErr(io, 'unsupported_platform', `${HUB_BIN} devices is supported on Linux and macOS only`);
    return EXIT_UNSUPPORTED;
  }

  let parsed: { values: { instance: string; json: boolean }; positionals: string[] };
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        instance: { type: 'string', default: '' },
        json: { type: 'boolean', default: false },
      },
      strict: true,
      allowPositionals: true,
    }) as { values: { instance: string; json: boolean }; positionals: string[] };
  } catch (err) {
    writeErr(io, 'invalid_args', `${(err as Error).message}; usage: ${HUB_BIN} devices [--instance NAME] [list|revoke <id>] [--json]`);
    return EXIT_USAGE;
  }

  const instance = parsed.values.instance;
  if (!validInstance(instance)) {
    writeErr(io, 'invalid_instance', '--instance must be lowercase letters, digits and dashes');
    return EXIT_USAGE;
  }

  const [sub = 'list', arg, extra] = parsed.positionals;
  if (extra !== undefined || (sub !== 'list' && sub !== 'revoke') || (sub === 'list' && arg !== undefined) || (sub === 'revoke' && !arg)) {
    writeErr(io, 'invalid_args', `usage: ${HUB_BIN} devices [--instance NAME] [list|revoke <id>] [--json]`);
    return EXIT_USAGE;
  }

  let sockPath: string;
  try {
    sockPath = resolveSocketPath(instance, io);
  } catch (err) {
    writeErr(io, 'invalid_env', (err as Error).message);
    return EXIT_ERR;
  }

  try {
    const res =
      sub === 'list'
        ? await callSocketOwner(sockPath, { op: 'devices', action: 'list' })
        : await callSocketOwner(sockPath, { op: 'devices', action: 'revoke', id: arg! });

    if (!res.ok) {
      writeErr(io, res.error, res.message);
      return EXIT_ERR;
    }

    if ('devices' in res) {
      const { devices } = res;
      if (parsed.values.json) {
        writeOut(io, JSON.stringify({ hubId: res.hubId, pubkey: res.pubkey, devices }) + '\n');
      } else if (devices.length === 0) {
        writeOut(io, `Hub ${res.hubId}: no paired devices\n`);
      } else {
        const lines = [`Hub ${res.hubId} (${devices.length} paired device${devices.length === 1 ? '' : 's'})`];
        for (const d of devices) {
          lines.push(`${d.id}\t${d.user}\t${d.deviceClass}\t${d.name}\t${d.pubkey.slice(0, 16)}…`);
        }
        writeOut(io, lines.join('\n') + '\n');
      }
      return EXIT_OK;
    }

    if (parsed.values.json) {
      writeOut(io, JSON.stringify({ revoked: res.revoked, disconnected: res.disconnected }) + '\n');
    } else {
      writeOut(io, `revoked ${res.revoked} (${res.disconnected} active session(s) closed)\n`);
    }
    return EXIT_OK;
  } catch (err) {
    if (isHubUnavailableError(err)) {
      writeErr(
        io,
        'hub_not_running',
        `no running ${HUB_BIN} hub found${instance ? ` for instance ${JSON.stringify(instance)}` : ''} (${sockPath})`,
      );
      return EXIT_HUB_NOT_RUNNING;
    }
    writeErr(io, 'devices_failed', (err as Error).message);
    return EXIT_ERR;
  }
}

// Names come from the network. A peer must not be able to redraw a prompt.
const display = (s: string) => s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ');

function approveCloud(io: CliIO, signal: AbortSignal, expiresAt: number): Promise<boolean> {
  return new Promise((resolve) => {
    const input = io.stdin ?? process.stdin;
    const lines = createInterface({ input, terminal: false });
    const close = () => lines.close();
    const timer = setTimeout(close, Math.max(0, expiresAt - Date.now()));
    signal.addEventListener('abort', close, { once: true });
    lines.once('line', (line) => {
      resolve(!signal.aborted && /^y(es)?$/i.test(line.trim()));
      close();
    });
    lines.once('close', () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', close);
      input.pause();
      resolve(false);
    });
    writeOut(io, 'Do both fingerprints match? Grant full access? [y/N] ');
  });
}

export async function cloudCommand(argv: string[], io: CliIO = {}, pair = false): Promise<number> {
  if ((io.platform ?? process.platform) === 'win32') {
    writeErr(io, 'unsupported_platform', 'Cloud management requires a local Hub socket');
    return EXIT_UNSUPPORTED;
  }
  let instance: string;
  let command: CloudOwnerCommand;
  let json: boolean;
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      options: {
        instance: { type: 'string', default: '' },
        url: { type: 'string' },
        json: { type: 'boolean', default: false },
      },
      allowPositionals: true,
    });
    instance = values.instance!;
    json = !!values.json;
    const action = pair ? 'open' : positionals[0];
    if (
      !validInstance(instance) ||
      positionals.length !== (pair ? 0 : 1) ||
      (values.url !== undefined && action !== 'login') ||
      (json && action !== 'status')
    )
      throw new Error();
    if (action === 'login') command = { action, url: values.url };
    else if (action === 'status' || action === 'publish' || action === 'unpublish' || action === 'logout' || (action === 'open' && pair))
      command = { action };
    else throw new Error();
  } catch {
    writeErr(
      io,
      'invalid_args',
      pair
        ? 'pair --cloud [--instance NAME]'
        : 'cloud login [--url URL] | publish | unpublish | status [--json] | logout [--instance NAME]',
    );
    return EXIT_USAGE;
  }
  const controller = new AbortController();
  const { signal } = controller;
  const stop = () => controller.abort();
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  if (!io.stdin) for (const name of signals) process.once(name, stop);
  const request = async (cmd: CloudOwnerCommand) => {
    const reply = await callSocketOwner(resolveSocketPath(instance, io), { op: 'cloud', command: cmd }, { timeoutMs: 35000 });
    if (!reply.ok) throw new Error(reply.error);
    return reply;
  };
  let cancel: CloudOwnerCommand | undefined;
  try {
    let result = await request(command);
    if (command.action === 'login') {
      const pending = result.cloud.pendingLogin;
      if (!pending) throw new Error('login_unavailable');
      cancel = { action: 'cancelLogin', userCode: pending.userCode };
      writeOut(io, 'Open ' + display(pending.verificationUrl) + '\nCode: ' + display(pending.userCode) + '\n');
      while (!signal.aborted && Date.now() < pending.expiresAt && result.cloud.pendingLogin?.userCode === pending.userCode) {
        if (!(await sleep(500, signal))) break;
        result = await request({ action: 'status' });
      }
      if (!result.cloud.signedIn || signal.aborted) throw new Error(result.cloud.error ?? 'login_cancelled');
      cancel = undefined;
    }
    if (pair) {
      const window = result.window!;
      const { windowId, expiresAt } = window;
      cancel = { action: 'close', windowId };
      writeOut(
        io,
        'Hub: ' + display(result.name) + '\nHub fingerprint: ' + window.fingerprint + '\nWaiting for a Cloud pairing request…\n',
      );
      while (!signal.aborted && Date.now() < expiresAt) {
        const claim = (await request({ action: 'read', windowId })).window?.claim;
        if (signal.aborted) break;
        if (!claim) {
          if (!(await sleep(1000, signal))) break;
          continue;
        }
        writeOut(
          io,
          'Device: ' + display(claim.deviceName ?? '') + ' (' + claim.deviceClass + ')\nDevice fingerprint: ' + claim.fingerprint + '\n',
        );
        const approve = await approveCloud(io, signal, Math.min(claim.expiresAt, expiresAt));
        if (signal.aborted) break;
        await request({ action: 'decide', windowId, sessionId: claim.sessionId, devicePubkey: claim.devicePubkey, approve });
        cancel = undefined;
        writeOut(io, approve ? 'Paired.\n' : 'Rejected.\n');
        return approve ? EXIT_OK : EXIT_ERR;
      }
      throw new Error(signal.aborted ? 'cancelled' : 'pairing_expired');
    }
    const cloud = result.cloud;
    if (json) writeOut(io, JSON.stringify(cloud) + '\n');
    else
      writeOut(
        io,
        [
          display(cloud.url),
          cloud.user ? 'Signed in as ' + display(cloud.user.username) : 'Signed out',
          cloud.published ? 'Published' : 'Unpublished',
          cloud.connected ? 'Connected' : 'Disconnected',
          cloud.error ?? '',
        ]
          .filter(Boolean)
          .join('\n') + '\n',
      );
    return command.action === 'publish' && !cloud.published ? EXIT_ERR : EXIT_OK;
  } catch (err) {
    const unavailable = isHubUnavailableError(err);
    writeErr(io, unavailable ? 'hub_not_running' : 'cloud_failed', display((err as Error).message));
    return unavailable ? EXIT_HUB_NOT_RUNNING : EXIT_ERR;
  } finally {
    if (cancel) await request(cancel).catch(() => {});
    if (!io.stdin) for (const name of signals) process.off(name, stop);
  }
}
