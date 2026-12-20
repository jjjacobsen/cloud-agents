#!/bin/bash
# Run from the private Mac install.
set -euo pipefail
if (( $# != 4 )) || [[ ! $1 =~ ^ca-[a-f0-9]{12}$ || ! $2 =~ ^[1-9][0-9]?$ ||
      ! $3 =~ ^[1-9][0-9]{0,2}$ || ! $4 =~ ^[1-9][0-9]{0,3}$ ]] ||
    (( $2 > 64 || $3 > 512 || $4 < 8 || $4 > 4096 )); then
  echo 'Expected a generated VM ID, CPU count, memory GiB, and disk GiB.' >&2
  exit 1
fi
vm=$1
cd "$(dirname "$0")/.."
source ops/enable-mac.sh
mac_setup

# Unlike start with a template, create fails if the name is already in use.
limactl create --tty=false --name="$vm" --cpus="$2" --memory="$3" --disk="$4" images/base/lima.yaml
limactl start --tty=false --timeout=10m "$vm"

guest() {
  ssh -T -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=3 \
    -F "${LIMA_HOME:-$HOME/.lima}/$vm/ssh.config" "lima-$vm" "$@"
}

guest sudo -n mkdir -p /opt/cloud-agents
pack apps/runner/*.ts apps/runner/package*.json packages/protocol images/base |
  guest sudo -n tar --no-same-owner -xf - -C /opt/cloud-agents
guest sudo -n bash /opt/cloud-agents/images/base/provision.sh
enable_link "$vm"
