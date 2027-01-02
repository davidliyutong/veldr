# Test machines: old kernels, C libraries, and Windows VMs

Containers share the host's kernel, so they can only vary the C library; whether something works on an old kernel (a missing system call, an unknown flag) needs a machine that boots that kernel. `machines.py` gives a test payload both, from one manifest (`images.json`): the host itself (`local`), containers of old distributions (`docker`), and VMs booted from the distributions' official cloud images (`vm`, under KVM on Linux or HVF on macOS, QEMU's TCG with `--emulate`). `winvm.py` does the same for Windows. Each script's docstring lists its commands and variables.

## Requirements

- **Linux**: `/dev/kvm` readable and writable by the user (group `kvm`), `qemu-system-x86_64` and/or `qemu-system-aarch64`, `qemu-img`, UEFI firmware for arm64 (`qemu-efi-aarch64`/`AAVMF`) or Windows (`OVMF`), `python3`, `ssh`, `tar`, `curl`, and Docker for the container kinds.
- **macOS**: Homebrew's `qemu` (with its UEFI firmware), `python3`, `ssh`, `tar`, `curl`, and Docker (OrbStack, Docker Desktop) for the container kinds. Apple Silicon runs the arm64 images natively; x86_64 old-kernel VMs such as `vm-centos-7` run on a remote KVM host (below) or under `--emulate`.

No root: VMs use QEMU's user-mode network with ports on `127.0.0.1` only, and the harness serves cloud-init's seed over HTTP itself.

## Use

```sh
e2e/machines/machines.py up vm-ubuntu-24.04-arm64        # download, verify, boot, wait for ssh
e2e/machines/machines.py ssh vm-ubuntu-24.04-arm64 -- uname -a
e2e/machines/machines.py run-matrix e2e/machines/payloads/machine-node/run.sh vm-ubuntu-24.04-arm64 docker-alpine-3.20-libstdcxx -j 2
e2e/machines/machines.py down --all
e2e/machines/machines.py clean                           # also the work directory and the images it pulled
```

`run-matrix` copies the script's directory into each machine, runs the script there and writes one result file per machine; without image names it takes every image this host runs natively. Everything the harness makes is under `$MACHINES_WORK`. It stops what it started when it exits, except what `up` leaves running, which stops itself after `$MACHINES_TTL`. `ssh` passes its standard input through, so give it `</dev/null` in a script unless you pipe something in.

## Packaged terminal migration

On macOS or Linux, use the Stage 1 executable for the current host with both terminal helpers embedded. Each run creates a private temporary home and a random `e2e-` instance. The launcher accepts only the executable path. The Linux archive check runs the same exercise on its verified member before upload.

```sh
bun --no-env-file --no-install e2e/machines/payloads/machine-node/driver.ts --transition /path/to/machine-executable
```

## On a remote KVM or GPU host

`machines.py remote` uploads the harness and the payload to a Linux host, runs `run-matrix` there with a persistent image cache and a separate VM and container prefix for each disposable run, brings the results back and removes its run directory. Give it an SSH alias, or `-` for `LINUX_TEST_HOST` of the root `.env` ([`.env.example`](../../.env.example)):

```sh
e2e/machines/payloads/machine-node/build.sh
e2e/machines/machines.py remote - e2e/machines/payloads/ripgrep/run.sh docker-debian-12-rg13
e2e/machines/machines.py remote - e2e/machines/payloads/machine-node/run.sh vm-centos-7 vm-ubuntu-18.04 docker-centos-7 -j 3
make test-remote SUITE=doctor                            # the repository's own suites on LINUX_TEST_HOST
```

## Windows VMs (`make test-win`)

`winvm.py` runs the Windows hub, web, desktop and packaging checks on one of three backends:

1. **A disposable overlay over a golden disk** (`WINVM_BASE`, or `--base`), under HVF or KVM; the golden image is never written. Make it once with `winvm.py bootstrap --iso WIN.iso --virtio VIRTIO.iso --out BASE.qcow2`.
2. **A temporary `dockurr/windows` container** (`--dockur`) on Linux with `/dev/kvm` and Docker, which provisions itself and is removed afterwards.
3. **An existing Windows host over SSH** (`WIN_TEST_HOST`, or `--host`) with OpenSSH Server and Git for Windows, such as a lab VM or the Compute Engine host below.

```sh
WINVM_BASE=~/.cache/win-base.qcow2 make test-win
make test-win WIN_ARGS='--dockur --suite all'
WIN_TEST_HOST=my-win-vm make test-win
```

Use `make test-win WIN_ARGS='--dist --stage1'` to package the local Stage 1 release on Windows. Build it first with `WITH_WINDOWS=1 make build`. The VM checks the staged inputs and also builds a Windows core from source. A successful run returns the NSIS installer and its verification receipt to `dist/winvm` before disposing of the snapshot.

### A Windows host on Google Compute Engine

With `WINVM_GCE_PROJECT`, `WINVM_GCE_ZONE` and `WINVM_GCE_INSTANCE` in `.env` and `gcloud` signed in, `winvm.py gce create` makes a Windows Server host that prepares itself at every boot (`winvm-gce-startup.ps1`), then checks it; it writes the host's ssh block into `WINVM_GCE_SSH_CONFIG`, which `WINVM_SSH_OPTS="-F …"` names, with `WIN_TEST_HOST` set to the instance's name.

- **No external address**, since an organization may forbid one and none is needed: downloads leave through a Cloud NAT, and ssh and RDP come only through IAP, with a firewall rule refusing everyone else.
- **Every step of the startup script checks for itself**, so a step added later reaches a prepared host at its next boot; `gce update-script` sends a changed script.
- **Cost**: `make test-win` starts the host when stopped and stops it even if preparation or SSH fails after startup (`--keep` leaves it running), a host left running stops itself after `WINVM_GCE_MAX_RUN`, and a stopped host bills only its disk. `gce delete` removes the host, its firewall rules and the NAT it made; its key and ssh block stay.

## Adding an image

Add an entry to `images.json` (its `comment` describes the fields), named `vm-<distro>-<version>[-arm64]` or `docker-<distro>-<version>`. Pin a VM image to a dated release directory, never `current` or `latest`, with the file's digest, and a container to its registry manifest digest (`docker buildx imagetools inspect <image>`). The image must run cloud-init with the NoCloud data source (official cloud images do) and an ssh server.

## Payloads

- `payloads/bun-probe`: whether Bun and the system calls the machine side makes through `bun:ffi` work on the machine (`fetch-runtimes.sh` first).
- `payloads/machine-node`: the machine build driven as a hub drives it over ssh (`build.sh` first); a machine the hub would refuse passes as refused.
- `payloads/gui`: program windows of the machine side with its GUI helper over ssh (`build.sh` first; `GUI_MATRIX_GL=1` also checks OpenGL and Vulkan).
