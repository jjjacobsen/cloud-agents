#!/bin/bash
# Run from the private Mac install.
set -euo pipefail
if (( $# != 1 )) || [[ ! $1 =~ ^ca-[a-f0-9]{12}$ ]]; then
  echo 'Expected one generated VM ID.' >&2
  exit 1
fi
vm=$1
cd "$(dirname "$0")/.."
source ops/enable-mac.sh
mac_setup

# Unlike start with a template, create fails if the name is already in use.
limactl create --tty=false --name="$vm" images/base/lima.yaml
limactl start --tty=false "$vm"

guest() {
  ssh -T -o BatchMode=yes -o ConnectTimeout=10 -F "$HOME/.lima/$vm/ssh.config" "lima-$vm" "$@"
}

guest sudo -n mkdir -p /opt/cloud-agents
pack apps/runner/*.ts apps/runner/package*.json packages/protocol images/base |
  guest sudo -n tar --no-same-owner -xf - -C /opt/cloud-agents
guest sudo -n bash /opt/cloud-agents/images/base/provision.sh
enable_link "$vm"
