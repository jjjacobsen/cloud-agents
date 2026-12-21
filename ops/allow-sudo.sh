#!/bin/bash
# Grant VM administration to the tool account on one trusted, idle managed VM.
set -euo pipefail
cd "$(dirname "$0")"
# shellcheck source=ops/enable-mac.sh
source ./enable-mac.sh
mac_setup
vm=$1
valid_name "$vm"
[[ -f $agents/local.cloud-agents.link.$vm.plist && -f $dir/current/ops/runner-link.ts ]]
supervise "link.$vm" /bin/bash "$dir/current/ops/tunnel.sh" link "$vm"
guest sudo bash -s <<'GUEST'
set -euo pipefail
cd /
# The old unscoped tunnel answers /health with 200. Never grant sudo on that link.
for i in {1..30}; do
  if /usr/local/bin/node -e '
    const http = require("node:http");
    http.get({ socketPath: "/var/lib/cloud-link/client.sock", path: "/health" }, res => {
      process.exit(res.statusCode === 403 ? 0 : 1);
    }).on("error", () => process.exit(1));
  '; then
    tmp=$(mktemp)
    trap 'rm -f "$tmp"' EXIT
    echo 'agent ALL=(root) NOPASSWD: ALL' > "$tmp"
    visudo -cf "$tmp"
    install -o root -g root -m 0440 "$tmp" /etc/sudoers.d/cloud-agent-admin
    sudo -Hu agent sudo -n id -u
    exit 0
  fi
  sleep 1
done
echo 'Scoped runner link unavailable' >&2
exit 1
GUEST
