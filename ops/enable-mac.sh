#!/bin/bash
# Run as the Lima owner. Arguments: web SSH host followed by existing VM names.
set -euo pipefail
if (( $# < 2 )); then
  echo "Usage: $0 WEB_HOST VM [VM ...]" >&2
  exit 1
fi
export PATH="/opt/homebrew/bin:$PATH"
web=$1
shift
domain="gui/$(id -u)"
agents="$HOME/Library/LaunchAgents"
dir="$HOME/.local/share/cloud-agents"
mkdir -p "$agents" "$dir"
install -m 755 "$(dirname "$0")/tunnel.sh" "$dir/tunnel.sh"

supervise() {
  local label="local.cloud-agents.$1"
  local plist="$agents/$label.plist"
  shift
  if launchctl print "$domain/$label" >/dev/null 2>&1; then
    launchctl bootout "$domain/$label"
  fi
  plutil -create xml1 "$plist"
  plutil -insert Label -string "$label" "$plist"
  plutil -insert ProgramArguments -array "$plist"
  local i=0 arg
  for arg in "$dir/tunnel.sh" "$@"; do
    plutil -insert "ProgramArguments.$i" -string "$arg" "$plist"
    i=$((i + 1))
  done
  plutil -insert KeepAlive -bool YES "$plist"
  plutil -insert ThrottleInterval -integer 10 "$plist"
  launchctl bootstrap "$domain" "$plist"
}

supervise web web "$web"
for vm in "$@"; do
  limactl autostart enable "$vm"
  supervise "link.$vm" link "$vm"
done
