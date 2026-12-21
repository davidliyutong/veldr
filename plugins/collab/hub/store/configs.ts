// @state managed-releases | Hub version and node activation | publication, activation or node removal | read release digests and last activations | unlist a version without deleting its Git commit | Managed configuration publication and activation records
import type { ExecutableMcpEntry, ManagedConfigRelease, NodeConfigActivation } from '../../shared/types.ts';
import type { ActivationRow, ReleaseRow, StoreContext } from './schema.ts';

export function recordConfigRelease(ctx: StoreContext, release: ManagedConfigRelease): void {
  const db = ctx.open();
  db.run(
    `INSERT OR REPLACE INTO collab_config_releases (
      version, commit_sha, bundle_digest, summary, has_executable_mcp, executable_mcp_json, publisher, confirmed, file_count, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    release.version,
    release.commitSha,
    release.bundleDigest,
    release.summary,
    release.hasExecutableMcp ? 1 : 0,
    JSON.stringify(release.executableMcp),
    release.publisher,
    release.confirmed ? 1 : 0,
    release.fileCount,
    release.createdAt,
  );
}

export function listConfigReleases(ctx: StoreContext): ManagedConfigRelease[] {
  const db = ctx.open();
  return db.all<ReleaseRow>('SELECT * FROM collab_config_releases ORDER BY created_at DESC LIMIT 100').map((r) => ({
    version: r.version,
    commitSha: r.commit_sha,
    bundleDigest: r.bundle_digest,
    summary: r.summary,
    hasExecutableMcp: r.has_executable_mcp === 1,
    executableMcp: JSON.parse(r.executable_mcp_json) as ExecutableMcpEntry[],
    publisher: r.publisher,
    confirmed: r.confirmed === 1,
    fileCount: Number(r.file_count),
    createdAt: Number(r.created_at),
  }));
}

/** Forgets a version from the list of versions; its commit and tag stay
 * in the repository. Whether it was listed. */
export function deleteConfigRelease(ctx: StoreContext, version: string): boolean {
  const db = ctx.open();
  return Number(db.run('DELETE FROM collab_config_releases WHERE version = ?', version).changes) > 0;
}

export function recordNodeActivation(ctx: StoreContext, act: NodeConfigActivation): void {
  const db = ctx.open();
  db.run(
    `INSERT INTO collab_node_activations (node_id, active_version, active_path, retained_versions_json, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (node_id) DO UPDATE SET
       active_version = excluded.active_version,
       active_path = excluded.active_path,
       retained_versions_json = excluded.retained_versions_json,
       updated_at = excluded.updated_at`,
    act.nodeId,
    act.activeVersion,
    act.activePath,
    JSON.stringify(act.retainedVersions),
    act.updatedAt,
  );
}

export function listNodeActivations(ctx: StoreContext): NodeConfigActivation[] {
  const db = ctx.open();
  return db.all<ActivationRow>('SELECT * FROM collab_node_activations ORDER BY node_id').map((r) => ({
    nodeId: r.node_id,
    activeVersion: r.active_version,
    activePath: r.active_path,
    retainedVersions: JSON.parse(r.retained_versions_json) as string[],
    updatedAt: Number(r.updated_at),
  }));
}

export function forgetNode(ctx: StoreContext, nodeId: string): void {
  const db = ctx.open();
  db.run('DELETE FROM collab_node_activations WHERE node_id = ?', nodeId);
}
