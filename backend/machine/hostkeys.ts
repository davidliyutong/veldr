// The fingerprints of the machine's ssh host keys, as `ssh-keygen -l`
// gives them (SHA256:<base64 of the key blob's SHA-256, unpadded>), from
// the world-readable public halves sshd serves (/etc/ssh/ssh_host_*_key.pub).
// The node reports them in its Info: the hub knows a machine is the one it
// was by them (a kept port forward, features/browser/forwards.ts), over the
// connection ssh already checked against its known hosts.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fingerprintOf } from '#shared/lib/sshkey.ts';

export { fingerprintOf };

const DIR = '/etc/ssh';
/** At most this many keys are told (a machine has three or four). */
const MAX_KEYS = 8;

let cached: string[] | undefined;

/** The machine's host keys' fingerprints, sorted; none when sshd keeps no
 * keys there (or they cannot be read). Read once per node. */
export function hostKeyFingerprints(dir = DIR): string[] {
  if (dir === DIR && cached) return cached;
  const out = new Set<string>();
  try {
    for (const name of readdirSync(dir).sort()) {
      if (!/^ssh_host_[a-z0-9]+_key\.pub$/.test(name) || out.size >= MAX_KEYS) continue;
      try {
        const fp = fingerprintOf(readFileSync(join(dir, name), 'utf8'));
        if (fp) out.add(fp);
      } catch {
        // unreadable: left out
      }
    }
  } catch {
    // no sshd here
  }
  const list = [...out].sort();
  if (dir === DIR) cached = list;
  return list;
}
