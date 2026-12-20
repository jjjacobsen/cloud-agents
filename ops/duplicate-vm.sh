#!/bin/bash
# Prepare a cloned guest before registering its tunnel.
set -euo pipefail
[[ $# == 1 && $1 =~ ^ca-[a-f0-9]{12}$ ]]
vm=$1
cd "$(dirname "$0")/.."
source ops/enable-mac.sh
mac_setup

guest sudo -n bash -s -- "$vm" <<'GUEST'
set -euo pipefail
id=$1
listening=$(ss -xHl src /var/lib/cloud-link/client.sock)
[[ -z $listening ]]

# The runner opens its state by hostname. Do not reuse copied state under the new ID.
shopt -s nullglob
state=/home/cloud-runner/.local/state/cloud-agents
copied=("$state/$id".sqlite* "$state/$id"-real.sqlite* "$state/$id"-profile.json*)
(( ${#copied[@]} == 0 ))

printf '%s\n' 'preserve_hostname: true' >/etc/cloud/cloud.cfg.d/99-cloud-agents-hostname.cfg
hostnamectl set-hostname "lima-$id"
[[ $(hostname) == "lima-$id" && $(hostnamectl --static) == "lima-$id" ]]

# Keep the App credentials, but do not let the clone revoke the source's token.
rm -f /var/lib/cloud-github/token
GUEST
