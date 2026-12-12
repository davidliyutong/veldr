#!/bin/sh
# Empirical OpenSSH compatibility probe for veldr's SSH transport:
#   1. Exact OpenSSH client/server versions (ssh -V / sshd).
#   2. Whether `ssh -F <hub_ssh_config>` forwards `-F` to ProxyJump jump hosts
#      (direct jump + Included alias + unknown jump host key) and parses
#      veldr's Host */Include/CanonicalizeHostname/Match layout.
#   3. Whether veldr's Askpass spawn environment (detached/setsid, stdin/stdout
#      =/dev/null, SSH_ASKPASS, SSH_ASKPASS_REQUIRE=force, DISPLAY=:0) invokes
#      SSH_ASKPASS on OpenSSH <8.4 and >=8.4, and what fails without DISPLAY or
#      without setsid (controlling /dev/tty present).
#   4. ControlMaster (%C) creation during askpass login and BatchMode reuse.
#
# Runs entirely with unprivileged loopback sshd instances and temporary files
# under /tmp; never mutates system state or ~/.ssh.
set -u

TMP=$(mktemp -d /tmp/ssh-compat-XXXXXX)
JUMP_PID=
TARGET_PID=
CTL_DIR="$TMP/ctl"

cleanup() {
  if [ -d "$CTL_DIR" ]; then
    for s in "$CTL_DIR"/*; do
      [ -S "$s" ] && ssh -S "$s" -O exit 127.0.0.1 >/dev/null 2>&1 || true
    done
  fi
  [ -n "$JUMP_PID" ] && kill "$JUMP_PID" 2>/dev/null || true
  [ -n "$TARGET_PID" ] && kill "$TARGET_PID" 2>/dev/null || true
  rm -rf "$TMP"
}
trap cleanup EXIT INT TERM

mkdir -p "$CTL_DIR"
chmod 700 "$TMP" "$CTL_DIR"

echo "=== ENVIRONMENT ==="
echo "machine=${MACHINE_NAME:-local} kind=${MACHINE_KIND:-local} uname=$(uname -srm)"
SSH_BIN=$(command -v ssh || true)
SSH_KEYGEN=$(command -v ssh-keygen || true)
SSHD_BIN=$(command -v sshd || true)
[ -z "$SSHD_BIN" ] && [ -x /usr/sbin/sshd ] && SSHD_BIN=/usr/sbin/sshd
[ -z "$SSHD_BIN" ] && [ -x /sbin/sshd ] && SSHD_BIN=/sbin/sshd
PY_BIN=$(command -v python3 || command -v python || true)

echo "ssh_bin=${SSH_BIN:-MISSING}"
echo "sshd_bin=${SSHD_BIN:-MISSING}"
echo "ssh_keygen=${SSH_KEYGEN:-MISSING}"
echo "python_bin=${PY_BIN:-MISSING}"

if [ -z "$SSH_BIN" ] || [ -z "$SSHD_BIN" ] || [ -z "$SSH_KEYGEN" ] || [ -z "$PY_BIN" ]; then
  echo "HARNESS_ERROR: required binary missing (ssh/sshd/ssh-keygen/python)"
  exit 1
fi

SSH_VER=$("$SSH_BIN" -V 2>&1 || true)
SSHD_VER=$("$SSHD_BIN" -V 2>&1 || "$SSHD_BIN" -? 2>&1 | head -n 3 | tr '\n' ' ' || true)
echo "ssh_version=$SSH_VER"
echo "sshd_version=$SSHD_VER"

# Portable Python 2/3 helper: allocate 2 free loopback TCP ports, and provide a
# runner matching Node/Bun's child_process.spawn options (detached/setsid vs
# controlling PTY, stdin=/dev/null, stdout=/dev/null, stderr=pipe, timeout).
cat >"$TMP/helper.py" <<'PYEOF'
import fcntl
import os
import pty
import select
import signal
import socket
import subprocess
import sys
import termios
import time

def free_ports(n):
    socks = []
    ports = []
    try:
        for _ in range(n):
            s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            s.bind(('127.0.0.1', 0))
            ports.append(s.getsockname()[1])
            socks.append(s)
    finally:
        for s in socks:
            s.close()
    return ports

def run_ssh(mode, display_val, timeout_s, askpass_path, askpass_log, argv):
    env = dict(os.environ)
    env.pop('SSH_AUTH_SOCK', None)
    env['SSH_ASKPASS'] = askpass_path
    env['SSH_ASKPASS_REQUIRE'] = 'force'
    env['ASKPASS_LOG'] = askpass_log
    if display_val == '__UNSET__':
        env.pop('DISPLAY', None)
    else:
        env['DISPLAY'] = display_val

    devnull_r = os.open(os.devnull, os.O_RDONLY)
    devnull_w = os.open(os.devnull, os.O_WRONLY)
    err_r, err_w = os.pipe()
    master_fd = None
    slave_fd = None
    if mode == 'with_tty':
        master_fd, slave_fd = pty.openpty()

    pid = os.fork()
    if pid == 0:
        try:
            os.close(err_r)
            if mode == 'detached':
                # Matches Node/Bun spawn(..., { detached: true, stdio: ['ignore', 'ignore', 'pipe'] })
                os.setsid()
            elif mode == 'with_tty':
                os.close(master_fd)
                os.setsid()
                fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
            os.dup2(devnull_r, 0)
            os.dup2(devnull_w, 1)
            os.dup2(err_w, 2)
            os.close(devnull_r)
            os.close(devnull_w)
            os.close(err_w)
            if slave_fd is not None:
                os.close(slave_fd)
            os.execvpe(argv[0], argv, env)
        except Exception as e:
            os.write(2, ('exec failed: %s\n' % e).encode('utf-8', 'replace'))
            os._exit(127)

    os.close(devnull_r)
    os.close(devnull_w)
    os.close(err_w)
    if slave_fd is not None:
        os.close(slave_fd)

    err_chunks = []
    tty_chunks = []
    deadline = time.time() + timeout_s
    timed_out = False
    status = None
    watch = [err_r] + ([master_fd] if master_fd is not None else [])

    while True:
        wpid, wst = os.waitpid(pid, os.WNOHANG)
        if wpid == pid:
            status = wst
            # Drain remaining buffered stderr/tty briefly
            for fd, buf in [(err_r, err_chunks)] + ([(master_fd, tty_chunks)] if master_fd is not None else []):
                while True:
                    rlist, _, _ = select.select([fd], [], [], 0.05)
                    if not rlist:
                        break
                    try:
                        data = os.read(fd, 4096)
                    except OSError:
                        break
                    if not data:
                        break
                    buf.append(data)
            break
        now = time.time()
        if now >= deadline:
            timed_out = True
            try:
                os.killpg(pid, signal.SIGKILL)
            except OSError:
                try:
                    os.kill(pid, signal.SIGKILL)
                except OSError:
                    pass
            _, status = os.waitpid(pid, 0)
            break
        rlist, _, _ = select.select(watch, [], [], min(0.1, deadline - now))
        for fd in list(rlist):
            try:
                data = os.read(fd, 4096)
            except OSError:
                data = b''
            if not data:
                if fd in watch:
                    watch.remove(fd)
            elif fd == err_r:
                err_chunks.append(data)
            elif fd == master_fd:
                tty_chunks.append(data)

    os.close(err_r)
    if master_fd is not None:
        os.close(master_fd)

    if timed_out:
        rc = 124
    elif os.WIFEXITED(status):
        rc = os.WEXITSTATUS(status)
    else:
        rc = 128 + os.WTERMSIG(status)

    err_text = b''.join(err_chunks).decode('utf-8', 'replace')
    tty_text = b''.join(tty_chunks).decode('utf-8', 'replace')
    sys.stdout.write('RC=%d TIMED_OUT=%d\n' % (rc, 1 if timed_out else 0))
    if tty_text.strip():
        sys.stdout.write('TTY_PROMPT=%r\n' % tty_text.strip())
    if err_text.strip():
        lines = err_text.strip().splitlines()
        sys.stdout.write('STDERR_TAIL=%s\n' % ' | '.join(lines[-5:]))

def wait_port(port, timeout_s):
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            s.connect(('127.0.0.1', port))
            s.close()
            return 0
        except OSError:
            s.close()
            time.sleep(0.05)
    return 1

if __name__ == '__main__':
    cmd = sys.argv[1]
    if cmd == 'ports':
        print(' '.join(str(p) for p in free_ports(int(sys.argv[2]))))
    elif cmd == 'wait':
        sys.exit(wait_port(int(sys.argv[2]), float(sys.argv[3])))
    elif cmd == 'run':
        run_ssh(sys.argv[2], sys.argv[3], float(sys.argv[4]), sys.argv[5], sys.argv[6], sys.argv[7:])
PYEOF

PORTS=$("$PY_BIN" "$TMP/helper.py" ports 2)
PORT_JUMP=$(echo "$PORTS" | awk '{print $1}')
PORT_TARGET=$(echo "$PORTS" | awk '{print $2}')
USER_NAME=$(id -un)
echo "user=$USER_NAME port_jump=$PORT_JUMP port_target=$PORT_TARGET"

# Generate host keys and client keys (unencrypted + passphrase-encrypted).
"$SSH_KEYGEN" -q -t ed25519 -N "" -f "$TMP/host_jump_ed25519"
"$SSH_KEYGEN" -q -t ed25519 -N "" -f "$TMP/host_target_ed25519"
"$SSH_KEYGEN" -q -t ed25519 -N "" -f "$TMP/id_plain"
"$SSH_KEYGEN" -q -t ed25519 -N "veldr-test-passphrase" -f "$TMP/id_pass"
cat "$TMP/id_plain.pub" "$TMP/id_pass.pub" >"$TMP/authorized_keys"
chmod 600 "$TMP/host_jump_ed25519" "$TMP/host_target_ed25519" "$TMP/id_plain" "$TMP/id_pass" "$TMP/authorized_keys"

# Build known_hosts entries for jump and target.
JUMP_PUB=$(awk '{print $1" "$2}' "$TMP/host_jump_ed25519.pub")
TARGET_PUB=$(awk '{print $1" "$2}' "$TMP/host_target_ed25519.pub")
printf '[127.0.0.1]:%s %s\n[127.0.0.1]:%s %s\n' "$PORT_JUMP" "$JUMP_PUB" "$PORT_TARGET" "$TARGET_PUB" >"$TMP/hub_known_hosts"
chmod 600 "$TMP/hub_known_hosts"

# Helper to start an unprivileged loopback sshd, adding UsePrivilegeSeparation no
# only when supported/needed (OpenSSH <=7.4 needs it as non-root; >=7.5 ignores/deprecates).
start_sshd() {
  name=$1
  port=$2
  hostkey=$3
  cfg="$TMP/sshd_${name}.conf"
  log="$TMP/sshd_${name}.log"
  pidfile="$TMP/sshd_${name}.pid"
  cat >"$cfg" <<EOF
Port $port
ListenAddress 127.0.0.1
HostKey $hostkey
PidFile $pidfile
AuthorizedKeysFile $TMP/authorized_keys
StrictModes no
PubkeyAuthentication yes
PasswordAuthentication yes
UsePAM no
AllowTcpForwarding yes
PermitTunnel no
LogLevel DEBUG
EOF
  extra=
  if "$SSHD_BIN" -t -f "$cfg" -o UsePrivilegeSeparation=no >/dev/null 2>&1; then
    extra="-o UsePrivilegeSeparation=no"
  fi
  # shellcheck disable=SC2086
  "$SSHD_BIN" -D -f "$cfg" $extra -E "$log" >/dev/null 2>&1 &
  spid=$!
  if ! "$PY_BIN" "$TMP/helper.py" wait "$port" 10; then
    echo "HARNESS_ERROR: sshd $name failed to listen on 127.0.0.1:$port"
    cat "$log" 2>/dev/null || true
    exit 1
  fi
  echo "$spid"
}

JUMP_PID=$(start_sshd jump "$PORT_JUMP" "$TMP/host_jump_ed25519")
TARGET_PID=$(start_sshd target "$PORT_TARGET" "$TMP/host_target_ed25519")
echo "sshd_started jump_pid=$JUMP_PID target_pid=$TARGET_PID"

# Build veldr's exact ssh_config layout (backend/kernel/machines/transport/hubssh.ts)
# plus an Included user ssh config containing direct & aliased ProxyJump entries
# and CanonicalizeHostname / Match rules.
cat >"$TMP/user_ssh_config" <<EOF
Host jump-alias
  HostName 127.0.0.1
  Port $PORT_JUMP
  User $USER_NAME
  IdentityFile $TMP/id_plain
  IdentitiesOnly yes

Host target-direct
  HostName 127.0.0.1
  Port $PORT_TARGET
  User $USER_NAME
  ProxyJump ${USER_NAME}@127.0.0.1:${PORT_JUMP}
  IdentityFile $TMP/id_plain
  IdentitiesOnly yes

Host target-aliased
  HostName 127.0.0.1
  Port $PORT_TARGET
  User $USER_NAME
  ProxyJump jump-alias
  IdentityFile $TMP/id_plain
  IdentitiesOnly yes

Host target-pass
  HostName 127.0.0.1
  Port $PORT_TARGET
  User $USER_NAME
  IdentityFile $TMP/id_pass
  IdentitiesOnly yes

Host target-pwd
  HostName 127.0.0.1
  Port $PORT_TARGET
  User $USER_NAME
  PubkeyAuthentication no
  PreferredAuthentications password
  NumberOfPasswordPrompts 1

Host 127.0.0.1
  IdentityFile $TMP/id_plain
  IdentitiesOnly yes

Host canon-box
  HostName 127.0.0.1

Match host 127.0.0.1 originalhost canon-box
  Port 2222
  HostKeyAlias matched-canon-host
EOF
chmod 600 "$TMP/user_ssh_config"

write_hub_config() {
  kh=$1
  out=$2
  cat >"$out" <<EOF
Host *
  UserKnownHostsFile "$kh"
  GlobalKnownHostsFile none
  StrictHostKeyChecking ask
Include "$TMP/user_ssh_config"
Include /etc/ssh/ssh_config
EOF
  chmod 600 "$out"
}

write_hub_config "$TMP/hub_known_hosts" "$TMP/hub_ssh_config"

echo
echo "=== TEST 1: ssh -F <hub_config> & ProxyJump ==="

# 1A: Verify Include + Host * + CanonicalizeHostname + Match via ssh -F -G
echo "--- 1A: ssh -F hub_ssh_config -G target-aliased ---"
"$SSH_BIN" -F "$TMP/hub_ssh_config" -G target-aliased 2>&1 | grep -Ei '^(hostname|port|user |userknownhostsfile|globalknownhostsfile|stricthostkeychecking|proxyjump|proxycommand) ' || true

echo "--- 1B: ssh -F hub_ssh_config -G canon-box (Include + Match host/originalhost) ---"
"$SSH_BIN" -F "$TMP/hub_ssh_config" -G canon-box 2>&1 | grep -Ei '^(hostname|port|hostkeyalias) ' || true

# 1C: Live ProxyJump direct (User@127.0.0.1:PORT_JUMP) with jump host key ONLY in hub_known_hosts
echo "--- 1C: Live ProxyJump direct (BatchMode=yes, jump key ONLY in hub_known_hosts) ---"
ERR_1C="$TMP/err_1c.log"
OUT_1C=$(SSH_AUTH_SOCK= "$SSH_BIN" -vv -F "$TMP/hub_ssh_config" \
  -o BatchMode=yes -o ConnectTimeout=5 -x -T -- target-direct 'echo PROXYJUMP_DIRECT_OK' 2>"$ERR_1C")
RC_1C=$?
PROXY_CMD_1C=$(grep -i 'Executing proxy command:' "$ERR_1C" | head -n 1 || true)
echo "RESULT_1C rc=$RC_1C out=$(echo "$OUT_1C" | tr '\n' ' ')"
echo "PROXY_CMD_1C=$PROXY_CMD_1C"
if echo "$PROXY_CMD_1C" | grep -q -- "-F"; then
  echo "OBSERVE_1C_FORWARD_F=YES"
else
  echo "OBSERVE_1C_FORWARD_F=NO"
fi
if [ "$RC_1C" -ne 0 ]; then
  echo "ERR_1C_TAIL=$(tail -n 6 "$ERR_1C" | tr '\n' '|' )"
fi

# 1D: Live ProxyJump aliased (jump-alias defined inside Included user_ssh_config)
echo "--- 1D: Live ProxyJump aliased (jump-alias from Included config, BatchMode=yes) ---"
ERR_1D="$TMP/err_1d.log"
OUT_1D=$(SSH_AUTH_SOCK= "$SSH_BIN" -vv -F "$TMP/hub_ssh_config" \
  -o BatchMode=yes -o ConnectTimeout=5 -x -T -- target-aliased 'echo PROXYJUMP_ALIASED_OK' 2>"$ERR_1D")
RC_1D=$?
PROXY_CMD_1D=$(grep -i 'Executing proxy command:' "$ERR_1D" | head -n 1 || true)
echo "RESULT_1D rc=$RC_1D out=$(echo "$OUT_1D" | tr '\n' ' ')"
echo "PROXY_CMD_1D=$PROXY_CMD_1D"
if echo "$PROXY_CMD_1D" | grep -q -- "-F"; then
  echo "OBSERVE_1D_FORWARD_F=YES"
else
  echo "OBSERVE_1D_FORWARD_F=NO"
fi
if [ "$RC_1D" -ne 0 ]; then
  echo "ERR_1D_TAIL=$(tail -n 6 "$ERR_1D" | tr '\n' '|' )"
fi

# 1E: Check which known_hosts file the jump ssh actually inspected in 1C
JUMP_KH_1C=$(grep -iE 'known_hosts|Host key verification failed|Could not resolve hostname' "$ERR_1C" | head -n 6 | tr '\n' '|' || true)
echo "DIAG_1C_KH=$JUMP_KH_1C"

echo
echo "=== TEST 2: Askpass behavior (veldr exact spawn vs missing DISPLAY vs controlling TTY) ==="

# Askpass helper script: logs invocation (prompt $1, SSH_ASKPASS_PROMPT, DISPLAY),
# answers passphrase / hostkey / dummy password.
cat >"$TMP/askpass.sh" <<'EOF'
#!/bin/sh
prompt=$1
log=${ASKPASS_LOG:-/dev/null}
printf 'PROMPT=%s\nHINT=%s\nDISPLAY=%s\n---\n' "$prompt" "${SSH_ASKPASS_PROMPT:-}" "${DISPLAY:-}" >>"$log"
case "$prompt" in
  *"Enter passphrase"*|*"Bad passphrase"*)
    printf '%s\n' "veldr-test-passphrase"
    exit 0
    ;;
  *"continue connecting"*|*"yes/no"*)
    printf '%s\n' "yes"
    exit 0
    ;;
  *"password:"*|*"Password:"*)
    printf '%s\n' "dummy-wrong-password"
    exit 0
    ;;
esac
exit 1
EOF
chmod 700 "$TMP/askpass.sh"

run_askpass_case() {
  label=$1
  mode=$2
  disp=$3
  cfg=$4
  target=$5
  extra_ctl=$6
  alog="$TMP/askpass_${label}.log"
  : >"$alog"
  echo "--- $label (mode=$mode display=$disp target=$target) ---"
  if [ "$extra_ctl" = "yes" ]; then
    "$PY_BIN" "$TMP/helper.py" run "$mode" "$disp" 10 "$TMP/askpass.sh" "$alog" \
      "$SSH_BIN" -F "$cfg" \
      -o ControlMaster=auto -o "ControlPath=$CTL_DIR/%C" -o ControlPersist=60 \
      -o ServerAliveInterval=15 -o ServerAliveCountMax=4 -o ConnectTimeout=5 \
      -o BatchMode=no -x -T -- "$target" "exec /bin/sh -c 'exit 0'"
  else
    "$PY_BIN" "$TMP/helper.py" run "$mode" "$disp" 10 "$TMP/askpass.sh" "$alog" \
      "$SSH_BIN" -F "$cfg" \
      -o ControlMaster=no -o ConnectTimeout=5 \
      -o BatchMode=no -x -T -- "$target" "exec /bin/sh -c 'exit 0'"
  fi
  if [ -s "$alog" ]; then
    echo "ASKPASS_INVOKED=YES"
    sed 's/^/  ASKPASS_LOG: /' "$alog"
  else
    echo "ASKPASS_INVOKED=NO"
  fi
}

# 2A: Exact veldr spawn (detached/setsid, DISPLAY=:0, SSH_ASKPASS_REQUIRE=force) + passphrase key + ControlMaster
run_askpass_case "2A_veldr_passphrase_ctl" detached ":0" "$TMP/hub_ssh_config" target-pass yes

# 2B: ControlMaster reuse after 2A (BatchMode=yes, no key passphrase available)
echo "--- 2B_controlmaster_reuse (BatchMode=yes after 2A) ---"
CTL_SOCKS=$(ls -A "$CTL_DIR" 2>/dev/null | wc -l | tr -d ' ')
echo "CTL_SOCK_COUNT=$CTL_SOCKS"
ERR_2B="$TMP/err_2b.log"
OUT_2B=$(SSH_AUTH_SOCK= "$SSH_BIN" -F "$TMP/hub_ssh_config" \
  -o ControlMaster=auto -o "ControlPath=$CTL_DIR/%C" -o ControlPersist=60 \
  -o BatchMode=yes -o NumberOfPasswordPrompts=0 -o ConnectTimeout=5 \
  -x -T -- target-pass "exec /bin/sh -c 'echo CTL_REUSE_OK'" 2>"$ERR_2B")
RC_2B=$?
echo "RESULT_2B rc=$RC_2B out=$(echo "$OUT_2B" | tr '\n' ' ')"
[ "$RC_2B" -ne 0 ] && echo "ERR_2B_TAIL=$(tail -n 3 "$ERR_2B" | tr '\n' '|')"

# 2C: Exact veldr spawn + unknown host key (empty hub_known_hosts, StrictHostKeyChecking=ask)
: >"$TMP/empty_known_hosts"
chmod 600 "$TMP/empty_known_hosts"
write_hub_config "$TMP/empty_known_hosts" "$TMP/hub_ssh_config_emptykh"
run_askpass_case "2C_veldr_unknown_hostkey" detached ":0" "$TMP/hub_ssh_config_emptykh" target-pass no
echo "EMPTY_KH_LINES_AFTER_2C=$(wc -l <"$TMP/empty_known_hosts" | tr -d ' ')"

# 2D: Exact veldr spawn + password prompt (verify askpass invoked even though non-root sshd rejects password)
run_askpass_case "2D_veldr_password_prompt" detached ":0" "$TMP/hub_ssh_config" target-pwd no

# 2E: Negative control — DISPLAY unset (detached/setsid + SSH_ASKPASS_REQUIRE=force, NO DISPLAY)
run_askpass_case "2E_no_display" detached "__UNSET__" "$TMP/hub_ssh_config" target-pass no

# 2F: Negative control — Controlling /dev/tty present (NO setsid, DISPLAY=:0 + SSH_ASKPASS_REQUIRE=force)
run_askpass_case "2F_with_controlling_tty" with_tty ":0" "$TMP/hub_ssh_config" target-pass no

# 2G: If -F WAS forwarded to ProxyJump, verify unknown jump host key goes through askpass into hub_known_hosts!
if echo "$PROXY_CMD_1C" | grep -q -- "-F"; then
  : >"$TMP/jump_empty_known_hosts"
  chmod 600 "$TMP/jump_empty_known_hosts"
  write_hub_config "$TMP/jump_empty_known_hosts" "$TMP/hub_ssh_config_jumpkh"
  run_askpass_case "2G_proxyjump_unknown_hostkey" detached ":0" "$TMP/hub_ssh_config_jumpkh" target-aliased no
  echo "JUMP_KH_LINES_AFTER_2G=$(wc -l <"$TMP/jump_empty_known_hosts" | tr -d ' ')"
else
  echo "--- 2G_proxyjump_unknown_hostkey SKIPPED (-F not forwarded to ProxyJump; would touch ~/.ssh/known_hosts) ---"
fi

echo
echo "=== DONE ==="
exit 0
