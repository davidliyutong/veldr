// The desktop app's updates (docs/features/58-updates.md): looks for a newer
// release, asks, downloads and verifies its installer, and opens it. The
// system's own installer, or the person, replaces the app.
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { ShellKey } from '@workspace/desktop-contract/shell';
import { downloadArtifactResumable } from '../../backend/shared/artifacts/downloader';
import { latestTag, newer, parseSums, releaseManifest, releasesURL, SUMS, tagOf } from '../../backend/shared/artifacts/release';
import { sha256File } from '../../backend/shared/host/checksum';
import type { OutboundFetch } from '../../backend/shared/lib/outbound';
import { installerName, type Platform } from './platform';

const MAX_INSTALLER = 2 * 1024 ** 3;
const DOWNLOAD_MS = 2 * 60 * 60_000;
/** The file that holds the version the person chose to skip. */
const SKIPPED = 'skipped';

export interface UpdatesHost {
  readonly version: string;
  /** The URL the running build's release serves its files from. */
  readonly release: string;
  readonly platform: Platform;
  readonly arch: string;
  /** The AppImage the app runs from. */
  readonly appImage?: string;
  /** The updates' own directory: installers and the skipped version. */
  readonly dir: string;
  readonly fetch: OutboundFetch;
  text(key: ShellKey, vars?: Record<string, string>): string;
  /** The names of the paired hubs. */
  hubs(): Promise<string[]>;
  /** Asks in a dialog; the index of the button chosen, or cancel's. */
  ask(o: { message: string; detail?: string; buttons: string[]; cancel: number }): Promise<number>;
  /** How much of a download is done, 0 to 1; undefined once it ended. */
  progress(done: number | undefined): void;
  /** Opens a file with the system; why it could not, or "". */
  open(path: string): Promise<string>;
  show(path: string): void;
  openPage(url: string): void;
  quit(): void;
  /** Records a failure of a look nobody asked for. */
  failed(error: unknown): void;
}

export interface Updates {
  /** Looks for a newer version. At startup only one that was not skipped is
   * worth a dialog; asked for, every outcome is. */
  check(why: 'startup' | 'asked'): Promise<void>;
}

type Phase = { kind: 'idle' } | { kind: 'busy' } | { kind: 'downloading'; tag: string };

export function createUpdates(h: UpdatesHost): Updates {
  let phase: Phase = { kind: 'idle' };
  const current = tagOf(h.version);
  const releases = releasesURL(h.release);
  const shown = (tag: string) => tag.slice(1);

  /** Removes the installers of other versions. */
  async function prune(keep?: string): Promise<void> {
    for (const name of await readdir(h.dir).catch(() => [])) {
      if (name !== SKIPPED && name !== keep) await rm(join(h.dir, name), { recursive: true, force: true });
    }
  }

  /** The verified installer of tag. */
  async function installer(tag: string): Promise<string> {
    const url = `${releases}/download/${tag}`;
    const name = installerName(shown(tag), h.platform, h.arch, !!h.appImage);
    const digest = parseSums(await releaseManifest(`${url}/${SUMS}`, h.fetch)).get(name);
    if (!digest) throw new Error(`${SUMS} of ${tag} does not name ${name}`);
    const dest = join(h.dir, tag, name);
    if (existsSync(dest) && (await sha256File(dest)) === digest) return dest;
    await downloadArtifactResumable({
      url: `${url}/${name}`,
      dest,
      maxBytes: MAX_INSTALLER,
      expectedSha256: digest,
      timeoutMs: DOWNLOAD_MS,
      fileMode: h.appImage ? 0o755 : 0o644,
      fetch: h.fetch,
      onProgress: (received, total) => h.progress(total > 0 ? received / total : 0),
    });
    return dest;
  }

  /** Asks whether to download tag; false when it is not wanted now. */
  async function wanted(tag: string): Promise<boolean> {
    const hubs = await h.hubs();
    const detail = [h.text('desktop.update.current', { current: shown(current) })];
    if (hubs.length) detail.push(h.text('desktop.update.hubs', { hubs: hubs.join(', ') }));
    const choice = await h.ask({
      message: h.text('desktop.update.available', { version: shown(tag) }),
      detail: detail.join('\n\n'),
      buttons: [h.text('desktop.update.download'), h.text('desktop.update.later'), h.text('desktop.update.skip')],
      cancel: 1,
    });
    if (choice === 2) {
      await mkdir(h.dir, { recursive: true, mode: 0o700 });
      await writeFile(join(h.dir, SKIPPED), tag, { mode: 0o600 });
    }
    return choice === 0;
  }

  async function install(tag: string, path: string): Promise<void> {
    const how = h.platform === 'darwin' ? 'dmg' : h.platform === 'win32' ? 'setup' : h.appImage ? 'appImage' : 'deb';
    const choice = await h.ask({
      message: h.text('desktop.update.ready', { version: shown(tag) }),
      detail: h.text(`desktop.update.ready.${how}`, { file: path, old: h.appImage ? basename(h.appImage) : '' }),
      buttons: [h.text('desktop.update.install'), h.text('desktop.update.later')],
      cancel: 1,
    });
    if (choice !== 0) return;
    if (h.appImage || (await h.open(path))) h.show(path);
    h.quit();
  }

  async function run(why: 'startup' | 'asked'): Promise<void> {
    let reported = why === 'asked';
    try {
      const tag = await latestTag(releases, h.fetch);
      if (!newer(tag, current)) {
        await prune();
        if (reported)
          await h.ask({
            message: h.text('desktop.update.latest', { current: shown(current) }),
            buttons: [h.text('desktop.update.ok')],
            cancel: 0,
          });
        return;
      }
      await prune(tag);
      if (why === 'startup' && (await readFile(join(h.dir, SKIPPED), 'utf8').catch(() => '')) === tag) return;
      if (!(await wanted(tag))) return;
      reported = true;
      phase = { kind: 'downloading', tag };
      h.progress(0);
      const path = await installer(tag).finally(() => h.progress(undefined));
      phase = { kind: 'busy' };
      await install(tag, path);
    } catch (error) {
      h.failed(error);
      if (!reported) return;
      const choice = await h.ask({
        message: h.text('desktop.update.failed'),
        detail: error instanceof Error ? error.message : String(error),
        buttons: [h.text('desktop.update.page'), h.text('desktop.update.later')],
        cancel: 1,
      });
      if (choice === 0) h.openPage(`${releases}/latest`);
    }
  }

  return {
    async check(why) {
      if (phase.kind === 'downloading' && why === 'asked') {
        await h.ask({
          message: h.text('desktop.update.downloading', { version: shown(phase.tag) }),
          buttons: [h.text('desktop.update.ok')],
          cancel: 0,
        });
      }
      if (phase.kind !== 'idle') return;
      phase = { kind: 'busy' };
      await run(why).finally(() => (phase = { kind: 'idle' }));
    },
  };
}
