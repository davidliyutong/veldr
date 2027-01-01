// Fail-closed reader and private read-only renderer for node-local managed
// config bundles (<base>/collab-config/). Never writes user $HOME agent configs
// or project working trees.
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import {
  MANAGED_CONFIG_VERSION_RE,
  parseManagedMcpJson,
  type ManagedMcpServerDef,
} from '../../../../backend/shared/contracts/managedMcp.ts';
import type { CoreHarnessConfig, ManagedHarnessState } from './types.ts';

const MAX_FILES = 256;
const MAX_FILE_BYTES = 256 * 1024;

export interface BundleDoc {
  readonly path: string;
  readonly absPath?: string;
  readonly content: string;
}

export interface LoadedManagedBundle {
  readonly active: boolean;
  readonly version?: string;
  readonly versionDir?: string;
  readonly reason?: 'disabled' | 'invalid_version' | 'missing_root' | 'version_mismatch' | 'missing_dir';
  readonly mcpServers: readonly ManagedMcpServerDef[];
  readonly rejectedMcp: readonly { path: string; reason: string; serverName?: string }[];
  readonly rules: readonly BundleDoc[];
  readonly agents: readonly BundleDoc[];
  readonly skills: readonly BundleDoc[];
}

const EMPTY_BUNDLE = (reason: LoadedManagedBundle['reason']): LoadedManagedBundle => ({
  active: false,
  reason,
  mcpServers: [],
  rejectedMcp: [],
  rules: [],
  agents: [],
  skills: [],
});

/** Reads regular UTF-8 files under `sub` inside `baseDir` (skipping symlinks). */
function readCategoryFiles(baseDir: string, sub: string, limit: { remaining: number }): BundleDoc[] {
  const out: BundleDoc[] = [];
  const walk = (rel: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(join(baseDir, ...rel.split('/')), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (limit.remaining <= 0) return;
      const relPath = `${rel}/${e.name}`;
      const absPath = join(baseDir, ...relPath.split('/'));
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (e.name !== '.git') walk(relPath);
        continue;
      }
      if (!e.isFile()) continue;
      try {
        const st = fs.lstatSync(absPath);
        if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_FILE_BYTES) continue;
        const buf = fs.readFileSync(absPath);
        if (buf.includes(0)) continue;
        out.push({ path: relPath, absPath, content: buf.toString('utf8') });
        limit.remaining--;
      } catch {
        // skip unreadable file
      }
    }
  };
  walk(sub);
  return out;
}

/** Loads a node-local managed bundle strictly for `managed.version`, verifying
 * that `managed.enabled === true` AND `<root>/current` points to
 * `versions/<managed.version>`. Fails closed on any mismatch or absence. */
export function loadManagedBundle(
  managed: ManagedHarnessState | null | undefined,
  managedBundleRoot: string | null | undefined,
): LoadedManagedBundle {
  if (!managed || managed.enabled !== true || !managed.version) return EMPTY_BUNDLE('disabled');
  if (!MANAGED_CONFIG_VERSION_RE.test(managed.version) || managed.version.includes('..')) {
    return EMPTY_BUNDLE('invalid_version');
  }
  if (!managedBundleRoot) return EMPTY_BUNDLE('missing_root');

  const root = resolve(managedBundleRoot);
  const versionsDir = join(root, 'versions');
  const expectedDir = join(versionsDir, managed.version);
  const currentLink = join(root, 'current');

  // Verify `current` symlink matches the hub-requested version exactly.
  let resolvedCurrent: string;
  try {
    const linkTarget = fs.readlinkSync(currentLink);
    resolvedCurrent = resolve(root, linkTarget);
  } catch {
    return EMPTY_BUNDLE('version_mismatch');
  }
  if (resolvedCurrent !== expectedDir) {
    return EMPTY_BUNDLE('version_mismatch');
  }
  try {
    if (!fs.statSync(expectedDir).isDirectory()) return EMPTY_BUNDLE('missing_dir');
  } catch {
    return EMPTY_BUNDLE('missing_dir');
  }

  const limit = { remaining: MAX_FILES };
  const mcpDocs = readCategoryFiles(expectedDir, 'mcp', limit).filter((d) => d.path.endsWith('.json'));
  const rules = readCategoryFiles(expectedDir, 'rules', limit);
  const agents = readCategoryFiles(expectedDir, 'agents', limit);
  const skills = readCategoryFiles(expectedDir, 'skills', limit);

  const mcpServers: ManagedMcpServerDef[] = [];
  const rejectedMcp: Array<{ path: string; reason: string; serverName?: string }> = [];
  for (const doc of mcpDocs) {
    const res = parseManagedMcpJson(doc.content, posix.basename(doc.path, '.json'));
    if (!res.ok) {
      rejectedMcp.push({ path: doc.path, reason: res.reason, ...(res.serverName ? { serverName: res.serverName } : {}) });
      continue;
    }
    mcpServers.push(...res.servers);
  }

  return {
    active: true,
    version: managed.version,
    versionDir: expectedDir,
    mcpServers,
    rejectedMcp,
    rules,
    agents,
    skills,
  };
}

/** Parses in-memory managed config files into a LoadedManagedBundle (used for
 * hub-side CollabPanel compatibility preview without touching disk). */
export function parseInMemoryBundle(files: readonly { path: string; content: string }[]): LoadedManagedBundle {
  const mcpServers: ManagedMcpServerDef[] = [];
  const rejectedMcp: Array<{ path: string; reason: string; serverName?: string }> = [];
  const rules: BundleDoc[] = [];
  const agents: BundleDoc[] = [];
  const skills: BundleDoc[] = [];

  for (const f of [...files].sort((a, b) => a.path.localeCompare(b.path))) {
    if (f.path.startsWith('mcp/') && f.path.endsWith('.json')) {
      const res = parseManagedMcpJson(f.content, posix.basename(f.path, '.json'));
      if (!res.ok) rejectedMcp.push({ path: f.path, reason: res.reason, ...(res.serverName ? { serverName: res.serverName } : {}) });
      else mcpServers.push(...res.servers);
    } else if (f.path.startsWith('rules/')) {
      rules.push({ path: f.path, content: f.content });
    } else if (f.path.startsWith('agents/')) {
      agents.push({ path: f.path, content: f.content });
    } else if (f.path.startsWith('skills/')) {
      skills.push({ path: f.path, content: f.content });
    }
  }

  return {
    active: files.length > 0,
    mcpServers,
    rejectedMcp,
    rules,
    agents,
    skills,
  };
}

function firstHeading(doc: BundleDoc): string {
  for (const line of doc.content.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith('#')) {
      const h = trimmed.replace(/^#+\s*/, '').trim();
      if (h) return h;
    }
  }
  return posix.basename(doc.path);
}

/** Builds merged instructions from globalInstructions + rules/*.md + agents/*.md
 * + skills/ index (with absolute on-disk paths when loaded from a node bundle). */
export function buildCompiledInstructions(core: CoreHarnessConfig, bundle: LoadedManagedBundle): string | undefined {
  const sections: string[] = [];

  const globalText = core.globalInstructions?.trim();
  if (globalText) {
    sections.push(`## Global Instructions\n\n${globalText}`);
  }

  if (bundle.active && bundle.rules.length > 0) {
    const parts = bundle.rules
      .map((r) => {
        const body = r.content.trim();
        return body ? `### ${r.path}\n\n${body}` : '';
      })
      .filter(Boolean);
    if (parts.length > 0) sections.push(`## Workspace Rules\n\n${parts.join('\n\n')}`);
  }

  if (bundle.active && bundle.agents.length > 0) {
    const parts = bundle.agents
      .map((a) => {
        const body = a.content.trim();
        return body ? `### ${a.path}\n\n${body}` : '';
      })
      .filter(Boolean);
    if (parts.length > 0) sections.push(`## Managed Agent Roles\n\n${parts.join('\n\n')}`);
  }

  if (bundle.active && bundle.skills.length > 0) {
    const lines = bundle.skills.map((s) => {
      const title = firstHeading(s);
      const loc = s.absPath ?? s.path;
      return `- **${title}** (${s.path}): \`${loc}\``;
    });
    sections.push(`## Managed Skills\n\nRead the referenced skill files when relevant to the task:\n${lines.join('\n')}`);
  }

  return sections.length > 0 ? sections.join('\n\n') : undefined;
}

/** Materializes a private read-only rendered skills view under
 * `<managedBundleRoot>/rendered/<version>/<kind>/` (0700 dirs, 0600 files).
 * Never touches user $HOME or cwd. Returns the rendered directory path, or
 * undefined if there are no skills or rendering cannot run. */
export function ensureRenderedSkillsDir(
  managedBundleRoot: string,
  version: string,
  kind: string,
  skills: readonly BundleDoc[],
): string | undefined {
  if (skills.length === 0) return undefined;
  const root = resolve(managedBundleRoot);
  const renderedDir = join(root, 'rendered', version, kind);
  const stampFile = join(renderedDir, '.digest');

  const h = createHash('sha256');
  h.update(`${version}\0${kind}\0`);
  for (const s of skills) {
    h.update(s.path);
    h.update('\0');
    h.update(s.content);
    h.update('\0');
  }
  const digest = h.digest('hex');

  try {
    if (fs.readFileSync(stampFile, 'utf8').trim() === digest) return renderedDir;
  } catch {
    // needs rendering
  }

  const tmpDir = join(root, 'rendered', `.tmp-${version}-${kind}-${process.pid}-${Date.now()}`);
  try {
    fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
    for (const s of skills) {
      // Strip leading "skills/"
      const subPath = s.path.startsWith('skills/') ? s.path.slice('skills/'.length) : s.path;
      const relTargets = kind === 'claude' ? [join('.claude', 'skills', subPath), join('skills', subPath)] : [join('skills', subPath)];
      for (const rel of relTargets) {
        const dst = join(tmpDir, rel);
        fs.mkdirSync(dirname(dst), { recursive: true, mode: 0o700 });
        fs.writeFileSync(dst, s.content, { encoding: 'utf8', mode: 0o600 });
      }
    }
    fs.writeFileSync(join(tmpDir, '.digest'), `${digest}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.mkdirSync(dirname(renderedDir), { recursive: true, mode: 0o700 });
    fs.rmSync(renderedDir, { recursive: true, force: true });
    fs.renameSync(tmpDir, renderedDir);
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(renderedDir, 0o700);
      } catch {
        // ignore
      }
    }
    return renderedDir;
  } catch {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    return undefined;
  }
}
