FROM debian:bookworm-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c
RUN apt-get update && apt-get install -y --no-install-recommends openssh-server procps iproute2 \
    && rm -rf /var/lib/apt/lists/* /etc/ssh/ssh_host_* && mkdir -p /run/sshd \
    && useradd -m -s /bin/bash machine && passwd -d machine \
    && useradd -m -s /bin/bash probe && passwd -d probe
