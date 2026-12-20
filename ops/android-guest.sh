#!/bin/bash
# Run as root in the guest. Pass cloud-device.sh on stdin.
set -euo pipefail

if (( EUID != 0 )); then
  printf 'Run this installer as root.\n' >&2
  exit 1
fi

cd /
umask 022
export PATH=/usr/local/bin:/usr/bin:/bin
export MISE_DATA_DIR=/opt/mise

wrapper=$(mktemp)
trap 'rm -f -- "$wrapper"' EXIT
cat > "$wrapper"
if [[ ! -s $wrapper ]]; then
  printf 'Pass cloud-device.sh on stdin.\n' >&2
  exit 1
fi

tool=npm:agent-device@0.21.36
/usr/local/bin/mise install "$tool"
bin=$(/usr/local/bin/mise which --tool="$tool" agent-device)
install -d /usr/local/libexec
ln -sfnT -- "$bin" /usr/local/libexec/agent-device
install -m 0755 -- "$wrapper" /usr/local/bin/agent-device
