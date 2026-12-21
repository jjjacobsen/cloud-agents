#!/bin/bash
# Called by deploy-web.sh on the Linux web host.
set -euo pipefail
node=$1
changed=$2
current="$HOME/.local/share/cloud-agents-client/current"
unit=cloud-agents-client.service
unit_dir=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
unit_path=$unit_dir/$unit
mkdir -p "$unit_dir"
config=$(cat <<EOF
[Unit]
Description=Cloud Agents web client

[Service]
WorkingDirectory=$current/apps/client
ExecStart="$node" server.ts
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
EOF
)

ctl=(systemctl --user --no-ask-password)
# A transient unit with the same name takes precedence until it stops.
if [[ $("${ctl[@]}" show "$unit" -p Transient --value) == yes ]]; then
  timeout 30 "${ctl[@]}" stop "$unit"
  changed=yes
fi
if [[ ! -f $unit_path || $(<"$unit_path") != "$config" ]]; then
  printf '%s\n' "$config" > "$unit_path"
  changed=yes
fi
if [[ $changed == yes ]]; then "${ctl[@]}" daemon-reload; fi
if ! "${ctl[@]}" is-enabled --quiet "$unit"; then "${ctl[@]}" enable "$unit"; fi
if [[ $changed == yes ]]; then
  timeout 30 "${ctl[@]}" restart "$unit"
else
  timeout 30 "${ctl[@]}" start "$unit"
fi
