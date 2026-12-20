#!/bin/bash
# Run as the Lima owner.
set -euo pipefail

mac_setup() {
  umask 077
  export PATH="/opt/homebrew/bin:$PATH"
  domain="gui/$(id -u)"
  agents="$HOME/Library/LaunchAgents"
  dir="$HOME/.local/share/cloud-agents/host"
  mkdir -p "$agents" "$dir"
  chmod 700 "$dir"
}

valid_name() {
  [[ $1 =~ ^[a-z0-9]+(-[a-z0-9]+)*$ && ${#1} -le 32 ]]
}

node24() {
  local node check='
    if (!process.version.startsWith("v24.")) process.exit(1);
    console.log(process.execPath);
  '
  # Save the executable, not a shell shim that needs the checkout or shell setup.
  if node -e "$check" 2>/dev/null; then
    return
  fi
  if command -v mise >/dev/null && node=$(mise which node) && "$node" -e "$check"; then
    return
  fi
  printf 'Node 24 is required on PATH or via mise.\n' >&2
  return 1
}

pack() {
  COPYFILE_DISABLE=1 tar --exclude='.*' --exclude=node_modules -cf - "$@"
}

pack_runner() {
  pack apps/runner/*.ts apps/runner/package*.json packages/protocol images/base
}

guest() {
  ssh -T -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=3 \
    -o ClearAllForwardings=yes -F "${LIMA_HOME:-$HOME/.lima}/$vm/ssh.config" "lima-$vm" "$@"
}

stage_host() (
  local release
  mkdir -p "$dir/releases"
  release=$(mktemp -d "$dir/releases/install-XXXXXXXX")
  pack ops/android-policy.json ops/{android,android-guest,cloud-device,build-android,create-vm,duplicate-vm,enable-mac,tunnel,update-vm}.sh ops/{host,archive,update-host,launch-host}.ts \
    images/base apps/runner/*.ts apps/runner/package*.json packages/protocol |
    (umask 022; COPYFILE_DISABLE=1 tar -xf - -C "$release")
  "$1" "$release/ops/host.ts" --check
  "$1" -e '
    const { renameSync, symlinkSync } = require("node:fs");
    const [release, link] = process.argv.slice(1);
    const { randomUUID } = require("node:crypto");
    const temporary = link + "." + randomUUID();
    symlinkSync("releases/" + require("node:path").basename(release), temporary);
    renameSync(temporary, link);
  ' -- "$release" "$dir/current"
)

tunnel_script() {
  if [[ -L $dir/current ]]; then
    printf '%s\n' "$dir/current/ops/tunnel.sh"
  else
    printf '%s\n' "$dir/ops/tunnel.sh"
  fi
}

write_plist() {
  local label=$1 plist=$2
  shift 2
  plutil -create xml1 "$plist"
  plutil -insert Label -string "$label" "$plist"
  plutil -insert ProgramArguments -array "$plist"
  local i=0 arg
  for arg in "$@"; do
    plutil -insert "ProgramArguments.$i" -string "$arg" "$plist"
    i=$((i + 1))
  done
  plutil -insert KeepAlive -bool YES "$plist"
  plutil -insert ThrottleInterval -integer 10 "$plist"
}

supervise() {
  local label="local.cloud-agents.$1"
  local plist="$agents/$label.plist"
  shift
  if launchctl print "$domain/$label" >/dev/null 2>&1; then
    launchctl bootout "$domain/$label"
  fi
  write_plist "$label" "$plist" "$@"
  launchctl bootstrap "$domain" "$plist"
}

# Keep the registration for a stopped restore without running the tunnel.
register_link() (
  local label="local.cloud-agents.link.$1" temp
  temp=$(mktemp "$agents/.cloud-agents-link.XXXXXXXX")
  trap 'rm -f "$temp"' EXIT
  write_plist "$label" "$temp" /bin/bash "$(tunnel_script)" link "$1"
  ln "$temp" "$agents/$label.plist"
)

enable_link() {
  limactl autostart enable "$1"
  supervise "link.$1" /bin/bash "$(tunnel_script)" link "$1"
}

usage() {
  printf 'Usage: %s WEB_HOST {VM [VM ...] | --host HOST_ID [VM ...]}\n' "$0" >&2
  exit 1
}

main() {
  (( $# >= 2 )) || usage
  local web=$1 host='' vm
  shift
  if [[ $1 == --host ]]; then
    (( $# >= 2 )) || usage
    valid_name "$2" || usage
    host=$2
    shift 2
  fi
  for vm in "$@"; do
    valid_name "$vm" || usage
  done

  cd "$(dirname "$0")/.."
  local node
  if [[ -n $host ]]; then
    node=$(node24)
  fi
  mac_setup
  if [[ -n $host ]]; then
    stage_host "$node"
  elif [[ ! -L $dir/current ]]; then
    mkdir -p "$dir/ops"
    install -m 755 ops/tunnel.sh "$dir/ops/tunnel.sh"
  fi

  supervise web /bin/bash "$(tunnel_script)" web "$web"
  for vm in "$@"; do
    enable_link "$vm"
  done
  if [[ -n $host ]]; then
    install -m 600 ops/launch-host.ts "$dir/launch-host.ts"
    supervise host "$node" "$dir/launch-host.ts" "$host"
  fi
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  if [[ ${1:-} == --register-link ]]; then
    [[ $# == 2 ]] || usage
    valid_name "$2" || usage
    mac_setup
    register_link "$2"
  else
    main "$@"
  fi
fi
