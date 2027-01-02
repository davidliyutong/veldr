// Where the binaries under test are: scripts/e2e.sh builds them into
// dist/e2e (E2E_DIR overrides): the hub of this host (the executable that
// is the hub and its platform's machine side,
// docs/features/42-typescript-backend.md), the machine builds of the other
// platforms the tests reach, the same again as a newer version, and the
// fake programs (e2e/fakes); and the web UI the desktop app serves (ui/).

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const dir = process.env.E2E_DIR ? resolve(process.env.E2E_DIR) : join(repoRoot, 'dist', 'e2e');

/** The product's slug (backend/shared/lib/brand.ts), as scripts read it. */
const slug = /^export const SLUG = '(.*)';$/m.exec(readFileSync(join(repoRoot, 'backend', 'shared', 'lib', 'brand.ts'), 'utf8'))?.[1] ?? '';

export const paths = {
  slug,
  /** The hub, built with the host's native helpers (the veldr-holder of the
   * node's own terminal core) and herdr-core embedded. */
  hub: join(dir, 'hub'),
  pluginHub: join(dir, 'plugin-hub'),
  /** The built web UI, which the desktop app serves from its own
   * resources (<PREFIX>UI_DIR): this run's, so runs with their own E2E_DIR
   * do not serve each other's. */
  ui: join(dir, 'ui'),
  /** The Mobile PWA's static build (scripts/e2e.sh), as it is deployed. */
  mobile: join(dir, 'mobile'),
  /** The same hub built again as another, newer build: it takes the
   * nodes over from the first. */
  hubNewer: join(dir, 'hub-newer'),
  /** Ordered versions reported by the nodes and chat hosts (scripts/e2e.sh). */
  initialVersion: process.env.E2E_INITIAL_VERSION ?? '0.0.0-1-g0000001',
  newerVersion: process.env.E2E_NEWER_VERSION ?? '0.0.0-2-g0000002',
  /** A directory with the fake coding agents (kimi: e2e/fakes/acp.ts;
   * codex: e2e/fakes/codex.ts; claude: e2e/fakes/claude.ts). */
  fakeBin: join(dir, 'fakebin'),
  /** The machine builds the hub uploads to SSH machines (--agent-dir):
   * those of the hub's version with their SHA256SUMS (agentsOf: those of
   * each hub). */
  agents: join(dir, 'machines'),
  /** The machine build directory of a hub: the builds are of a version,
   * the newer hub's its own. */
  agentsOf: (exe: string): string => (exe === join(dir, 'hub-newer') ? join(dir, 'machines-newer') : join(dir, 'machines')),
  /** Pre-warmed runtime cache seed populated once per test run by global-setup. */
  runtimeSeed: join(dir, 'runtime-seed'),
  /** The machine build an SSH machine of Docker's architecture gets: the
   * pre-compressed musl archive (the image is Alpine). */
  sshMachineBuild: (arch: string): string => join(dir, 'machines', `${slug}-linux-${arch}-musl.tar.gz`),
  /** What the hub embeds, staged as the desktop app carries it in its
   * resources (harness/desktop.ts). */
  payload: join(dir, 'payload'),
  /** Host directory mounted read-only at /opt/e2e-bin inside SSH containers. */
  linuxBinDir: (arch: string) => join(dir, `linux-${arch}`),
  /** Multi-call fake binary for an SSH machine's Linux (kimi, e2e-xclient, e2e-http). */
  linuxFakes: (arch: string) => join(dir, `linux-${arch}`, 'e2e-fakes'),
};

export function checkBuilt() {
  for (const p of [
    paths.hub,
    join(paths.ui, 'index.html'),
    join(paths.fakeBin, 'kimi'),
    join(paths.fakeBin, 'codex'),
    join(paths.fakeBin, 'claude'),
  ]) {
    if (!existsSync(p)) throw new Error(`${p} is missing: run make e2e (scripts/e2e.sh builds it)`);
  }
}

export function checkHeadlessBuilt() {
  for (const p of [paths.hub, join(paths.fakeBin, 'kimi'), join(paths.fakeBin, 'codex'), join(paths.fakeBin, 'claude')]) {
    if (!existsSync(p)) throw new Error(`${p} is missing: run make e2e-headless (scripts/e2e.sh --headless builds it)`);
  }
}
