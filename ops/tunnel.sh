#!/bin/bash
# Each launchd job owns one foreground SSH connection, independent of Lima's master.
set -euo pipefail
options=(-S none -o ControlMaster=no -o ControlPersist=no -o BatchMode=yes -o ConnectTimeout=10
  -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3)

if [[ $1 == web ]]; then
  exec ssh "${options[@]}" -NT -L 127.0.0.1:4311:127.0.0.1:4310 "$2"
fi

vm=$2
options+=(-F "$HOME/.lima/$vm/ssh.config" -T)
socket=/var/lib/cloud-link/client.sock
# A dropped SSH session can leave a socket file. Never replace a live listener.
ssh "${options[@]}" "lima-$vm" '
  set -e
  socket=/var/lib/cloud-link/client.sock
  if [ -S "$socket" ]; then
    listening=$(ss -xHl src "$socket")
    [ -z "$listening" ] || exit 1
    unlink "$socket"
  fi'
host="$HOME/Library/LaunchAgents/local.cloud-agents.host.plist"
dir="$HOME/.local/share/cloud-agents/host"
if [[ -f $host ]]; then
  node=$(plutil -extract ProgramArguments.0 raw "$host")
else
  node=$(<"$dir/node")
fi
if [[ -f $host && -f $dir/broker-relay.key ]]; then
  options=(--relay-key "$dir/broker-relay.key" "${options[@]}")
fi
exec "$node" "$(dirname "$0")/runner-link.ts" "$vm" "$socket" "${options[@]}"
