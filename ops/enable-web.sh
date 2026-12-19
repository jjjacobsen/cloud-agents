#!/bin/bash
# Run from the checkout on the Linux web host.
set -euo pipefail
cd "$(dirname "$0")/../apps/client"
node=$(mise which node)
unit=cloud-agents-client.service
mkdir -p "$HOME/.config/systemd/user"
cat > "$HOME/.config/systemd/user/$unit" <<EOF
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

# A transient unit with the same name takes precedence until it stops.
if [[ $(systemctl --user show "$unit" -p Transient --value) == yes ]]; then
  systemctl --user stop "$unit"
fi
systemctl --user daemon-reload
systemctl --user enable "$unit"
systemctl --user restart "$unit"
