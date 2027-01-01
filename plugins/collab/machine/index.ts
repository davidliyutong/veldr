// Node-side managed config receiver for Agent Collaboration (PLAN.md §9.4):
//   - Verifies file paths, per-file SHA-256, bundle digest, and zero credentials.
//   - Stages into a private 0700 directory and activates atomically via POSIX
//     symlink rename swap (`current` -> `versions/<version>`).
//   - Retains at most the last 3 versions and sweeps stale staging leftovers.
//   - Injects managed configs into chat-host sessions ONLY via ephemeral env
//     variables — NEVER touches the user's `$HOME` agent configuration files.
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { Fail } from '../../../backend/shared/lib/fail.ts';
import { defineMachine, type MachineEnv } from '../../../backend/machine/feature.ts';
import { env as brandEnv } from '../../../backend/shared/lib/brand.ts';
import { computeBundleDigest, detectExecutableMcp, scanCredentials, sha256Hex, validateConfigPath } from '../shared/managedConfig.ts';
import { serveCollabSocket, type CollabSocketOptions } from './mcp.ts';
import { collabProtocol } from '../protocol.ts';
import { MANAGED_CONFIG_DIR, MANAGED_CONFIG_VERSION_RE } from '../../../backend/shared/contracts/managedMcp.ts';
import { MAX_RETAINED_CONFIG_VERSIONS } from '../shared/types.ts';

const VERSION_RE = MANAGED_CONFIG_VERSION_RE;
const STALE_STAGE_MS = 60 * 60 * 1000;

export interface ActivateBundleInput {
  version: string;
  commitSha: string;
  bundleDigest: string;
  files: Array<{ path: string; content: string; sha256: string }>;
}

export interface ActivationResult {
  activeVersion: string;
  activePath: string;
  retainedVersions: string[];
}

export interface ReceiverStatus {
  activeVersion: string | null;
  activePath: string | null;
  retainedVersions: string[];
}

export class ManagedConfigReceiver {
  readonly rootDir: string;
  private readonly versionsDir: string;
  private readonly stagingDir: string;
  private readonly currentLink: string;
  private readonly historyFile: string;
  private readonly maxRetained: number;

  constructor(rootDir: string, opts: { maxRetained?: number } = {}) {
    this.rootDir = resolve(rootDir);
    this.versionsDir = join(this.rootDir, 'versions');
    this.stagingDir = join(this.rootDir, 'staging');
    this.currentLink = join(this.rootDir, 'current');
    this.historyFile = join(this.rootDir, 'history.json');
    this.maxRetained = Math.max(1, opts.maxRetained ?? MAX_RETAINED_CONFIG_VERSIONS);
  }

  private ensureDirs(): void {
    fs.mkdirSync(this.rootDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.versionsDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.stagingDir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(this.rootDir, 0o700);
        fs.chmodSync(this.versionsDir, 0o700);
        fs.chmodSync(this.stagingDir, 0o700);
      } catch {
        // ignore
      }
    }
  }

  private readHistory(): string[] {
    try {
      const raw = JSON.parse(fs.readFileSync(this.historyFile, 'utf8'));
      if (Array.isArray(raw)) return raw.filter((v): v is string => typeof v === 'string' && VERSION_RE.test(v));
    } catch {
      // absent or unreadable
    }
    return [];
  }

  private writeHistory(order: string[]): void {
    const tmp = `${this.historyFile}.tmp-${randomBytes(6).toString('hex')}`;
    fs.writeFileSync(tmp, JSON.stringify(order, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, this.historyFile);
  }

  private existingVersionDirs(): string[] {
    try {
      return fs
        .readdirSync(this.versionsDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && VERSION_RE.test(d.name))
        .map((d) => d.name)
        .sort();
    } catch {
      return [];
    }
  }

  /** Atomically stages, verifies, activates via symlink swap, and enforces
   * retention of the last 3 versions. */
  activate(bundle: ActivateBundleInput): ActivationResult {
    if (!VERSION_RE.test(bundle.version) || bundle.version.includes('..')) {
      throw new Fail('invalid_version', 400, `invalid config version: ${bundle.version}`);
    }

    // 1. Validate paths, per-file SHA-256, bundle digest, and zero credentials.
    const seen = new Set<string>();
    const validated: Array<{ path: string; content: string; sha256: string }> = [];
    for (const f of bundle.files) {
      const safePath = validateConfigPath(f.path);
      if (seen.has(safePath)) throw new Fail('duplicate_config_path', 400, `duplicate path: ${safePath}`);
      seen.add(safePath);
      const actualSha = sha256Hex(f.content);
      if (actualSha !== f.sha256) {
        throw new Fail('checksum_mismatch', 400, `sha256 mismatch for ${safePath}`);
      }
      validated.push({ path: safePath, content: f.content, sha256: actualSha });
    }
    const actualBundleDigest = computeBundleDigest(validated);
    if (actualBundleDigest !== bundle.bundleDigest) {
      throw new Fail('checksum_mismatch', 400, 'bundle digest mismatch');
    }
    const credFindings = scanCredentials(validated);
    if (credFindings.length > 0) {
      throw new Fail('credentials_forbidden', 400, 'node refused managed config containing credentials');
    }
    // Validate MCP JSON and reject reserved/built-in server names on the node as defense in depth.
    detectExecutableMcp(validated);

    this.ensureDirs();

    // 2. Stage version in a fresh private directory.
    const stagePath = join(this.stagingDir, `.stage-${bundle.version}-${randomBytes(6).toString('hex')}`);
    const versionPath = join(this.versionsDir, bundle.version);
    const tmpLink = join(this.rootDir, `.current.tmp-${randomBytes(6).toString('hex')}`);

    try {
      fs.mkdirSync(stagePath, { recursive: true, mode: 0o700 });
      for (const f of validated) {
        const dst = join(stagePath, ...f.path.split('/'));
        fs.mkdirSync(dirname(dst), { recursive: true, mode: 0o700 });
        fs.writeFileSync(dst, f.content, { encoding: 'utf8', mode: 0o600 });
      }
      fs.writeFileSync(
        join(stagePath, 'manifest.json'),
        JSON.stringify(
          {
            version: bundle.version,
            commitSha: bundle.commitSha,
            bundleDigest: bundle.bundleDigest,
            files: validated.map((f) => ({ path: f.path, sha256: f.sha256 })),
          },
          null,
          2,
        ) + '\n',
        { encoding: 'utf8', mode: 0o600 },
      );

      // 3. Place staged version into versions/<version>.
      if (fs.existsSync(versionPath)) {
        // Verify existing version matches digest; if same version re-activated, discard duplicate staging.
        let sameDigest = false;
        try {
          const prev = JSON.parse(fs.readFileSync(join(versionPath, 'manifest.json'), 'utf8')) as { bundleDigest?: string };
          sameDigest = prev.bundleDigest === bundle.bundleDigest;
        } catch {
          sameDigest = false;
        }
        if (sameDigest) {
          fs.rmSync(stagePath, { recursive: true, force: true });
        } else {
          const oldPath = join(this.stagingDir, `.old-${bundle.version}-${randomBytes(6).toString('hex')}`);
          fs.renameSync(versionPath, oldPath);
          fs.renameSync(stagePath, versionPath);
          fs.rmSync(oldPath, { recursive: true, force: true });
        }
      } else {
        fs.renameSync(stagePath, versionPath);
      }

      // 4. Atomic symlink swap: current.tmp -> versions/<version>, then rename over current.
      const relTarget = join('versions', bundle.version);
      fs.symlinkSync(relTarget, tmpLink, 'dir');
      fs.renameSync(tmpLink, this.currentLink);

      // 5. Retain only the last `maxRetained` (3) versions.
      const existing = new Set(this.existingVersionDirs());
      const history = [bundle.version, ...this.readHistory().filter((v) => v !== bundle.version && existing.has(v))];
      for (const v of existing) {
        if (!history.includes(v)) history.push(v);
      }
      const keep = history.slice(0, this.maxRetained);
      const keepSet = new Set(keep);
      for (const v of existing) {
        if (!keepSet.has(v)) {
          fs.rmSync(join(this.versionsDir, v), { recursive: true, force: true });
          fs.rmSync(join(this.rootDir, 'rendered', v), { recursive: true, force: true });
        }
      }
      this.writeHistory(keep);

      return {
        activeVersion: bundle.version,
        activePath: versionPath,
        retainedVersions: keep,
      };
    } catch (e) {
      fs.rmSync(stagePath, { recursive: true, force: true });
      fs.rmSync(tmpLink, { force: true });
      throw e;
    }
  }

  /** Stops injecting the active version (removes the `current` link): new
   * chat sessions get no managed config until a version is activated again.
   * The retained versions stay, so activating one again needs nothing
   * pushed anew. */
  deactivate(): ReceiverStatus {
    try {
      if (fs.lstatSync(this.currentLink).isSymbolicLink()) fs.unlinkSync(this.currentLink);
    } catch {
      // none active
    }
    return this.status();
  }

  status(): ReceiverStatus {
    const existing = new Set(this.existingVersionDirs());
    const history = this.readHistory().filter((v) => existing.has(v));
    for (const v of existing) {
      if (!history.includes(v)) history.push(v);
    }

    let activeVersion: string | null = null;
    let activePath: string | null = null;
    try {
      const target = fs.readlinkSync(this.currentLink);
      const resolved = resolve(this.rootDir, target);
      if (resolved.startsWith(this.versionsDir + '/') && fs.existsSync(resolved)) {
        const name = resolved.slice(this.versionsDir.length + 1);
        if (VERSION_RE.test(name)) {
          activeVersion = name;
          activePath = resolved;
        }
      }
    } catch {
      // No active symlink yet
    }

    return {
      activeVersion,
      activePath,
      retainedVersions: history,
    };
  }

  /** Builds ephemeral session-only environment variables pointing at the active
   * managed config version. Never writes or modifies any file in `$HOME`. */
  sessionEnv(params: { workspaceId: string; agentKind: string; sessionId?: string; enabled: boolean }): {
    env: Record<string, string>;
    configDir: string | null;
    version: string | null;
  } {
    if (!params.enabled) return { env: {}, configDir: null, version: null };
    const st = this.status();
    if (!st.activeVersion || !st.activePath) return { env: {}, configDir: null, version: null };

    const envVars: Record<string, string> = {
      [brandEnv('COLLAB_CONFIG_DIR')]: st.activePath,
      [brandEnv('COLLAB_CONFIG_VERSION')]: st.activeVersion,
      [brandEnv('COLLAB_WORKSPACE_ID')]: params.workspaceId,
      [brandEnv('COLLAB_AGENT_KIND')]: params.agentKind,
    };
    if (params.sessionId) envVars[brandEnv('COLLAB_SESSION_ID')] = params.sessionId;

    for (const [sub, varSuffix] of [
      ['skills', 'COLLAB_SKILLS_DIR'],
      ['agents', 'COLLAB_AGENTS_DIR'],
      ['rules', 'COLLAB_RULES_DIR'],
      ['mcp', 'COLLAB_MCP_DIR'],
    ] as const) {
      const p = join(st.activePath, sub);
      if (fs.existsSync(p)) envVars[brandEnv(varSuffix)] = p;
    }

    return { env: envVars, configDir: st.activePath, version: st.activeVersion };
  }

  /** Removes abandoned staging directories and temporary symlinks older than 1 hour. */
  housekeep(now: Date = new Date()): void {
    const cutoff = now.getTime() - STALE_STAGE_MS;
    try {
      for (const entry of fs.readdirSync(this.stagingDir)) {
        const p = join(this.stagingDir, entry);
        try {
          const st = fs.lstatSync(p);
          if (st.mtimeMs < cutoff) fs.rmSync(p, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
    } catch {
      // staging dir absent
    }
    try {
      for (const entry of fs.readdirSync(this.rootDir)) {
        if (!entry.startsWith('.current.tmp-')) continue;
        const p = join(this.rootDir, entry);
        try {
          const st = fs.lstatSync(p);
          if (st.mtimeMs < cutoff) fs.rmSync(p, { force: true });
        } catch {
          // ignore
        }
      }
    } catch {
      // root dir absent
    }
    try {
      const renderedDir = join(this.rootDir, 'rendered');
      const existing = new Set(this.existingVersionDirs());
      for (const entry of fs.readdirSync(renderedDir)) {
        if (!existing.has(entry)) {
          fs.rmSync(join(renderedDir, entry), { recursive: true, force: true });
        }
      }
    } catch {
      // rendered dir absent
    }
  }
}

export interface CollabMachineOptions {
  maxRetained?: number;
  /** How often the collaboration socket is checked (#machine/sockets.ts). */
  socketWatchMs?: number;
  /** Who connected to the socket (tests). */
  peerCred?: CollabSocketOptions['peerCred'];
}

export function collabMachine(opts: CollabMachineOptions = {}) {
  return defineMachine(collabProtocol, (env: MachineEnv) => {
    const receiver = new ManagedConfigReceiver(join(env.base, MANAGED_CONFIG_DIR), {
      maxRetained: opts.maxRetained,
    });
    // The agents of collaborating chats call through <run>/collab.sock.
    const socket = serveCollabSocket({
      run: env.run,
      sessions: env.sessions,
      signal: env.signal,
      logger: env.logger,
      everyMs: opts.socketWatchMs,
      peerCred: opts.peerCred,
    }).catch((e) => env.logger(`collab: ${(e as Error).message}`));
    return {
      actions: {
        activateConfig: (params) => receiver.activate(params),
        deactivateConfig: () => receiver.deactivate(),
        sessionConfigEnv: (params) => receiver.sessionEnv(params),
      },
      housekeep: (now) => receiver.housekeep(now),
      async close() {
        await socket;
      },
    };
  });
}
