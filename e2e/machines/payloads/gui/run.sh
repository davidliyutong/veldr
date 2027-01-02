#!/bin/sh
# The test driver and its native addon are separate from the machine
# executable. Only the fixture may interpret an external script.
cd "$(dirname "$0")" || exit 2
libc=glibc
getconf GNU_LIBC_VERSION >/dev/null 2>&1 || { ls /lib/ld-musl-* >/dev/null 2>&1 && libc=musl; }
case "$(uname -m)" in
x86_64|amd64) arch=amd64 ;;
aarch64|arm64) arch=arm64 ;;
*) echo "FAIL unsupported architecture $(uname -m)"; exit 1 ;;
esac
echo "machine ${MACHINE_NAME:-?} arch $arch kernel $(uname -r) libc $libc"
suffix=
[ $libc = musl ] && suffix=-musl
driver=$PWD/exe/driver-$arch$suffix
own=$(ls exe/*-linux-$arch$suffix 2>/dev/null | head -1)
[ -x "$own" ] || { echo "FAIL no machine executable for linux-$arch$suffix in exe/ (build.sh)"; exit 1; }
sudo=
[ "$(id -u)" = 0 ] || sudo="sudo -n"
# Only on a throwaway machine; elsewhere the machine side fetches Xvfb
# itself where it can (apt-get download, in the run's home).
if [ "${MACHINE_KIND:-}" != local ] && ! command -v Xvfb >/dev/null 2>&1; then
  if command -v apk >/dev/null 2>&1; then
    $sudo apk add --no-cache xvfb libstdc++ libgcc >/dev/null
  elif command -v yum >/dev/null 2>&1; then
    # CentOS 7's mirrors are gone: its vault serves the packages.
    if grep -qs '^mirrorlist=http://mirrorlist.centos.org' /etc/yum.repos.d/CentOS-Base.repo; then
      $sudo sed -i -e 's/^mirrorlist=/#mirrorlist=/' -e 's|^#baseurl=http://mirror.centos.org|baseurl=http://vault.centos.org|' /etc/yum.repos.d/CentOS-*.repo
    fi
    $sudo yum install -q -y xorg-x11-server-Xvfb >/dev/null
  elif command -v apt-get >/dev/null 2>&1; then
    $sudo apt-get update -qq >/dev/null && $sudo apt-get install -qq -y xvfb >/dev/null
  fi
fi
home=$(mktemp -d /tmp/hmg-XXXXXX)
cp bin/xclient.js "$home/"
printf '#!/bin/sh\nBUN_BE_BUN=1 exec "%s" --no-env-file --no-install --config=/dev/null "%s" "$@"\n' "$driver" "$home/xclient.js" >"$home/e2e-xclient"
chmod 755 "$home/e2e-xclient"
echo "=== $(basename "$own") (Xvfb: $(command -v Xvfb || echo none))"
enc=
if [ -f "enc/encoder-linux-$arch.gz" ]; then
  enc=$PWD/enc/encoder-linux-$arch.gz
elif [ -f enc/encoder.gz ]; then
  enc=$PWD/enc/encoder.gz
fi
env "$(cat exe/addon-var)=$driver.node" HOME="$home" MACHINE_EXE=$PWD/$own XCLIENT=$home/e2e-xclient ENCODER=$enc BUN_BE_BUN=1 "$driver" --no-env-file --no-install --config=/dev/null ./driver.js 2>&1
e=$?
rm -rf "$home"
echo "=== exit $e"
exit $e
