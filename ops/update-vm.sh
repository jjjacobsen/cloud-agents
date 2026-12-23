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

# Use the instance config, but do not reuse Lima's SSH control socket across a reboot.
ssh_guest() {
  ssh -S none -T -o ControlMaster=no -o ControlPersist=no -o BatchMode=yes -o ConnectTimeout=10 \
    -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -o ClearAllForwardings=yes \
    -F "${LIMA_HOME:-$HOME/.lima}/$vm/ssh.config" "lima-$vm" "$@"
}

fail() {
  printf '\ncloud-agents-maintenance-failed: %s\n' "$1" >&2
  exit 1
}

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
output=$(pack_runner | ssh_guest sudo -n timeout -k 30s "$limit" /bin/bash -ec "$remote" -- "$action")
if [[ $action != upgrade ]] || ! grep -qx reboot-required <<< "$output"; then exit 0; fi

boot_id_pattern='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
boot_id=$(ssh_guest cat /proc/sys/kernel/random/boot_id) || fail read-boot-id
[[ $boot_id =~ $boot_id_pattern ]] || fail read-boot-id
# SSH can disconnect before it receives the exit status. Verify the new boot below.
ssh_guest sudo -n systemctl reboot || [[ $? == 255 ]] || fail reboot

# Keep the Lima instance and launchd jobs enabled. Wait for a live relay listener,
# not a leftover socket file. The web service verifies the runner connection.
deadline=$((SECONDS + 120))
stage=verify-reboot
while (( SECONDS < deadline )); do
  # Expand the command substitution in the guest, not on the host.
  # shellcheck disable=SC2016
  if status=$(ssh_guest '
    set -e
    cat /proc/sys/kernel/random/boot_id
    if systemctl is-active --quiet cloud-runner.service &&
      [ -n "$(ss -xHl src /var/lib/cloud-link/client.sock)" ]; then
      printf "ready\n"
    fi
  ' 2>/dev/null) && [[ ${status%%$'\n'*} =~ $boot_id_pattern && ${status%%$'\n'*} != "$boot_id" ]]; then
    stage=reboot-runner
    if [[ $status == *$'\n'ready ]]; then
      printf 'rebooted\n'
      exit 0
    fi
  fi
  sleep 2
done
fail "$stage"
