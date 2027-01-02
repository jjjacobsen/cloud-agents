#!/bin/bash
# Each launchd job owns one foreground SSH connection, independent of Lima's master.
set -euo pipefail
if [[ $1 == web ]]; then
  shift
  exec /bin/bash "$(dirname "$0")/web-tunnel.sh" run "$@"
fi

vm=$2
options=(-S none -o ControlMaster=no -o ControlPersist=no -o BatchMode=yes -o ConnectTimeout=10
  -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3)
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
