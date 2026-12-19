#!/bin/bash
# Run from the checkout on the Linux web host.
set -euo pipefail
cd "$(dirname "$0")/../apps/client"
node=$(mise which node)
unit=cloud-agents-client.service
unit_dir=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
mkdir -p "$unit_dir"
cat > "$unit_dir/$unit" <<EOF
[Unit]
Description=Cloud Agents web client

[Service]
WorkingDirectory=$PWD
ExecStart="$node" server.ts
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
EOF

ctl=(systemctl --user --no-ask-password)
# A transient unit with the same name takes precedence until it stops.
if [[ $("${ctl[@]}" show "$unit" -p Transient --value) == yes ]]; then
  "${ctl[@]}" stop "$unit"
fi
"${ctl[@]}" daemon-reload
"${ctl[@]}" enable "$unit"
"${ctl[@]}" restart "$unit"
