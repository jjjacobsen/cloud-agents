#!/bin/bash
# The host must boot the VM with its Cloud Agents tunnel disabled.
set -euo pipefail
vm=$1 action=$2 key=$3 sourceDir=$4
cd "$(dirname "$0")/.."
source ops/enable-mac.sh
mac_setup

maintenance() {
  guest sudo -n /bin/bash -s -- "$1" "$key" < images/base/update.sh
}

if [[ $action == stage ]]; then
  maintenance prepare
  (cd "$sourceDir"; pack_runner) |
    guest sudo -n tar --no-same-owner -xf - -C "/opt/cloud-agents-update/$key/new"
fi
maintenance "$action"
