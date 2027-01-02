// Compare the actual compressed releases. Stage 2 receipts cover the final
// installer bytes, which cannot be inferred from the size of a staged app.
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { archiveMember, archiveName, MACHINE_KEYS } from '../../backend/kernel/machines/transport/builds.ts';
import { parseSha256Sums, verifyReleaseDir } from '../../backend/scripts/release-verify.ts';
import { sha256File } from '../../backend/shared/host/checksum.ts';

const [before, after] = process.argv.slice(2);
if (!before || !after) throw Error('pass the baseline and assembled release directories');
const release = await verifyReleaseDir(after, { expectDesktop: true });
assert.deepEqual(release.errors, []);
function sums(dir: string) {
  const { errors, entries } = parseSha256Sums(readFileSync(join(dir, 'SHA256SUMS'), 'utf8'));
  assert.deepEqual(errors, []);
  return entries;
}
const old = sums(before);
const next = sums(after);
function artifact(root: string, file: string, inventory: Map<string, string>) {
  const sha256 = inventory.get(file);
  assert.ok(sha256, file);
  const bytes = statSync(join(root, file)).size;
  assert.ok(bytes > 0);
  return { file, bytes, sha256 };
}
const packages = [];
for (const target of MACHINE_KEYS) {
  const file = archiveName(target);
  const member = archiveMember(target);
  const baseline = { ...artifact(before, file, old), core: old.get(member) };
  const candidate = { ...artifact(after, file, next), core: next.get(member) };
  assert.ok(baseline.core && candidate.core);
  assert.equal(await sha256File(join(before, file), { noFollow: true }), baseline.sha256);
  packages.push({ target, baseline, candidate, passed: candidate.bytes * 100 <= baseline.bytes * 115 });
}
const desktop = release.desktopInstallers.map((file) => artifact(after, file, next));
const passed = packages.every((p) => p.passed);
console.log(JSON.stringify({ packages, desktop, passed }));
if (!passed) process.exitCode = 1;
