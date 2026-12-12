#!/bin/sh
# Configures fresh host keys, test account credentials/keys, and a multi-mode
# OpenSSH server (password, publickey, PAM keyboard-interactive, 2FA, and
# ProxyJump forwarding), then waits until the container is stopped.
set -eu

ssh-keygen -q -t ed25519 -N '' -f /etc/ssh/ssh_host_ed25519_key

PWD_PASS="${TEST_PASSWORD:-pwd-secret-1}"
KBD_PASS="${KBD_PASSWORD:-$PWD_PASS}"
MFA_PASS="${MFA_PASSWORD:-$PWD_PASS}"
JUMP_PASS="${JUMP_PASSWORD:-$PWD_PASS}"

printf 'pwduser:%s\nkbduser:%s\nmfauser:%s\njumpuser:%s\n' \
  "$PWD_PASS" "$KBD_PASS" "$MFA_PASS" "$JUMP_PASS" | chpasswd

install_key() {
  user="$1"
  key="$2"
  [ -n "$key" ] || return 0
  install -d -o "$user" -g "$user" -m 700 "/home/$user/.ssh"
  printf '%s\n' "$key" > "/home/$user/.ssh/authorized_keys"
  chown "$user:$user" "/home/$user/.ssh/authorized_keys"
  chmod 600 "/home/$user/.ssh/authorized_keys"
}

install_key keyuser "${KEY_AUTHORIZED_KEY:-}"
install_key mfauser "${MFA_AUTHORIZED_KEY:-}"
install_key jumpuser "${JUMP_AUTHORIZED_KEY:-}"

cat > /etc/ssh/sshd_config <<'EOF'
Port 22
HostKey /etc/ssh/ssh_host_ed25519_key
AuthorizedKeysFile .ssh/authorized_keys
PermitRootLogin no
UsePAM yes
UseDNS no
LogLevel VERBOSE
PidFile /run/sshd.pid
AllowUsers pwduser keyuser kbduser mfauser jumpuser
PubkeyAuthentication no
PasswordAuthentication no
KbdInteractiveAuthentication no
AllowTcpForwarding no
AllowStreamLocalForwarding no
AllowAgentForwarding no
X11Forwarding no
PermitTunnel no
PermitUserEnvironment no

Match User pwduser
  PasswordAuthentication yes
  AuthenticationMethods password

Match User keyuser
  PubkeyAuthentication yes
  AuthenticationMethods publickey

Match User kbduser
  KbdInteractiveAuthentication yes
  AuthenticationMethods keyboard-interactive

Match User mfauser
  PubkeyAuthentication yes
  PasswordAuthentication yes
  AuthenticationMethods publickey,password

Match User jumpuser
  PubkeyAuthentication yes
  PasswordAuthentication yes
  AllowTcpForwarding yes
EOF

/usr/sbin/sshd.pam -E /var/log/sshd.log
touch /run/sshd-it-ready
exec sleep infinity
