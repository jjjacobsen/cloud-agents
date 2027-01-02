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

pack_source() {
  pack apps/runner/*.ts apps/runner/package*.json packages/protocol images/base docs/agent/*.md "$@"
}

pack_runner() {
  if [[ ! -s packages/protocol/REVISION ]]; then
    echo 'The host template has no revision.' >&2
    return 1
  fi
  pack_source
}

guest() {
  ssh -T -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=3 \
    -o ClearAllForwardings=yes -F "${LIMA_HOME:-$HOME/.lima}/$vm/ssh.config" "lima-$vm" "$@"
}

stage_host() (
  set -e
  local stage current="$dir/current" diff_status=0
  stage=$(mktemp -d "$dir/.template-XXXXXXXX")
  trap 'rm -rf "$stage"' EXIT
  mkdir "$stage/source"
  pack_source ops/android-policy.json ops/{allow-sudo,android,android-guest,cloud-device,build-android,create-vm,duplicate-vm,enable-mac,tunnel,update-vm,web-tunnel}.sh \
    ops/{host,archive,runner-link,relay-key}.ts |
    (umask 022; COPYFILE_DISABLE=1 tar -xf - -C "$stage/source")
  if [[ ! -f $stage/source/packages/protocol/REVISION ]]; then
    git rev-parse HEAD > "$stage/source/packages/protocol/REVISION"
  fi
  chmod 644 "$stage/source/packages/protocol/REVISION"
  "$1" "$stage/source/ops/host.ts" --check

  if [[ -d $current ]]; then
    diff -qr "$stage/source" "$current" >/dev/null || diff_status=$?
    (( diff_status < 2 ))
    if (( diff_status == 0 )) && [[ ! -L $current ]]; then
      printf 'unchanged\n'
      return
    fi
  fi
  # Replace only the managed source tree. Leave old symlink targets and host state alone.
  if [[ -L $current ]]; then
    unlink "$current"
  elif [[ -d $current ]]; then
    mv "$current" "$stage/previous"
  fi
  mv "$stage/source" "$current"
  printf 'changed\n'
)

tunnel_script() {
  if [[ -f $dir/current/ops/tunnel.sh ]]; then
    printf '%s\n' "$dir/current/ops/tunnel.sh"
  else
    printf '%s\n' "$dir/ops/tunnel.sh"
  fi
}

stage_standalone() {
  mkdir -p "$dir/ops"
  install -m 755 ops/{web-tunnel,tunnel}.sh "$dir/ops/"
  install -m 644 ops/runner-link.ts "$dir/ops/runner-link.ts"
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

refresh_links() {
  local plist label vm
  for plist in "$agents"/local.cloud-agents.link.*.plist; do
    [[ -f $plist ]] || continue
    label=${plist##*/}
    label=${label%.plist}
    vm=${label#local.cloud-agents.link.}
    valid_name "$vm" || continue
    if launchctl print "$domain/$label" >/dev/null 2>&1; then
      supervise "link.$vm" /bin/bash "$(tunnel_script)" link "$vm"
    fi
  done
}

refresh_host() {
  local host=$1 label=local.cloud-agents.host
  local plist="$agents/$label.plist" target="$domain/$label" worker="$dir/current/ops/host.ts"
  if [[ ! -f packages/protocol/REVISION ]]; then
    echo 'The refresh source must contain packages/protocol/REVISION.' >&2
    return 1
  fi
  if [[ ! -f $plist || $(plutil -extract ProgramArguments.2 raw "$plist") != "$host" ]]; then
    echo 'No matching host worker registration.' >&2
    return 1
  fi
  local web_label=local.cloud-agents.web web
  local web_plist="$agents/$web_label.plist" web_target="$domain/$web_label"
  if [[ ! -f $web_plist || $(plutil -extract ProgramArguments.0 raw "$web_plist") != /bin/bash ||
      $(plutil -extract ProgramArguments.1 raw "$web_plist") != "$dir/current/ops/tunnel.sh" ||
      $(plutil -extract ProgramArguments.2 raw "$web_plist") != web ]] ||
      ! web=$(plutil -extract ProgramArguments.3 raw "$web_plist"); then
    echo 'No matching web tunnel registration. Re-register with WEB_HOST --host HOST_ID.' >&2
    return 1
  fi
  /bin/bash ops/web-tunnel.sh check "$web"

  local node changed relay refresh=no web_changed=no
  export MISE_TRUSTED_CONFIG_PATHS="$PWD"
  mise install node
  node=$(mise where node)/bin/node
  if ! cmp -s ops/tunnel.sh "$dir/current/ops/tunnel.sh"; then
    refresh=yes web_changed=yes
  fi
  if ! cmp -s ops/web-tunnel.sh "$dir/current/ops/web-tunnel.sh"; then web_changed=yes; fi
  if [[ ! -f $dir/broker-relay.key ]] || ! cmp -s ops/runner-link.ts "$dir/current/ops/runner-link.ts"; then refresh=yes; fi
  changed=$(stage_host "$node")
  if [[ -f $dir/ops/tunnel.sh ]]; then stage_standalone; fi
  if ! launchctl print "$web_target" >/dev/null 2>&1; then
    launchctl bootstrap "$domain" "$web_plist"
  elif [[ $web_changed == yes ]]; then
    launchctl kickstart -k "$web_target"
  fi
  relay=$("$node" "$dir/current/ops/relay-key.ts" provision "$host" "$dir/broker-relay.key")
  printf '%s\n' "$node" > "$dir/node"
  if [[ $(plutil -extract ProgramArguments.0 raw "$plist") != "$node" || $(plutil -extract ProgramArguments.1 raw "$plist") != "$worker" ]]; then
    supervise host "$node" "$worker" "$host"
    refresh=yes
  elif ! launchctl print "$target" >/dev/null 2>&1; then
    launchctl bootstrap "$domain" "$plist"
  elif [[ $changed == changed ]]; then
    launchctl kickstart -k "$target"
  fi
  if [[ $refresh == yes ]]; then refresh_links; fi
  local i info
  for ((i=0; i<10; i++)); do
    sleep 1
    if info=$(launchctl print "$target") && [[ $info == *'state = running'* ]]; then
      printf '%s\n' "$relay"
      return
    fi
  done
  echo 'The host worker is not running.' >&2
  return 1
}

usage() {
  printf 'Usage: %s WEB_HOST {VM [VM ...] | --host HOST_ID [VM ...]}\n       %s --refresh-host HOST_ID\n' "$0" "$0" >&2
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
  /bin/bash ops/web-tunnel.sh check "$web"
  local node relay
  node=$(node24)
  mac_setup
  if [[ -n $host ]]; then
    stage_host "$node" >/dev/null
    if [[ -f $dir/ops/tunnel.sh ]]; then stage_standalone; fi
    relay=$("$node" "$dir/current/ops/relay-key.ts" provision "$host" "$dir/broker-relay.key")
  elif [[ -f $dir/current/ops/tunnel.sh ]]; then
    echo 'Re-register the managed worker with WEB_HOST --host HOST_ID.' >&2
    return 1
  else
    stage_standalone
  fi

  printf '%s\n' "$node" > "$dir/node"
  supervise web /bin/bash "$(tunnel_script)" web "$web"
  if [[ -n $host ]]; then
    supervise host "$node" "$dir/current/ops/host.ts" "$host"
    refresh_links
  fi
  for vm in "$@"; do
    enable_link "$vm"
  done
  if [[ -n $host ]]; then printf '%s\n' "$relay"; fi
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  if [[ ${1:-} == --register-link ]]; then
    [[ $# == 2 ]] || usage
    valid_name "$2" || usage
    mac_setup
    register_link "$2"
  elif [[ ${1:-} == --refresh-host ]]; then
    [[ $# == 2 ]] || usage
    valid_name "$2" || usage
    cd "$(dirname "$0")/.."
    mac_setup
    refresh_host "$2"
  else
    main "$@"
  fi
fi
