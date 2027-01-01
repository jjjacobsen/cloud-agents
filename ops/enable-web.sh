#!/bin/bash
# Called by deploy-web.sh on the Linux web host.
set -euo pipefail
umask 077
node=$1
changed=$2
current="$HOME/.local/share/cloud-agents-client/current"
unit_dir=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
mkdir -p "$unit_dir"
ctl=(systemctl --user --no-ask-password)

enable_unit() {
  local unit=$1 restart=$changed config
  local unit_path=$unit_dir/$unit
  config=$(cat)
  # A transient unit with the same name takes precedence until it stops.
  if [[ $("${ctl[@]}" show "$unit" -p Transient --value) == yes ]]; then
    timeout 30 "${ctl[@]}" stop "$unit"
    restart=yes
  fi
  if [[ ! -f $unit_path || $(<"$unit_path") != "$config" ]]; then
    printf '%s\n' "$config" > "$unit_path"
    restart=yes
  fi
  if [[ $restart == yes ]]; then "${ctl[@]}" daemon-reload; fi
  if ! "${ctl[@]}" is-enabled --quiet "$unit"; then "${ctl[@]}" enable "$unit"; fi
  if [[ $restart == yes ]]; then
    timeout 30 "${ctl[@]}" restart "$unit"
  else
    timeout 30 "${ctl[@]}" start "$unit"
  fi
}

enable_unit cloud-agents-broker.service <<EOF
[Unit]
Description=Cloud Agents credential broker

[Service]
WorkingDirectory=$current/apps/runner
ExecStart="$node" broker.ts
NoNewPrivileges=yes
UMask=0077
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
EOF

enable_unit cloud-agents-client.service <<EOF
[Unit]
Description=Cloud Agents web client
Wants=cloud-agents-broker.service
After=cloud-agents-broker.service

[Service]
WorkingDirectory=$current/apps/client
ExecStart="$node" server.ts
NoNewPrivileges=yes
UMask=0077
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
EOF
