# Real OpenSSH server with PAM for transport integration tests:
# supports password, passphrase-protected publickey, PAM keyboard-interactive,
# publickey+password 2FA, and ProxyJump TCP forwarding across containers.
# Deliberately installs no ssh client so the image stays minimal.
FROM alpine:3.22
RUN apk add --no-cache openssh-server-pam openssh-keygen linux-pam bash \
  && for u in pwduser keyuser kbduser mfauser jumpuser; do \
       adduser -D -s /bin/sh "$u"; \
       sed -i "s/^${u}:!/${u}:*/" /etc/shadow; \
     done \
  && rm -f /etc/ssh/ssh_host_* \
  && mkdir -p /etc/pam.d /run/sshd \
  && printf '#%%PAM-1.0\nauth required pam_unix.so\naccount required pam_unix.so\npassword required pam_unix.so\nsession required pam_permit.so\n' > /etc/pam.d/sshd
COPY start.sh /usr/local/bin/sshd-it-start
RUN chmod 755 /usr/local/bin/sshd-it-start
CMD ["/usr/local/bin/sshd-it-start"]
