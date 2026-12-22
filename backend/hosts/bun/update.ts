// `<slug> update`: replaces the command line's executable, and the WebRTC
// helper beside it, with a release's (docs/features/58-updates.md). Nothing
// at the installed paths changes before the new files are verified and the
// new executable has run.
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { downloadArtifactResumable, unpackTarGzSafe } from '#shared/artifacts/downloader.ts';
import { latestTag, newer, parseSums, releaseManifest, releasesURL, SUMS, tagOf } from '#shared/artifacts/release.ts';
import { sha256File } from '#shared/host/checksum.ts';
import { acquireExclusiveLock, LockTimeoutError } from '#shared/host/filelock.ts';
import { userHomeDir } from '#shared/host/hostdirs.ts';
import { AGENT_DIR, DATA_DIR_NAME, HUB_BIN } from '#shared/lib/brand.ts';
import { createOutboundFetch, type OutboundFetch } from '#shared/lib/outbound.ts';
import type { ReleaseInfo } from '#kernel/payloads.ts';
import { archiveMember, archiveName } from '#kernel/machines/transport/builds.ts';
import { MAX_ARCHIVE, MAX_EXECUTABLE, pruneCache } from '#kernel/machines/transport/release.ts';
import { releaseRecord } from './payloads.ts';

const run = promisify(execFile);
const RTC = `${HUB_BIN}-rtc`;
const STAGE_PREFIX = `.${HUB_BIN}-update-`;
const ANSWER_MS = 15_000;
const DOWNLOAD_MS = 30 * 60_000;

const USAGE = `usage: ${HUB_BIN} update [--check] [--version vX.Y.Z] [--restart]
  --check            say whether a newer release exists; change nothing
  --version vX.Y.Z   install this release instead of the latest (never an older one)
  --restart          then restart the systemd or launchd services that run this executable
`;

/** A service that runs the executable, and what restarts it. */
export interface Service {
  readonly name: string;
  readonly restart: readonly [string, ...string[]];
}

export interface UpdateDeps {
  readonly platform?: NodeJS.Platform;
  readonly execPath?: string;
  readonly home?: string;
  readonly record?: () => Promise<ReleaseInfo | null>;
  readonly fetch?: OutboundFetch;
  readonly services?: (exe: string) => Promise<Service[]>;
  readonly rename?: (from: string, to: string) => void;
  readonly out?: (line: string) => void;
  readonly err?: (line: string) => void;
}

/** The installed executable, unless something else keeps it up to date. */
export function installedPath(execPath: string, home: string): string {
  const exe = fs.realpathSync(execPath);
  const agents = join(home, AGENT_DIR);
  if (exe.startsWith((fs.existsSync(agents) ? fs.realpathSync(agents) : agents) + sep))
    throw new Error(
      `${exe} is this machine's build, which the hub that connects to it keeps up to date; run the installed command, such as ~/.local/bin/${HUB_BIN} update`,
    );
  // The desktop app's resources: bin/ beside machines/, on macOS Helpers/
  // beside Resources/machines/ (desktop/electron-builder.cjs).
  const up = dirname(dirname(exe));
  if ([join(up, 'machines', SUMS), join(up, 'Resources', 'machines', SUMS)].some((p) => fs.existsSync(p)))
    throw new Error(`${exe} belongs to the desktop app: update the app instead`);
  if (basename(exe) !== HUB_BIN) throw new Error(`${exe} is not named ${HUB_BIN}: install the release by hand`);
  try {
    fs.accessSync(dirname(exe), fs.constants.W_OK);
  } catch {
    throw new Error(`${dirname(exe)} is not writable: run the update as the user who owns it`);
  }
  return exe;
}

/** Puts each staged file at its path, all or none: the old ones, kept as
 * links in the staging directory, come back when one cannot be placed. It is
 * synchronous, so that no signal handler runs between two of them. */
export function swap(
  files: readonly { from: string; to: string }[],
  stage: string,
  rename: (from: string, to: string) => void = fs.renameSync,
): void {
  const done: { to: string; old: string | null }[] = [];
  try {
    for (const { from, to } of files) {
      let old: string | null = join(stage, `old-${basename(to)}`);
      try {
        fs.linkSync(to, old);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') old = null;
        // A file system without hard links.
        else fs.copyFileSync(to, old, fs.constants.COPYFILE_EXCL);
      }
      rename(from, to);
      done.push({ to, old });
    }
  } catch (e) {
    for (const { to, old } of done.reverse()) {
      if (old) fs.renameSync(old, to);
      else fs.rmSync(to, { force: true });
    }
    throw e;
  }
}

/** The user's services whose main process runs exe. A system without
 * systemd or launchd, or one that does not answer, has none. */
async function servicesOf(exe: string): Promise<Service[]> {
  const same = (path: string) => {
    try {
      return fs.realpathSync(path) === exe;
    } catch {
      return false;
    }
  };
  const ask = (cmd: string, args: string[]) =>
    run(cmd, args, { timeout: ANSWER_MS, maxBuffer: 16 << 20 }).then(
      (r) => r.stdout,
      () => '',
    );
  if (process.platform === 'linux') {
    const text = await ask('systemctl', ['--user', 'show', '*.service', '--property=Id,MainPID']);
    return text.split('\n\n').flatMap((unit) => {
      const id = /^Id=(.+)$/m.exec(unit)?.[1];
      const pid = /^MainPID=([1-9]\d*)$/m.exec(unit)?.[1];
      return id && pid && same(`/proc/${pid}/exe`) ? [{ name: id, restart: ['systemctl', '--user', 'restart', id] as const }] : [];
    });
  }
  const jobs = [...(await ask('launchctl', ['list'])).matchAll(/^(\d+)\t\S+\t(.+)$/gm)];
  if (jobs.length === 0) return [];
  const comm = new Map([...(await ask('ps', ['-axo', 'pid=,comm='])).matchAll(/^\s*(\d+)\s+(.+)$/gm)].map((m) => [m[1], m[2]] as const));
  return jobs.flatMap(([, pid, label]) =>
    same(comm.get(pid) ?? '')
      ? [{ name: label, restart: ['launchctl', 'kickstart', '-k', `gui/${process.getuid!()}/${label}`] as const }]
      : [],
  );
}

/** Downloads, verifies and tries tag's build, then puts it in exe's place. */
async function install(o: {
  exe: string;
  key: string;
  tag: string;
  url: string;
  cache: string;
  send: OutboundFetch;
  rename?: UpdateDeps['rename'];
  say: (line: string) => void;
}): Promise<void> {
  const sums = parseSums(await releaseManifest(`${o.url}/${SUMS}`, o.send));
  const digest = (name: string) => {
    const d = sums.get(name);
    if (!d) throw new Error(`${SUMS} of ${o.tag} does not name ${name}`);
    return d;
  };
  const name = archiveName(o.key);
  const member = archiveMember(o.key);
  const want = [
    { file: RTC, sha256: digest(`${member}-rtc`) },
    { file: HUB_BIN, sha256: digest(member) },
  ];
  const archive = digest(name);

  fs.mkdirSync(o.cache, { recursive: true, mode: 0o700 });
  await pruneCache(o.cache);
  const tarball = join(o.cache, `${archive.slice(0, 16)}-${name}`);
  o.say(`Downloading ${name} of ${o.tag}`);
  await downloadArtifactResumable({
    url: `${o.url}/${name}`,
    dest: tarball,
    maxBytes: MAX_ARCHIVE,
    expectedSha256: archive,
    timeoutMs: DOWNLOAD_MS,
    fetch: o.send,
  });

  // Staged beside the executable: a rename is atomic within a file system.
  const dir = dirname(o.exe);
  for (const left of fs.readdirSync(dir)) {
    if (left.startsWith(STAGE_PREFIX)) fs.rmSync(join(dir, left), { recursive: true, force: true });
  }
  const stage = fs.mkdtempSync(join(dir, STAGE_PREFIX));
  try {
    await unpackTarGzSafe(tarball, stage, 2 * MAX_EXECUTABLE, { keep: (rel) => want.some((w) => w.file === rel) });
    for (const w of want) {
      const path = join(stage, w.file);
      if ((await sha256File(path)) !== w.sha256) throw new Error(`${w.file} of ${o.tag} does not match ${SUMS}`);
      fs.chmodSync(path, 0o755);
      const fd = fs.openSync(path, 'r');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
    }
    const said = await run(join(stage, HUB_BIN), ['version'], { timeout: ANSWER_MS }).then(
      (r) => r.stdout.trim(),
      (e) => Promise.reject(new Error(`${o.tag} does not run on this system: ${(e as Error).message}`)),
    );
    if (said !== `${HUB_BIN} ${o.tag}`) throw new Error(`the build of ${o.tag} calls itself ${JSON.stringify(said)}`);
    swap(
      want.map((w) => ({ from: join(stage, w.file), to: join(dir, w.file) })),
      stage,
      o.rename,
    );
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
  fs.rmSync(tarball, { force: true });
}

/** `<slug> update`; its exit code: 0 done or nothing to do, 1 failed or
 * refused, 2 wrong usage. */
export async function updateCommand(argv: string[], deps: UpdateDeps = {}): Promise<number> {
  const say = deps.out ?? ((line) => void process.stdout.write(`${line}\n`));
  const complain = deps.err ?? ((line) => void process.stderr.write(`${line}\n`));
  let flags;
  try {
    flags = parseArgs({
      args: argv,
      options: {
        check: { type: 'boolean' },
        version: { type: 'string' },
        restart: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    }).values;
  } catch (e) {
    complain(`${(e as Error).message}\n${USAGE}`);
    return 2;
  }
  if (flags.help) {
    say(USAGE);
    return 0;
  }
  try {
    if ((deps.platform ?? process.platform) === 'win32') throw new Error('on Windows, update the desktop app instead');
    const record = await (deps.record ?? releaseRecord)();
    if (!record?.release || !record.key) throw new Error('this is not a build of a release: update it where it was built');
    const current = tagOf(record.version);
    const releases = releasesURL(record.release);
    const home = deps.home ?? userHomeDir();
    const exe = installedPath(deps.execPath ?? process.execPath, home);
    const send = deps.fetch ?? createOutboundFetch({ policy: { kind: 'artifact' } });
    const tag = flags.version === undefined ? await latestTag(releases, send) : tagOf(flags.version);

    if (tag === current) {
      say(`${HUB_BIN} ${current} is up to date`);
      return 0;
    }
    if (!newer(tag, current)) {
      if (flags.version === undefined) {
        say(`${HUB_BIN} ${current} is newer than the latest release, ${tag}`);
        return 0;
      }
      throw new Error(`${tag} is older than ${current}: an older hub cannot use the databases a newer one has migrated`);
    }
    if (flags.check) {
      say(`${HUB_BIN} ${tag} is available (this is ${current}): ${releases}/tag/${tag}`);
      return 0;
    }

    const cache = join(home, DATA_DIR_NAME, 'cache', 'update');
    fs.mkdirSync(cache, { recursive: true, mode: 0o700 });
    // Outside the cache, whose old files are removed.
    let services: Service[];
    const lock = acquireExclusiveLock(`${cache}.lock`, { timeoutMs: 0 });
    try {
      // Another update may have finished since this process started.
      const { stdout } = await run(exe, ['version'], { timeout: ANSWER_MS });
      const installed = tagOf(stdout.trim().slice(HUB_BIN.length + 1));
      if (!newer(tag, installed)) {
        say(`${exe} is ${installed} already`);
        return 0;
      }
      // Before the swap: afterwards the services run a file that is gone.
      services = await (deps.services ?? servicesOf)(exe);
      await install({ exe, key: record.key, tag, url: `${releases}/download/${tag}`, cache, send, rename: deps.rename, say });
    } finally {
      lock.release();
    }
    say(`Updated ${exe} from ${current} to ${tag}: ${releases}/tag/${tag}`);
    say('Update the desktop apps and phones that use this hub too.');

    if (services.length === 0) say(`A hub that is running stays at ${current} until you restart it.`);
    for (const s of services) {
      if (!flags.restart) {
        say(`${s.name} still runs ${current}; restart it with: ${s.restart.join(' ')}`);
        continue;
      }
      const [cmd, ...args] = s.restart;
      await run(cmd, args, { timeout: 2 * 60_000 }).catch((e) => {
        throw new Error(`${tag} is installed, but ${s.name} did not restart: ${(e as Error).message}`);
      });
      say(`Restarted ${s.name}`);
    }
    return 0;
  } catch (e) {
    complain(`${HUB_BIN} update: ${e instanceof LockTimeoutError ? 'another update is running' : (e as Error).message}`);
    return 1;
  }
}
