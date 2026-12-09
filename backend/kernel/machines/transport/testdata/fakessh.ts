// An ssh for the sign-in tests: a shell script that authenticates as a
// server of the chosen mode would, asking through SSH_ASKPASS as ssh does
// (the prompt as the argument, SSH_ASKPASS_PROMPT=confirm for a host key
// question), and failing with ssh's words and status 255.
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** What the server asks: its account's password; a key's passphrase, then
 * the password when the key was skipped; the password, then a one-time
 * code; whether to trust its key, then the password; nothing; or nothing
 * for a long time. */
export type FakeMode =
  | 'password'
  | 'key-then-password'
  | 'key-and-password'
  | 'password-then-otp'
  | 'hostkey'
  | 'hostkey-new'
  | 'hostkey-other'
  | 'none'
  | 'hang';

export const PASSWORD_PROMPT = "u@gpu's password:";
export const PASSPHRASE_PROMPT = "Enter passphrase for key '/home/u/.ssh/id_ed25519':";
/** The key the fake asks about in hostkey-new. */
export const HOST_KEY_FINGERPRINT = 'SHA256:JyyutlTR7iGTjw2rtgkCWuVAs8lv7uw6gX7fzVtKLdI';
/** What ssh asks after a wrong passphrase. */
export const BAD_PASSPHRASE_PROMPT = 'Bad passphrase, try again for /home/u/.ssh/id_ed25519:';
export const OTP_PROMPT = '(u@gpu) Verification code:';

const SCRIPT = `#!/bin/sh
d=$(dirname "$0")
# ssh -G: how the target resolves (not counted as a run).
if [ "$1" = -G ]; then printf 'hostname gpu\\nport 22\\nproxyjump none\\n'; exit 0; fi
mode=$(cat "$d/mode")
want=$(cat "$d/want")
n=$(cat "$d/runs" 2>/dev/null || echo 0); echo $((n+1)) > "$d/runs"
printf '%s\\n' "$@" > "$d/args"
env > "$d/env"
denied() { echo "u@gpu: Permission denied (publickey,password,keyboard-interactive)." >&2; exit 255; }
password() {
  a=$("$SSH_ASKPASS" "${PASSWORD_PROMPT} ") || denied
  [ "$a" = "$want" ] || { echo "Permission denied, please try again." >&2; denied; }
}
case "$mode" in
none) exit 0;;
hang) exec sleep 60;;
password) password;;
key-then-password)
  if a=$("$SSH_ASKPASS" "${PASSPHRASE_PROMPT} "); then
    [ "$a" = "$(cat "$d/passphrase")" ] && exit 0
    b=$("$SSH_ASKPASS" "${BAD_PASSPHRASE_PROMPT} ") && [ "$b" = "$(cat "$d/passphrase")" ] && exit 0
  fi
  password;;
key-and-password)
  a=$("$SSH_ASKPASS" "${PASSPHRASE_PROMPT} ") && [ "$a" = "$(cat "$d/passphrase")" ] || denied
  password;;
password-then-otp)
  password
  a=$("$SSH_ASKPASS" "${OTP_PROMPT} ") || denied
  [ "$a" = "$(cat "$d/otp")" ] || denied;;
hostkey)
  a=$(SSH_ASKPASS_PROMPT=confirm "$SSH_ASKPASS" "The authenticity of host 'gpu (10.0.0.1)' can't be established. Are you sure you want to continue connecting (yes/no/[fingerprint])? ") || { echo "Host key verification failed." >&2; exit 255; }
  password;;
hostkey-new)
  a=$(SSH_ASKPASS_PROMPT=confirm "$SSH_ASKPASS" "The authenticity of host 'gpu (10.0.0.1)' can't be established.
ED25519 key fingerprint is ${HOST_KEY_FINGERPRINT}.
This key is not known by any other names.
Are you sure you want to continue connecting (yes/no/[fingerprint])? ") && [ "$a" = yes ] || { echo "Host key verification failed." >&2; exit 255; }
  echo "Warning: Permanently added 'gpu' (ED25519) to the list of known hosts." >&2
  password;;
hostkey-other)
  a=$(SSH_ASKPASS_PROMPT=confirm "$SSH_ASKPASS" "The authenticity of host 'bastion (10.0.0.9)' can't be established.
ED25519 key fingerprint is ${HOST_KEY_FINGERPRINT}.
Are you sure you want to continue connecting (yes/no/[fingerprint])? ") && [ "$a" = yes ] || { echo "Host key verification failed." >&2; exit 255; }
  password;;
esac
exit 0
`;

export interface FakeSSH {
  /** The script's path, as the ssh to run. */
  ssh: string;
  /** Sets what the server asks and the answers it accepts. */
  server(mode: FakeMode, o?: { password?: string; passphrase?: string; otp?: string }): void;
  /** How often ssh ran, the last run's arguments and environment. */
  runs(): number;
  args(): string[];
  env(): string;
}

/** The fake ssh in dir (a temporary directory of the test). */
export function fakeSSH(dir: string): FakeSSH {
  const ssh = join(dir, 'ssh');
  writeFileSync(ssh, SCRIPT, { mode: 0o700 });
  chmodSync(ssh, 0o700);
  const f: FakeSSH = {
    ssh,
    server(mode, o = {}) {
      writeFileSync(join(dir, 'mode'), mode);
      writeFileSync(join(dir, 'want'), o.password ?? '');
      writeFileSync(join(dir, 'passphrase'), o.passphrase ?? '');
      writeFileSync(join(dir, 'otp'), o.otp ?? '');
    },
    runs: () => (existsSync(join(dir, 'runs')) ? Number(readFileSync(join(dir, 'runs'), 'utf8')) : 0),
    args: () => readFileSync(join(dir, 'args'), 'utf8').split('\n'),
    env: () => readFileSync(join(dir, 'env'), 'utf8'),
  };
  f.server('none');
  return f;
}
