#!/bin/bash
# Run from the installed Mac host root with the VM already running.
set -euo pipefail
if [[ $# != 2 || ( $2 != update && $2 != upgrade ) ]]; then
  echo 'Usage: bash ops/update-vm.sh VM update|upgrade' >&2
  exit 1
fi
vm=$1 action=$2
cd "$(dirname "$0")/.."
# shellcheck source=ops/enable-mac.sh
source ops/enable-mac.sh
valid_name "$vm"
mac_setup

limit=10m
if [[ $action == upgrade ]]; then limit=45m; fi
# SSH joins command arguments. Quote the script for the Lima user's Bash.
# shellcheck disable=SC2016
printf -v remote '%q' '
  stage=$(mktemp -d /opt/cloud-agents-refresh.XXXXXXXX)
  trap '\''rm -rf -- "$stage"'\'' EXIT
  umask 022
  mkdir "$stage/source"
  tar --no-same-owner -xf - -C "$stage/source"
  bash "$stage/source/images/base/update.sh" "$1" "$stage"
'
pack_runner | guest sudo -n timeout -k 30s "$limit" /bin/bash -ec "$remote" -- "$action"
